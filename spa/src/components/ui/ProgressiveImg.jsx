import React, { useEffect, useState } from 'react';
import { imageUrl } from '../../utils/formatters.js';

/**
 * ProgressiveImg
 *
 * Loads a fast low-resolution TMDB thumbnail first (e.g. w185 / w300) for instant visual
 * feedback, while fetching the target high-quality image in parallel and swapping to it
 * as soon as it finishes loading (never getting stuck on low quality).
 */
export function ProgressiveImg({
  path,
  size = 'w500',
  lowSize = 'w185',
  alt = '',
  className = '',
  fallback = '',
  loading = 'lazy',
  decoding = 'async',
  onError,
  ...rest
}) {
  const hqSrc = path ? imageUrl(path, size) : fallback;
  const lqSrc = path ? imageUrl(path, lowSize) : fallback;
  const shouldProgressive = Boolean(hqSrc && lqSrc && hqSrc !== lqSrc);

  const [src, setSrc] = useState(shouldProgressive ? lqSrc : hqSrc);
  const [hqLoaded, setHqLoaded] = useState(!shouldProgressive);

  useEffect(() => {
    if (!hqSrc) {
      setSrc(fallback);
      setHqLoaded(true);
      return undefined;
    }
    if (!shouldProgressive) {
      setSrc(hqSrc);
      setHqLoaded(true);
      return undefined;
    }

    let cancelled = false;
    setSrc(lqSrc);
    setHqLoaded(false);

    const loader = new Image();
    loader.decoding = 'async';
    loader.onload = () => {
      if (!cancelled) {
        setSrc(hqSrc);
        setHqLoaded(true);
      }
    };
    loader.onerror = () => {
      if (!cancelled) {
        // Keep low-res if it loaded, or fall back if both fail
        setHqLoaded(true);
      }
    };
    loader.src = hqSrc;

    return () => {
      cancelled = true;
    };
  }, [hqSrc, lqSrc, shouldProgressive, fallback]);

  return (
    <img
      src={src || fallback}
      alt={alt}
      loading={loading}
      decoding={decoding}
      className={`${className} transition-[filter] duration-300 ${hqLoaded ? '' : 'blur-[1.5px]'}`}
      onError={(e) => {
        if (src !== hqSrc && hqSrc) {
          setSrc(hqSrc);
          return;
        }
        if (fallback && e.currentTarget.src !== fallback) {
          e.currentTarget.src = fallback;
          return;
        }
        onError?.(e);
      }}
      {...rest}
    />
  );
}
