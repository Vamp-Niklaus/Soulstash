import { useState, useEffect, useRef, useCallback } from 'react';
import { apiFetch, streamApiFetch } from '../api/client.js';
import { mergeSearchResults } from '../utils/formatters.js';
import { getKartoonsSearchQueries, searchKartoonsAll } from '../api/kartoons.js';
import { LETTERBOXD_LIVE } from '../api/letterboxd/env.js';
import { isStoredCollectionVisible } from '../utils/adultFilter.js';
import { searchListsLive } from '../api/letterboxd/service.js';
import { mergeKartoonsSearchResults } from '../utils/kartoonsSearch.js';

function savedLetterboxdSearchCard(card) {
  const raw = String(card.slug || '').replace(/^letterboxd-/, '');
  const parts = raw.split('--').filter(Boolean);
  const owner = card.owner || (parts.length > 1 ? parts[0] : 'letterboxd');
  const listSlug = card.listSlug || (parts.length > 1 ? parts.slice(1).join('--') : raw);
  const name = card.name || card.title || 'List';
  return {
    id: `letterboxd-${raw || card.id || name}`,
    media_type: 'Collection',
    source: 'letterboxd',
    title: name,
    name,
    publisher: 'Letterboxd',
    owner,
    listSlug,
    itemCount: card.item_count || card.expectedCount || 0,
    overview: card.overview || card.description || '',
    poster_path: card.poster_path || card.backdrop_path || '',
    collectionPath: listSlug ? `/letterboxd/${encodeURIComponent(owner)}/${encodeURIComponent(listSlug)}` : ''
  };
}

function toLetterboxdSearchCard(card) {
  const owner = card.owner || 'letterboxd';
  const listSlug = card.listSlug || '';
  return {
    id: `letterboxd-${card.slug || `${owner}--${listSlug}`}`,
    media_type: 'Collection',
    source: 'letterboxd',
    title: card.name,
    name: card.name,
    publisher: 'Letterboxd',
    owner,
    listSlug,
    itemCount: card.expectedCount || card.movieCount || 0,
    overview: card.description || '',
    poster_path: card.previewImages?.[0] || card.banner || '',
    collectionPath: listSlug ? `/letterboxd/${encodeURIComponent(owner)}/${encodeURIComponent(listSlug)}` : '',
    card
  };
}

