import { useState, useCallback, useMemo } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLiveCollections } from './index.js';
import { apiFetch, getToken } from '../api/client.js';
import { toast } from '../utils/toast.js';
import { applyCollectionMutation, broadcastCollections, optimisticSetCollectionMembership } from '../utils/collectionsCache.js';
import { buildCollectionItemPayload } from '../utils/collectionsApi.js';
import { getCollectionStatus, createEmptyCollectionDraft } from '../utils/formatters.js';

export function useMediaAction(id, type, content) {
  const queryClient = useQueryClient();
  const syncCollections = useCallback((response) => {
    applyCollectionMutation(response);
    queryClient.invalidateQueries({ queryKey: ['homePageData'] });
    queryClient.invalidateQueries({ queryKey: ['profile'] });
  }, [queryClient]);

  const { collections } = useLiveCollections();
  const serverStatus = useMemo(() => getCollectionStatus(collections, id), [collections, id]);
  const status = serverStatus;

  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState(createEmptyCollectionDraft());
  const [pendingAction, setPendingAction] = useState(null);

  const resolvedId = typeof id === 'string' && !/^\d+$/.test(id)
    ? (id.startsWith('kartoons-') || id.startsWith('kartoons:') ? id : `kartoons-${id}`)
    : (Number(id) || id);

  const toggleCollectionMutation = useMutation({
    mutationFn: async ({ targetCollection, payload, opposite, oppositeActive }) => {
      let removed = null;
      if (oppositeActive && opposite) {
        removed = await apiFetch(`/api/user/collections/${encodeURIComponent(opposite)}/remove`, {
          method: 'POST',
          body: JSON.stringify({ id: resolvedId })
        });
      }
      const added = await apiFetch(`/api/user/collections/${encodeURIComponent(targetCollection)}/add`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      return { removed, added };
    },
    onSuccess: ({ removed, added }) => {
      if (removed) syncCollections(removed);
      if (added) syncCollections(added);
    },
    onError: (error) => {
      toast(error.message, 'error');
    }
  });

  const removeCollectionMutation = useMutation({
    mutationFn: async ({ targetCollection, payload }) => {
      return apiFetch(`/api/user/collections/${encodeURIComponent(targetCollection)}/remove`, {
        method: 'POST',
        body: JSON.stringify({
          ...(payload.movieId ? { movieId: payload.movieId } : {}),
          ...(payload.seriesId ? { seriesId: payload.seriesId } : {})
        })
      });
    },
    onSuccess: (response) => {
      syncCollections(response);
    },
    onError: (error) => {
      toast(error.message, 'error');
    }
  });

  const toggleCollection = useCallback(
    async (targetCollection) => {
      if (!getToken()) {
        toast('Please login first', 'success');
        return;
      }

      const isSeries = type === 'series';
      const alreadySaved = targetCollection === 'Watched' ? status.watched : status.watchlist;

      const payload = buildCollectionItemPayload(
        {
          ...(content || {}),
          id: resolvedId,
          ...(isSeries ? { seriesId: resolvedId } : { movieId: resolvedId })
        },
        isSeries ? 'Series' : 'Movie'
      );

      setPendingAction(targetCollection);
      
      const opposite = targetCollection === 'Watched' ? 'Watchlist' : 'Watched';
      const oppositeActive = targetCollection === 'Watched' ? status.watchlist : status.watched;
      let snapshot = null;
      try {
        if (alreadySaved && oppositeActive) {
          snapshot = optimisticSetCollectionMembership(opposite, payload, false);
          if (window.CollectionStore?.removeFromCollection) {
            await window.CollectionStore.removeFromCollection(opposite, payload.movieId, payload.seriesId);
            queryClient.invalidateQueries({ queryKey: ['collections'] });
          } else {
            await removeCollectionMutation.mutateAsync({ targetCollection: opposite, payload });
          }
          toast(`Removed from ${opposite}`, 'success');
          return;
        }
        if (alreadySaved) {
          snapshot = optimisticSetCollectionMembership(targetCollection, payload, false);
          if (window.CollectionStore?.removeFromCollection) {
            await window.CollectionStore.removeFromCollection(
              targetCollection,
              payload.movieId,
              payload.seriesId
            );
            queryClient.invalidateQueries({ queryKey: ['collections'] });
          } else {
            await removeCollectionMutation.mutateAsync({ targetCollection, payload });
          }
        } else {
          snapshot = optimisticSetCollectionMembership(targetCollection, payload, true, {
            exclusiveCollections: [opposite]
          });
          if (window.CollectionStore?.addToCollection) {
            if (oppositeActive && window.CollectionStore?.removeFromCollection) {
              await window.CollectionStore.removeFromCollection(opposite, payload.movieId, payload.seriesId);
            }
            await window.CollectionStore.addToCollection(targetCollection, payload);
            queryClient.invalidateQueries({ queryKey: ['collections'] });
          } else {
            await toggleCollectionMutation.mutateAsync({ targetCollection, payload, opposite, oppositeActive });
          }
        }
        toast(alreadySaved ? `Removed from ${targetCollection}` : `Added to ${targetCollection}`, 'success');
      } catch {
        if (snapshot) broadcastCollections(snapshot);
      } finally {
        setPendingAction(null);
      }
    },
    [id, type, content, status, removeCollectionMutation, toggleCollectionMutation, queryClient]
  );

  const toggleCustomCollectionMutation = useMutation({
    mutationFn: async ({ targetCollection, payload, alreadySaved }) => {
      const collId = targetCollection._id || targetCollection.name;
      if (alreadySaved) {
        return apiFetch(`/api/user/collections/${encodeURIComponent(collId)}/remove`, {
          method: 'POST',
          body: JSON.stringify({
            ...(payload.movieId ? { movieId: payload.movieId } : {}),
            ...(payload.seriesId ? { seriesId: payload.seriesId } : {})
          })
        });
      } else {
        return apiFetch(`/api/user/collections/${encodeURIComponent(collId)}/add`, {
          method: 'POST',
          body: JSON.stringify(payload)
        });
      }
    },
    onSuccess: (response) => {
      syncCollections(response);
    },
    onError: (error) => {
      toast(error.message, 'error');
    }
  });

  const handleToggleCustomCollection = useCallback(
    async (targetCollection) => {
      if (!content) return;

      const title = content.title || content.name || 'Unknown title';
      const alreadySaved =
        Array.isArray(collections) &&
        collections.some((c) => {
          if (c.name !== targetCollection.name) return false;
          return Array.isArray(c.movies) &&
            c.movies.some((m) => String(m.movieId || m.seriesId || m.id || '') === String(resolvedId));
        });

      const payload = buildCollectionItemPayload(
        {
          ...content,
          title,
          id: resolvedId,
          ...(type === 'series' ? { seriesId: resolvedId } : { movieId: resolvedId })
        },
        type === 'series' ? 'Series' : 'Movie'
      );

      setPendingAction(targetCollection.name);
      const collId = targetCollection._id || targetCollection.name;

      try {
        if (alreadySaved) {
          if (window.CollectionStore?.removeFromCollection) {
            await window.CollectionStore.removeFromCollection(collId, payload.movieId, payload.seriesId);
            queryClient.invalidateQueries({ queryKey: ['collections'] });
          } else {
            await toggleCustomCollectionMutation.mutateAsync({ targetCollection, payload, alreadySaved: true });
          }
          toast(`Removed from ${targetCollection.name}`);
        } else {
          if (window.CollectionStore?.addToCollection) {
            await window.CollectionStore.addToCollection(collId, payload);
            queryClient.invalidateQueries({ queryKey: ['collections'] });
          } else {
            await toggleCustomCollectionMutation.mutateAsync({ targetCollection, payload, alreadySaved: false });
          }
          toast(`Saved to ${targetCollection.name}`);
        }
      } catch (error) {
        // toast is handled in mutation onError or caught here
      } finally {
        setPendingAction(null);
      }
    },
    [id, type, content, collections, toggleCustomCollectionMutation, queryClient]
  );

  const createCollectionMutation = useMutation({
    mutationFn: async () => {
      return apiFetch('/api/user/collections', {
        method: 'POST',
        body: JSON.stringify({
          name: createDraft.name.trim(),
          isPublic: createDraft.isPublic,
          description: createDraft.description.trim()
        })
      });
    },
    onSuccess: (response) => {
      syncCollections(response);
      toast(`Created ${createDraft.name.trim()}`);
      setCreateModalOpen(false);
      setSaveModalOpen(true);
      setCreateDraft(createEmptyCollectionDraft());
    },
    onError: (error) => {
      toast(error.message, 'error');
    }
  });

  const handleCreateCustomCollection = useCallback(async () => {
    if (!createDraft.name.trim()) {
      toast('Please enter a collection name', 'error');
      return;
    }
    
    if (window.CollectionStore?.createCollection) {
      try {
        await window.CollectionStore.createCollection(
          createDraft.name.trim(),
          createDraft.isPublic,
          createDraft.description.trim()
        );
        queryClient.invalidateQueries({ queryKey: ['collections'] });
        toast(`Created ${createDraft.name.trim()}`);
        setCreateModalOpen(false);
        setSaveModalOpen(true);
        setCreateDraft(createEmptyCollectionDraft());
      } catch (error) {
        toast(error.message, 'error');
      }
    } else {
      createCollectionMutation.mutate();
    }
  }, [createDraft, createCollectionMutation, queryClient]);

  const toggleWatched = useCallback(() => toggleCollection('Watched'), [toggleCollection]);
  const toggleWatchlist = useCallback(() => toggleCollection('Watchlist'), [toggleCollection]);

  return {
    collections,
    status,
    saveModalOpen,
    setSaveModalOpen,
    createModalOpen,
    setCreateModalOpen,
    createDraft,
    setCreateDraft,
    createLoading: createCollectionMutation.isPending,
    pendingAction,
    toggleCollection,
    toggleWatched,
    toggleWatchlist,
    handleToggleCustomCollection,
    handleCreateCustomCollection,
    handleCreateCollection: handleCreateCustomCollection,
  };
}
