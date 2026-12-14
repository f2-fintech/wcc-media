'use client';

import { useState, type ImgHTMLAttributes } from 'react';

type Props = ImgHTMLAttributes<HTMLImageElement> & { src?: string; fallbackUrl?: string };

export default function MediaImage({ src, fallbackUrl, alt = '', onError, ...props }: Props) {
  const [failed, setFailed] = useState<string[]>([]);
  const source = [src, fallbackUrl].find(url => url && !failed.includes(url));
  if (!source) return null;

  // The signed S3 URL lets the browser fetch the pre-generated variant directly.
  // eslint-disable-next-line @next/next/no-img-element
  return <img decoding="async" {...props} src={source} alt={alt} onError={event => {
    setFailed(previous => [...previous, source]);
    const canFallback = source === src && fallbackUrl && fallbackUrl !== src && !failed.includes(fallbackUrl);
    if (!canFallback) onError?.(event);
  }} />;
}
