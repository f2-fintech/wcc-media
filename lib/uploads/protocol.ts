const MiB = 1024 * 1024;

export const UPLOAD_WINDOW = 4;
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
export const MULTIPART_THRESHOLD = 100 * MiB;
export const PART_SIZE = 16 * MiB;
export const PART_URL_WINDOW = 8;

const formats: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', avi: 'video/avi',
  webm: 'video/webm',
};
const mimeTypes = new Set([...Object.values(formats), 'image/jpg', 'video/mov']);

export function uploadFormat(name: string, browserType: string, size: number):
  { error: string } | { mimeType: string; type: 'photo' | 'video'; extension: string } {
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  const mimeType = !browserType || browserType === 'application/octet-stream'
    ? formats[extension]
    : browserType;
  if (!mimeType || !mimeTypes.has(mimeType)) return { error: 'Unsupported photo or video format.' } as const;
  const type = mimeType.startsWith('image/') ? 'photo' : 'video';
  const limit = type === 'photo' ? 50 * MiB : 2 * 1024 * MiB;
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit) {
    return { error: type === 'photo' ? 'Photo size must be between 1 byte and 50 MB.' : 'Video size must be between 1 byte and 2 GB.' } as const;
  }
  return { mimeType, type, extension: /^[a-z0-9]{1,8}$/.test(extension) ? extension : '' } as const;
}

export interface UploadTarget {
  eventId: string;
  editionId: string;
  attendeeId: string;
}

export interface PreviewUploadUrls {
  grid: string;
  preview?: string;
}

export type UploadResult =
  | { id: string; error: string }
  | { id: string; complete: true; previewUploads?: PreviewUploadUrls }
  | { id: string; url: string }
  | { id: string; uploadedParts: number[] };
