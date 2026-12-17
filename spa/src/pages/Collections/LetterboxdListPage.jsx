import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ContentCard } from '../../components/ui/Cards/ContentCard.jsx';
import { toast } from '../../utils/toast.js';
import { mediaRoute } from '../../utils/formatters.js';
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
  const seed = location.state?.card || null;
  const [liveFilms, setLiveFilms] = useState([]);
  const [matches, setMatches] = useState({});
  const [liveError, setLiveError] = useState('');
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
        const started = performance.now();
        matchLetterboxdFilms(films, (slug, match) => {
          if (!cancelled) setMatches((prev) => ({ ...prev, [slug]: match }));
        }, controller.signal).then(() => {
          console.info('[LB] matched', films.length, Math.round(performance.now() - started));
        });
      })
      .catch((error) => {
        if (!cancelled) setLiveError(error?.message || 'Could not open this list');
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [owner, listSlug]);

  const films = LETTERBOXD_LIVE && liveFilms.length ? liveFilms : savedFilms;
  const unavailableOnWeb = !LETTERBOXD_LIVE && header && header.isComplete === false;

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

  return (
    <section className="content-section space-y-4">
      <h1 className="text-2xl font-semibold text-white">{header?.name || 'Letterboxd list'}</h1>
      <p className="text-sm text-white/60">{header?.owner || owner} · {header?.movieCount || header?.expectedCount || films.length} films</p>
      {header?.description ? <p className="max-w-3xl text-sm text-white/70">{header.description}</p> : null}
      {unavailableOnWeb ? <p className="text-sm text-white/80">This list is available in the Soulstash app.</p> : null}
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
            <button key={`lb-${slug}`} type="button" onClick={() => openFilm(film)} className="aspect-[2/3] rounded-xl bg-white/5 p-3 text-left text-xs text-white/80">
              {busySlug === slug ? 'Matching…' : film.title}
              {film.releaseYear ? <div className="mt-1 text-white/45">{film.releaseYear}</div> : null}
            </button>
          );
        })}
      </div>
      {!LETTERBOXD_LIVE && scraped.hasNextPage ? (
        <button type="button" className="rounded-full bg-white/10 px-4 py-2 text-sm" onClick={() => scraped.fetchNextPage()}>Load more</button>
      ) : null}
    </section>
  );
}
