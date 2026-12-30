import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams, Link, useLocation, useNavigate } from 'react-router-dom';
import { fetchKartoonsEpisodes, fetchKartoonsMovieDetail, fetchKartoonsShowDetail } from '../../api/kartoons.js';
import { apiFetch } from '../../api/client.js';
import { getTmdbSearchTitles, rankTmdbMatchesForKartoon } from '../../utils/kartoonsSearch.js';
import { useMediaAction } from '../../hooks/useMediaAction.js';
import { DetailHero } from './DetailHero.jsx';
import { SeasonEpisodeSection } from './SeasonEpisodeSection.jsx';
import { SectionHeader } from '../../components/ui/SectionHeader.jsx';
import { DetailStat } from '../../components/ui/Cards/DetailStat.jsx';
import { DetailPageSkeleton } from '../../components/ui/Skeletons/index.js';
import { VideoPlayerModal } from '../../components/player/VideoPlayerModal.jsx';
import { PlayerErrorBoundary } from '../../components/player/PlayerErrorBoundary.jsx';
import { SaveToCollectionModal } from '../../components/ui/Modals/SaveToCollectionModal.jsx';
import { CollectionFormModal } from '../../components/ui/Modals/CollectionFormModal.jsx';
import { ContentCard } from '../../components/ui/Cards/ContentCard.jsx';
import { toast } from '../../utils/toast.js';
import { createEmptyCollectionDraft } from '../../utils/formatters.js';
import {
  getLastWatchedForSeries,
  getLastViewedEpisode,
  getSeriesHeroTarget,
  saveLastViewedEpisode,
  getSavedProgress,
  markEpisodeWatched,
  saveNextEpisodeProgress
} from '../../utils/watchProgress.js';
import { HOME_GRID_CLASS } from '../../utils/constants.js';

const GENRE_TAG_MAP = {
  family: 10751,
  comedy: 35,
  animation: 16,
  'science fiction': 878,
  'sci-fi': 878,
  adventure: 12,
  action: 28,
  fantasy: 14,
  kids: 10762
};

function getTagGenreUrl(tag) {
  const norm = String(tag || '').trim().toLowerCase();
  const genreId = GENRE_TAG_MAP[norm];
  if (genreId) return `/genre/${genreId}/${encodeURIComponent(tag)}`;
  return `/genre/${encodeURIComponent(norm)}/${encodeURIComponent(tag)}`;
}