export function useSearchAutocomplete(searchQuery, searchTab, searchOpen, user) {
  const [searchResults, setSearchResults] = useState([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [hasNextPage, setHasNextPage] = useState(true);
  const [isFetchingNextPage, setIsFetchingNextPage] = useState(false);

  const currentPageRef = useRef(1);
  const allResultsRef = useRef([]);
  const nextControllerRef = useRef(null);
  const searchCacheRef = useRef(new Map());
  const kartoonResultsRef = useRef(null);

  // adminMode: 0=filter adult, 1=all, 2=adult only
  const adminMode = user?.admin === true ? Number(user?.adminMode ?? (user?.showAdult ? 1 : 0)) : 0;

  // Clear cache if admin/adult settings change or cache clear event received
  useEffect(() => {
    searchCacheRef.current.clear();
    setSearchResults([]);
    allResultsRef.current = [];
    kartoonResultsRef.current = null;
  }, [user?.admin, adminMode]);

  useEffect(() => {
    const handleClear = () => {
      searchCacheRef.current.clear();
      setSearchResults([]);
      allResultsRef.current = [];
      kartoonResultsRef.current = null;
      setSearchLoading(false);
      setIsFetchingNextPage(false);
      setHasNextPage(false);
      currentPageRef.current = 1;
    };
    window.addEventListener('soulstash:search-cleared', handleClear);
    return () => window.removeEventListener('soulstash:search-cleared', handleClear);
  }, []);

  useEffect(() => {
    if (!searchOpen || searchQuery.trim().length < 1) {
      setSearchLoading(false);
      setIsFetchingNextPage(false);
      setHasNextPage(false);
      currentPageRef.current = 1;
      allResultsRef.current = [];
      if (searchQuery.trim().length < 1) {
        setSearchResults([]);
      }
      return undefined;
    }

    let ignore = false;
    const controller = new AbortController();
    currentPageRef.current = 1;
    allResultsRef.current = [];
    kartoonResultsRef.current = null;
    setHasNextPage(true);
    setIsFetchingNextPage(false);

    const cacheKey = `${searchTab}:${searchQuery.trim().toLowerCase()}:${adminMode}:p1`;
    const cached = searchCacheRef.current.get(cacheKey);
    const now = Date.now();
    const cacheTtl = searchTab === 'users' ? 5000 : 30000;

    if (cached && now - cached.timestamp < cacheTtl) {
      allResultsRef.current = cached.results;
      kartoonResultsRef.current = cached.kartoons || null;
      setSearchResults(cached.results);
      setSearchLoading(false);
      setHasNextPage(Boolean(cached.hasMore));
      return undefined;
    }

    setSearchLoading(true);
    setSearchResults([]);

    const timeout = window.setTimeout(async () => {
      try {
        if (searchTab === 'collections') {
          const encodedQuery = encodeURIComponent(searchQuery.trim());
          const searchSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function'
            ? AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
            : controller.signal;
          const [publishedRes, tmdbRes] = await Promise.allSettled([
            apiFetch(`/api/collections/published?q=${encodedQuery}`, { signal: searchSignal }),
            apiFetch(`/api/search/collections?q=${encodedQuery}`, { signal: searchSignal })
          ]);
          if (!ignore) {
            const payload = publishedRes.status === 'fulfilled' ? publishedRes.value : [];
            const list = Array.isArray(payload) ? payload : [];
            const publishedResults = list.map((entry) => {
              const col = entry.collection || {};
              const name = col.name || 'Collection';
              const username = entry.username || '';
              const isAdmin = entry.admin === true || username.toLowerCase() === 'admin';
              const publisher = isAdmin ? 'Admin' : (username || 'Soulstash');
              const movies = Array.isArray(col.movies) ? col.movies : [];
              const itemCount = movies.length;
              const firstPoster = movies
                .map((m) => m?.poster_path || m?.image || '')
                .find((p) => p && p !== 'null');
              return {
                id: `collection-${username}-${name}`,
                media_type: 'Collection',
                source: 'user',
                title: name,
                name,
                username,
                isAdmin,
                publisher,
                itemCount,
                overview: col.description || '',
                poster_path: firstPoster || '',
                collectionPath: `/user/${encodeURIComponent(username)}/collection/${encodeURIComponent(name)}`
              };
            });
            const tmdbList = tmdbRes.status === 'fulfilled' && Array.isArray(tmdbRes.value?.results)
              ? tmdbRes.value.results
              : [];
            // TMDB franchises & Letterboxd curated collections
            const tmdbResults = tmdbList
              .filter((c) => c.source !== 'letterboxd' && c.publisher !== 'Letterboxd' && isStoredCollectionVisible(c))
              .sort((a, b) => Number(a.tmdbId || a.id) - Number(b.tmdbId || b.id))
              .map((c) => {
              const name = c.name || c.title || 'Collection';
              return {
                id: `tmdb-collection-${c.id}`,
                tmdbId: c.tmdbId || c.id,
                media_type: 'Collection',
                source: 'tmdb',
                title: name,
                name: name,
                publisher: 'TMDB',
                itemCount: typeof c.item_count === 'number' ? c.item_count : 0,
                overview: c.overview || c.description || '',
                poster_path: c.poster_path || c.backdrop_path || '',
                collectionPath: undefined
              };
            });
            const queryText = searchQuery.trim();
            const letterboxdByPath = new Map();
            if (LETTERBOXD_LIVE) {
              tmdbList
                .filter((c) => c.source === 'letterboxd' || c.publisher === 'Letterboxd')
                .map(savedLetterboxdSearchCard)
                .forEach((card) => {
                  const key = card.collectionPath || card.id;
                  if (key) letterboxdByPath.set(key, card);
                });
            }
            try {
              if (LETTERBOXD_LIVE && queryText.length >= 3) {
                const live = await searchListsLive(queryText, { page: 1 });
                (live?.lists || []).map(toLetterboxdSearchCard).forEach((card) => {
                  const key = card.collectionPath || card.id;
                  if (key && !letterboxdByPath.has(key)) letterboxdByPath.set(key, card);
                });
              }
            } catch {
              // Saved Letterboxd matches still show when the live search fails.
            }
            const letterboxdResults = LETTERBOXD_LIVE ? [...letterboxdByPath.values()] : [];
            const safeResults = [...publishedResults, ...tmdbResults, ...letterboxdResults];
            allResultsRef.current = safeResults;
            searchCacheRef.current.set(cacheKey, { results: safeResults, hasMore: false, timestamp: Date.now() });
            setSearchResults(safeResults);
            setHasNextPage(false);
          }
          return;
        }


        if (searchTab === 'users') {
          const payload = await apiFetch(
            `/api/search/users?q=${encodeURIComponent(searchQuery.trim())}`,
            { signal: controller.signal }
          ).catch(() =>
            apiFetch(`/api/search?q=${encodeURIComponent(searchQuery.trim())}&type=users`, { signal: controller.signal })
          );
          if (!ignore) {
            const rawList = Array.isArray(payload)
              ? payload
              : (Array.isArray(payload?.results) ? payload.results : (Array.isArray(payload?.users) ? payload.users : []));
            const safeResults = rawList.map((u) => ({
              ...u,
              media_type: 'User',
              title: u.username || u.fullName || 'User',
              name: u.fullName || u.username || 'User'
            }));
            allResultsRef.current = safeResults;
            searchCacheRef.current.set(cacheKey, { results: safeResults, hasMore: false, timestamp: Date.now() });
            setSearchResults(safeResults);
            setHasNextPage(false);
          }
          return;
        }

        const endpointType = searchTab === 'cast' ? '&type=cast' : '';
        // Run Soulstash API + Kartoons search in parallel (content tab only)
        const queryVariants = searchTab === 'content'
          ? getKartoonsSearchQueries(searchQuery.trim())
          : [searchQuery.trim()];
        const primaryQuery = queryVariants[0] || searchQuery.trim();
        const kartoonQuery = primaryQuery.replace(/([a-z])(\d)/gi, '$1 $2').replace(/(\d)([a-z])/gi, '$1 $2').replace(/\s+/g, ' ').trim();
        const [soulSettled, klSearch] = await Promise.all([
          Promise.allSettled(queryVariants.map((q) => apiFetch(
            `/api/search?q=${encodeURIComponent(q)}&limit=20${endpointType}&page=1`,
            { signal: controller.signal }
          ))),
          searchTab === 'content' ? searchKartoonsAll(kartoonQuery, { signal: controller.signal }) : Promise.resolve({ data: [], source: 'kl' })
        ]);

        if (!ignore) {
          const incomingRaw = soulSettled
            .filter((r) => r.status === 'fulfilled')
            .flatMap((r) => Array.isArray(r.value?.results) ? r.value.results : (Array.isArray(r.value) ? r.value : []));
          const klRows = Array.isArray(klSearch?.data) ? klSearch.data : [];
          const kartoonPayload = searchTab === 'content' ? { data: klRows } : null;
          const incoming = incomingRaw.map((item) => {
            if (searchTab === 'cast') {
              return { ...item, media_type: 'Person' };
            }
            const mType = item.media_type || (item.type === 'tv' || item.first_air_date ? 'Series' : 'Movie');
            return {
              ...item,
              media_type: mType === 'tv' ? 'Series' : mType === 'movie' ? 'Movie' : mType
            };
          });
          const soulMerged = mergeSearchResults([], incoming, 400, adminMode);
          kartoonResultsRef.current = kartoonPayload;
          const nextResults = searchTab === 'content'
            ? mergeKartoonsSearchResults(soulMerged, kartoonPayload)
            : soulMerged;
          allResultsRef.current = nextResults;
          setSearchResults(nextResults);
          const hasMore = incoming.length >= 10;
          setHasNextPage(hasMore);
          searchCacheRef.current.set(cacheKey, {
            results: nextResults,
            kartoons: kartoonPayload,
            hasMore,
            timestamp: Date.now()
          });
        }
      } catch (error) {
        if (error?.name === 'AbortError') return;
        if (!ignore) {
          setSearchResults([]);
          allResultsRef.current = [];
        }
      } finally {
        if (!ignore) {
          setSearchLoading(false);
        }
      }
    }, 220);

    return () => {
      ignore = true;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [user?.admin, adminMode, searchOpen, searchQuery, searchTab]);

  const fetchNextPage = useCallback(async () => {
    if (searchLoading || isFetchingNextPage || !hasNextPage || searchTab === 'users' || searchQuery.trim().length < 1) {
      return;
    }

    const nextPage = currentPageRef.current + 1;
    setIsFetchingNextPage(true);

    if (nextControllerRef.current) {
      nextControllerRef.current.abort();
    }
    const controller = new AbortController();
    nextControllerRef.current = controller;

    try {
      const endpointType = searchTab === 'cast' ? '&type=cast' : '';
      const payload = await apiFetch(
        `/api/search?q=${encodeURIComponent(searchQuery.trim())}&limit=20${endpointType}&page=${nextPage}`,
        { signal: controller.signal }
      );
      const rawList = Array.isArray(payload?.results) ? payload.results : (Array.isArray(payload) ? payload : []);
      const incoming = rawList.map((item) => {
        if (searchTab === 'cast') {
          return { ...item, media_type: 'Person' };
        }
        const mType = item.media_type || (item.type === 'tv' || item.first_air_date ? 'Series' : 'Movie');
        return {
          ...item,
          media_type: mType === 'tv' ? 'Series' : mType === 'movie' ? 'Movie' : mType
        };
      });
      if (incoming.length > 0 || payload?.hasMore === true) {
        currentPageRef.current = nextPage;
      }
      if (incoming.length > 0) {
        const nextResults = mergeSearchResults(allResultsRef.current, incoming, 400, adminMode);
        allResultsRef.current = nextResults;
        setSearchResults(nextResults);
      }
      if (typeof payload?.hasMore === 'boolean') setHasNextPage(payload.hasMore && nextPage < 40);
      else setHasNextPage(incoming.length >= 10);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.warn('[Search] fetchNextPage error:', err.message);
      }
    } finally {
      setIsFetchingNextPage(false);
    }
  }, [searchLoading, isFetchingNextPage, hasNextPage, searchTab, searchQuery, adminMode]);

  return {
    searchResults,
    searchLoading,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage
  };
}