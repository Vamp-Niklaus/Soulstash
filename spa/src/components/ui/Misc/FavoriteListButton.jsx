import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getToken } from '../../../api/client.js';
import { collectionDetailPath, favoriteListKey } from '../../../utils/collectionSource.js';
import { toast } from '../../../utils/toast.js';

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
        path: collectionDetailPath(entry),
        poster: entry.movies?.[0]?.poster_path || entry.poster_path || entry.banner || ''
      })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['favorite-lists'] });
      queryClient.invalidateQueries({ queryKey: ['profile'] });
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
