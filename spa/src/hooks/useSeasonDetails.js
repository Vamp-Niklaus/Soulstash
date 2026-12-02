import { useState, useEffect, useRef, useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client.js';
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

  useEffect(() => {
    if (type !== 'series' || !Array.isArray(content?.seasons) || !content.seasons.length) {
      setSelectedSeasonState(null);
      return;
    }

    const resolveSeason = () => {
      const seriesId = id || content?.id;
      const lastWatched = getLastWatchedForSeries(seriesId) || getLastViewedEpisode(seriesId);
      const targetSeasonNum = lastWatched?.seasonNumber != null ? Number(lastWatched.seasonNumber) : null;
      const matchedSeason = targetSeasonNum != null
        ? content.seasons.find((s) => Number(s.season_number) === targetSeasonNum)
        : null;

      return (
        matchedSeason?.season_number ??
        content.seasons.find((s) => Number(s.season_number) > 0)?.season_number ??
        content.seasons[0]?.season_number ??
        null
      );
    };

    setSelectedSeasonState(resolveSeason());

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
  }, [type, content, id]);

  const seriesTitle = content?.name || content?.title || content?.original_name || '';
  const seriesYear = content?.first_air_date ? String(content.first_air_date).slice(0, 4) : '';

  const buildSeasonFetcher = useCallback((seasonNum) => () => {
    const params = new URLSearchParams();
    if (seriesTitle) params.set('title', seriesTitle);
    if (seriesYear) params.set('year', seriesYear);
    const q = params.toString();
    return apiFetch(`/api/series/${id}/season/${seasonNum}${q ? `?${q}` : ''}`);
  }, [id, seriesTitle, seriesYear]);

  const {
    data: seasonDetailsData,
    isLoading: seasonLoading
  } = useQuery({
    queryKey: ['season', type, id, selectedSeason, seriesTitle],
    queryFn: buildSeasonFetcher(selectedSeason),
    enabled: type === 'series' && selectedSeason !== null,
    staleTime: 30 * 60 * 1000,
    retry: 2,
    retryDelay: 1500,
  });

  // Prefetch all other seasons in the background so switching seasons is instant
  useEffect(() => {
    if (type !== 'series' || !id || !Array.isArray(content?.seasons) || selectedSeason === null) return undefined;
    let cancelled = false;
    const otherSeasons = content.seasons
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
              queryKey: ['season', type, id, sNum, seriesTitle],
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
  }, [type, id, content?.seasons, selectedSeason, seriesTitle, buildSeasonFetcher, queryClient]);

  const seasonDetails = seasonDetailsData || null;

  return { selectedSeason, setSelectedSeason, seasonDetails, seasonLoading };
}
