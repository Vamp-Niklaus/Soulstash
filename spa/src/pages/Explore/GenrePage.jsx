import { apiFetch } from '../../api/client.js';
import { kartoonsFetchResponse } from '../../api/kartoons.js';
import React, { useRef, useEffect, useMemo } from 'react';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthSession } from '../../hooks/index.js';
import { SectionHeader } from '../../components/ui/SectionHeader.jsx';
import { ContentCard } from '../../components/ui/Cards/ContentCard.jsx';
import { GridSkeleton } from '../../components/ui/Skeletons/index.js';
import { preloadImages } from '../../utils/preload.js';

const TMDB_GENRE_NAMES = {
  bollywood: 'Latest in India',
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
  99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
  27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction',
  10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western',
  10759: 'Action & Adventure', 10762: 'Kids',
  'anime': 'Anime',
  'kartoons-anime': 'Anime',
  'cartoon': 'Cartoon',
  'kartoons-cartoon': 'Cartoon',
  // Hidden genres: News (10763), Reality (10764), Soap (10766), Talk (10767)
  // 10763: 'News', 10764: 'Reality', 10766: 'Soap', 10767: 'Talk',
  10765: 'Sci-Fi & Fantasy', 10768: 'War & Politics'
};

// Quick-jump genres shown as chips at the top, so TV users can switch genre without scrolling back.
const GENRE_CHIP_IDS = ['anime', 'cartoon', 28, 12, 16, 35, 80, 18, 10751, 14, 27, 10749, 878, 53, 10752, 10759, 10762];

