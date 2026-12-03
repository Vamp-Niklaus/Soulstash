import { useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, getCurrentUsername } from '../api/client.js';

import { useMediaDetails } from './useMediaDetails.js';
import { useMediaCredits } from './useMediaCredits.js';
import { useSeasonDetails } from './useSeasonDetails.js';
import { useMediaAction } from './useMediaAction.js';

export function useDetailPage(id, type, auth) {
  const navigate = useNavigate();

  // Content
  const { content, loading, loadError } = useMediaDetails(id, type);

  // Credits (fetched in parallel with content)
  const { credits, creditsCrew, creditsLoading, creditsError } = useMediaCredits(id, type);

  // Similar content (fetched in parallel with content & credits)
  const { data: similarData } = useQuery({
    queryKey: ['similar', type, id, 1],
    queryFn: () => apiFetch(type === 'series' ? `/api/series/${id}/similar?page=1` : `/api/movies/${id}/similar?page=1`),
    enabled: Boolean(id && (type === 'movie' || type === 'series')),
    staleTime: 15 * 60 * 1000,
    retry: 1,
  });

  // Seasons
  const { selectedSeason, setSelectedSeason, seasonDetails, seasonLoading } = useSeasonDetails(id, type, content);

  // Collections & Actions
  const {
    collections,
    status,
    saveModalOpen,
    setSaveModalOpen,
    createModalOpen,
    setCreateModalOpen,
    createDraft,
    setCreateDraft,
    createLoading,
    pendingAction,
    toggleCollection,
    handleToggleCustomCollection,
    handleCreateCustomCollection,
  } = useMediaAction(id, type, content);

  // Player
  const [playerRequest, setPlayerRequest] = useState(null);

  // Scroll refs
  const castScrollerRef = useRef(null);
  const seasonScrollerRef = useRef(null);
  const episodeScrollerRef = useRef(null);

  return {
    content,
    loading,
    loadError,
    credits,
    creditsCrew,
    creditsLoading,
    creditsError,
    similarResults: similarData?.results || [],
    similarTotalPages: similarData?.total_pages || 1,
    selectedSeason,
    setSelectedSeason,
    seasonDetails,
    seasonLoading,
    collections,
    status,
    playerRequest,
    setPlayerRequest,
    saveModalOpen,
    setSaveModalOpen,
    createModalOpen,
    setCreateModalOpen,
    createDraft,
    setCreateDraft,
    createLoading,
    pendingAction,
    castScrollerRef,
    seasonScrollerRef,
    episodeScrollerRef,
    toggleCollection,
    handleToggleCustomCollection,
    handleCreateCustomCollection,
    currentUsername: getCurrentUsername(),
    navigate,
  };
}
