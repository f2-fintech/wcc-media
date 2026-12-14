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

export function mediaPreviewsEnabled() {
  return process.env.MEDIA_PREVIEWS_ENABLED !== '0';
}

export async function mediaAssets(item: StoredMedia, originalAllowed: boolean) {
  const signed = new Map<string, Promise<string>>();
  function sign(key?: string) {
    if (!key) return undefined;
    let url = signed.get(key);
    if (!url) {
      url = getPresignedDownloadUrl(key, 3600, item.s3Bucket);
      signed.set(key, url);
    }
    return url;
  }
  const generated = mediaPreviewsEnabled() && item.s3Key ? previewKeys(item.s3Key) : undefined;
  const photo = item.type === 'photo';
  const original = originalAllowed ? item.s3Key : undefined;
  const thumbnail = item.thumbnailKey !== item.s3Key ? item.thumbnailKey : undefined;
  const gridFallback = thumbnail || (photo ? original : undefined);
  const viewFallback = original || thumbnail;
  const [thumbnailUrl, viewUrl, fallbackThumbnailUrl, fallbackViewUrl] = await Promise.all([
    sign(generated?.grid || gridFallback),
    sign(photo ? generated?.preview || viewFallback : original),
    generated ? sign(gridFallback) : undefined,
    generated && photo ? sign(viewFallback) : undefined,
  ]);
  return { thumbnailUrl, viewUrl, fallbackThumbnailUrl, fallbackViewUrl };
}
