import { deleteS3Object } from '@/lib/s3/s3.service';
import { mediaPreviewsEnabled, previewKeys } from './assets';

export async function removeStoredMedia(item: { s3Key: string; s3Bucket: string; thumbnailKey?: string }) {
  const derivatives = new Set<string>();
  if (item.thumbnailKey && item.thumbnailKey !== item.s3Key) derivatives.add(item.thumbnailKey);
  if (mediaPreviewsEnabled()) {
    for (const key of Object.values(previewKeys(item.s3Key))) derivatives.add(key);
  }
  await Promise.all([...derivatives].map(key => deleteS3Object(key, item.s3Bucket)));
  await deleteS3Object(item.s3Key, item.s3Bucket);
}