export function KartoonDetailPage() {
  const { slug = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const contentKindHint = searchParams.get('type') === 'movie' ? 'movie' : 'series';
  const [show, setShow] = useState(null);
  const [contentKind, setContentKind] = useState('series');
  const [seasonNumber, setSeasonNumber] = useState(1);
  const [episodes, setEpisodes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [error, setError] = useState('');
  const [playerRequest, setPlayerRequest] = useState(null);
  const [tmdbMatch, setTmdbMatch] = useState(null);
  const autoPlayTriggeredRef = useRef(false);

  const seasonScrollerRef = useRef(null);
  const episodeScrollerRef = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setShow(null);
    setTmdbMatch(null);
    setEpisodes([]);
    setPlayerRequest(null);
    setContentKind(contentKindHint);

    const loadTitle = async () => {
      const loaders = contentKindHint === 'movie'
        ? [
            ['movie', fetchKartoonsMovieDetail],
            ['series', fetchKartoonsShowDetail]
          ]
        : [
            ['series', fetchKartoonsShowDetail],
            ['movie', fetchKartoonsMovieDetail]
          ];
      let lastError = null;
      try {
        for (const [kind, loader] of loaders) {
          try {
            const item = await loader(slug, { signal: controller.signal });
            if (controller.signal.aborted) return;
            setContentKind(kind);
            setShow(item);
            if (kind === 'series') {
              const seasons = Array.isArray(item.seasons) ? item.seasons : [];
              const lastWatched = getLastWatchedForSeries(slug) || getLastWatchedForSeries(`kartoons-${slug}`) || getLastViewedEpisode(slug);
              const targetSeasonNum = lastWatched?.seasonNumber != null ? Number(lastWatched.seasonNumber) : null;
              const matchedSeason = targetSeasonNum != null
                ? seasons.find((s) => Number(s.seasonNumber) === targetSeasonNum)
                : null;
              const firstSeason = matchedSeason ? Number(matchedSeason.seasonNumber) : (Number(seasons[0]?.seasonNumber) || 1);
              setSeasonNumber(firstSeason);
            }
            document.title = `${item.title || 'Kartoons'} | Soulstash`;
            return;
          } catch (requestError) {
            if (controller.signal.aborted || requestError?.name === 'AbortError') return;
            lastError = requestError;
          }
        }
        if (!controller.signal.aborted) {
          setError(lastError?.message || 'Unable to load this Kartoons title.');
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };

    loadTitle();
    return () => controller.abort();
  }, [slug, contentKindHint]);

  // Background TMDB pairing match & seamless redirection.
  // Uses the shared Kartoons matcher (aliases, originalTitle, year +/-1) and tries alternate
  // spellings, so titles like Haddi/Hadi Mera Buddy still pair. Every attempt is logged.
  useEffect(() => {
    if (!show?.title) return undefined;
    const queries = getTmdbSearchTitles(show.title);
    if (!queries.length) return undefined;

    const controller = new AbortController();
    const kind = contentKind === 'movie' ? 'movie' : 'series';
    const MIN_MATCH_SCORE = 0.75;

    (async () => {
      const tried = [];
      for (const q of queries) {
        if (controller.signal.aborted) return;
        let results = [];
        try {
          const res = await apiFetch(`/api/search?q=${encodeURIComponent(q)}&type=content&limit=10`, { signal: controller.signal });
          results = Array.isArray(res?.results) ? res.results : [];
        } catch (err) {
          if (controller.signal.aborted || err?.name === 'AbortError') return;
          tried.push({ query: q, error: err?.message || String(err) });
          continue;
        }

        const best = rankTmdbMatchesForKartoon(show, results, kind)[0];
        tried.push({
          query: q,
          results: results.length,
          best: best ? { id: best.result.id, title: best.result.title, year: best.result.release_year || best.result.release_date, score: best.score } : null
        });

        if (best && best.score >= MIN_MATCH_SCORE) {
          const match = best.result;
          console.info('[Soulstash Kartoon Detail] Merging Kartoons title with TMDB content:', {
            kartoonSlug: slug,
            tmdbId: match.id,
            kind,
            score: best.score,
            query: q
          });
          setTmdbMatch(match);
          navigate(`/${kind}/${match.id}`, {
            replace: true,
            state: {
              kartoonsSlug: slug,
              ...location.state
            }
          });
          return;
        }
      }
      console.warn('[Soulstash Kartoon Detail] No TMDB match found for Kartoons title', {
        slug,
        title: show.title,
        year: show.startYear || show.releaseYear || null,
        kind,
        tried
      });
    })();

    return () => controller.abort();
  }, [show, contentKind, slug, navigate, location.state]);


  useEffect(() => {
    if (!show || contentKind !== 'series' || !seasonNumber) return undefined;
    const controller = new AbortController();
    setEpisodesLoading(true);
    setEpisodes([]);
    fetchKartoonsEpisodes(slug, seasonNumber, { signal: controller.signal })
      .then((list) => setEpisodes(list))
      .catch((requestError) => {
        if (requestError?.name !== 'AbortError') setEpisodes([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setEpisodesLoading(false);
      });
    return () => controller.abort();
  }, [show, slug, seasonNumber, contentKind]);

  const seasonsList = useMemo(() => {
    const values = (show?.seasons || [])
      .map((season) => Number(season.seasonNumber))
      .filter((number) => Number.isInteger(number) && number > 0);
    const unique = [...new Set(values)].sort((a, b) => a - b);
    return unique.map((num) => ({
      id: num,
      season_number: num,
      name: `Season ${num}`,
      episode_count: Number((show?.seasons || []).find((s) => Number(s.seasonNumber) === num)?.episodeCount || 0)
    }));
  }, [show?.seasons]);

  const content = useMemo(() => {
    if (!show) return null;
    const isMovie = contentKind === 'movie';
    return {
      id: `kartoons-${slug}`,
      media_type: isMovie ? 'Movie' : 'Series',
      title: show.title,
      name: show.title,
      backdrop_path: show.coverImage || show.image,
      poster_path: show.image || show.coverImage,
      images: {
        posters: [{ file_path: show.image || show.coverImage }],
        backdrops: [{ file_path: show.coverImage || show.image }]
      },
      overview: show.description,
      vote_average: show.rating,
      first_air_date: !isMovie && show.startYear ? `${show.startYear}-01-01` : '',
      release_date: isMovie && show.startYear ? `${show.startYear}-01-01` : '',
      number_of_seasons: isMovie ? 0 : (seasonsList.length || 1),
      number_of_episodes: isMovie ? 0 : (show.episodeCount || seasonsList.reduce((acc, s) => acc + (s.episode_count || 0), 0) || episodes.length),
      seasons: isMovie ? [] : (seasonsList.length ? seasonsList : [{ season_number: 1, name: 'Season 1', id: 1 }]),
      genres: (show.tags || []).map((t) => ({ id: t, name: t })),
      status: show.status || (isMovie ? 'Released' : 'Ended')
    };
  }, [show, slug, seasonsList, episodes.length, contentKind]);

  const effectiveId = tmdbMatch?.id ? tmdbMatch.id : `kartoons-${slug}`;
  const effectiveContent = useMemo(() => {
    if (!content) return null;
    if (tmdbMatch?.id) {
      return {
        ...content,
        id: tmdbMatch.id,
        tmdbId: tmdbMatch.id,
        media_type: contentKind === 'movie' ? 'Movie' : 'Series'
      };
    }
    return content;
  }, [content, tmdbMatch, contentKind]);

  const {
    status,
    saveModalOpen,
    setSaveModalOpen,
    createModalOpen,
    setCreateModalOpen,
    createDraft,
    setCreateDraft,
    createLoading,
    pendingAction,
    collections,
    toggleWatched,
    toggleWatchlist,
    handleToggleCustomCollection,
    handleCreateCustomCollection
  } = useMediaAction(effectiveId, contentKind, effectiveContent);

  const meta = useMemo(() => {
    if (!show) return [];
    return [
      contentKind === 'movie' ? 'Movie' : 'Series',
      show.startYear ? String(show.startYear) : '',
      show.rating ? `★ ${Number(show.rating).toFixed(1)}` : '',
      'Hindi'
    ].filter(Boolean);
  }, [show, contentKind]);

  const seasonDetails = useMemo(() => {
    return {
      name: `Season ${seasonNumber}`,
      episodes: (episodes || []).map((ep) => ({
        id: ep._id,
        _id: ep._id,
        name: ep.title || `Episode ${ep.episodeNumber}`,
        episode_number: Number(ep.episodeNumber),
        season_number: Number(seasonNumber),
        overview: ep.description || '',
        still_path: ep.thumbnail || ep.image || show?.coverImage || show?.image || '',
        air_date: ep.airDate || ''
      }))
    };
  }, [episodes, seasonNumber, show]);

  const handlePlayEpisode = useCallback((ep) => {
    if (!show || contentKind !== 'series') return;
    const epNum = Number(ep?.episode_number || ep?.episodeNumber || 1);
    const sNum = Number(ep?.season_number || seasonNumber || 1);
    saveLastViewedEpisode(slug, sNum, epNum);
    const posterVal = show.poster || show.image || show.coverImage || '';
    const backdropVal = show.backdrop || posterVal;
    setPlayerRequest({
      mediaType: 'series',
      tmdbId: tmdbMatch?.id ? tmdbMatch.id : `kartoons-${slug}`,
      seasonNumber: sNum,
      episodeNumber: epNum,
      title: `${show.title} S${sNum}E${epNum}`,
      seriesTitle: show.title,
      year: show.startYear,
      kartoonsSlug: slug,
      kartoonsEpisodeId: ep?.id || ep?._id,
      isKartoons: true,
      poster_path: posterVal,
      backdrop_path: backdropVal,
      image: posterVal,
      seasonEpisodeCount: episodes?.length || null,
      seasons: seasonsList,
      seasonEpisodes: seasonDetails?.episodes || null
    });
  }, [show, slug, seasonNumber, tmdbMatch, contentKind, episodes?.length, seasonsList, seasonDetails?.episodes]);

  const handlePlayClick = useCallback((customResumeTime = null, customSeason = null, customEpisode = null) => {
    if (!show) return;
    const posterVal = show.poster || show.image || show.coverImage || '';
    const backdropVal = show.backdrop || posterVal;
    if (contentKind === 'movie') {
      const resume = customResumeTime != null ? customResumeTime : (getSavedProgress({ kartoons_slug: slug })?.currentTime || 0);
      setPlayerRequest({
        mediaType: 'movie',
        tmdbId: tmdbMatch?.id ? tmdbMatch.id : `kartoons-${slug}`,
        title: show.title,
        year: show.startYear,
        kartoonsSlug: slug,
        isKartoons: true,
        poster_path: posterVal,
        backdrop_path: backdropVal,
        image: posterVal,
        resumeTime: resume
      });
      return;
    }
    const lastWatched = getLastWatchedForSeries(slug);
    const targetSeason = customSeason != null
      ? Number(customSeason)
      : (lastWatched?.seasonNumber != null ? Number(lastWatched.seasonNumber) : Number(seasonNumber || 1));
    const targetEp = customEpisode != null
      ? Number(customEpisode)
      : (lastWatched?.episodeNumber != null ? Number(lastWatched.episodeNumber) : Number(seasonDetails?.episodes?.[0]?.episode_number || 1));
    const resume = customResumeTime != null ? customResumeTime : (lastWatched?.currentTime || 0);

    if (targetSeason !== seasonNumber) {
      setSeasonNumber(targetSeason);
    }

    setPlayerRequest({
      mediaType: 'series',
      tmdbId: tmdbMatch?.id ? tmdbMatch.id : `kartoons-${slug}`,
      seasonNumber: targetSeason,
      episodeNumber: targetEp,
      title: `${show.title} S${targetSeason}E${targetEp}`,
      seriesTitle: show.title,
      year: show.startYear,
      kartoonsSlug: slug,
      kartoonsEpisodeId: lastWatched?.kartoons_episode_id || seasonDetails?.episodes?.[0]?.id || '',
      isKartoons: true,
      poster_path: posterVal,
      backdrop_path: backdropVal,
      image: posterVal,
      resumeTime: resume,
      seasonEpisodeCount: Number(seasonNumber) === targetSeason ? (episodes?.length || null) : null,
      seasons: seasonsList,
      seasonEpisodes: Number(seasonNumber) === targetSeason ? (seasonDetails?.episodes || null) : null
    });
  }, [show, slug, seasonNumber, seasonDetails, tmdbMatch, contentKind, episodes?.length, seasonsList]);

  const playerNextEpisodeInfo = useMemo(() => {
    const req = playerRequest;
    if (!req || req.mediaType !== 'series' || contentKind !== 'series') return null;
    const curSeason = Number(req.seasonNumber || 1);
    const curEp = Number(req.episodeNumber || 1);
    const nextEpNum = curEp + 1;

    if (Number(seasonNumber) === curSeason && Array.isArray(episodes) && episodes.length > 0) {
      const match = episodes.find((ep) => Number(ep?.episodeNumber ?? ep?.episode_number) === nextEpNum);
      if (!match) return null;
      return { season: curSeason, episode: nextEpNum, episodeObj: match, episodeCount: episodes.length };
    }

    const matchedSeasonMeta = seasonsList.find((s) => Number(s.season_number) === curSeason);
    const count = Number(req.seasonEpisodeCount || matchedSeasonMeta?.episode_count || 0);
    if (count > 0 && nextEpNum <= count) {
      return { season: curSeason, episode: nextEpNum, episodeObj: null, episodeCount: count };
    }
    return null;
  }, [playerRequest, contentKind, seasonNumber, episodes, seasonsList]);

  const handlePlayerNextEpisode = useCallback(() => {
    if (!playerNextEpisodeInfo || !playerRequest || !show) return;
    const { season, episode, episodeObj, episodeCount } = playerNextEpisodeInfo;
    const req = playerRequest;
    const curSeason = Number(req.seasonNumber || season);
    const curEp = Number(req.episodeNumber || 1);
    const seriesKey = req.tmdbId || `kartoons-${slug}`;

    markEpisodeWatched(seriesKey, curSeason, curEp);
    saveLastViewedEpisode(slug, season, episode);
    saveNextEpisodeProgress(req, season, episode);

    const posterVal = show.poster || show.image || show.coverImage || '';
    const backdropVal = show.backdrop || posterVal;

    setPlayerRequest({
      mediaType: 'series',
      tmdbId: tmdbMatch?.id ? tmdbMatch.id : `kartoons-${slug}`,
      seasonNumber: season,
      episodeNumber: episode,
      episodeTitle: episodeObj?.title || episodeObj?.name || '',
      title: `${show.title} S${season}E${episode}`,
      seriesTitle: show.title,
      year: show.startYear,
      kartoonsSlug: slug,
      kartoonsEpisodeId: episodeObj?.id || episodeObj?._id || '',
      isKartoons: true,
      poster_path: posterVal,
      backdrop_path: backdropVal,
      image: posterVal,
      resumeTime: 0,
      seasonEpisodeCount: episodeCount || req.seasonEpisodeCount || null,
      seasons: seasonsList,
      seasonEpisodes: Number(seasonNumber) === season ? (seasonDetails?.episodes || null) : req.seasonEpisodes
    });
  }, [playerNextEpisodeInfo, playerRequest, show, slug, tmdbMatch, seasonsList, seasonNumber, seasonDetails?.episodes]);

  useEffect(() => {
    if (autoPlayTriggeredRef.current || !show) return;
    if (location.state?.autoPlay) {
      autoPlayTriggeredRef.current = true;
      try {
        const nextState = { ...(location.state || {}), autoPlay: false };
        window.history.replaceState({ ...window.history.state, usr: nextState }, '');
      } catch (_) {}
      handlePlayClick(
        location.state.resumeTime,
        location.state.seasonNumber,
        location.state.episodeNumber
      );
    }
  }, [show, location.state, handlePlayClick]);

  const relatedItems = useMemo(() => {
    const rawList = Array.isArray(show?.related) ? show.related : [];
    return rawList.map((item, idx) => ({
      id: `kartoons-${item.slug || item._id || idx}`,
      slug: item.slug,
      kartoons_slug: item.slug,
      is_kartoons: true,
      media_type: item.type === 'movie' ? 'Movie' : 'Series',
      title: item.title,
      name: item.title,
      poster_path: item.image,
      image: item.image,
      vote_average: item.rating,
      release_date: item.releaseYear ? `${item.releaseYear}-01-01` : null,
      first_air_date: item.releaseYear ? `${item.releaseYear}-01-01` : null
    })).filter((item) => item.poster_path && item.slug);
  }, [show?.related]);

  const [progressTick, setProgressTick] = useState(0);
  useEffect(() => {
    const bump = () => setProgressTick((t) => t + 1);
    window.addEventListener('watch-progress-updated', bump);
    window.addEventListener('soulstash:continue-watching-updated', bump);
    window.addEventListener('soulstash:last-viewed-updated', bump);
    window.addEventListener('soulstash:watched-episodes-updated', bump);
    return () => {
      window.removeEventListener('watch-progress-updated', bump);
      window.removeEventListener('soulstash:continue-watching-updated', bump);
      window.removeEventListener('soulstash:last-viewed-updated', bump);
      window.removeEventListener('soulstash:watched-episodes-updated', bump);
    };
  }, []);

  const heroPlayLabel = useMemo(() => {
    void progressTick;
    if (contentKind === 'movie') {
      const saved = getSavedProgress({ kartoons_slug: slug });
      return saved && Number(saved.currentTime || 0) > 30 ? 'Resume' : 'Watch Now';
    }
    const target = getSeriesHeroTarget(slug, show?.seasons);
    if (target.entry || target.mode === 'next') return target.label;
    return getSeriesHeroTarget(`kartoons-${slug}`, show?.seasons).label;
  }, [contentKind, slug, show?.seasons, progressTick]);

  if (loading) {
    return <DetailPageSkeleton type="series" />;
  }

  if (error || !show || !content) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-14 text-center">
        <p className="text-white/65">{error || 'Kartoons title not found.'}</p>
        <button
          type="button"
          className="mt-5 rounded-full bg-white/10 px-5 py-2 text-white hover:bg-white/20"
          onClick={() => window.history.back()}
        >
          Go back
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-10">
      {/* 1. Hero — backdrop, poster, metadata, action buttons, play button */}
      <DetailHero
        content={effectiveContent}
        type={contentKind}
        title={show.title}
        meta={meta}
        status={status}
        pendingAction={pendingAction}
        directorStat={<DetailStat label="Category" value={show.category || 'Animation'} />}
        countryLabel="India"
        languageName="Hindi"
        ageRatingLabel="U"
        onToggleWatched={toggleWatched}
        onToggleWatchlist={toggleWatchlist}
        onOpenSaveModal={() => setSaveModalOpen(true)}
        onPlay={() => handlePlayClick()}
        playLabel={heroPlayLabel}
        isPlayerOpen={!!playerRequest}
      />

      {/* 2. Overview + genres */}
      <section className="content-section relative z-10">
        <div className="rounded-[28px] border border-white/8 bg-[rgba(12,12,12,0.72)] p-5 md:p-6">
          <SectionHeader title="Overview" />
          <p className="mt-4 text-[14px] leading-[22px] text-[#B3B3B3] md:text-[16px] md:leading-[26px]">
            {show.description || 'No overview available yet.'}
          </p>
          {Array.isArray(show.tags) && show.tags.length > 0 && (
            <div className="mt-5 flex flex-wrap gap-2">
              {show.tags.map((tag) => (
                <Link
                  key={tag}
                  to={getTagGenreUrl(tag)}
                  className="inline-flex items-center rounded-full border border-white/10 bg-white/[0.04] px-3.5 py-1.5 text-sm text-[#d8d8d8] transition-colors hover:border-white/30 hover:bg-white/[0.1] hover:text-white"
                >
                  {tag}
                </Link>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 3. Seasons & Episodes */}
      {contentKind === 'series' && (
        <SeasonEpisodeSection
          content={content}
          selectedSeason={seasonNumber}
          setSelectedSeason={setSeasonNumber}
          seasonDetails={seasonDetails}
          seasonLoading={episodesLoading}
          seasonScrollerRef={seasonScrollerRef}
          episodeScrollerRef={episodeScrollerRef}
          onPlayEpisode={handlePlayEpisode}
        />
      )}

      {/* 4. Similar / Related Content */}
      {relatedItems.length > 0 && (
        <section className="content-section relative z-10">
          <SectionHeader title="Similar Content" />
          <div className={HOME_GRID_CLASS}>
            {relatedItems.map((item, index) => (
              <ContentCard
                key={`related-${item.slug || index}`}
                item={item}
                data-card
              />
            ))}
          </div>
        </section>
      )}

      {/* 5. Video player */}
      {playerRequest && (
        <PlayerErrorBoundary onClose={() => setPlayerRequest(null)}>
          <VideoPlayerModal
            request={playerRequest}
            hasNextEpisode={Boolean(playerNextEpisodeInfo)}
            onNextEpisode={handlePlayerNextEpisode}
            onClose={() => setPlayerRequest(null)}
          />
        </PlayerErrorBoundary>
      )}

      {/* 5. Modals for Collection Saving */}
      <SaveToCollectionModal
        open={saveModalOpen}
        onClose={() => setSaveModalOpen(false)}
        collections={collections}
        contentId={effectiveId}
        onToggleCollection={handleToggleCustomCollection}
        onCreateNew={() => {
          setSaveModalOpen(false);
          setCreateModalOpen(true);
        }}
      />

      <CollectionFormModal
        open={createModalOpen}
        onClose={() => {
          setCreateModalOpen(false);
          setCreateDraft(createEmptyCollectionDraft());
        }}
        values={createDraft}
        onChange={setCreateDraft}
        onSubmit={handleCreateCustomCollection}
        saving={createLoading}
      />
    </div>
  );
}
