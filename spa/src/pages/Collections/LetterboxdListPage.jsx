import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ContentCard } from '../../components/ui/Cards/ContentCard.jsx';
import { GridSkeleton } from '../../components/ui/Skeletons/index.js';
import { toast } from '../../utils/toast.js';
import { formatListName } from '../../utils/collectionSource.js';
import { imageUrl, mediaRoute } from '../../utils/formatters.js';
import { LETTERBOXD_LIVE } from '../../api/letterboxd/env.js';
import { getScrapedFilms, openListLive } from '../../api/letterboxd/service.js';
import { matchLetterboxdFilms, resolveExactAndSave } from '../../api/letterboxd/tmdbMatch.js';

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
  const [liveFilms, setLiveFilms] = useState([]);
  const [matches, setMatches] = useState({});
  const [liveError, setLiveError] = useState('');
  const [liveDone, setLiveDone] = useState(!LETTERBOXD_LIVE);
  const [busySlug, setBusySlug] = useState('');

  const scraped = useInfiniteQuery({
    queryKey: ['letterboxd-films', owner, listSlug, LETTERBOXD_LIVE],
    queryFn: ({ pageParam = 1 }) => getScrapedFilms(owner, listSlug, { page: pageParam, limit: LETTERBOXD_LIVE ? 200 : 60, resolvedOnly: !LETTERBOXD_LIVE }),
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
    const controller = new AbortController();
    let cancelled = false;
    openListLive(owner, listSlug, { page: 1 })
      .then((parsed) => {
        if (cancelled) return;
        const films = (parsed.items || []).map((item) => ({ ...item, slug: item.filmSlug }));
        setLiveFilms(films);
        setLiveDone(true);
        const started = performance.now();
        matchLetterboxdFilms(films, (slug, match) => {
          if (!cancelled) setMatches((prev) => ({ ...prev, [slug]: match }));
        }, controller.signal).then(() => {
          console.info('[LB] matched', films.length, Math.round(performance.now() - started));
        });
      })
      .catch((error) => {
        if (!cancelled) {
          setLiveError(error?.message || 'Could not open this list');
          setLiveDone(true);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [owner, listSlug]);

  const films = LETTERBOXD_LIVE && liveFilms.length ? liveFilms : savedFilms;
  const previewItems = Array.isArray(seed?.movies) ? seed.movies.filter((item) => item?.poster_path) : [];
  const waitingForFilms = (scraped.isPending && !films.length) || (LETTERBOXD_LIVE && !liveDone && !films.length);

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

  if (waitingForFilms) {
    return (
      <section className="content-section space-y-4">
        <div className="h-8 w-56 animate-pulse rounded-lg bg-white/10" />
        <GridSkeleton count={14} />
      </section>
    );
  }

  return (
    <section className="content-section space-y-4">
      <h1 className="text-2xl font-semibold text-white">{formatListName(header?.name || 'Letterboxd list')}</h1>
      <p className="text-sm text-white/60">{header?.owner || owner} · {header?.movieCount || header?.expectedCount || films.length} films</p>
      {header?.description ? <p className="line-clamp-2 max-w-3xl text-sm text-white/70">{header.description}</p> : null}
      {liveError && !films.length ? (
        <button type="button" className="rounded-full bg-white/10 px-4 py-2 text-sm" onClick={() => window.location.reload()}>Retry</button>
      ) : null}
      {liveError && films.length ? <p className="text-xs text-white/50">Showing saved copy</p> : null}
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
        {films.map((film) => {
          const slug = film.slug || film.letterboxdSlug;
          const match = matches[slug] || (film.tmdbId ? { tmdbId: film.tmdbId, mediaType: film.mediaType || 'Movie', posterPath: film.poster_path, confidence: 'high' } : null);
          const card = match ? filmCard(film, match) : null;
          if (card?.poster_path && ['exact', 'high', 'medium'].includes(match.confidence)) {
            return <ContentCard key={`lb-${slug}`} item={card} />;
          }
          return (
            <button key={`lb-${slug}`} type="button" onClick={() => openFilm(film)} aria-label={film.title || 'Film'} className="aspect-[2/3] animate-pulse rounded-xl bg-white/5" />
          );
        })}
        {!films.length && previewItems.map((item, index) => (
          <div key={`preview-${item.id || index}`} className="aspect-[2/3] overflow-hidden rounded-xl bg-white/5">
            <img src={imageUrl(item.poster_path, 'w342')} alt="" className="h-full w-full object-cover" />
          </div>
        ))}
      </div>
      {!LETTERBOXD_LIVE && scraped.hasNextPage ? (
        <button type="button" className="rounded-full bg-white/10 px-4 py-2 text-sm" onClick={() => scraped.fetchNextPage()}>Load more</button>
      ) : null}
    </section>
  );
}
