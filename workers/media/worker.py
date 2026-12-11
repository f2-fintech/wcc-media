"""Process private S3 media and stream album ZIPs to S3 from an SQS queue."""

import io
import json
import logging
import math
import os
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from contextlib import closing
from urllib.parse import unquote_plus

import boto3
from botocore.exceptions import ClientError
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

logging.basicConfig(level=logging.INFO)
log = logging.getLogger(__name__)
register_heif_opener()
Image.MAX_IMAGE_PIXELS = 80_000_000
s3 = boto3.client("s3")
sqs = boto3.client("sqs")
QUEUE_URL = os.environ["MEDIA_QUEUE_URL"]
CHUNK = 1024 * 1024
ZIP_PART_SIZE = 64 * CHUNK
ORIGINAL_IMAGE_LIMIT = 50 * CHUNK


def missing(error):
    return error.response["Error"]["Code"] in {"404", "NotFound", "NoSuchKey"}


def read_json(bucket, key):
    with closing(s3.get_object(Bucket=bucket, Key=key)["Body"]) as body:
        return json.load(body)


def write_status(bucket, prefix, **status):
    s3.put_object(
        Bucket=bucket, Key=f"{prefix}/status.json",
        ContentType="application/json", Body=json.dumps(status).encode(),
    )


class MissingOriginal(Exception):
    pass


class MultipartSink:
    """An unseekable output for zipfile, with at most one S3 part buffered."""

    def __init__(self, bucket, key, expected_bytes):
        self.bucket = bucket
        self.key = key
        self.upload = s3.create_multipart_upload(
            Bucket=bucket, Key=key, ContentType="application/zip",
        )["UploadId"]
        self.parts = []
        self.part_size = max(ZIP_PART_SIZE, math.ceil(expected_bytes / 9_900))
        self.buffer = tempfile.SpooledTemporaryFile(max_size=8 * CHUNK)

    def write(self, data):
        self.buffer.write(data)
        if self.buffer.tell() >= self.part_size:
            self.send_part()
        return len(data)

    def flush(self):
        # zipfile flushes when writing the directory, before S3 completion.
        pass

    def send_part(self):
        self.buffer.seek(0)
        number = len(self.parts) + 1
        part = s3.upload_part(
            Bucket=self.bucket, Key=self.key, UploadId=self.upload,
            PartNumber=number, Body=self.buffer,
        )
        self.parts.append({"PartNumber": number, "ETag": part["ETag"]})
        self.buffer.close()
        self.buffer = tempfile.SpooledTemporaryFile(max_size=8 * CHUNK)

    def complete(self):
        if self.buffer.tell():
            self.send_part()
        s3.complete_multipart_upload(
            Bucket=self.bucket, Key=self.key, UploadId=self.upload,
            MultipartUpload={"Parts": self.parts}, IfNoneMatch="*",
        )

    def abort(self):
        s3.abort_multipart_upload(Bucket=self.bucket, Key=self.key, UploadId=self.upload)

    def close(self):
        self.buffer.close()


def album_zip(bucket, key):
    prefix = key.removesuffix("/request.json")
    status = read_json(bucket, f"{prefix}/status.json")
    if status["state"] == "ready":
        return
    request = read_json(bucket, key)
    files = request["files"]
    archive_key = f"{prefix}/album.zip"
    try:
        s3.head_object(Bucket=bucket, Key=archive_key)
    except ClientError as error:
        if not missing(error):
            raise
    else:
        write_status(bucket, prefix, state="ready", filename=request["filename"])
        return

    write_status(bucket, prefix, state="running", progress=0)
    expected_bytes = sum(file["size"] + 4096 for file in files)
    output = MultipartSink(bucket, archive_key, expected_bytes)
    try:
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as archive:
            last_update = 0
            for index, file in enumerate(files):
                try:
                    result = s3.get_object(Bucket=file["bucket"], Key=file["key"])
                except ClientError as error:
                    if not missing(error):
                        raise
                    raise MissingOriginal(file["name"]) from error
                with closing(result["Body"]) as body, archive.open(file["name"], "w", force_zip64=True) as entry:
                    for chunk in body.iter_chunks(chunk_size=CHUNK):
                        entry.write(chunk)
                now = time.monotonic()
                if now - last_update >= 3:
                    write_status(bucket, prefix, state="running", progress=min(99, round((index + 1) * 100 / len(files))))
                    last_update = now
        try:
            output.complete()
        except ClientError as error:
            if error.response["Error"]["Code"] not in {"412", "PreconditionFailed"}:
                raise
            output.abort()
    except MissingOriginal as error:
        output.abort()
        write_status(bucket, prefix, state="failed", error=f"Original file is missing: {error}")
        return
    except BaseException:
        try:
            output.abort()
        except ClientError:
            log.exception("Could not abort ZIP multipart upload")
        raise
    finally:
        output.close()
    write_status(bucket, prefix, state="ready", filename=request["filename"])


