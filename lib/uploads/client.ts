import { PART_SIZE, PART_URL_WINDOW, SESSION_MS, UPLOAD_WINDOW, uploadFormat, type PreviewUploadUrls, type UploadResult, type UploadTarget } from './protocol';
import { renderUploadPreviews } from './previews-client';

interface UploadFile {
  id: string;
  file: File;
  target: UploadTarget;
  recover: boolean;
}

export interface SavedUpload {
  id: string;
  name: string;
  type: string;
  size: number;
  lastModified: number;
  target: UploadTarget;
  savedAt: number;
}

const storageKey = 'whitecoat-pending-uploads-v1';

export function recentUploads(): SavedUpload[] {
  try {
    const saved: SavedUpload[] = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return saved.filter(item => item.savedAt > Date.now() - SESSION_MS);
  } catch {
    return [];
  }
}

export function saveUploads(uploads: Omit<SavedUpload, 'savedAt'>[]) {
  try {
    const entries = new Map(recentUploads().map(item => [item.id, item]));
    const savedAt = Date.now();
    for (const item of uploads) {
      if (!entries.has(item.id)) entries.set(item.id, { ...item, savedAt });
    }
    localStorage.setItem(storageKey, JSON.stringify([...entries.values()]));
  } catch {
    // Uploads can still run when browser storage is disabled.
  }
}

export function forgetUploads(ids: string[]) {
  try {
    const remove = new Set(ids);
    localStorage.setItem(storageKey, JSON.stringify(recentUploads().filter(item => !remove.has(item.id))));
  } catch {
    // The server confirmation remains idempotent if a saved entry could not be removed.
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly delay = 0) {
    super(message);
  }
}

function retryable(error: unknown) {
  return error instanceof RequestError && (error.status === 0 || error.status === 408
    || error.status === 429 || error.status >= 500);
}

async function retry<T>(task: () => Promise<T>, signal: AbortSignal, shouldRetry = retryable): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await task();
    } catch (error) {
      if (attempt >= 3 || !shouldRetry(error)) throw error;
      const delay = error instanceof RequestError ? error.delay : 0;
      await wait(Math.max(delay, 500 * 2 ** attempt + Math.random() * 250), signal);
    }
  }
}

function post<T>(url: string, body: object, signal: AbortSignal): Promise<T> {
  return retry(async () => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal,
      });
    } catch {
      signal.throwIfAborted();
      throw new RequestError('Could not connect to the upload API.', 0);
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const delay = Number(response.headers.get('Retry-After')) * 1000;
      throw new RequestError(data?.error || 'The upload service is unavailable.', response.ok ? 502 : response.status,
        Number.isFinite(delay) ? delay : 0);
    }
    return data;
  }, signal);
}

function put(url: string, blob: Blob, headers: Record<string, string>, onProgress: (bytes: number) => void, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let watchdog: ReturnType<typeof setTimeout>;
    const stall = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        cleanup();
        xhr.abort();
        reject(new RequestError('Upload stalled. Trying again.', 408));
      }, 90_000);
    };
    const abort = () => {
      cleanup();
      xhr.abort();
      reject(signal.reason);
    };
    const cleanup = () => {
      clearTimeout(watchdog);
      signal.removeEventListener('abort', abort);
    };
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = event => {
      stall();
      onProgress(event.loaded);
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new RequestError(`S3 rejected the upload (HTTP ${xhr.status}).`, xhr.status));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new RequestError('S3 upload connection failed. Check the network or bucket CORS.', 0));
    };
    signal.addEventListener('abort', abort, { once: true });
    stall();
    xhr.send(blob);
  });
}

// Coalesce requests from the active workers without waiting for the slowest file.
function batch<Input>(send: (items: Input[]) => Promise<UploadResult[]>, getId: (item: Input) => string) {
  type Entry = { item: Input; resolve: (result: UploadResult) => void; reject: (error: unknown) => void };
  let queue: Entry[] = [];
  return (item: Input) => new Promise<UploadResult>((resolve, reject) => {
    queue.push({ item, resolve, reject });
    if (queue.length !== 1) return;
    setTimeout(async () => {
      const entries = queue;
      queue = [];
      try {
        const results = await send(entries.map(entry => entry.item));
        const byId = new Map(results.map(result => [result.id, result]));
        for (const entry of entries) {
          const result = byId.get(getId(entry.item));
          if (result) entry.resolve(result);
          else entry.reject(new Error('The upload service did not return a result for this file.'));
        }
      } catch (error) {
        for (const entry of entries) entry.reject(error);
      }
    }, 80);
  });
}