export function GenrePage() {
  const { id, name } = useParams();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { user } = useAuthSession();
  const adminMode = Number(user?.adminMode ?? (user?.showAdult ? 1 : 0));

  const genreId = id;
  const genreName = decodeURIComponent(name || '');
  const canonicalGenreName = genreName || TMDB_GENRE_NAMES[genreId];
  const displayGenreName = genreName || (TMDB_GENRE_NAMES[genreId] || decodeURIComponent(genreId || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase()));

  useEffect(() => {
    document.title = `${displayGenreName} | Soulstash`;
  }, [displayGenreName]);

  const isPureKartoonsGenre = ['anime', 'kartoons-anime', 'cartoon', 'kartoons-cartoon'].includes(String(genreId).toLowerCase());

  const {
    data,
    isLoading,
    isError,
    error,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: ['genre', genreId, adminMode],
    staleTime: 15 * 60 * 1000,
    initialData: () => {
      // Seed first page directly from router state, Home page cache, or shelf cache if available
      const stateList = location.state?.initialMovies;
      if (Array.isArray(stateList) && stateList.length > 0) {
        const nextWindow = Number(location.state?.nextWindow);
        return {
          pages: [{
            movies: stateList,
            results: stateList,
            pagination: {
              page: 1,
              limit: stateList.length,
              total: 500,
              pages: 500,
              next_window: Number.isFinite(nextWindow) && nextWindow >= 0 ? nextWindow : 1,
              has_more: true
            }
          }],
          pageParams: [{ page: 1, tmdb_page: 1 }]
        };
      }
      const homeData = queryClient.getQueryData(['home', adminMode]);
      const homeCat = homeData?.categories?.[String(genreId)];
      const shelfData = homeCat || queryClient.getQueryData(['moviesByGenre', genreId, adminMode])
        || queryClient.getQueryData(['moviesByGenre', genreId]);
      if (shelfData) {
        const rawList = Array.isArray(shelfData) ? shelfData : (shelfData.results || shelfData.movies || []);
        if (rawList.length > 0) {
          return {
            pages: [{
              movies: rawList,
              results: rawList,
              pagination: {
              ...(shelfData.pagination || {}),
              page: 1,
              pages: 500,
              next_window: shelfData.pagination?.next_window ?? 1,
              has_more: shelfData.pagination?.history_end ? false : true
            }
            }],
            pageParams: [{ page: 1, tmdb_page: 1 }]
          };
        }
      }
      return undefined;
    },
    queryFn: async ({ pageParam = { page: 1, tmdb_page: 1 } }) => {
      const pageNum = typeof pageParam === 'object' ? pageParam.page : pageParam;
      const tmdbPage = typeof pageParam === 'object' ? pageParam.tmdb_page : null;
      const gLower = String(genreId).toLowerCase();
      const isValidImage = (item) => {
        const p = item?.image || item?.coverImage || item?.poster_path;
        return Boolean(
          p &&
          typeof p === 'string' &&
          p.trim() &&
          p !== 'null' &&
          p !== 'undefined' &&
          !p.startsWith('data:image/svg+xml') &&
          !p.includes('placeholder')
        );
      };

      if (gLower === 'anime' || gLower === 'kartoons-anime') {
        const res = await kartoonsFetchResponse(`shows?page=${pageNum}&category=Anime`);
        const json = await res.json().catch(() => ({}));
        const raw = (Array.isArray(json?.data) ? json.data : (Array.isArray(json) ? json : []))
          .filter(isValidImage);
        const movies = raw.map((item) => ({
          id: `kartoons-${item.slug}`,
          title: item.title,
          name: item.title,
          poster_path: item.image || item.coverImage || '',
          backdrop_path: item.coverImage || item.image || '',
          media_type: 'Series',
          release_date: item.startYear ? `${item.startYear}-01-01` : '',
          first_air_date: item.startYear ? `${item.startYear}-01-01` : '',
          vote_average: Number(item.rating) || 0,
          source: 'kartoons',
          is_kartoons: true,
          kartoons_slug: item.slug
        }));
        const pages = Number(json?.pagination?.totalPages || json?.pagination?.pages || 0);
        const hasMore = json?.pagination?.hasMore === true || (pages > pageNum) || (!pages && movies.length >= 10 && pageNum < 80);
        return {
          movies,
          pagination: { page: pageNum, pages, hasMore }
        };
      }
      if (gLower === 'cartoon' || gLower === 'kartoons-cartoon') {
        const [showsRes, moviesRes] = await Promise.all([
          kartoonsFetchResponse(`shows?page=${pageNum}&category=Cartoon`).catch(() => null),
          kartoonsFetchResponse(`movies?page=${pageNum}&category=Cartoon`).catch(() => null)
        ]);
        const sJson = showsRes?.ok ? await showsRes.json().catch(() => ({})) : {};
        const mJson = moviesRes?.ok ? await moviesRes.json().catch(() => ({})) : {};
        const sRaw = (Array.isArray(sJson?.data) ? sJson.data : (Array.isArray(sJson) ? sJson : []))
          .filter(isValidImage);
        const mRaw = (Array.isArray(mJson?.data) ? mJson.data : (Array.isArray(mJson) ? mJson : []))
          .filter(isValidImage);

        const mappedShows = sRaw.map((item) => ({
          id: `kartoons-${item.slug}`,
          title: item.title,
          name: item.title,
          poster_path: item.image || item.coverImage || '',
          backdrop_path: item.coverImage || item.image || '',
          media_type: 'Series',
          release_date: item.startYear ? `${item.startYear}-01-01` : '',
          first_air_date: item.startYear ? `${item.startYear}-01-01` : '',
          vote_average: Number(item.rating) || 0,
          source: 'kartoons',
          is_kartoons: true,
          kartoons_slug: item.slug
        }));

        const mappedMovies = mRaw.map((item) => ({
          id: `kartoons-${item.slug}`,
          title: item.title,
          name: item.title,
          poster_path: item.image || item.coverImage || '',
          backdrop_path: item.coverImage || item.image || '',
          media_type: 'Movie',
          release_date: item.releaseYear ? `${item.releaseYear}-01-01` : '',
          first_air_date: '',
          vote_average: Number(item.rating) || 0,
          source: 'kartoons',
          is_kartoons: true,
          kartoons_slug: item.slug
        }));

        const showPages = Number(sJson?.pagination?.totalPages || sJson?.pagination?.pages || 0);
        const moviePages = Number(mJson?.pagination?.totalPages || mJson?.pagination?.pages || 0);
        const pages = Math.max(showPages, moviePages);
        const count = mappedShows.length + mappedMovies.length;
        const hasMore = sJson?.pagination?.hasMore === true || mJson?.pagination?.hasMore === true
          || (pages > pageNum)
          || (!pages && count >= 10 && pageNum < 80);
        return {
          movies: [...mappedShows, ...mappedMovies],
          pagination: { page: pageNum, pages, hasMore }
        };
      }
      if (gLower === 'bollywood' && adminMode !== 2) {
        const windowIndex = typeof pageParam === 'object' && pageParam.window != null
          ? pageParam.window
          : Math.max(0, (Number(pageNum) || 1) - 1);
        return apiFetch(`/api/movies?genre=bollywood&limit=24&page=${pageNum}&window=${windowIndex}`);
      }
      const tmdbQuery = tmdbPage ? `&tmdb_page=${tmdbPage}` : '';
      return apiFetch(`/api/movies?genre=${genreId}&limit=20&page=${pageNum}${tmdbQuery}`);
    },
    initialPageParam: { page: 1, tmdb_page: 1 },
    getNextPageParam: (lastPage, allPages, lastPageParam) => {
      const currentPageNum = typeof lastPageParam === 'object' ? Number(lastPageParam.page) : (Number(lastPageParam) || allPages.length);
      if (isPureKartoonsGenre) {
        const pageList = lastPage?.movies || lastPage?.results || [];
        const pages = Number(lastPage?.pagination?.pages || lastPage?.pagination?.totalPages || 0);
        const hasMore = lastPage?.pagination?.hasMore;
        if (hasMore === false) return undefined;
        if (pages && currentPageNum >= pages) return undefined;
        let empty = 0;
        for (let i = allPages.length - 1; i >= 0; i -= 1) {
          const list = allPages[i]?.movies || allPages[i]?.results || [];
          if (list.length) break;
          empty += 1;
        }
        if (!pageList.length && empty >= 2) return undefined;
        if (currentPageNum >= 80) return undefined;
        return { page: currentPageNum + 1, tmdb_page: 1 };
      }
      const reportedPages = Number(lastPage?.total_pages || lastPage?.pagination?.pages);
      const totalPages = Math.max(reportedPages > 1 ? reportedPages : 500, 50);

      const hasMoreBackend = lastPage?.pagination?.has_more;
      const isBollywood = String(genreId).toLowerCase() === 'bollywood';
      if (isBollywood && adminMode !== 2) {
        if (lastPage?.pagination?.history_end) return undefined;
        const pageList = lastPage?.results || lastPage?.movies || [];
        if (currentPageNum > 1 && hasMoreBackend === false && (!Array.isArray(pageList) || pageList.length === 0)) {
          return undefined;
        }
        const nextWindow = Number(lastPage?.pagination?.next_window);
        return {
          page: currentPageNum + 1,
          window: Number.isFinite(nextWindow) && nextWindow >= 0 ? nextWindow : currentPageNum
        };
      }
      if (hasMoreBackend === false) {
        return undefined;
      }
      const nextTmdbPage = lastPage?.pagination?.next_tmdb_page;
      if (nextTmdbPage && nextTmdbPage >= 500) {
        return undefined;
      }

      if (adminMode === 2) {
        // Mode 2 (adult): continue until all TMDB pages finished (500 max)
        return {
          page: currentPageNum + 1,
          tmdb_page: nextTmdbPage || (currentPageNum * 4 + 1)
        };
      }

      if (currentPageNum < totalPages) {
        return {
          page: currentPageNum + 1,
          tmdb_page: nextTmdbPage || (currentPageNum * 3 + 1)
        };
      }
      return undefined;
    },
  });

  const items = useMemo(() => {
    if (!data) return [];
    const seen = new Set();
    const deduped = [];
    for (const page of data.pages) {
      const list = Array.isArray(page?.results) ? page.results : (Array.isArray(page?.movies) ? page.movies : []);
      for (const item of list) {
        const posterStr = String(item?.poster_path || '').trim();
        if (!posterStr || posterStr === 'null' || posterStr === 'undefined' || posterStr.startsWith('data:image/svg+xml') || posterStr.includes('placeholder')) continue;
        const itemId = item.id || item.slug || item.movieId || item.seriesId;
        const mediaType = ['Series', 'tv', 'series'].includes(String(item?.media_type || '')) || item?.first_air_date ? 'series' : 'movie';
        const itemKey = `${mediaType}:${itemId}`;
        const title = String(item.title || item.name || '').trim().toLowerCase();
        const year = String(item.release_date || item.first_air_date || '').slice(0, 4);
        const titleKey = title ? `title:${mediaType}:${title}:${year}` : '';
        if (itemId && !seen.has(itemKey) && !(titleKey && seen.has(titleKey))) {
          seen.add(itemKey);
          if (titleKey) seen.add(titleKey);
          deduped.push(item);
        }
      }
    }
    return deduped;
  }, [data]);

  // Aggressively preload images as soon as new items are added to the list
  useEffect(() => {
    if (items.length > 0) {
      const newImagePaths = items.map(item => item.poster_path).filter(Boolean);
      preloadImages(newImagePaths);
    }
  }, [items.length]);

  // Always keep at least 2 extra pages ahead in memory initially
  useEffect(() => {
    if (!data?.pages?.length || !hasNextPage || isFetchingNextPage) return;
    if (data.pages.length < 3) {
      fetchNextPage();
    }
  }, [data?.pages?.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  // Advance trigger: when user scrolls near the card that is 2 pages before the end, trigger fetch for the next page
  const triggerRef = useRef(null);
  const triggerIndex = useMemo(() => {
    if (!items.length || !data?.pages?.length) return -1;
    const avgPerPage = Math.max(14, Math.round(items.length / data.pages.length));
    return Math.max(0, items.length - avgPerPage * 2);
  }, [items.length, data?.pages?.length]);

  useEffect(() => {
    const node = triggerRef.current;
    if (!node || !hasNextPage || isFetchingNextPage) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
        }
      },
      { rootMargin: '800px' }
    );
    observer.observe(node);

    return () => {
      observer.disconnect();
    };
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, triggerIndex]);

  // Sentinel observer — bottom fallback
  const sentinelRef = useRef(null);
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !hasNextPage || isFetchingNextPage) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
        }
      },
      { rootMargin: '1200px' }
    );
    observer.observe(node);

    return () => {
      observer.disconnect();
    };
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, items.length]);

  if (!canonicalGenreName && genreId) {
    return <Navigate to="/" replace />;
  }
  if (genreId && !genreName && canonicalGenreName) {
    return <Navigate to={`/genre/${genreId}/${encodeURIComponent(canonicalGenreName)}`} replace />;
  }

  if (isLoading && !isError && (!data || !data.pages.length)) {
    return (
      <section className="content-section">
        <div className="mb-5 flex items-center justify-between gap-4">
          <div className="h-8 w-40 rounded bg-white/[0.08] animate-pulse"></div>
        </div>
        <GridSkeleton count={14} />
      </section>
    );
  }

  return (
    <section className="content-section">
      <SectionHeader title={displayGenreName} large />

      {isError ? (
        <div className="app-error">
          <p>{error?.message || `Unable to load ${genreName} titles.`}</p>
          <button
            type="button"
            className="mt-4 rounded-full bg-white/10 px-5 py-2 text-white transition-colors hover:bg-white/20 focus:outline-none focus:ring-2 focus:ring-white"
            onClick={() => refetch()}
          >
            Try again
          </button>
        </div>
      ) : items.length ? (
        <>
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-2 sm:gap-3 lg:gap-4">
            {items.map((item, index) => (
              <ContentCard
                key={`${item.id}-${index}`}
                item={item}
                ref={index === triggerIndex ? triggerRef : null}
              />
            ))}
          </div>

          {/* Sentinel element — observed to trigger next page load */}
          {hasNextPage && (
            <div ref={sentinelRef} className="load-more-zone min-h-[40px] flex items-center justify-center py-4">
              {isFetchingNextPage && (
                <div className="load-more-indicator" role="status" aria-live="polite">
                  <span className="load-more-indicator__spinner" aria-hidden="true" />
                  <span>Loading more</span>
                </div>
              )}
            </div>
          )}

          {!hasNextPage && items.length >= 30 && (
            <p className="mt-8 text-center text-sm text-white/30">All titles loaded</p>
          )}
        </>
      ) : (
        <div className="app-empty">
          <p>No titles found for this genre.</p>
        </div>
      )}
    </section>
  );
}
