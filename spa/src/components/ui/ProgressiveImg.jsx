import React, { useEffect, useRef, useState } from 'react';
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
  const imgRef = useRef(null);
  const retriesRef = useRef(0);

  useEffect(() => {
    retriesRef.current = 0;
  }, [hqSrc]);

  useEffect(() => {
    const node = imgRef.current;
    if (!node || !hqSrc) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      node.loading = 'eager';
      if ('fetchPriority' in node) node.fetchPriority = 'high';
      window.setTimeout(() => {
        if (!node.isConnected || (node.complete && node.naturalWidth > 0)) return;
        if (retriesRef.current >= 2) return;
        retriesRef.current += 1;
        const retrySrc = retriesRef.current === 1
          ? hqSrc
          : hqSrc.replace(/\/t\/p\/w\d+\//, '/t/p/original/');
        setSrc(retrySrc);
        setHqLoaded(true);
      }, 900);
    }, { rootMargin: '240px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hqSrc]);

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
      ref={imgRef}
      src={src || fallback}
      alt={alt}
      loading={loading}
      decoding={decoding}
      className={`${className} transition-[filter] duration-300 ${hqLoaded ? '' : 'blur-[1.5px]'}`}
      onError={(e) => {
        if (retriesRef.current < 2 && hqSrc) {
          retriesRef.current += 1;
          const next = retriesRef.current === 1
            ? hqSrc
            : hqSrc.replace(/\/t\/p\/w\d+\//, '/t/p/original/');
          if (!e.currentTarget.src.includes(next)) {
            setSrc(next);
            return;
          }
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
