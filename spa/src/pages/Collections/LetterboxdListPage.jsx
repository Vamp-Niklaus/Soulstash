import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { GridSkeleton } from '../../components/ui/Skeletons/index.js';
import { toast } from '../../utils/toast.js';
import { formatListName } from '../../utils/collectionSource.js';
import { copyStarredListToCollection } from '../../utils/copyCollection.js';
import { FavoriteListButton } from '../../components/ui/Misc/FavoriteListButton.jsx';
import { ShareButton } from '../../components/ui/ShareButton.jsx';
import { useAuthSession, useLiveCollections } from '../../hooks/index.js';
import { imageUrl, mediaRoute } from '../../utils/formatters.js';
import { LETTERBOXD_LIVE } from '../../api/letterboxd/env.js';
import { getScrapedFilms, openListLive } from '../../api/letterboxd/service.js';
import { readLetterboxdListCache, writeLetterboxdListCache } from '../../api/letterboxd/listCache.js';
import { matchLetterboxdFilms, resolveExactAndSave } from '../../api/letterboxd/tmdbMatch.js';

function isLetterboxdImage(url) {
  return /letterboxd\.com|ltrbxd\.com/i.test(String(url || ''));
}

function loadPoster(url) {
  return new Promise((resolve) => {
    if (!url) {
      resolve('');
      return;
    }
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth >= 40 ? url : '');
    probe.onerror = () => resolve('');
    probe.src = url;
  });
}

function LbFilmCard({ film, match, onOpen }) {
  const rawPoster = film.posterUrl || '';
  const letterboxdPoster = isLetterboxdImage(rawPoster) ? rawPoster : '';
  const directPoster = !letterboxdPoster && rawPoster ? imageUrl(rawPoster, 'w342') : '';
  const tmdbPoster = (match?.posterPath && !isLetterboxdImage(match.posterPath)
    ? imageUrl(match.posterPath, 'w342')
    : '') || directPoster;
  const [src, setSrc] = useState('');

  useEffect(() => {
    let cancelled = false;
    setSrc('');
    (async () => {
      const tmdb = await loadPoster(tmdbPoster);
      if (cancelled) return;
      if (tmdb) setSrc(tmdb);
      const letterboxd = await loadPoster(letterboxdPoster);
      if (cancelled) return;
      if (letterboxd) setSrc(letterboxd);
      else if (!tmdb) setSrc('');
    })();
    return () => {
      cancelled = true;
    };
  }, [letterboxdPoster, tmdbPoster]);

  const year = film.releaseYear || '';
  return (
    <button type="button" onClick={onOpen} className="card group relative min-w-0 text-left" aria-label={film.title || 'Film'}>
      <div className="cardImageWrap relative aspect-[2/3] overflow-hidden rounded-xl bg-white/5">
        {src ? (
          <img
            src={src}
            alt=""
            className="h-full w-full object-cover"
            onError={() => setSrc('')}
          />
        ) : null}
      </div>
      <div className="cardMeta">
        <h3 className="cardTitle">{film.title || 'Film'}</h3>
        {year ? <div className="cardSubMeta"><span className="cardSubMetaItem">{year}</span></div> : null}
      </div>
    </button>
  );
}

function filmCard(film, match) {
  return {
    id: match.tmdbId,
    tmdbId: match.tmdbId,
    movieId: match.mediaType === 'Movie' ? match.tmdbId : null,
    seriesId: match.mediaType === 'Series' ? match.tmdbId : null,
    media_type: match.mediaType,
    title: film.title,
    poster_path: match.posterPath || film.poster_path || film.posterUrl || '',
    release_date: film.releaseYear ? `${film.releaseYear}-01-01` : (film.release_date || '')
  };
}

