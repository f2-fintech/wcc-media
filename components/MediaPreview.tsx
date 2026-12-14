'use client';

import { useState, type CSSProperties } from 'react';
import MediaImage from '@/components/MediaImage';
import { fetchMediaLink } from '@/lib/media/download-client';

export default function MediaPreview({ id, type, url, fallbackUrl, posterUrl, name, style }: {
  id: string;
  type: 'photo' | 'video';
  url?: string;
  fallbackUrl?: string;
  posterUrl?: string;
  name: string;
  style?: CSSProperties;
}) {
  const [openedUrl, setOpenedUrl] = useState<string>();
  const [failedUrl, setFailedUrl] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const source = openedUrl || url;

  if (source && source !== failedUrl) {
    return type === 'video' ? (
      <video src={source} poster={posterUrl} controls autoPlay playsInline style={style} onError={() => setFailedUrl(source)} />
    ) : (
      <MediaImage src={source} fallbackUrl={fallbackUrl} alt={name} className="lightbox-img"
        style={style} onError={() => setFailedUrl(source)} />
    );
  }

  async function openOriginal() {
    setLoading(true);
    setError('');
    try {
      const link = await fetchMediaLink(id, true);
      if (link) {
        setOpenedUrl(link);
        setFailedUrl(undefined);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not open file.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <button type="button" className="btn btn-outline" disabled={loading} onClick={openOriginal}>
        {loading ? 'Opening…' : type === 'video' ? 'Play video' : 'Open original'}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
