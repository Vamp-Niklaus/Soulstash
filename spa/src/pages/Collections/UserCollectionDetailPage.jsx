import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useLocation, useParams, useOutletContext } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import { normalizeCollection, applyCollectionMutation } from '../../utils/collectionsCache.js';
import {
  buildCollectionItemPayload,
  itemNeedsRatingEnrichment,
  enrichCollectionRatingsInBackground,
  enrichPublicItemsRatingsInBackground
} from '../../utils/collectionsApi.js';
import {
  filteredCollectionMovies,
  contentIdFromItem,
  mediaTypeFromItem,
  mergeImdbRatings
} from '../../utils/formatters.js';
import { useLiveCollections, useAuthSession, useSessionState } from '../../hooks/index.js';
import { toast } from '../../utils/toast.js';
import { CollectionDetailPane } from '../../components/ui/Misc/CollectionDetailPane.jsx';
import { GridSkeleton } from '../../components/ui/Skeletons/index.js';
import { CollectionSearchDrawer } from '../../components/ui/Misc/CollectionSearchDrawer.jsx';
import { ConfirmModal } from '../../components/ui/Modals/ConfirmModal.jsx';
import { isTmdbSource, isLetterboxdSource } from '../../utils/collectionSource.js';
import { getScrapedFilms } from '../../api/letterboxd/service.js';
import { LETTERBOXD_LIVE } from '../../api/letterboxd/env.js';