export function LetterboxdListPage() {
  const { owner, listSlug } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const seed = location.state?.card || location.state?.collection || null;
  const cachedList = useMemo(() => readLetterboxdListCache(owner, listSlug), [owner, listSlug]);
  const [liveFilms, setLiveFilms] = useState(() => cachedList?.films || []);
  const [livePage, setLivePage] = useState(() => cachedList?.page || 1);
  const [liveTotalPages, setLiveTotalPages] = useState(() => cachedList?.totalPages || 1);
  const [filmCount, setFilmCount] = useState(0);
  const [liveLoading, setLiveLoading] = useState(false);
  const [matches, setMatches] = useState(() => cachedList?.matches || {});
  const [liveSettled, setLiveSettled] = useState(() => Boolean(cachedList?.films?.length));
  const [liveError, setLiveError] = useState('');
  const [busySlug, setBusySlug] = useState('');

  const scraped = useInfiniteQuery({
    queryKey: ['letterboxd-films', owner, listSlug, LETTERBOXD_LIVE],
    queryFn: ({ pageParam = 1 }) => getScrapedFilms(owner, listSlug, { page: pageParam, limit: LETTERBOXD_LIVE ? 200 : 60, resolvedOnly: false }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last?.hasMore ? last.page + 1 : undefined),
    enabled: Boolean(owner && listSlug)
  });

  const header = scraped.data?.pages?.[0]?.list || seed;
  const savedFilms = useMemo(
    () => (scraped.data?.pages || []).flatMap((page) => page?.films || []),
    [scraped.data]
  );

  useEffect(() => {
    if (!LETTERBOXD_LIVE || !owner || !listSlug) return undefined;
    let cancelled = false;
    openListLive(owner, listSlug, { page: 1 })
      .then((parsed) => {
        if (cancelled) return;
        const films = (parsed.items || []).map((item) => ({ ...item, slug: item.filmSlug, posterUrl: item.posterUrl || '' }));
        if (parsed.filmCount) setFilmCount(parsed.filmCount);
        setLiveTotalPages(parsed.totalPages > 1 ? parsed.totalPages : (films.length >= 12 ? Math.max(2, livePage + 1) : 1));
        setLiveFilms(films);
      })
      .catch((error) => {
        if (!cancelled) {
          setLiveError(error?.message || 'Could not open this list');
        }
      })
      .finally(() => {
        if (!cancelled) setLiveSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [owner, listSlug]);

  useEffect(() => {
    if (!LETTERBOXD_LIVE || !owner || !listSlug || livePage <= 1) return undefined;
    let cancelled = false;
    setLiveLoading(true);
    openListLive(owner, listSlug, { page: livePage })
      .then((parsed) => {
        if (cancelled) return;
        const films = (parsed.items || []).map((item) => ({ ...item, slug: item.filmSlug, posterUrl: item.posterUrl || '' }));
        if (parsed.filmCount) setFilmCount(parsed.filmCount);
        setLiveTotalPages((current) => {
          if (parsed.totalPages > 1) return parsed.totalPages;
          if (films.length === 0) return livePage;
          return films.length >= 12 ? Math.max(current, livePage + 1) : livePage;
        });
        setLiveFilms((prev) => {
          const seen = new Set(prev.map((film) => film.slug));
          const fresh = films.filter((film) => film.slug && !seen.has(film.slug));
          if (!fresh.length) setLiveTotalPages(livePage);
          return fresh.length ? [...prev, ...fresh] : prev;
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLiveLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [livePage, owner, listSlug]);

  const films = (LETTERBOXD_LIVE && liveFilms.length >= savedFilms.length) ? liveFilms : savedFilms;
  const requestedSlugs = useRef(new Set());
  const matchEpoch = useRef(0);

  useEffect(() => {
    requestedSlugs.current = new Set();
    const epoch = matchEpoch.current + 1;
    matchEpoch.current = epoch;
    return () => {
      if (matchEpoch.current === epoch) matchEpoch.current += 1;
    };
  }, [owner, listSlug]);

  useEffect(() => {
    const epoch = matchEpoch.current;
    const pending = [];
    for (const film of films) {
      const slug = film.slug || film.letterboxdSlug;
      if (!slug || requestedSlugs.current.has(slug)) continue;
      requestedSlugs.current.add(slug);
      pending.push({ ...film, slug, title: film.title, releaseYear: film.releaseYear });
    }
    if (!pending.length) return undefined;
    matchLetterboxdFilms(pending, (slug, match) => {
      if (matchEpoch.current !== epoch || !match) return;
      setMatches((prev) => {
        const current = prev[slug];
        if (current?.posterPath && !match.posterPath) return prev;
        return { ...prev, [slug]: match };
      });
    });
    return undefined;
  }, [films, owner, listSlug]);
  const showGridSkeleton = !films.length && (scraped.isPending || (LETTERBOXD_LIVE && !liveSettled));
  const listFinished = LETTERBOXD_LIVE
    ? liveSettled && !liveLoading && livePage >= liveTotalPages
    : !scraped.isPending && !scraped.isFetching && !scraped.hasNextPage;
  const shownCount = (filmCount > films.length ? filmCount : 0) || (listFinished ? films.length : 0);

  useEffect(() => {
    if (!owner || !listSlug || !liveFilms.length) return undefined;
    const timer = window.setTimeout(() => {
      writeLetterboxdListCache(owner, listSlug, {
        films: liveFilms,
        matches,
        filmCount: shownCount,
        page: livePage,
        totalPages: liveTotalPages
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [owner, listSlug, liveFilms, matches, shownCount, livePage, liveTotalPages]);

  useEffect(() => {
    const key = `lb-scroll:${owner}/${listSlug}`;
    const onScroll = () => sessionStorage.setItem(key, String(window.scrollY));
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [owner, listSlug]);

  useEffect(() => {
    if (!films.length) return undefined;
    const y = Number(sessionStorage.getItem(`lb-scroll:${owner}/${listSlug}`) || 0);
    if (!y) return undefined;
    const timer = window.setTimeout(() => window.scrollTo(0, y), 50);
    return () => window.clearTimeout(timer);
  }, [owner, listSlug, films.length > 0]);
  const sentinelRef = useRef(null);

  useEffect(() => {
    const node = sentinelRef.current;
    const liveHasMore = LETTERBOXD_LIVE && livePage < liveTotalPages;
    if (!node || (!scraped.hasNextPage && !liveHasMore)) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      if (scraped.hasNextPage && !scraped.isFetchingNextPage) scraped.fetchNextPage();
      if (liveHasMore && !liveLoading) setLivePage((page) => page + 1);
    }, { rootMargin: '700px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [scraped.hasNextPage, scraped.isFetchingNextPage, scraped.fetchNextPage, films.length, livePage, liveTotalPages, liveLoading]);

  async function openFilm(film) {
    const slug = film.slug || film.letterboxdSlug;
    const match = matches[slug] || (film.tmdbId ? { tmdbId: film.tmdbId, mediaType: film.mediaType || 'Movie', posterPath: film.poster_path, confidence: 'high' } : null);
    if (match && ['exact', 'high', 'medium'].includes(match.confidence)) {
      navigate(mediaRoute(filmCard(film, match)));
      return;
    }
    if (!LETTERBOXD_LIVE) return;
    setBusySlug(slug);
    try {
      const exact = await resolveExactAndSave(slug);
      if (!exact?.tmdbId) {
        toast('This title isn\'t on TMDB yet');
        return;
      }
      setMatches((prev) => ({ ...prev, [slug]: exact }));
      navigate(mediaRoute(filmCard(film, exact)));
    } finally {
      setBusySlug('');
    }
  }

  const queryClient = useQueryClient();
  const auth = useAuthSession();
  const { collections: userCollections } = useLiveCollections();
  const [copying, setCopying] = useState(false);

  async function handleCopyList() {
    if (!auth?.isLoggedIn) {
      toast('Sign in to make an editable copy');
      return;
    }
    if (copying) return;
    setCopying(true);
    toast(`Copying "${formatListName(header?.name || seed?.name || 'Letterboxd list')}"…`);
    try {
      const res = await copyStarredListToCollection({
        entry: { ...seed, name: header?.name || seed?.name, owner, listSlug, source: 'letterboxd', username: 'letterboxd' },
        existingCollections: userCollections || [],
        queryClient
      });
      toast(`Created "${res.name}" (${res.added} titles)`);
      navigate(`/user/${auth.username}/collections/${encodeURIComponent(res.name)}`);
    } catch (err) {
      toast(err?.message || 'Could not copy list', 'error');
    } finally {
      setCopying(false);
    }
  }

  return (
    <section className="content-section space-y-4">
      <div className="flex items-start justify-between gap-3">
        <h1 className="min-w-0 flex-1 text-2xl font-semibold text-white">{formatListName(header?.name || seed?.name || 'Letterboxd list')}</h1>
        <div className="flex shrink-0 flex-col items-end gap-1 pt-1">
          <div className="flex items-center gap-2">
            {auth?.isLoggedIn ? (
              <button
                type="button"
                disabled={copying}
                onClick={handleCopyList}
                className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.08] px-3 py-1.5 text-xs font-medium text-white hover:bg-white/[0.15] disabled:opacity-50"
                title="Make an editable copy in My Collections"
              >
                <i className="fas fa-copy text-[11px]" />
                <span>{copying ? 'Copying…' : 'Copy'}</span>
              </button>
            ) : null}
            <FavoriteListButton entry={{ ...seed, name: header?.name || seed?.name, owner, listSlug, source: 'letterboxd', username: 'letterboxd', expectedCount: shownCount }} />
            <ShareButton />
            <span className="text-sm text-white/45">Letterboxd</span>
          </div>
          {shownCount ? <span className="text-xs text-white/55">{Number(shownCount).toLocaleString()} titles</span> : null}
        </div>
      </div>
      {liveError && !films.length ? (
        <button type="button" className="rounded-full bg-white/10 px-4 py-2 text-sm" onClick={() => window.location.reload()}>Retry</button>
      ) : null}
      {liveError && films.length ? <p className="text-xs text-white/50">Showing saved copy</p> : null}
      {showGridSkeleton ? <GridSkeleton count={12} /> : null}
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
        {films.map((film) => {
          const slug = film.slug || film.letterboxdSlug;
          const rawPoster = film.posterUrl || film.poster_path || film.image || '';
          const letterboxdPoster = isLetterboxdImage(rawPoster) ? rawPoster : '';
          const storedTmdbPoster = rawPoster && !letterboxdPoster ? rawPoster : '';
          const known = matches[slug] || (film.tmdbId ? { tmdbId: film.tmdbId, mediaType: film.mediaType || 'Movie', posterPath: storedTmdbPoster, confidence: 'high' } : null);
          const posterPath = known?.posterPath && !isLetterboxdImage(known.posterPath) ? known.posterPath : storedTmdbPoster;
          const match = known ? { ...known, posterPath } : null;
          return (
            <LbFilmCard
              key={`lb-${slug || film.title}`}
              film={{ ...film, posterUrl: letterboxdPoster || storedTmdbPoster }}
              match={match}
              onOpen={() => openFilm(film)}
            />
          );
        })}
      </div>
      <div ref={sentinelRef} className="h-8" />
      {scraped.isFetchingNextPage || liveLoading ? <p className="text-center text-sm text-white/50">Loading more films...</p> : null}
    </section>
  );
}
