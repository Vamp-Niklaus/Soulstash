import React, { useEffect, useState } from 'react';
import { imageUrl } from '../../utils/formatters.js';

// Subtle woven paper grain encoded inline so it loads instantaneously with zero network requests.
const PAPER_TEXTURE =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='120' height='120' filter='url(%23n)' opacity='0.14'/%3E%3C/svg%3E\")";

/**
 * Vintage old-book brown cover placeholder with subtle texture and centered title.
 * Shown while posters load or when both Letterboxd and TMDB posters fail.
 */
export function BookDummyPoster({ title = '', className = '', compact = false }) {
  const cleanTitle = String(title || '').trim() || 'Untitled';
  return (
    <div
      aria-label={cleanTitle}
      className={`relative flex h-full w-full items-center justify-center overflow-hidden select-none ${className}`}
      style={{
        backgroundImage: `${PAPER_TEXTURE}, linear-gradient(155deg, #4b3120 0%, #342014 48%, #21130b 100%)`,
        backgroundSize: '120px 120px, 100% 100%'
      }}
    >
      {/* Left spine shadow crease */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-[12%]"
        style={{
          background: 'linear-gradient(90deg, rgba(0,0,0,0.48) 0%, rgba(255,224,185,0.08) 65%, rgba(0,0,0,0) 100%)'
        }}
      />
      {/* Delicate vintage border frame */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute rounded-[3px] border border-[#d6b793]/25 ${compact ? 'inset-1' : 'inset-2'}`}
      />
      <span
        className={`relative z-10 text-center font-serif font-semibold leading-tight text-[#f1e1cc] drop-shadow-[0_1px_2px_rgba(0,0,0,0.7)] ${
          compact ? 'line-clamp-3 px-1.5 text-[7px] sm:text-[9px]' : 'line-clamp-4 px-2.5 text-[11px] sm:text-[13px]'
        }`}
      >
        {cleanTitle}
      </span>
    </div>
  );
}

/**
 * 3-tier resilient poster tile:
 *   1. Letterboxd poster (default)
 *   2. TMDB poster (fallback)
 *   3. BookDummyPoster (old brown book with title) — keeps retrying fetch in the background!
 */
export function SmartPosterTile({
  letterboxdUrl = '',
  tmdbUrl = '',
  title = '',
  size = 'w342',
  className = '',
  imgClassName = 'h-full w-full object-cover',
  compact = false
}) {
  const candidates = [];
  const lb = letterboxdUrl ? String(letterboxdUrl).trim() : '';
  const tmdb = tmdbUrl ? imageUrl(tmdbUrl, size) : '';
  if (lb) candidates.push(lb);
  if (tmdb && tmdb !== lb) candidates.push(tmdb);

  const key = `${lb}|${tmdb}`;
  const [resolvedSrc, setResolvedSrc] = useState('');

  useEffect(() => {
    if (!candidates.length) {
      setResolvedSrc('');
      return undefined;
    }
    let cancelled = false;
    let retryTimer = 0;

    const tryLoadList = (attempt = 0) => {
      const probeIndex = (idx) => {
        if (cancelled) return;
        if (idx >= candidates.length) {
          setResolvedSrc('');
          // Silently keep retrying image fetch up to 3 times with backoff
          if (attempt < 3) {
            retryTimer = window.setTimeout(() => tryLoadList(attempt + 1), 2500 * (attempt + 1));
          }
          return;
        }
        const url = candidates[idx];
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (cancelled) return;
          if (img.naturalWidth >= 40) {
            setResolvedSrc(url);
          } else {
            probeIndex(idx + 1);
          }
        };
        img.onerror = () => probeIndex(idx + 1);
        img.src = url;
      };
      probeIndex(0);
    };

    setResolvedSrc('');
    tryLoadList(0);
    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
    };
  }, [key]);

  if (!resolvedSrc) {
    return <BookDummyPoster title={title} className={className} compact={compact} />;
  }

  return (
    <img
      src={resolvedSrc}
      alt={title || ''}
      className={`${imgClassName} ${className}`}
      loading="lazy"
      decoding="async"
      onError={() => setResolvedSrc('')}
    />
  );
}
