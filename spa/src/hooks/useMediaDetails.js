import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client.js';
import { findScrapedKartoon, getKartoonsSeriesExtras, mergeKartoonsIntoSeries } from '../api/kartoonsMerge.js';
import { getValidImdbRating } from '../utils/formatters.js';

export function useMediaDetails(id, type) {
  const isTitle = type === 'movie' || type === 'series';

  const {
    data: detailData,
    isLoading: loading,
    error: loadErrorObj
  } = useQuery({
    queryKey: ['detail', type, id],
    queryFn: async ({ signal }) => {
      let detailPath;
      if (type === 'movie') detailPath = `/api/movies/${id}`;
      else if (type === 'person') detailPath = `/api/people/${id}`;
      else detailPath = `/api/series/${id}`;
      
      const detailResult = await apiFetch(detailPath, { signal });

      if (detailResult?.id && type !== 'person') {
        // Guarantee images (backdrops & posters) are always present even if parent response lacked them
        if (!detailResult.images?.backdrops?.length || !detailResult.images?.posters?.length) {
          try {
            const imgEndpoint = type === 'series' ? `/api/series/${id}/images` : `/api/movies/${id}/images`;
            const imgData = await apiFetch(imgEndpoint, { signal });
            if (imgData && (imgData.backdrops || imgData.posters)) {
              detailResult.images = {
                ...(detailResult.images || {}),
                backdrops: imgData.backdrops || detailResult.images?.backdrops || [],
                posters: imgData.posters || detailResult.images?.posters || []
              };
            }
          } catch (e) {}
        }
      }
      return detailResult;
    },
    staleTime: 15 * 60 * 1000,
    retry: 2,
    retryDelay: 1500,
  });

  const detailImdbId = detailData?.imdb_id || detailData?.external_ids?.imdb_id || '';

  // IMDb rating is resolved by the backend after the TMDB detail has rendered.
  const { data: ratingData } = useQuery({
    queryKey: ['detailRating', type, id],
    queryFn: async ({ signal }) => {
      const payload = await apiFetch('/api/ratings/imdb/enrich', {
        method: 'POST',
        body: JSON.stringify({
          items: [{
            id: Number(id),
            media_type: type === 'series' ? 'Series' : 'Movie',
            imdb_id: detailImdbId,
            vote_average: detailData?.vote_average
          }]
        }),
        signal
      });
      const enriched = Array.isArray(payload?.items) ? payload.items[0] : null;
      return {
        imdb_rating: getValidImdbRating(enriched?.imdb_rating),
        imdb_id: enriched?.imdb_id || enriched?.imdbID || ''
      };
    },
    enabled: isTitle && Boolean(detailData?.id),
    staleTime: 6 * 60 * 60 * 1000,
    retry: 1,
  });

  // Scraped Kartoons catalog only. Runs for a direct, shared, or collection open
  // that has not already been paired with a Kartoons title.
  const { data: kartoonsExtras } = useQuery({
    queryKey: ['kartoonsSeries', id, detailData?.name || '', detailData?.first_air_date || '', detailData?.poster_path || ''],
    queryFn: () => getKartoonsSeriesExtras(detailData),
    enabled: type === 'series' && Boolean(detailData?.id),
    staleTime: 30 * 60 * 1000,
    retry: 1,
  });

  const { data: kartoonsMovie } = useQuery({
    queryKey: ['kartoonsMovie', id, detailData?.title || '', detailData?.release_date || '', detailData?.poster_path || ''],
    queryFn: () => findScrapedKartoon(detailData, 'movie'),
    enabled: type === 'movie' && Boolean(detailData?.id) && !detailData?.kartoons_slug,
    staleTime: 30 * 60 * 1000,
    retry: 1,
  });

  const content = useMemo(() => {
    if (!detailData) return null;
    let merged = detailData;
    if (type === 'series' && kartoonsExtras) merged = mergeKartoonsIntoSeries(merged, kartoonsExtras);
    if (type === 'movie' && kartoonsMovie?.slug && !merged.kartoons_slug) {
      merged = {
        ...merged,
        kartoons_slug: kartoonsMovie.slug,
        kartoons_id: kartoonsMovie._id || kartoonsMovie.kartoonsId || ''
      };
    }
    if (ratingData?.imdb_rating != null) {
      merged = { ...merged, imdb_rating: ratingData.imdb_rating };
      if (ratingData.imdb_id && !merged.imdb_id) merged.imdb_id = ratingData.imdb_id;
    }
    return merged;
  }, [detailData, kartoonsExtras, kartoonsMovie, ratingData, type]);

  const loadError = loadErrorObj ? loadErrorObj.message || 'Unable to load this page.' : '';

  useEffect(() => {
    if (content) {
      document.title = `${content.title || content.name} | Soulstash`;
    }
  }, [content]);

  return { content, loading, loadError };
}
