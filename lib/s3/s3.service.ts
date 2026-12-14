import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const accessKeyId = process.env.S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
const s3Client = new S3Client({
  region: process.env.S3_REGION!,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
});

const BUCKET_NAME = process.env.S3_BUCKET_NAME!;

/**
 * Generate a presigned URL to upload a file directly to S3.
 * The URL expires in 15 minutes.
 */
export async function getPresignedUploadUrl(
  key: string,
  mimeType: string,
  expiresIn = 900
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    ContentType: mimeType,
  });
  return getSignedUrl(s3Client, command, { expiresIn });
}

const presignedDownloadCache = new Map<string, { url: string; expiresAt: number }>();

/**
 * Generate a presigned URL to download/view a private file from S3.
 * Default expiry: 1 hour. Cached in memory for speed.
 */
export async function getPresignedDownloadUrl(
  key: string,
  expiresIn = 3600,
  bucket = BUCKET_NAME,
): Promise<string> {
  const now = Date.now();
  const cacheKey = JSON.stringify([bucket, key, expiresIn]);
  const cached = presignedDownloadCache.get(cacheKey);
  if (cached && cached.expiresAt > now + Math.min(300_000, expiresIn * 250)) {
    return cached.url;
  }

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  });
  const url = await getSignedUrl(s3Client, command, { expiresIn });

  if (presignedDownloadCache.size > 2000) {
    presignedDownloadCache.clear();
  }
  presignedDownloadCache.set(cacheKey, { url, expiresAt: now + expiresIn * 1000 });
  return url;
}

/**
 * Read object metadata without downloading its contents.
 */
export function headS3Object(key: string, bucket = BUCKET_NAME) {
  return s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
}

export function getAttachmentUrl(key: string, bucket: string, name: string) {
  const filename = name.toWellFormed().replace(/[\x00-\x1f\x7f/\\]/g, '_');
  const ascii = filename.replace(/[^ -~]|["%]/g, '_');
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, char =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    ResponseCacheControl: 'private, no-store',
  });
  return getSignedUrl(s3Client, command, { expiresIn: 300 });
}

/**
 * Delete an object from S3.
 */
export async function deleteS3Object(key: string, bucket = BUCKET_NAME): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: bucket,
    Key: key,
  });
  await s3Client.send(command);
}

/**
 * Build S3 key for event banner images.
 */
export function buildBannerKey(
  eventId: string,
  variant: 'desktop' | 'mobile',
  fileName: string,
  editionId?: string
): string {
  if (editionId) {
    return `event-pics/${eventId}/editions/${editionId}/banners/${variant}/${fileName}`;
  }
  return `event-pics/${eventId}/banners/${variant}/${fileName}`;
}

/**
 * Build S3 key for attendee media files.
 */
export function buildMediaKey(
  eventId: string,
  editionId: string,
  attendeeId: string,
  type: 'photos' | 'videos',
  fileName: string
): string {
  return `event-pics/${eventId}/media/${editionId}/${attendeeId}/${type}/${fileName}`;
}

/**
 * Build the public S3 URL (only used server-side for storing reference).
 * The actual access always goes through presigned URLs.
 */
export function buildS3Url(key: string, bucket = BUCKET_NAME): string {
  return `https://${bucket}.s3.${process.env.S3_REGION}.amazonaws.com/${key}`;
}

export { BUCKET_NAME };
export default s3Client;
