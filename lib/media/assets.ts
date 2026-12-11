import { getPresignedDownloadUrl } from '@/lib/s3/s3.service';
import type { MediaType } from '@/models/Media';

interface StoredMedia {
  s3Key: string;
  s3Bucket: string;
  thumbnailKey?: string;
  type: MediaType;
}

export function previewKeys(key: string) {
  const prefix = `whitecoat-previews/v1/${key}`;
  return { grid: `${prefix}/grid.webp`, preview: `${prefix}/preview.webp` };
}

export async function mediaAssets(item: StoredMedia, originalAllowed: boolean) {
  const sign = (key?: string) => key ? getPresignedDownloadUrl(key, 3600, item.s3Bucket) : undefined;
  const generated = process.env.MEDIA_PREVIEWS_ENABLED === '1' ? previewKeys(item.s3Key) : undefined;
  const photo = item.type === 'photo';
  const original = originalAllowed ? item.s3Key : undefined;
  const thumbnail = item.thumbnailKey !== item.s3Key ? item.thumbnailKey : undefined;
  const grid = thumbnail || generated?.grid || (photo ? original : undefined);
  const view = photo ? generated?.preview || thumbnail || original : original;
  const [thumbnailUrl, viewUrl] = await Promise.all([sign(grid), grid === view ? undefined : sign(view)]);
  return { thumbnailUrl, viewUrl: grid === view ? thumbnailUrl : viewUrl };
}