export function UserCollectionDetailPage() {
  const { username = '', collectionName = '' } = useParams();
  const outletContext = useOutletContext();
  const inLayout = outletContext?.inLayout || false;
  const navigate = useNavigate();
  const location = useLocation();
  const auth = useAuthSession();
  const decodedCollectionName = decodeURIComponent(collectionName);
  const { collections, loading } = useLiveCollections();
  
  // TMDB franchises are opened as /user/tmdb/collection/<name>?id=<tmdbCollectionId>.
  // Letterboxd lists are opened as /user/letterboxd/collection/<name>.
  const isTmdb = isTmdbSource(username);
  const isLetterboxd = isLetterboxdSource(username);
  const tmdbId = new URLSearchParams(location.search).get('id');

  useEffect(() => {
    if (!isLetterboxd) return undefined;
    if (!LETTERBOXD_LIVE) {
      navigate('/posted-collections', { replace: true });
      return undefined;
    }
    let cancelled = false;
    getScrapedFilms(decodedCollectionName, decodedCollectionName, { page: 1, limit: 1 })
      .then((payload) => {
        if (cancelled) return;
        const list = payload?.list;
        if (!list?.owner || !list?.listSlug) {
          toast('List not found');
          navigate('/posted-letterbox', { replace: true });
          return;
        }
        navigate(`/letterboxd/${encodeURIComponent(list.owner)}/${encodeURIComponent(list.listSlug)}`, {
          replace: true,
          state: { card: list }
        });
      })
      .catch(() => {
        if (!cancelled) {
          toast('List not found');
          navigate('/posted-letterbox', { replace: true });
        }
      });
    return () => { cancelled = true; };
  }, [isLetterboxd, decodedCollectionName, navigate]);

  const isOwner = !isTmdb && !isLetterboxd && Boolean(auth.isLoggedIn && auth.username && username && auth.username.toLowerCase() === username.toLowerCase());
  
  const queryClient = useQueryClient();

  const { data: publicCollectionData, isLoading: publicLoadingQuery, error: publicQueryError } = useQuery({
    queryKey: ['collection', username, decodedCollectionName],
    queryFn: async () => {
      if (isLetterboxd) {
        try {
          const res = await apiFetch(`/api/collection/${encodeURIComponent(username)}/${encodeURIComponent(decodedCollectionName)}`);
          if (res && (!Array.isArray(res) || res.length > 0)) {
            const first = Array.isArray(res) ? res[0] : res;
            const movies = first?.movies || first?.collection?.movies;
            if (Array.isArray(movies) && movies.length > 0) return res;
          }
        } catch (_) {}
        return apiFetch(`/api/letterboxd-collection/${encodeURIComponent(decodedCollectionName)}`);
      }
      return apiFetch(`/api/collection/${encodeURIComponent(username)}/${encodeURIComponent(decodedCollectionName)}`);
    },
    enabled: !isOwner && !isTmdb && !isLetterboxd,
    initialData: () => {
      if (isLetterboxd) {
        // 1. From router state (only if movies array is populated!)
        const stateCol = location.state?.collection || location.state?.entry;
        if (stateCol) {
          const colData = stateCol.collection || stateCol;
          const movies = colData.movies || [];
          if (movies.length > 0) {
            return [{
              _id: stateCol._id || stateCol.slug || decodedCollectionName,
              name: colData.name || stateCol.name || decodedCollectionName,
              description: colData.description || stateCol.overview || stateCol.description || '',
              banner: colData.banner || (stateCol.backdrop_path ? (stateCol.backdrop_path.startsWith('http') ? stateCol.backdrop_path : `https://image.tmdb.org/t/p/w1280${stateCol.backdrop_path}`) : ''),
              movieCount: movies.length,
              movies: movies,
              source: 'letterboxd'
            }];
          }
        }
        // 2. From React Query cache or session storage (only if movies array is populated!)
        let allLb = queryClient.getQueryData(['letterboxdCollections', 1]) || queryClient.getQueryData(['letterboxdCollections']);
        if (!Array.isArray(allLb) || allLb.length === 0) {
          try {
            const raw = sessionStorage.getItem('posted_collections:accumulatedLetterboxd');
            if (raw) allLb = JSON.parse(raw);
          } catch (_) {}
        }
        if (Array.isArray(allLb)) {
          const match = allLb.find((f) => {
            const cName = f.collection?.name || f.name || f.slug || '';
            return cName.toLowerCase() === decodedCollectionName.toLowerCase() ||
                   cName.toLowerCase().replace(/[^a-z0-9]+/g, '-') === decodedCollectionName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
          });
          if (match) {
            const colData = match.collection || match;
            const movies = colData.movies || [];
            if (movies.length > 0) {
              return [{
                _id: match._id || match.slug || decodedCollectionName,
                name: colData.name || match.name || decodedCollectionName,
                description: colData.description || match.description || '',
                banner: colData.banner || '',
                movieCount: movies.length,
                movies: movies,
                source: 'letterboxd'
              }];
            }
          }
        }
      }
      return undefined;
    }
  });

  const { data: tmdbData, error: tmdbQueryError } = useQuery({
    queryKey: ['tmdb-collection', tmdbId],
    queryFn: () => apiFetch(`/api/tmdb-collection/${encodeURIComponent(tmdbId)}`),
    enabled: isTmdb && !!tmdbId,
    retry: false,
    initialData: () => {
      // 1. From router state if navigated from Lists or search (only if movies array is populated!)
      const stateCol = location.state?.collection || location.state?.entry;
      if (stateCol && (String(stateCol.tmdbId) === String(tmdbId) || String(stateCol.id) === String(tmdbId))) {
        const colData = stateCol.collection || stateCol;
        const movies = colData.movies || [];
        if (Array.isArray(movies) && movies.length > 0) {
          return {
            id: Number(tmdbId),
            name: colData.name || stateCol.name || decodedCollectionName,
            overview: colData.description || stateCol.overview || stateCol.description || '',
            backdrop_path: colData.banner ? colData.banner.replace('https://image.tmdb.org/t/p/w1280', '') : (stateCol.backdrop_path || ''),
            poster_path: stateCol.poster_path || '',
            parts: movies.map((m) => ({
              id: m.id || m.movieId,
              title: m.title,
              poster_path: m.poster_path,
              backdrop_path: m.backdrop_path,
              release_date: m.release_date,
              vote_average: m.vote_average
            }))
          };
        }
      }
      // 2. From React Query cache or sessionStorage (only if movies array is populated!)
      let featured = queryClient.getQueryData(['tmdbCatalogCollections', 1]) || queryClient.getQueryData(['tmdbFeaturedCollections', 1]) || queryClient.getQueryData(['tmdbFeaturedCollections']);
      if (!Array.isArray(featured) || featured.length === 0) {
        try {
          const raw = sessionStorage.getItem('posted_collections:accumulatedTmdb');
          if (raw) featured = JSON.parse(raw);
        } catch (_) {}
      }
      if (Array.isArray(featured)) {
        const match = featured.find((f) => String(f.tmdbId) === String(tmdbId) || String(f.id) === String(tmdbId));
        if (match) {
          const colData = match.collection || match;
          const movies = colData.movies || [];
          if (Array.isArray(movies) && movies.length > 0) {
            return {
              id: Number(tmdbId),
              name: colData.name || match.name,
              overview: colData.description || match.description || '',
              backdrop_path: colData.banner ? colData.banner.replace('https://image.tmdb.org/t/p/w1280', '') : (colData.backdrop_path || match.backdrop_path || ''),
              poster_path: colData.poster_path || match.poster_path || '',
              parts: movies.map((m) => ({
                id: m.id || m.movieId,
                title: m.title,
                poster_path: m.poster_path,
                backdrop_path: m.backdrop_path,
                release_date: m.release_date,
                vote_average: m.vote_average
              }))
            };
          }
        }
      }
      return undefined;
    }
  });

  const tmdbCollection = useMemo(() => {
    if (!tmdbData) return null;
    const parts = (Array.isArray(tmdbData.parts) ? tmdbData.parts : [])
      .slice()
      .sort((a, b) => String(a?.release_date || '9999').localeCompare(String(b?.release_date || '9999')));
    return {
      name: tmdbData.name || decodedCollectionName,
      description: tmdbData.overview || '',
      banner: tmdbData.backdrop_path ? `https://image.tmdb.org/t/p/w1280${tmdbData.backdrop_path}` : '',
      source: 'tmdb',
      username: 'tmdb',
      movies: parts.map((p) => ({
        id: p.id,
        movieId: p.id,
        title: p.title,
        media_type: 'Movie',
        poster_path: p.poster_path,
        backdrop_path: p.backdrop_path,
        release_date: p.release_date,
        vote_average: p.vote_average,
      })),
    };
  }, [tmdbData, decodedCollectionName]);

  const publicCollection = useMemo(() => {
    if (!publicCollectionData) return null;
    return Array.isArray(publicCollectionData)
      ? publicCollectionData[0]
      : publicCollectionData?.collection || publicCollectionData?.data || publicCollectionData;
  }, [publicCollectionData]);

  const publicLoading = isOwner || isTmdb ? false : publicLoadingQuery;
  const publicError = isTmdb
    ? (!tmdbId ? 'Collection not found.' : tmdbQueryError ? (tmdbQueryError.message || 'Collection not found.') : '')
    : (publicQueryError ? (publicQueryError.message || 'Collection not found.') : '');

  const watchedCollection = useMemo(() => collections.find((item) => item.name === 'Watched'), [collections]);
  const watchedIds = useMemo(
    () =>
      isOwner
        ? new Set((watchedCollection?.movies || []).map((movie) => Number(movie.movieId || movie.seriesId || movie.id || movie._id || 0)))
        : new Set(),
    [isOwner, watchedCollection]
  );
  
  const [publicEnrichedRatings, setPublicEnrichedRatings] = useState([]);
  const enrichedSignaturesRef = useRef(new Set());

  const collection = useMemo(() => {
    const raw =
      (isTmdb
        ? tmdbCollection
        : isOwner
          ? collections.find((item) => item.name === decodedCollectionName || item._id === decodedCollectionName)
          : publicCollection) || null;
    if (!raw) return null;
    if (publicEnrichedRatings.length && Array.isArray(raw.movies)) {
      return normalizeCollection({
        ...raw,
        movies: mergeImdbRatings(raw.movies, publicEnrichedRatings)
      });
    }
    return normalizeCollection(raw);
  }, [collections, decodedCollectionName, isOwner, isTmdb, publicCollection, publicEnrichedRatings, tmdbCollection]);

  useEffect(() => {
    if (!collection?.name || !Array.isArray(collection.movies) || collection.movies.length === 0) {
      return undefined;
    }
    const needsEnrich = collection.movies.filter(itemNeedsRatingEnrichment);
    if (!needsEnrich.length) return undefined;

    const colKey = collection._id || collection.name;
    const itemSig = needsEnrich
      .map((item) => `${mediaTypeFromItem(item) || 'Movie'}:${contentIdFromItem(item)}`)
      .sort()
      .join(',');
    const signature = `${isOwner && !isTmdb && !isLetterboxd ? 'owner' : 'public'}:${colKey}:${itemSig}`;
    if (enrichedSignaturesRef.current.has(signature)) return undefined;
    enrichedSignaturesRef.current.add(signature);

    let cancelled = false;
    const mergeImmediateRatings = (enrichedItems) => {
      if (cancelled || !Array.isArray(enrichedItems) || !enrichedItems.length) return;
      setPublicEnrichedRatings((prev) => {
        const byKey = new Map(prev.map((entry) => [`${entry.mediaType}:${entry.tmdbID}`, entry]));
        for (const entry of enrichedItems) {
          if (entry?.tmdbID && entry?.mediaType) {
            byKey.set(`${entry.mediaType}:${entry.tmdbID}`, entry);
          }
        }
        return Array.from(byKey.values());
      });
    };

    if (isOwner && !isTmdb && !isLetterboxd) {
      enrichPublicItemsRatingsInBackground(needsEnrich)
        .then(mergeImmediateRatings)
        .catch(() => {});
      enrichCollectionRatingsInBackground(collection)
        .then((res) => {
          if (cancelled || !res) return;
          queryClient.invalidateQueries({ queryKey: ['collections'] });
        })
        .catch(() => {});
    } else {
      enrichPublicItemsRatingsInBackground(needsEnrich)
        .then(mergeImmediateRatings)
        .catch(() => {});
    }

    return () => {
      cancelled = true;
    };
  }, [collection, isOwner, isTmdb, isLetterboxd, queryClient]);
  
  const [filters, setFilters] = useSessionState(`collection-page:${location.pathname}:filters`, { contentType: 'all', anime: 'yes', sortBy: 'recent', hideWatched: false });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState(null);
  const [pendingItems, setPendingItems] = useState(new Set());

  useEffect(() => {
    document.title = `${decodedCollectionName} | Soulstash`;
  }, [decodedCollectionName]);

  // Derive background artwork for single collection page
  const singleCollectionBg = useMemo(() => {
    if (!collection) return null;
    if (collection.banner && typeof collection.banner === 'string' && collection.banner.trim() && !collection.banner.includes('b23d0bfcaa8b')) {
      return collection.banner;
    }
    const movieItems = collection.movies;
    if (!movieItems || movieItems.length === 0) return null;
    const firstWithBackdrop = movieItems.find(m => m.backdrop_path);
    const firstWithPoster = movieItems.find(m => m.poster_path);
    const item = firstWithBackdrop || firstWithPoster || movieItems[0];
    return item?.backdrop_path || item?.poster_path || null;
  }, [collection]);

  useEffect(() => {
    // Mirrors exactly what DetailHero does for movie/series pages.
    // Skip when rendered inside CollectionsLayout (which manages the artwork theme itself).
    const hasCollection = !inLayout && !!collection?.name;
    document.body.style.removeProperty('--collection-artwork-image');
    document.body.style.removeProperty('--collection-tint');
    if (!hasCollection) {
      document.body.classList.remove('collection-artwork-theme');
      return () => {
        if (!inLayout) {
          document.body.style.removeProperty('--collection-artwork-image');
          document.body.style.removeProperty('--collection-tint');
          document.body.classList.remove('collection-artwork-theme');
        }
      };
    }

    let cancelled = false;

    if (singleCollectionBg) {
      let fullUrl = singleCollectionBg.startsWith('http')
        ? singleCollectionBg
        : `https://image.tmdb.org/t/p/original${singleCollectionBg.startsWith('/') ? '' : '/'}${singleCollectionBg}`;
      if (fullUrl.includes('image.tmdb.org/t/p/')) {
        fullUrl = fullUrl.replace(/\/t\/p\/(w780|w1280|w500)/, '/t/p/original');
      }
      document.body.style.setProperty('--collection-artwork-image', `url("${fullUrl}")`);

      let sampleUrl = '';
      if (singleCollectionBg.includes('image.tmdb.org/t/p/')) {
        sampleUrl = singleCollectionBg.replace(/\/t\/p\/[^\/]+/, '/t/p/w92') + '?tint=1';
      } else if (!singleCollectionBg.startsWith('http')) {
        sampleUrl = `https://image.tmdb.org/t/p/w92${singleCollectionBg.startsWith('/') ? '' : '/'}${singleCollectionBg}?tint=1`;
      }

      if (sampleUrl) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onerror = () => { /* keep dark fallback */ };
        img.onload = () => {
          if (cancelled) return;
          try {
            const c = document.createElement('canvas');
            c.width = 24; c.height = 36;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0, 24, 36);
            const d = ctx.getImageData(0, 0, 24, 36).data;
            let r = 0, g = 0, b = 0, w = 0;
            for (let i = 0; i < d.length; i += 4) {
              const max = Math.max(d[i], d[i + 1], d[i + 2]);
              const min = Math.min(d[i], d[i + 1], d[i + 2]);
              const weight = 1 + (max - min) / 32;
              r += d[i] * weight; g += d[i + 1] * weight; b += d[i + 2] * weight; w += weight;
            }
            r /= w; g /= w; b /= w;
            const peak = Math.max(r, g, b, 1);
            const k = Math.min(110 / peak, 1.6);
            const tint = [r, g, b].map(v => Math.round(Math.min(v * k, 130)));
            document.body.style.setProperty('--collection-tint', `${tint[0]} ${tint[1]} ${tint[2]}`);
          } catch { /* keep dark fallback */ }
        };
        img.src = sampleUrl;
      }
    } else {
      document.body.style.removeProperty('--collection-artwork-image');
      document.body.style.removeProperty('--collection-tint');
    }

    document.body.classList.add('collection-artwork-theme');

    return () => {
      cancelled = true;
      if (!inLayout) {
        document.body.style.removeProperty('--collection-artwork-image');
        document.body.style.removeProperty('--collection-tint');
        document.body.classList.remove('collection-artwork-theme');
      }
    };
  }, [inLayout, singleCollectionBg, collection?.name]);

  const movies = useMemo(() => filteredCollectionMovies(collection, filters, watchedIds), [collection, filters, watchedIds]);

  async function handleAddToCollection(item, mediaType) {
    const colId = collection?._id || collection?.name || decodedCollectionName;
    if (!colId) return;

    const payload = buildCollectionItemPayload(item, mediaType);

    const contentId = Number(payload.movieId || payload.seriesId);
    
    setPendingItems((prev) => new Set(prev).add(contentId));
    
    try {
      const response = await apiFetch(`/api/user/collections/${encodeURIComponent(colId)}/add`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      applyCollectionMutation(response);
      toast(response?.message || 'Added to collection');
    } catch (error) {
      if (error?.status === 409) {
        toast('Already in this collection', 'info');
      } else {
        const msg = error?.message === 'Failed to fetch' ? 'Network error' : (error?.message || 'Failed to add');
        toast(`Failed to add: ${msg}`, 'error');
      }
    } finally {
      setPendingItems((prev) => {
        const next = new Set(prev);
        next.delete(contentId);
        return next;
      });
    }
  }

  function handleRemoveFromCollection(itemId, title) {
    setRemoveTarget({ itemId, title });
  }

  async function confirmRemoveFromCollection() {
    if (!removeTarget) return;
    const collectionId = collection?._id || collection?.name || decodedCollectionName;
    if (!collectionId) return;
    
    const pendingRemoval = removeTarget;
    setRemoveTarget(null);

    const itemId = Number(pendingRemoval.itemId);
    const target = (collection?.movies || []).find(
      (item) => Number(item.movieId || item.seriesId || item.id || item._id || 0) === itemId
    );

    if (!target) {
      return;
    }

    try {
      const payload = {
        id: itemId,
        ...(target?.movieId ? { movieId: Number(target.movieId) } : {}),
        ...(target?.seriesId ? { seriesId: Number(target.seriesId) } : {}),
        ...(target?.media_type === 'Series' && !target?.seriesId ? { seriesId: Number(itemId) } : {}),
        ...(target?.media_type === 'Movie' && !target?.movieId ? { movieId: Number(itemId) } : {})
      };
      const response = await apiFetch(
        `/api/user/collections/${encodeURIComponent(collectionId)}/remove`,
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      );
      applyCollectionMutation(response);
      toast(`Removed ${pendingRemoval.title}`);
    } catch (error) {
      const msg = error?.message === 'Failed to fetch' ? 'Network error' : (error?.message || 'Failed to remove');
      toast(`Failed to remove: ${msg}`, 'error');
    }
  }

  if (isLetterboxd) {
    return (
      <div className="w-full max-w-none px-2 sm:px-5 md:px-4 lg:px-5 xl:px-5 2xl:px-8">
        <div className="pb-6">
          <div className="mb-6 h-[180px] w-full rounded-[24px] bg-white/[0.04] animate-pulse"></div>
          <GridSkeleton count={14} />
        </div>
      </div>
    );
  }

  // Show skeleton if collection is loading OR if current collection does not match the requested collectionName
  // TMDB collections are matched by id, so the URL slug does not have to equal the TMDB name.
  const isMatching = isTmdb
    ? Boolean(tmdbData)
    : Boolean(collection && collection.name && (collection.name === decodedCollectionName || collection._id === decodedCollectionName));

  // TMDB request failed (hidden by the adult filter, not found, or no id): show the error, not a skeleton forever.
  if (isTmdb && publicError && !isMatching) {
    return (
      <div className="w-full max-w-none px-2 sm:px-5 md:px-4 lg:px-5 xl:px-5 2xl:px-8">
        <div className="app-error">{publicError}</div>
      </div>
    );
  }

  const isStillLoading = !isMatching;
  if (isStillLoading) {
    return (
      <div className="w-full max-w-none px-2 sm:px-5 md:px-4 lg:px-5 xl:px-5 2xl:px-8">
        <div className="pb-6">
          <div className="mb-6 h-[180px] w-full rounded-[24px] bg-white/[0.04] animate-pulse"></div>
          <GridSkeleton count={14} />
        </div>
      </div>
    );
  }

  return (
    <div className="w-full max-w-none px-2 sm:px-5 md:px-4 lg:px-5 xl:px-5 2xl:px-8">
      {isMatching ? (
        <div className="pb-6">
          <CollectionDetailPane
            key={collection?.name || decodedCollectionName}
            username={username}
            collection={collection}
            filters={filters}
            setFilters={setFilters}
            watchedIds={watchedIds}
            onOpenDrawer={() => setDrawerOpen(true)}
            onRemoveFromCollection={handleRemoveFromCollection}
            onBackToCollections={inLayout && location.state?.mobileDetail ? () => navigate(-1) : undefined}
            isOwner={isOwner}
            useBannerAsBackdrop={!inLayout}
            showPublishControls={isOwner}
          />
        </div>
      ) : (
        <div className="app-error">{publicError || 'Collection not found.'}</div>
      )}
      {isOwner ? (
        <CollectionSearchDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} collection={collection} onAdd={handleAddToCollection} pendingItems={pendingItems} />
      ) : null}
      <ConfirmModal
        open={!!removeTarget}
        title="Remove from collection?"
        message={removeTarget ? `"${removeTarget.title}" will be removed from ${collection?.name || 'this collection'}.` : ''}
        confirmLabel="Remove"
        danger
        onConfirm={confirmRemoveFromCollection}
        onClose={() => setRemoveTarget(null)}
      />
    </div>
  );
}
