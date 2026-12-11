'use client';

import { useState, type ImgHTMLAttributes } from 'react';

type Props = ImgHTMLAttributes<HTMLImageElement> & { src?: string };

export default function MediaImage({ src, alt = '', onError, ...props }: Props) {
  const [failedSource, setFailedSource] = useState<string>();
  if (!src || failedSource === src) return null;

  // The signed S3 URL lets the browser fetch the pre-generated variant directly.
  // eslint-disable-next-line @next/next/no-img-element
  return <img decoding="async" {...props} src={src} alt={alt} onError={event => {
    setFailedSource(src);
    onError?.(event);
  }} />;
}
