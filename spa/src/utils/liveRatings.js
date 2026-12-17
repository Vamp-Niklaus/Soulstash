/**
 * liveRatings.js
 *
 * IMDb ratings for TMDB items, resolved in the background. Content lists render straight
 * from TMDB; cards then ask for their rating here, requests are batched to the backend's
 * POST /api/ratings/imdb/enrich, and subscribed components re-render when ratings arrive.
 * Results are kept in localStorage so ratings show instantly on the next visit.
 */

import { useEffect, useSyncExternalStore } from 'react';
import { apiFetch } from '../api/client.js';
import { contentIdFromItem, getValidImdbRating, mediaTypeFromItem, normalizeMediaType } from './formatters.js';

const STORAGE_KEY = 'soulstash_live_ratings_v1';
const ENTRY_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_STORED_ENTRIES = 4000;
const BATCH_SIZE = 40;
const FLUSH_DELAY_MS = 80;
const REQUEST_TIMEOUT_MS = 30000;

const entries = new Map();
const listeners = new Set();
const pending = new Map();
const inflight = new Set();
let flushTimer = null;
let persistTimer = null;
let revision = 0;

(function restore() {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    const now = Date.now();
    for (const [key, entry] of Array.isArray(stored) ? stored : []) {
      if (entry && now - Number(entry.at || 0) < ENTRY_TTL_MS) entries.set(key, entry);
    }
  } catch {}
})();

function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const recent = [...entries.entries()].slice(-MAX_STORED_ENTRIES);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(recent));
    } catch {}
  }, 1500);
}

function notify() {
  revision += 1;
  listeners.forEach((listener) => listener());
}

export function useRatingsRevision() {
  return useSyncExternalStore(subscribe, () => revision);
}

export function applyLiveRating(item) {
  const key = ratingKeyFor(item);
  const live = key ? entries.get(key) : null;
  if (live?.imdb_rating == null) return item;
  return { ...item, imdb_rating: live.imdb_rating };
}

export function ratingKeyFor(item) {
  const id = Number(contentIdFromItem(item));
  if (!Number.isInteger(id) || id <= 0) return '';
  const type = normalizeMediaType(mediaTypeFromItem(item));
  if (type !== 'Movie' && type !== 'Series') return '';
  return `${type}:${id}`;
}

function storeEnriched(key, enriched) {
  entries.set(key, {
    imdb_rating: getValidImdbRating(enriched?.imdb_rating),
    imdb_id: enriched?.imdb_id || enriched?.imdbID || '',
    at: Date.now()
  });
}

async function flush() {
  flushTimer = null;
  const batch = [...pending.entries()].slice(0, BATCH_SIZE);
  if (!batch.length) return;
  batch.forEach(([key]) => {
    pending.delete(key);
    inflight.add(key);
  });
  if (pending.size) flushTimer = setTimeout(flush, FLUSH_DELAY_MS);

  try {
    const payload = await apiFetch('/api/ratings/imdb/enrich', {
      method: 'POST',
      body: JSON.stringify({ items: batch.map(([, item]) => item) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const results = Array.isArray(payload?.items) ? payload.items : [];
    results.forEach((enriched, index) => {
      const key = ratingKeyFor(enriched) || batch[index]?.[0];
      if (key) storeEnriched(key, enriched);
    });
    notify();
    persistSoon();
  } catch {
    // Ratings are optional; cards keep showing the TMDB score.
  } finally {
    batch.forEach(([key]) => inflight.delete(key));
  }
}

/** Queues rating lookups for items that do not already carry a valid IMDb rating. */
export function requestRatings(items) {
  let queued = false;
  for (const item of items || []) {
    if (!item || getValidImdbRating(item.imdb_rating) != null) continue;
    const key = ratingKeyFor(item);
    if (!key || entries.has(key) || pending.has(key) || inflight.has(key)) continue;
    const [mediaType, id] = key.split(':');
    pending.set(key, {
      id: Number(id),
      media_type: mediaType,
      imdb_id: item.imdb_id || '',
      vote_average: item.vote_average
    });
    queued = true;
  }
  if (queued && !flushTimer) flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
}

export function getLiveRating(key) {
  return key ? entries.get(key) : undefined;
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Returns the item with its IMDb rating filled in once known, and requests the rating
 * if it has not been looked up yet.
 */
export function useLiveRatedItem(item, { enabled = true } = {}) {
  const key = !enabled || getValidImdbRating(item?.imdb_rating) != null ? '' : ratingKeyFor(item);
  const rating = useSyncExternalStore(subscribe, () => (key ? entries.get(key)?.imdb_rating ?? null : null));

  useEffect(() => {
    if (key) requestRatings([item]);
  }, [key]);

  if (rating == null) return item;
  return { ...item, imdb_rating: rating };
}
