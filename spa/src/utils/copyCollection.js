/**
 * copyCollection.js
 *
 * Clones any read-only starred/imported list (synced or live Letterboxd list,
 * public Soulstash collection, or TMDB franchise) into a new editable private
 * collection owned by the current user.
 */
import { apiFetch } from '../api/client.js';
import { getScrapedFilms } from '../api/letterboxd/service.js';
import { getLetterboxdSyncRecord } from '../api/letterboxd/bgSync.js';
import { cleanLetterboxdListTitle } from '../api/letterboxd/parsers.js';
import { createCollection, addCollectionItem } from '../hooks/collections/collectionApi.js';
import { applyCollectionMutation } from './collectionsCache.js';
import { buildCollectionItemPayload } from './collectionsApi.js';
import { tmdbTryGet } from '../api/tmdb.js';

function uniqueCopyName(baseName, existingCollections = []) {
  const clean = String(baseName || 'Imported List').trim() || 'Imported List';
  const taken = new Set((existingCollections || []).map((c) => String(c?.name || '').trim().toLowerCase()));
  const first = `${clean} (Copy)`;
  if (!taken.has(first.toLowerCase())) return first;
  for (let i = 2; i <= 50; i += 1) {
    const candidate = `${clean} (Copy ${i})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${clean} (${Date.now()})`;
}

function normalizeToItemPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.tmdbId || raw.movieId || raw.seriesId || raw.id || 0);
  if (!Number.isFinite(id) || id <= 0) return null;
  const isSeries = /series|tv/i.test(String(raw.media_type || raw.mediaType || '')) || Boolean(raw.seriesId && !raw.movieId);
  return buildCollectionItemPayload({
    ...raw,
    id,
    tmdbId: id,
    movieId: isSeries ? undefined : id,
    seriesId: isSeries ? id : undefined,
    media_type: isSeries ? 'Series' : 'Movie',
    title: raw.title || raw.name || 'Untitled',
    poster_path: raw.tmdbPoster || (!/letterboxd\.com|ltrbxd\.com/i.test(String(raw.poster_path || '')) ? raw.poster_path : '') || raw.poster_path || '',
    release_date: raw.release_date || raw.first_air_date || (raw.releaseYear ? `${raw.releaseYear}-01-01` : '')
  });
}

async function resolveStarredListItems(entry) {
  // 1) Already-provided movies array (e.g. from LetterboxdListPage syncedCollection)
  if (Array.isArray(entry?.movies) && entry.movies.length) {
    return entry.movies;
  }
  // 2) Letterboxd synced record or live scraped list
  if (entry?.source === 'letterboxd' && entry?.owner && entry?.listSlug) {
    const rec = await getLetterboxdSyncRecord(entry.owner, entry.listSlug).catch(() => null);
    if (Array.isArray(rec?.movies) && rec.movies.length) {
      return rec.movies;
    }
    const collected = [];
    for (let page = 1; page <= 5; page += 1) {
      const res = await getScrapedFilms(entry.owner, entry.listSlug, { page, limit: 200, resolvedOnly: true }).catch(() => null);
      const list = Array.isArray(res?.films) ? res.films : [];
      if (!list.length) break;
      collected.push(...list);
      if (!res?.hasMore) break;
    }
    return collected;
  }
  // 3) TMDB franchise collection
  if (entry?.source === 'tmdb' || entry?.username === 'tmdb') {
    const tid = Number(entry?.tmdbId || 0);
    if (!tid) return [];
    const data = await tmdbTryGet(`/3/collection/${tid}`, { language: 'en-US' });
    return Array.isArray(data?.parts)
      ? data.parts.map((p) => ({ ...p, media_type: 'Movie' }))
      : [];
  }
  // 4) Public Soulstash user collection
  if (entry?.username && entry?.name) {
    const res = await apiFetch(`/api/collection/${encodeURIComponent(entry.username)}/${encodeURIComponent(entry.name)}`).catch(() => null);
    const col = Array.isArray(res) ? res[0] : (res?.collection || res);
    return Array.isArray(col?.movies) ? col.movies : [];
  }
  return [];
}

export async function copyStarredListToCollection({
  entry,
  existingCollections = [],
  queryClient = null,
  onProgress = null
}) {
  const rawName = entry?.source === 'letterboxd'
    ? cleanLetterboxdListTitle(entry?.displayName || entry?.name || 'Letterboxd List')
    : (entry?.displayName || entry?.name || 'Imported List');
  const copyName = uniqueCopyName(rawName, existingCollections);
  const rawItems = await resolveStarredListItems(entry);
  const payloads = rawItems.map(normalizeToItemPayload).filter(Boolean);
  if (!payloads.length) {
    throw new Error('No matched titles available to copy yet. Open the list first or wait for sync.');
  }

  const createdRes = await createCollection({
    collectionName: copyName,
    isPublic: false,
    description: `Copied from ${rawName}${entry?.source === 'letterboxd' ? ' (Letterboxd)' : ''}`
  });
  applyCollectionMutation(createdRes);
  const createdList = Array.isArray(createdRes?.collections) ? createdRes.collections : [];
  const createdCol = createdRes?.collection
    || createdList.find((c) => String(c?.name || '').toLowerCase() === copyName.toLowerCase());
  const collectionId = createdCol?._id || copyName;

  // Add in small parallel batches to stay fast without overwhelming the API
  const BATCH = 6;
  let added = 0;
  let lastRes = createdRes;
  for (let i = 0; i < payloads.length; i += BATCH) {
    const slice = payloads.slice(i, i + BATCH);
    const results = await Promise.allSettled(slice.map((p) => addCollectionItem(collectionId, p)));
    for (const r of results) {
      if (r.status === 'fulfilled') {
        added += 1;
        if (r.value) lastRes = r.value;
      }
    }
    onProgress?.(added, payloads.length);
  }
  if (lastRes) applyCollectionMutation(lastRes);
  if (queryClient) {
    queryClient.invalidateQueries({ queryKey: ['collections'] });
    queryClient.invalidateQueries({ queryKey: ['homePageData'] });
    queryClient.invalidateQueries({ queryKey: ['profile'] });
    queryClient.invalidateQueries({ queryKey: ['collection'] });
  }
  return { name: copyName, added, total: payloads.length };
}
