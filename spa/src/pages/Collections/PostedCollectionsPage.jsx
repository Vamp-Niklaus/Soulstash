import React, { useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import { getCuratedCards } from '../../api/letterboxd/service.js';
import { LETTERBOXD_LIVE } from '../../api/letterboxd/env.js';
import { imageUrl, normalizeStoredCollectionItem } from '../../utils/formatters.js';
import { useSessionState } from '../../hooks/index.js';
import {
  isTmdbSource,
  isLetterboxdSource,
  collectionDetailPath,
  publisherProfilePath,
  formatListName,
  TMDB_PUBLISHER_LABEL,
  LETTERBOXD_PUBLISHER_LABEL
} from '../../utils/collectionSource.js';
import { isStoredCollectionVisible } from '../../utils/adultFilter.js';

export function PostedCollectionsPage() {
  const navigate = useNavigate();
  // Persistent states across page navigation / back button
  const [visibleCount, setVisibleCount] = useSessionState('posted_collections:visibleCount', 8);
  const [tmdbPage, setTmdbPage] = useSessionState('posted_collections:tmdbPage', 1);
  const [accumulatedTmdb, setAccumulatedTmdb] = useSessionState('posted_collections:accumulatedTmdb', []);

  const [isFetchingMoreTmdb, setIsFetchingMoreTmdb] = useState(false);
  const {
    data: letterboxdData,
    isPending: letterboxdPending,
    hasNextPage: letterboxdHasNext,
    isFetchingNextPage: letterboxdFetching,
    fetchNextPage: fetchNextLetterboxd
  } = useInfiniteQuery({
    queryKey: ['postedLetterboxdCards', LETTERBOXD_LIVE],
    queryFn: ({ pageParam = 1 }) => getCuratedCards({ page: pageParam, limit: 12, complete: false }),
    enabled: LETTERBOXD_LIVE,
    initialPageParam: 1,
    getNextPageParam: (last) => (last?.hasMore ? (Number(last.page) || 1) + 1 : undefined),
    staleTime: 5 * 60 * 1000,
    retry: false
  });
  const sentinelRef = useRef(null);
  const restoredRef = useRef(false);
  const loadingTmdbRef = useRef(false);
  const noMoreTmdbRef = useRef(false);

  useEffect(() => {
    document.title = 'Lists | Soulstash';
  }, []);

  // 1. User published collections
  const { data: userRawData, isPending: userPending, isError: userError, error: userErrorObj, refetch: refetchUser } = useQuery({
    queryKey: ['postedCollections'],
    queryFn: () => apiFetch('/api/collections/published'),
    staleTime: 2 * 60 * 1000,
  });

  // 2. Initial page of TMDB franchises
  const { data: tmdbInitialData, isPending: tmdbPending } = useQuery({
    queryKey: ['tmdbCatalogCollections', 1],
    queryFn: () => apiFetch('/api/tmdb-collections?page=1&limit=12'),
    staleTime: 6 * 60 * 60 * 1000,
    retry: false,
  });

  useEffect(() => {
    if (Array.isArray(tmdbInitialData) && tmdbInitialData.length > 0) {
      noMoreTmdbRef.current = false;
      setAccumulatedTmdb(tmdbInitialData);
      setTmdbPage(1);
    }
  }, [tmdbInitialData, setAccumulatedTmdb, setTmdbPage]);

  // Infinite loader for TMDB franchises with safety timeout
  const loadNextTmdbBatch = useCallback(async () => {
    if (loadingTmdbRef.current || noMoreTmdbRef.current) return;
    loadingTmdbRef.current = true;
    setIsFetchingMoreTmdb(true);
    const nextPage = (tmdbPage || 1) + 1;
    try {
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000));
      const fetchPromise = apiFetch(`/api/tmdb-collections?page=${nextPage}&limit=12`);
      const data = await Promise.race([fetchPromise, timeoutPromise]);
      if (Array.isArray(data) && data.length > 0) {
        setTmdbPage(nextPage);
        setAccumulatedTmdb((prev) => {
          const existing = Array.isArray(prev) ? prev : [];
          const existingIds = new Set(existing.map((c) => c?.tmdbId));
          const fresh = data.filter((c) => !existingIds.has(c?.tmdbId));
          return [...existing, ...fresh];
        });
      } else {
        noMoreTmdbRef.current = true;
      }
    } catch (err) {
      console.warn('Failed to fetch more TMDB collections:', err);
    } finally {
      loadingTmdbRef.current = false;
      setIsFetchingMoreTmdb(false);
    }
  }, [tmdbPage, setTmdbPage, setAccumulatedTmdb]);

  useEffect(() => {
    if (tmdbPending || loadingTmdbRef.current || noMoreTmdbRef.current) return;
    const raw = Array.isArray(accumulatedTmdb) && accumulatedTmdb.length
      ? accumulatedTmdb
      : (Array.isArray(tmdbInitialData) ? tmdbInitialData : []);
    const visible = raw.filter((entry) => isStoredCollectionVisible(entry));
    if (raw.length > 0 && raw.length % 12 === 0 && visible.length < 8) {
      loadNextTmdbBatch();
    }
  }, [accumulatedTmdb, tmdbInitialData, tmdbPending, loadNextTmdbBatch]);

  const toEntry = useCallback((entry) => {
    const col = entry?.collection || entry || {};
    const username = entry?.username || col.username || '';
    const rawName = col.name || entry?.name || 'Collection';
    const name = rawName.replace(/\s+collection$/i, '').trim() || rawName;
    const displayName = formatListName(name);
    const movies = Array.isArray(col.movies) ? col.movies : (Array.isArray(entry?.movies) ? entry.movies : []);
    const source = entry?.source === 'tmdb' ? 'tmdb' : '';
    const banner = col.banner || entry?.banner || (col.backdrop_path ? (col.backdrop_path.startsWith('http') ? col.backdrop_path : `https://image.tmdb.org/t/p/w1280${col.backdrop_path}`) : '');
    const backdrop_path = col.backdrop_path || entry?.backdrop_path || (banner ? banner.replace('https://image.tmdb.org/t/p/w1280', '') : '');
    const poster_path = col.poster_path || entry?.poster_path || '';
    return {
      _id: source === 'tmdb'
        ? `tmdb-${entry?.tmdbId || name}`
        : (col._id || entry?._id || `${username}-${name}`),
      name,
      displayName,
      username: source === 'tmdb' ? 'tmdb' : username,
      source,
      tmdbId: entry?.tmdbId,
      description: col.description || '',
      banner,
      backdrop_path,
      poster_path,
      movies: movies.map(normalizeStoredCollectionItem)
    };
  }, []);

  const parsedUserLists = useMemo(() => {
    const list = Array.isArray(userRawData)
      ? userRawData
      : (Array.isArray(userRawData?.collections) ? userRawData.collections : []);
    return list.map(toEntry).filter((c) => c.movies.length > 0 && (LETTERBOXD_LIVE || !isLetterboxdSource(c)));
  }, [userRawData, toEntry]);

  const parsedTmdbLists = useMemo(() => {
    const list = Array.isArray(accumulatedTmdb) && accumulatedTmdb.length > 0
      ? accumulatedTmdb
      : (Array.isArray(tmdbInitialData) ? tmdbInitialData : []);
    return list
      .filter((entry) => isStoredCollectionVisible(entry))
      .map(toEntry)
      .filter((c) => c.movies.length > 3);
  }, [accumulatedTmdb, tmdbInitialData, toEntry]);

  const parsedLetterboxd = useMemo(() => {
    if (!LETTERBOXD_LIVE) return [];
    const cards = (letterboxdData?.pages || []).flatMap((page) => page?.cards || []);
    return cards.map((card) => {
      const images = (Array.isArray(card.previewImages) ? card.previewImages : []).filter(Boolean);
      const posters = images.length ? images : (card.banner ? [card.banner] : []);
      const rawName = card.name || 'List';
      return {
        _id: `lb-${card.slug || card.listSlug || rawName}`,
        name: rawName,
        displayName: formatListName(rawName),
        username: 'letterboxd',
        source: 'letterboxd',
        owner: card.owner,
        listSlug: card.listSlug,
        description: card.description || '',
        directoryUser: card.directoryUser || '',
        expectedCount: card.expectedCount || card.movieCount || 0,
        banner: card.banner || posters[0] || '',
        movies: posters.slice(0, 14).map((src, index) => ({
          id: `lb-preview-${card.slug || index}-${index}`,
          title: formatListName(rawName),
          poster_path: src,
          media_type: 'Movie'
        }))
      };
    }).filter((card) => card.movies.length > 0 && card.owner && card.listSlug);
  }, [letterboxdData]);

  // TMDB stays the main feed. One Letterboxd list is inserted after every three TMDB or community lists.
  const filteredEntries = useMemo(() => {
    const main = [];
    const maxMain = Math.max(parsedTmdbLists.length, parsedUserLists.length);
    for (let i = 0; i < maxMain; i += 1) {
      if (i < parsedTmdbLists.length) main.push(parsedTmdbLists[i]);
      if (i < parsedUserLists.length) main.push(parsedUserLists[i]);
    }
    if (!parsedLetterboxd.length) return main;
    if (!main.length) return parsedLetterboxd.slice(0, 4);
    const budget = Math.max(1, Math.floor(main.length / 3));
    const extra = parsedLetterboxd.slice(0, budget);
    const merged = [];
    let letterboxdIndex = 0;
    main.forEach((item, index) => {
      merged.push(item);
      if ((index + 1) % 3 === 0 && letterboxdIndex < extra.length) {
        merged.push(extra[letterboxdIndex]);
        letterboxdIndex += 1;
      }
    });
    return merged;
  }, [parsedTmdbLists, parsedUserLists, parsedLetterboxd]);

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, visibleCount),
    [filteredEntries, visibleCount]
  );

  // Restore scroll position once visible entries are rendered
  useEffect(() => {
    if (restoredRef.current) return;
    const savedY = sessionStorage.getItem('posted_collections:scrollY');
    if (savedY != null && visibleEntries.length > 0) {
      const y = parseInt(savedY, 10);
      if (!isNaN(y) && y > 0) {
        restoredRef.current = true;
        requestAnimationFrame(() => {
          window.scrollTo({ top: y, behavior: 'instant' });
        });
      }
    }
  }, [visibleEntries.length]);

  // Save scroll position on user movement
  useEffect(() => {
    const handleScroll = () => {
      if (restoredRef.current || sessionStorage.getItem('posted_collections:scrollY') === null) {
        sessionStorage.setItem('posted_collections:scrollY', String(window.scrollY));
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll);
    };
  }, []);

  // Infinite scroll observer: advances visibleCount and loads more lists dynamically
  useEffect(() => {
    if (!sentinelRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount((prev) => {
            const current = typeof prev === 'number' ? prev : 8;
            const next = current + 6;
            if (next >= filteredEntries.length - 4) loadNextTmdbBatch();
            const letterboxdBudget = Math.max(1, Math.floor(parsedTmdbLists.length / 3));
            if (letterboxdHasNext && !letterboxdFetching && parsedLetterboxd.length < letterboxdBudget) {
              fetchNextLetterboxd();
            }
            return next;
          });
        }
      },
      { rootMargin: '800px 0px' }
    );
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [filteredEntries.length, loadNextTmdbBatch, setVisibleCount, letterboxdHasNext, letterboxdFetching, fetchNextLetterboxd, parsedTmdbLists.length, parsedLetterboxd.length]);

  const isInitialLoading = userPending && tmdbPending && letterboxdPending && filteredEntries.length === 0;

  return (
    <section className="content-section space-y-6">
      {isInitialLoading ? (
        <div className="grid grid-cols-1 gap-8 pt-2 sm:grid-cols-2">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={`list-skeleton-${index}`}>
              <div className="aspect-[8/3] animate-pulse rounded-lg bg-white/10" />
              <div className="mt-3 h-5 w-2/3 animate-pulse rounded bg-white/10" />
              <div className="mt-2 h-4 w-1/2 animate-pulse rounded bg-white/[0.06]" />
            </div>
          ))}
        </div>
      ) : userError && filteredEntries.length === 0 ? (
        <div className="app-error">
          <p>{userErrorObj?.message || 'Could not load lists.'}</p>
          <button
            type="button"
            className="mt-4 rounded-full bg-white/10 px-5 py-2 text-white hover:bg-white/20 focus:outline-none focus:ring-2 focus:ring-white"
            onClick={() => refetchUser()}
          >
            Try again
          </button>
        </div>
      ) : filteredEntries.length ? (
        <>
          <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 sm:gap-x-6 sm:gap-y-8">
            {visibleEntries.map((col) => {
              const colTitle = col.displayName || formatListName(col.name);
              const isTm = isTmdbSource(col);
              const isLb = isLetterboxdSource(col);
              const sourceLabel = isTm ? TMDB_PUBLISHER_LABEL : isLb ? LETTERBOXD_PUBLISHER_LABEL : (col.username || '');
              const profilePath = !isTm && !isLb ? publisherProfilePath(col) : '';
              const titleCount = isLb
                ? (col.expectedCount || col.movieCount || 0)
                : (col.movies?.length || 0);
              const posters = (col.movies || [])
                .map((item) => item?.poster_path || item?.image || item?.coverImage)
                .filter((src) => src && src !== 'null' && src !== 'undefined')
                .slice(0, 4);
              const openList = () => {
                sessionStorage.setItem('posted_collections:scrollY', String(window.scrollY));
                navigate(collectionDetailPath(col), { state: { collection: col, card: col } });
              };

              return (
                <article key={col._id} className="min-w-0">
                  <div className="mb-2 flex items-start justify-between gap-3">
                    <button type="button" onClick={openList} className="min-w-0 flex-1 text-left">
                      <h2 className="line-clamp-2 text-[1.05rem] font-bold leading-snug text-white sm:text-lg">
                        {colTitle}
                      </h2>
                      {titleCount ? (
                        <div className="mt-0.5 text-xs text-white/45">{Number(titleCount).toLocaleString()} titles</div>
                      ) : null}
                    </button>
                    <div className="flex shrink-0 items-center gap-2">
                      {profilePath ? (
                        <button
                          type="button"
                          className="pt-0.5 text-sm font-semibold text-white hover:underline"
                          onClick={() => {
                            sessionStorage.setItem('posted_collections:scrollY', String(window.scrollY));
                            navigate(profilePath);
                          }}
                        >
                          {sourceLabel}
                        </button>
                      ) : (
                        <span className="pt-0.5 text-sm text-white/45">{sourceLabel}</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <button type="button" onClick={openList} className="block w-full text-left">
                      <div className="flex aspect-[8/3] overflow-hidden rounded-lg bg-white/[0.04]">
                        {posters.length > 0 ? posters.map((src, index) => (
                          <img
                            key={`${col._id}-poster-${index}`}
                            src={imageUrl(src, 'w342')}
                            alt=""
                            className="h-full min-w-0 flex-1 object-cover"
                          />
                        )) : col.banner ? (
                          <img
                            src={imageUrl(col.banner, 'w1280')}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        ) : null}
                      </div>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>

          {/* Sentinel & Load More for infinite scroll */}
          <div ref={sentinelRef} className="flex flex-col items-center justify-center py-8 gap-3">
            {isFetchingMoreTmdb ? (
              <div className="flex items-center gap-2 text-sm text-white/50">
                <i className="fas fa-spinner fa-spin text-amber-400"></i>
                <span>Loading more lists...</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setVisibleCount((prev) => (typeof prev === 'number' ? prev : 8) + 8);
                  loadNextTmdbBatch();
                }}
                className="px-6 py-2.5 rounded-full border border-white/10 bg-white/5 text-sm font-medium text-white/80 hover:bg-white/10 hover:text-white transition-all flex items-center gap-2 active:scale-95 cursor-pointer"
              >
                <i className="fas fa-plus text-xs text-amber-400"></i>
                <span>Load More Lists</span>
              </button>
            )}
          </div>
        </>
      ) : (
        <div className="app-empty py-16 text-center">
          <i className="fas fa-film text-3xl text-white/20 mb-3 block"></i>
          <p className="text-white/60 text-sm">No lists found in this category.</p>
        </div>
      )}
    </section>
  );
}
