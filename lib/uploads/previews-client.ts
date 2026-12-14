function renderWebp(source: CanvasImageSource, width: number, height: number, edge: number, quality: number) {
  const scale = Math.min(1, edge / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable.');
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.type === 'image/webp') resolve(blob);
      else reject(new Error('WebP encoding is unavailable.'));
    }, 'image/webp', quality);
  });
}

function waitFor(video: HTMLVideoElement, event: string, signal: AbortSignal, start?: () => void) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Preview decoding timed out.')), 10_000);
    function finish(error?: unknown) {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', fail);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    const ready = () => finish();
    const fail = () => finish(new Error('This video cannot be decoded in this browser.'));
    const abort = () => finish(signal.reason);
    video.addEventListener(event, ready, { once: true });
    video.addEventListener('error', fail, { once: true });
    signal.addEventListener('abort', abort, { once: true });
    try {
      start?.();
    } catch (error) {
      finish(error);
    }
  });
}

export async function renderUploadPreviews(file: File, photo: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  if (photo) {
    const bitmap = await createImageBitmap(file);
    try {
      signal.throwIfAborted();
      return {
        grid: await renderWebp(bitmap, bitmap.width, bitmap.height, 640, 0.78),
        preview: await renderWebp(bitmap, bitmap.width, bitmap.height, 1600, 0.83),
      };
    } finally {
      bitmap.close();
    }
  }

  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    await waitFor(video, 'loadedmetadata', signal, () => { video.src = objectUrl; });
    if (video.duration > 0.1 && Number.isFinite(video.duration)) {
      await waitFor(video, 'seeked', signal, () => {
        video.currentTime = Math.min(0.25, video.duration / 2);
      });
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      await waitFor(video, 'loadeddata', signal);
    }
    return { grid: await renderWebp(video, video.videoWidth, video.videoHeight, 640, 0.78) };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}
