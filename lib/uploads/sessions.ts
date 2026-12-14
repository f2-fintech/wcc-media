import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListPartsCommand,
  PutObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Types } from 'mongoose';
import s3, { buildS3Url, headS3Object } from '@/lib/s3/s3.service';
import { mediaPreviewsEnabled, previewKeys } from '@/lib/media/assets';
import Media from '@/models/Media';
import Attendee from '@/models/Attendee';
import UploadSession, { type UploadSessionData } from '@/models/UploadSession';
import { MULTIPART_THRESHOLD, PART_SIZE, SESSION_MS, type UploadResult } from './protocol';

export function validUploadId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function storageErrorName(error: unknown) {
  return error instanceof Error ? error.name : '';
}

function object(session: UploadSessionData) {
  return { Bucket: session.bucket, Key: session.key };
}

function multipart(session: UploadSessionData) {
  return { ...object(session), UploadId: session.multipartId };
}

async function listParts(session: UploadSessionData) {
  // At most 128 parts with this application's 2 GB limit.
  const result = await s3.send(new ListPartsCommand(multipart(session)));
  return result.Parts ?? [];
}

function isMissing(error: unknown) {
  return storageStatus(error) === 404 || ['NotFound', 'NoSuchKey'].includes(storageErrorName(error));
}

function storageStatus(error: unknown) {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

async function completed(session: UploadSessionData): Promise<UploadResult> {
  const result = { id: session._id, complete: true } as const;
  if (!mediaPreviewsEnabled()) return result;
  const keys = previewKeys(session.key);
  const sign = (key: string) => getSignedUrl(s3, new PutObjectCommand({
    Bucket: session.bucket, Key: key, ContentType: 'image/webp', IfNoneMatch: '*',
  }), { expiresIn: 900, signableHeaders: new Set(['content-type', 'if-none-match']) });

  try {
    const [grid, preview] = await Promise.all([sign(keys.grid), session.type === 'photo' ? sign(keys.preview) : undefined]);
    return { ...result, previewUploads: { grid, preview } };
  } catch (error) {
    console.error('Could not prepare preview uploads', session._id, error);
    return result;
  }
}

async function publish(session: UploadSessionData): Promise<UploadResult> {
  const info = await headS3Object(session.key, session.bucket);
  if (info.ContentLength !== session.size || info.ContentType !== session.mimeType) {
    return { id: session._id, error: 'S3 file metadata did not match the upload. Remove this item and add the original file again.' };
  }
  if (!await Attendee.exists({ _id: session.attendeeId, eventId: session.eventId, editionId: session.editionId })) {
    return { id: session._id, error: 'The destination folder changed. Select a valid folder and add the file again.' };
  }
  try {
    await Media.updateOne(
      { _id: session.mediaId },
      { $setOnInsert: {
        eventId: session.eventId, editionId: session.editionId, attendeeId: session.attendeeId,
        type: session.type, mimeType: session.mimeType, originalFileName: session.name, size: session.size,
        s3Bucket: session.bucket, s3Key: session.key, s3Url: buildS3Url(session.key, session.bucket),
        createdAt: new Date(), updatedAt: new Date(),
      } },
      { upsert: true, timestamps: false },
    );
  } catch (error) {
    // Concurrent confirmation can win the insert for the same reserved media ID.
    if (!(error instanceof Error && 'code' in error && error.code === 11000)
      || !await Media.exists({ _id: session.mediaId, s3Key: session.key })) throw error;
  }
  await UploadSession.updateOne({ _id: session._id }, { $set: { completedAt: new Date() } });
  return completed(session);
}

async function startMultipart(session: UploadSessionData) {
  const created = await s3.send(new CreateMultipartUploadCommand({
    ...object(session), ContentType: session.mimeType,
  }));
  if (!created.UploadId) throw new Error('S3 did not return an upload ID.');
  const saved = await UploadSession.findOneAndUpdate(
    { _id: session._id, multipartId: { $exists: false }, completedAt: { $exists: false } },
    { $set: { multipartId: created.UploadId } },
    { returnDocument: 'after' },
  ).lean();
  if (saved) return saved;

  await s3.send(new AbortMultipartUploadCommand({ ...object(session), UploadId: created.UploadId }));
  const current = await UploadSession.findById(session._id).lean();
  if (!current) throw new Error('Upload session expired.');
  return current;
}

export async function prepareUpload(session: UploadSessionData, recover: boolean): Promise<UploadResult> {
  if (session.completedAt) return completed(session);
  if (recover || session.multipartId) {
    try {
      return await publish(session);
    } catch (error) {
      // An IAM principal without ListBucket can receive 403 for a missing key.
      if (!isMissing(error) && storageStatus(error) !== 403 && storageErrorName(error) !== 'Forbidden') throw error;
    }
  }

  if (session.size < MULTIPART_THRESHOLD) {
    const url = await getSignedUrl(s3, new PutObjectCommand({
      ...object(session), ContentType: session.mimeType, IfNoneMatch: '*',
    }), { expiresIn: 900, signableHeaders: new Set(['content-type', 'if-none-match']) });
    return { id: session._id, url };
  }

  if (session.multipartId) {
    try {
      const parts = await listParts(session);
      return { id: session._id, uploadedParts: parts.flatMap(part => {
        const number = part.PartNumber;
        const expected = number && partLength(session.size, number);
        return number && expected && part.Size === expected && part.ETag ? [number] : [];
      }) };
    } catch (error) {
      if (storageErrorName(error) !== 'NoSuchUpload') throw error;
      await UploadSession.updateOne(
        { _id: session._id, multipartId: session.multipartId, completedAt: { $exists: false } },
        { $unset: { multipartId: 1 } },
      );
    }
  }

  const current = await startMultipart(session);
  return current.completedAt ? completed(current) : { id: session._id, uploadedParts: [] };
}

function partLength(size: number, number: number) {
  return Math.min(PART_SIZE, size - (number - 1) * PART_SIZE);
}

export async function signParts(session: UploadSessionData, numbers: number[]) {
  return Promise.all(numbers.map(async number => ({
    number,
    url: await getSignedUrl(s3, new UploadPartCommand({
      ...multipart(session), PartNumber: number,
    }), { expiresIn: 900 }),
  })));
}

export async function finishUpload(session: UploadSessionData): Promise<UploadResult> {
  if (session.completedAt) return completed(session);

  if (session.size >= MULTIPART_THRESHOLD && session.multipartId) {
    try {
      const parts = await listParts(session);
      const count = Math.ceil(session.size / PART_SIZE);
      if (parts.length !== count || parts.some((part, index) =>
        part.PartNumber !== index + 1 || part.Size !== partLength(session.size, index + 1) || !part.ETag
      )) {
        return { id: session._id, error: 'Some upload parts are missing. Retry this file to resume.' };
      }
      await s3.send(new CompleteMultipartUploadCommand({
        ...multipart(session),
        IfNoneMatch: '*',
        MultipartUpload: { Parts: parts.map(({ ETag, PartNumber }) => ({ ETag, PartNumber })) },
      }));
    } catch (error) {
      if (!['NoSuchUpload', 'PreconditionFailed'].includes(storageErrorName(error))) throw error;
    }
  }

  try {
    return await publish(session);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { id: session._id, error: 'The file has not reached S3. Retry this upload.' };
  }
}

export function reserveMediaId() {
  return new Types.ObjectId();
}

export function sessionExpiry() {
  return new Date(Date.now() + SESSION_MS);
}