def open_frame(bucket, key):
    url = s3.generate_presigned_url("get_object", Params={"Bucket": bucket, "Key": key}, ExpiresIn=120)
    for offset in ("0.25", "0"):
        frame = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-ss", offset,
             "-i", url, "-an", "-sn", "-frames:v", "1", "-vf", "scale='min(640,iw)':-2",
             "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=50, check=False,
        )
        if frame.returncode == 0 and frame.stdout:
            return Image.open(io.BytesIO(frame.stdout))
    raise ValueError("Video did not provide a frame")


def media_previews(bucket, key):
    info = s3.head_object(Bucket=bucket, Key=key)
    content_type = info.get("ContentType", "")
    video = content_type.startswith("video/") or "/videos/" in key
    if video:
        image = open_frame(bucket, key)
    else:
        if info["ContentLength"] > ORIGINAL_IMAGE_LIMIT:
            raise ValueError("Image exceeds the preview input limit")
        with closing(s3.get_object(Bucket=bucket, Key=key)["Body"]) as source:
            data = source.read(ORIGINAL_IMAGE_LIMIT + 1)
        if len(data) > ORIGINAL_IMAGE_LIMIT:
            raise ValueError("Image exceeds the preview input limit")
        image = Image.open(io.BytesIO(data))
    with image:
        if image.width * image.height > Image.MAX_IMAGE_PIXELS:
            raise ValueError("Image exceeds the preview pixel limit")
        alpha = "A" in image.getbands() or "transparency" in image.info
        original = ImageOps.exif_transpose(image).convert("RGBA" if alpha else "RGB")
        variants = [("grid", 640, 78)] if video else [("grid", 640, 78), ("preview", 1600, 83)]
        for name, side, quality in variants:
            preview = original.copy()
            preview.thumbnail((side, side), Image.Resampling.LANCZOS)
            with io.BytesIO() as output:
                preview.save(output, "WEBP", quality=quality)
                s3.put_object(
                    Bucket=bucket, Key=f"whitecoat-previews/v1/{key}/{name}.webp",
                    ContentType="image/webp", CacheControl="private, max-age=3600",
                    Body=output.getvalue(),
                )


def records(message):
    for record in message.get("Records", []):
        if not record.get("eventName", "").startswith("ObjectCreated:"):
            continue
        storage = record["s3"]
        yield storage["bucket"]["name"], unquote_plus(storage["object"]["key"])
    if message.get("kind") == "preview":
        yield message["bucket"], message["key"]


def renew_visibility(receipt, stop):
    while not stop.wait(60):
        try:
            sqs.change_message_visibility(QueueUrl=QUEUE_URL, ReceiptHandle=receipt, VisibilityTimeout=240)
        except ClientError:
            log.exception("Could not extend SQS visibility")


def consume(message):
    receipt = message["ReceiptHandle"]
    stop = threading.Event()
    heartbeat = threading.Thread(target=renew_visibility, args=(receipt, stop), daemon=True)
    heartbeat.start()
    try:
        for bucket, key in records(json.loads(message["Body"])):
            if key.startswith("whitecoat-jobs/archive/") and key.endswith("/request.json"):
                try:
                    album_zip(bucket, key)
                except Exception:
                    if int(message["Attributes"]["ApproximateReceiveCount"]) >= 3:
                        write_status(bucket, key.removesuffix("/request.json"),
                                     state="failed", error="The archive worker could not read or package the originals.")
                    raise
            elif key.startswith("event-pics/") and "/media/" in key:
                try:
                    media_previews(bucket, key)
                except ClientError as error:
                    if not missing(error):
                        raise
                    log.info("Original deleted before preview generation: %s", key)
        sqs.delete_message(QueueUrl=QUEUE_URL, ReceiptHandle=receipt)
    finally:
        stop.set()
        heartbeat.join()


def backfill(bucket, prefix):
    if not prefix.startswith("event-pics/") or "/media/" not in prefix:
        raise ValueError("Select an event media prefix, e.g. event-pics/EVENT_ID/media/")
    batch = []
    count = 0

    def send():
        if not batch:
            return
        result = sqs.send_message_batch(QueueUrl=QUEUE_URL, Entries=batch)
        if result.get("Failed"):
            raise RuntimeError(f"SQS rejected {len(result['Failed'])} preview requests")
        batch.clear()

    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
        for item in page.get("Contents", []):
            key = item["Key"]
            if key.endswith("/"):
                continue
            batch.append({"Id": str(count), "MessageBody": json.dumps({"kind": "preview", "bucket": bucket, "key": key})})
            count += 1
            if len(batch) == 10:
                send()
    send()
    log.info("Queued %s previews from %s", count, prefix)


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "backfill":
        backfill(sys.argv[2], sys.argv[3])
        sys.exit(0)

    while True:
        try:
            batch = sqs.receive_message(
                QueueUrl=QUEUE_URL, MaxNumberOfMessages=1, WaitTimeSeconds=20,
                VisibilityTimeout=240, MessageSystemAttributeNames=["ApproximateReceiveCount"],
            )
            for message in batch.get("Messages", []):
                consume(message)
        except Exception:
            log.exception("Media job failed")
            time.sleep(2)