export function createUploader(signal: AbortSignal) {
  const presigners = new Map<string, (item: UploadFile) => Promise<UploadResult>>();
  let previewQueue = Promise.resolve();
  const confirm = batch<string>(
    async ids => (await post<{ results: UploadResult[] }>('/api/uploads/session', { action: 'complete', ids }, signal)).results,
    id => id,
  );

  async function uploadPreviews(file: File, photo: boolean, urls?: PreviewUploadUrls) {
    if (!urls) return;
    // Decode one original at a time to keep large batches from exhausting browser memory.
    const rendered = previewQueue.then(() => renderUploadPreviews(file, photo, signal));
    previewQueue = rendered.then(() => {}, () => {});
    try {
      const variants = await rendered;
      const previewSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      async function upload(url: string, data: Blob) {
        await retry(async () => {
          try {
            await put(url, data, { 'Content-Type': 'image/webp', 'If-None-Match': '*' }, () => {}, previewSignal);
          } catch (error) {
            if (!(error instanceof RequestError && error.status === 412)) throw error;
          }
        }, previewSignal);
      }
      await Promise.all([
        upload(urls.grid, variants.grid),
        urls.preview && variants.preview ? upload(urls.preview, variants.preview) : undefined,
      ]);
    } catch {
      // The verified original is already published. The S3 worker or backfill can create a missing preview.
    }
  }

  return async ({ id, file, target, recover }: UploadFile, onProgress: (percent: number) => void, confirming: () => void) => {
    const format = uploadFormat(file.name, file.type, file.size);
    if ('error' in format) throw new Error(format.error);
    const send = presigners.get(target.attendeeId) ?? batch<UploadFile>(
      async items => (await post<{ results: UploadResult[] }>('/api/uploads/presign', {
        ...target,
        files: items.map(entry => ({
          id: entry.id, name: entry.file.name, type: entry.file.type, size: entry.file.size, recover: entry.recover,
        })),
      }, signal)).results,
      item => item.id,
    );
    presigners.set(target.attendeeId, send);

    const progress = (bytes: number) => onProgress(Math.min(99, Math.floor(100 * bytes / file.size)));
    for (let attempt = 0; ; attempt++) {
      const prepared = await send({ id, file, target, recover: recover || attempt > 0 });
      if ('error' in prepared) throw new Error(prepared.error);
      if ('complete' in prepared) {
        await uploadPreviews(file, format.type === 'photo', prepared.previewUploads);
        return;
      }

      try {
        if ('url' in prepared) {
          await retry(() => put(prepared.url, file, {
            'Content-Type': format.mimeType, 'If-None-Match': '*',
          }, progress, signal), signal);
        } else {
          const present = new Set(prepared.uploadedParts);
          const count = Math.ceil(file.size / PART_SIZE);
          let bytes = 0;
          const pending: number[] = [];
          for (let number = 1; number <= count; number++) {
            if (present.has(number)) bytes += Math.min(PART_SIZE, file.size - (number - 1) * PART_SIZE);
            else pending.push(number);
          }
          progress(bytes);
          for (let offset = 0; offset < pending.length; offset += PART_URL_WINDOW) {
            const sign = (numbers: number[]) => post<{ parts: { number: number; url: string }[] }>(
              '/api/uploads/session', { action: 'parts', id, numbers }, signal,
            );
            const issuedAt = Date.now();
            const { parts } = await sign(pending.slice(offset, offset + PART_URL_WINDOW));
            for (const part of parts) {
              const offset = (part.number - 1) * PART_SIZE;
              const blob = file.slice(offset, offset + PART_SIZE);
              const url = Date.now() - issuedAt < 12 * 60_000
                ? part.url
                : (await sign([part.number])).parts[0].url;
              await retry(() => put(url, blob, {}, loaded => progress(bytes + loaded), signal), signal);
              bytes += blob.size;
              progress(bytes);
            }
          }
        }
      } catch (error) {
        if (error instanceof RequestError && 'url' in prepared && error.status === 412) {
          // S3 already has the object, for example after a lost PUT response.
        } else if (attempt < 2 && error instanceof RequestError && [403, 409].includes(error.status)) {
          continue;
        } else {
          throw error;
        }
      }
      confirming();
      const result = await confirm(id);
      if ('error' in result) throw new Error(result.error);
      if ('complete' in result) await uploadPreviews(file, format.type === 'photo', result.previewUploads);
      return;
    }
  };
}

export async function runUploadWorkers<T>(entries: T[], work: (entry: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(UPLOAD_WINDOW, entries.length) }, async () => {
    while (next < entries.length) await work(entries[next++]);
  }));
}
