/**
 * Composes the small, focused hooks that power the collections page.
 * Keep this file as an API adapter for the page component; feature logic lives
 * beside its domain in ./collections.
 */
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, getToken } from '../api/client.js';
import { LETTERBOXD_LIVE } from '../api/letterboxd/env.js';
import { seedFavoriteLetterboxdSyncs } from '../api/letterboxd/bgSync.js';
import { cleanLetterboxdListTitle } from '../api/letterboxd/parsers.js';
import { copyStarredListToCollection } from '../utils/copyCollection.js';
import { createEmptyCollectionDraft } from '../utils/formatters.js';
import { toast } from '../utils/toast.js';
import { useLiveCollections, useSessionState } from './index.js';
import { useCollectionMenu, getCollectionMenuPosition } from './collections/useCollectionMenu.js';
import { useCollectionMutations } from './collections/useCollectionMutations.js';
import { useCollectionPageActions } from './collections/useCollectionPageActions.js';
import { useCollectionPageState } from './collections/useCollectionPageState.js';
import { useCollectionsResponsiveLayout } from './collections/useCollectionsResponsiveLayout.js';

export function useUserCollectionsPage() {
  const { username = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { collections, loading } = useLiveCollections();
  const stateKeyBase = `collections-page:${location.pathname}`;
  const [query, setQuery] = useSessionState(`${stateKeyBase}:query`, '');
  const [visibilityFilter, setVisibilityFilter] = useSessionState(`${stateKeyBase}:visibility`, 'all');
  const { collectionName } = useParams();
  const selectedCollectionName = collectionName ? decodeURIComponent(collectionName) : '';
  const setSelectedCollectionName = (name, options) => {
    const navOpts = options ?? (typeof window !== 'undefined' && window.innerWidth < 1024 ? { state: { mobileDetail: true } } : undefined);
    navigate(`/user/${username}/collections/${encodeURIComponent(name)}`, navOpts);
  };
  const [filters, setFilters] = useSessionState(`${stateKeyBase}:filters`, { contentType: 'all', anime: 'all', sortBy: 'recent', hideWatched: false });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState(createEmptyCollectionDraft);
  const [editDraft, setEditDraft] = useState(createEmptyCollectionDraft);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editTargetId, setEditTargetId] = useState('');
  const [copyingStarredKey, setCopyingStarredKey] = useState('');

  useEffect(() => { document.title = 'My Collections'; }, []);

  // Load owner's starred / imported lists directly inside My Collections
  const hasToken = Boolean(getToken());
  const { data: favListsPayload } = useQuery({
    queryKey: ['favorite-lists'],
    queryFn: () => apiFetch('/api/user/favorite-lists'),
    enabled: hasToken
  });
  const starredLists = useMemo(() => {
    const raw = Array.isArray(favListsPayload?.lists) ? favListsPayload.lists : [];
    return raw
      .filter((list) => LETTERBOXD_LIVE || list?.source !== 'letterboxd')
      .map((list) => {
        const displayName = list?.source === 'letterboxd'
          ? cleanLetterboxdListTitle(list.name || list.listSlug || 'Letterboxd List')
          : (list.name || 'Imported List');
        return {
          ...list,
          _id: `starred:${list.key}`,
          name: displayName,
          isStarred: true,
          movieCount: Number(list.expectedCount || list.movieCount || 0),
          posters: Array.isArray(list.posters) ? list.posters : (list.poster ? [list.poster] : [])
        };
      });
  }, [favListsPayload?.lists]);

  useEffect(() => {
    if (!hasToken || !starredLists.length) return;
    seedFavoriteLetterboxdSyncs(starredLists).catch(() => {});
  }, [hasToken, starredLists.length]);

  const filteredStarredLists = useMemo(() => {
    if (visibilityFilter === 'public' || visibilityFilter === 'private') return [];
    const nq = query.trim().toLowerCase();
    if (!nq) return starredLists;
    return starredLists.filter((item) => String(item.name || '').toLowerCase().includes(nq));
  }, [starredLists, query, visibilityFilter]);

  const removeStarredMutation = useMutation({
    mutationFn: (key) => apiFetch('/api/user/favorite-lists/remove', {
      method: 'POST',
      body: JSON.stringify({ key })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['favorite-lists'] });
      queryClient.invalidateQueries({ queryKey: ['profile'] });
      toast('Removed from starred collections');
    },
    onError: (err) => toast(err?.message || 'Could not remove starred collection', 'error')
  });

  const handleCopyStarredList = async (entry) => {
    if (!entry || copyingStarredKey) return;
    setCopyingStarredKey(entry.key || entry._id);
    toast(`Copying "${entry.name}"…`);
    try {
      const res = await copyStarredListToCollection({
        entry,
        existingCollections: collections,
        queryClient
      });
      toast(`Created "${res.name}" (${res.added} titles)`);
      const navOpts = typeof window !== 'undefined' && window.innerWidth < 1024 ? { state: { mobileDetail: true } } : undefined;
      navigate(`/user/${username}/collections/${encodeURIComponent(res.name)}`, navOpts);
    } catch (err) {
      toast(err?.message || 'Could not copy collection', 'error');
    } finally {
      setCopyingStarredKey('');
    }
  };

  const layout = useCollectionsResponsiveLayout(selectedCollectionName);
  const menu = useCollectionMenu();
  const pageState = useCollectionPageState({
    collections,
    query,
    visibilityFilter: visibilityFilter === 'starred' ? '__none__' : visibilityFilter,
    selectedCollectionName,
    setSelectedCollectionName
  });
  const mutations = useCollectionMutations();
  const actions = useCollectionPageActions({
    collections,
    selectedCollection: pageState.selectedCollection,
    selectedCollectionName,
    setSelectedCollectionName,
    createDraft,
    setCreateDraft,
    setCreateModalOpen,
    editDraft,
    setEditDraft,
    editTargetId,
    setEditTargetId,
    setEditModalOpen,
    setLocalCollectionOrder: pageState.setLocalCollectionOrder,
    orderedCollections: pageState.orderedCollections,
    mutations,
    setOpenCollectionMenuId: menu.setOpenCollectionMenuId
  });

  return {
    username, navigate, loading, collections,
    starredLists, filteredStarredLists,
    copyingStarredKey, handleCopyStarredList,
    handleRemoveStarredList: (key) => removeStarredMutation.mutate(key),
    ...layout,
    query, setQuery, visibilityFilter, setVisibilityFilter,
    selectedCollectionName, setSelectedCollectionName,
    filters, setFilters, drawerOpen, setDrawerOpen,
    createModalOpen, setCreateModalOpen, createDraft, setCreateDraft,
    editModalOpen, setEditModalOpen, editDraft, setEditDraft, editTargetId, setEditTargetId,
    ...menu,
    ...pageState,
    ...actions,
    getCollectionMenuPosition
  };
}
