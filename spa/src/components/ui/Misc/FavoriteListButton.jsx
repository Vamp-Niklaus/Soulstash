import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getToken } from '../../../api/client.js';
import { collectionDetailPath, favoriteListKey, isLetterboxdSource } from '../../../utils/collectionSource.js';
import { enqueueLetterboxdSync } from '../../../api/letterboxd/bgSync.js';
import { toast } from '../../../utils/toast.js';

function collectPreviewPosters(entry) {
  const candidates = [];
  if (Array.isArray(entry?.posters)) candidates.push(...entry.posters);
  if (Array.isArray(entry?.previewImages)) candidates.push(...entry.previewImages);
  if (Array.isArray(entry?.movies)) {
    for (const m of entry.movies) {
      candidates.push(m?.letterboxdPoster || m?.poster_path || m?.tmdbPoster || m?.posterUrl || '');
    }
  }
  if (entry?.poster) candidates.push(entry.poster);
  if (entry?.poster_path) candidates.push(entry.poster_path);
  if (entry?.banner) candidates.push(entry.banner);
  const seen = new Set();
  const out = [];
  for (const url of candidates) {
    const clean = String(url || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 5) break;
  }
  return out;
}

export function FavoriteListButton({ entry, className = '' }) {
  const key = favoriteListKey(entry);
  const queryClient = useQueryClient();
  const enabled = Boolean(getToken() && key);
  const { data } = useQuery({
    queryKey: ['favorite-lists'],
    queryFn: () => apiFetch('/api/user/favorite-lists'),
    enabled
  });
  const lists = Array.isArray(data?.lists) ? data.lists : [];
  const saved = lists.some((item) => item?.key === key);
  const posters = collectPreviewPosters(entry);
  const mutation = useMutation({
    mutationFn: () => apiFetch(saved ? '/api/user/favorite-lists/remove' : '/api/user/favorite-lists/add', {
      method: 'POST',
      body: JSON.stringify(saved ? { key } : {
        key,
        name: entry.displayName || entry.name || 'List',
        source: entry.source || '',
        username: entry.username || '',
        owner: entry.owner || '',
        listSlug: entry.listSlug || '',
        tmdbId: entry.tmdbId || '',
        expectedCount: Number(entry.expectedCount || 0) || undefined,
        path: collectionDetailPath(entry),
        poster: posters[0] || '',
        posters
      })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['favorite-lists'] });
      queryClient.invalidateQueries({ queryKey: ['profile'] });
      if (!saved && isLetterboxdSource(entry) && entry.owner && entry.listSlug) {
        enqueueLetterboxdSync({
          owner: entry.owner,
          listSlug: entry.listSlug,
          name: entry.displayName || entry.name || '',
          expectedCount: Number(entry.expectedCount || 0),
          posters,
          seedFilms: Array.isArray(entry.seedFilms) ? entry.seedFilms : null
        }).catch(() => {});
      }
      toast(saved ? 'Removed from favorite lists' : 'Saved to favorite lists');
    },
    onError: (err) => toast(err?.message || 'Could not update favorite lists', 'error')
  });

  if (!enabled) return null;

  return (
    <button
      type="button"
      aria-label={saved ? 'Remove favorite list' : 'Favorite list'}
      title={saved ? 'Remove favorite list' : 'Favorite list'}
      disabled={mutation.isPending}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        mutation.mutate();
      }}
      className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-[#cfcfcf] hover:text-[#f7c948] ${className}`}
    >
      <i className={`${saved ? 'fas text-[#f7c948]' : 'far'} fa-star text-[13px]`} />
    </button>
  );
}
