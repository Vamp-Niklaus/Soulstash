import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client.js';
import { getKartoonsSeason, mergeKartoonsSeason } from '../api/kartoonsMerge.js';
import { getLastWatchedForSeries, getLastViewedEpisode } from '../utils/watchProgress.js';

export function useSeasonDetails(id, type, content) {
  const queryClient = useQueryClient();
  const [selectedSeason, setSelectedSeasonState] = useState(null);
  const manualSeasonRef = useRef(false);

  const setSelectedSeason = useCallback((seasonNum) => {
    manualSeasonRef.current = true;
    setSelectedSeasonState(seasonNum);
  }, []);

  useEffect(() => {
    manualSeasonRef.current = false;
  }, [id]);

  const seasons = content?.seasons;

  useEffect(() => {
    if (type !== 'series' || !Array.isArray(seasons) || !seasons.length) {
      setSelectedSeasonState(null);
      return;
    }

    const resolveSeason = () => {
      const lastWatched = getLastWatchedForSeries(id) || getLastViewedEpisode(id);
      const targetSeasonNum = lastWatched?.seasonNumber != null ? Number(lastWatched.seasonNumber) : null;
      const matchedSeason = targetSeasonNum != null
        ? seasons.find((s) => Number(s.season_number) === targetSeasonNum)
        : null;

      return (
        matchedSeason?.season_number ??
        seasons.find((s) => Number(s.season_number) > 0)?.season_number ??
        seasons[0]?.season_number ??
        null
      );
    };

    // Seasons can change after the first render (Kartoons seasons are merged in later);
    // keep a season the user picked as long as it is still listed.
    setSelectedSeasonState((current) => {
      const stillListed = current != null && seasons.some((s) => Number(s.season_number) === Number(current));
      return manualSeasonRef.current && stillListed ? current : resolveSeason();
    });

    const handleSyncUpdate = () => {
      if (!manualSeasonRef.current) {
        const synced = resolveSeason();
        if (synced != null) setSelectedSeasonState(synced);
      }
    };

    window.addEventListener('soulstash:continue-watching-updated', handleSyncUpdate);
    window.addEventListener('soulstash:last-viewed-updated', handleSyncUpdate);
    return () => {
      window.removeEventListener('soulstash:continue-watching-updated', handleSyncUpdate);
      window.removeEventListener('soulstash:last-viewed-updated', handleSyncUpdate);
    };
  }, [type, seasons, id]);

  const seriesTitle = content?.name || content?.title || content?.original_name || '';
  const originalTitle = content?.original_name || '';
  const seriesYear = content?.first_air_date ? Number(String(content.first_air_date).slice(0, 4)) || 0 : 0;

  const buildSeasonFetcher = useCallback(
    (seasonNum) => ({ signal }) => apiFetch(`/api/series/${id}/season/${seasonNum}`, { signal }),
    [id]
  );

  const {
    data: seasonDetailsData,
    isLoading: tmdbSeasonLoading
  } = useQuery({
    queryKey: ['season', type, id, selectedSeason],
    queryFn: buildSeasonFetcher(selectedSeason),
    enabled: type === 'series' && selectedSeason !== null,
    staleTime: 30 * 60 * 1000,
    retry: 2,
    retryDelay: 1500,
  });

  const {
    data: kartoonsSeason,
    isLoading: kartoonsSeasonLoading
  } = useQuery({
    queryKey: ['kartoonsSeason', id, selectedSeason, seriesTitle, originalTitle, seriesYear, content?.kartoons_slug || '', content?.poster_path || ''],
    queryFn: () => getKartoonsSeason({
      names: [seriesTitle, originalTitle],
      year: seriesYear,
      seasonNumber: selectedSeason,
      posterPath: content?.poster_path || '',
      slug: content?.kartoons_slug || ''
    }),
    enabled: type === 'series' && selectedSeason !== null && Boolean(seriesTitle),
    staleTime: 30 * 60 * 1000,
    retry: 1,
  });

  // Prefetch all other seasons in the background so switching seasons is instant
  useEffect(() => {
    if (type !== 'series' || !id || !Array.isArray(seasons) || selectedSeason === null) return undefined;
    let cancelled = false;
    const otherSeasons = seasons
      .map((s) => Number(s?.season_number))
      .filter((n) => Number.isFinite(n) && n > 0 && n !== Number(selectedSeason));

    if (!otherSeasons.length) return undefined;

    const timer = window.setTimeout(async () => {
      const BATCH_SIZE = 3;
      for (let i = 0; i < otherSeasons.length; i += BATCH_SIZE) {
        if (cancelled) return;
        const batch = otherSeasons.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map((sNum) =>
            queryClient.prefetchQuery({
              queryKey: ['season', type, id, sNum],
              queryFn: buildSeasonFetcher(sNum),
              staleTime: 30 * 60 * 1000,
            }).catch(() => {})
          )
        );
      }
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [type, id, seasons, selectedSeason, buildSeasonFetcher, queryClient]);

  const seasonDetails = useMemo(
    () => mergeKartoonsSeason(seasonDetailsData, kartoonsSeason, selectedSeason) || null,
    [seasonDetailsData, kartoonsSeason, selectedSeason]
  );

  // A season that only exists on Kartoons has no TMDB episodes; wait for Kartoons before showing it.
  const seasonLoading = tmdbSeasonLoading || Boolean(seasonDetailsData?.tmdb_missing && kartoonsSeasonLoading);

  return { selectedSeason, setSelectedSeason, seasonDetails, seasonLoading };
}
