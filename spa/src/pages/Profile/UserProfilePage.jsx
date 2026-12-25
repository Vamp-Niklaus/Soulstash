import { Capacitor } from '@capacitor/core';
import { imageUrl, resolveCollectionBanner } from '../../utils/formatters.js';
import { LETTERBOXD_LIVE } from '../../api/letterboxd/env.js';
import { readLetterboxdListCache } from '../../api/letterboxd/listCache.js';
import { cleanLetterboxdListTitle } from '../../api/letterboxd/parsers.js';
import { getLetterboxdSyncRecord, onLetterboxdSyncUpdate, seedFavoriteLetterboxdSyncs } from '../../api/letterboxd/bgSync.js';
import { SmartPosterTile } from '../../components/ui/BookDummyPoster.jsx';
import { useAuthSession, useLiveCollections } from '../../hooks/index.js';
import { getToken, clearAuthSession, apiFetch, emitAuthChange } from '../../api/client.js';
import { collectionItemCount, normalizeCollections, getCachedUserCollections } from '../../utils/collectionsCache.js';
import { loadUserCollections } from '../../utils/collectionsApi.js';
import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from '../../utils/toast.js';
import { FALLBACK_AVATAR } from '../../utils/constants.js';
import { UserProfileSkeleton, EditProfileSkeleton } from '../../components/ui/Skeletons/index.js';
import { CollectionPosterCard } from '../../components/ui/Cards/CollectionPosterCard.jsx';
import { SectionHeader } from '../../components/ui/SectionHeader.jsx';
import { ContentCard } from '../../components/ui/Cards/ContentCard.jsx';
import { CollectionVisibilityBadge } from '../../components/ui/Misc/CollectionVisibilityBadge.jsx';

import { ActionButton } from '../../components/ui/ActionButton.jsx';
import { ConfirmModal } from '../../components/ui/Modals/ConfirmModal.jsx';
import { AvatarSearchModal } from '../../components/ui/Modals/AvatarSearchModal.jsx';

function FavoriteListRowCard({ list, isOwner, onOpen, onRemove }) {
  const isLb = list?.source === 'letterboxd' && list?.owner && list?.listSlug;
  const [syncRec, setSyncRec] = useState(null);

  useEffect(() => {
    if (!isLb) return undefined;
    let cancelled = false;
    const expectedKey = `${String(list.owner).toLowerCase()}/${String(list.listSlug).toLowerCase()}`;
    getLetterboxdSyncRecord(list.owner, list.listSlug)
      .then((rec) => {
        if (!cancelled && rec) setSyncRec(rec);
      })
      .catch(() => {});
    const off = onLetterboxdSyncUpdate((detail) => {
      if (detail?.key === expectedKey && detail.record) {
        setSyncRec(detail.record);
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [isLb, list?.owner, list?.listSlug]);

  const cached = isLb ? readLetterboxdListCache(list.owner, list.listSlug) : null;
  const posterSlots = [];
  const seenSlotKey = new Set();
  const pushSlot = (lb, tmdb, filmTitle = '') => {
    const cleanLb = String(lb || '').trim();
    const cleanTmdb = String(tmdb || '').trim();
    const key = `${cleanLb}|${cleanTmdb}|${filmTitle}`;
    if ((!cleanLb && !cleanTmdb) || seenSlotKey.has(key)) return;
    seenSlotKey.add(key);
    posterSlots.push({ lb: cleanLb, tmdb: cleanTmdb, title: filmTitle });
  };
  const isLbImg = (u) => /letterboxd\.com|ltrbxd\.com/i.test(String(u || ''));

  if (Array.isArray(syncRec?.movies) && syncRec.movies.length) {
    for (const m of syncRec.movies) {
      pushSlot(
        m?.letterboxdPoster || (isLbImg(m?.poster_path) ? m.poster_path : ''),
        m?.tmdbPoster || (!isLbImg(m?.poster_path) ? m?.poster_path : ''),
        m?.title || ''
      );
      if (posterSlots.length >= 5) break;
    }
  }
  if (posterSlots.length < 5 && Array.isArray(syncRec?.posterPairs) && syncRec.posterPairs.length) {
    for (const p of syncRec.posterPairs) {
      pushSlot(p?.lb, p?.tmdb, p?.title || '');
      if (posterSlots.length >= 5) break;
    }
  }
  if (posterSlots.length < 5 && Array.isArray(cached?.films) && cached.films.length) {
    for (const f of cached.films) {
      const slug = f?.slug || f?.letterboxdSlug;
      const matched = slug ? cached?.matches?.[slug] : null;
      const raw = f?.posterUrl || f?.poster_path || '';
      pushSlot(
        isLbImg(raw) ? raw : '',
        matched?.posterPath || (!isLbImg(raw) ? raw : ''),
        f?.title || ''
      );
      if (posterSlots.length >= 5) break;
    }
  }
  if (posterSlots.length < 5) {
    for (const url of [...(list?.posters || []), ...(list?.previewImages || []), list?.poster]) {
      if (!url) continue;
      pushSlot(isLbImg(url) ? url : '', !isLbImg(url) ? url : '', '');
      if (posterSlots.length >= 5) break;
    }
  }

  const posters = posterSlots.slice(0, 5).map((s) => s.lb || s.tmdb).filter(Boolean);
  const title = isLb
    ? (cleanLetterboxdListTitle(syncRec?.name, cleanLetterboxdListTitle(list.name, cleanLetterboxdListTitle(cached?.title, list.listSlug))) || list.listSlug || 'List')
    : (list.name || 'List');
  const sourceLabel = list.source === 'tmdb' ? 'TMDB' : list.source === 'letterboxd' ? 'Letterboxd' : (list.username || 'List');
  const count = syncRec?.movies?.length && syncRec?.status === 'complete'
    ? syncRec.movies.length
    : Number(syncRec?.expectedCount || list.expectedCount || cached?.filmCount || 0);
  const isSyncing = isLb && syncRec && syncRec.status !== 'complete';
  const syncText = isSyncing && syncRec.rawFilms?.length
    ? ` · Syncing ${syncRec.nextMatchIndex || 0}/${syncRec.rawFilms.length}`
    : count > 0
      ? ` · ${count.toLocaleString()} titles`
      : '';

  return (
    <div className="relative rounded-2xl border border-white/10 bg-white/[0.03] p-3 transition-colors hover:border-white/25">
      <button
        type="button"
        className="w-full text-left"
        onClick={() => onOpen({
          ...list,
          name: title,
          previewImages: posters,
          expectedCount: count
        })}
      >
        <div className="mb-3 grid grid-cols-5 gap-1">
          {posterSlots.length ? Array.from({ length: 5 }).map((_, idx) => {
            const slot = posterSlots[idx];
            return slot ? (
              <div key={`${list.key}-p-${idx}`} className="aspect-[2/3] w-full overflow-hidden rounded-md bg-white/5">
                <SmartPosterTile
                  letterboxdUrl={slot.lb}
                  tmdbUrl={slot.tmdb}
                  title={slot.title || title}
                  size="w185"
                  compact
                />
              </div>
            ) : (
              <div key={`${list.key}-e-${idx}`} className="aspect-[2/3] w-full rounded-md bg-white/5" />
            );
          }) : (
            <div className="col-span-5 aspect-[5/2] rounded-md bg-white/5" />
          )}
        </div>
        <div className="truncate pr-7 text-sm font-semibold text-white">{title}</div>
        <div className="mt-0.5 truncate text-xs text-white/50">{sourceLabel}{syncText}</div>
      </button>
      {isOwner ? (
        <button
          type="button"
          aria-label="Remove favorite list"
          className="absolute right-2.5 bottom-2.5 inline-flex h-7 w-7 items-center justify-center rounded-full bg-black/50 text-white/70 hover:bg-black/80 hover:text-white"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onRemove(list.key);
          }}
        >
          <i className="fas fa-times text-[11px]" />
        </button>
      ) : null}
    </div>
  );
}

export function UserProfilePage() {
  const { username = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const isAdminView = location.pathname.startsWith('/admin/user');
  const auth = useAuthSession();
  const queryClient = useQueryClient();
  const [favoriteRemoveTarget, setFavoriteRemoveTarget] = useState(null);
  const [avatarViewerOpen, setAvatarViewerOpen] = useState(false);
  const [avatarSearchOpen, setAvatarSearchOpen] = useState(false);

  useEffect(() => {
    document.title = username ? `${username} - Soulstash` : 'Profile - Soulstash';
  }, [username]);

  const { data: profilePayload, isLoading: loading, isError, error } = useQuery({
    queryKey: ['profile', username, isAdminView, auth.isLoggedIn ? auth.username : null],
    queryFn: () => apiFetch(isAdminView ? `/api/admin/users/${encodeURIComponent(username)}/profile` : `/api/user/profile/${encodeURIComponent(username)}`)
  });

  // The authenticated endpoint verifies identity when the public profile omits isOwner.
  const { data: verifiedProfile } = useQuery({
    queryKey: ['profile-session', auth.username],
    queryFn: () => apiFetch('/api/user/profile'),
    enabled: auth.isLoggedIn && auth.username === username && !isAdminView,
    staleTime: 0
  });

  const followMutation = useMutation({
    mutationFn: () => apiFetch('/api/user/follow', {
      method: 'POST',
      body: JSON.stringify({ targetUsername: username, username })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['profile', username] });
    },
    onError: (err) => {
      toast(err.message, 'error');
    }
  });

  const unfollowMutation = useMutation({
    mutationFn: () => apiFetch('/api/user/unfollow', {
      method: 'POST',
      body: JSON.stringify({ targetUsername: username, username })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['profile', username] });
    },
    onError: (err) => {
      toast(err.message, 'error');
    }
  });

  const removeFavoriteMutation = useMutation({
    mutationFn: (id) => apiFetch('/api/user/favorites/remove', {
      method: 'POST',
      body: JSON.stringify({ id, personId: id })
    }),
    onSuccess: () => {
      toast('Removed from favorites');
      setFavoriteRemoveTarget(null);
      queryClient.invalidateQueries({ queryKey: ['profile'] });
      queryClient.invalidateQueries({ queryKey: ['favorites'] });
    },
    onError: (err) => {
      toast(err.message, 'error');
      setFavoriteRemoveTarget(null);
    }
  });

  const favoriteListsPrivacyMutation = useMutation({
    mutationFn: (isPublic) => apiFetch('/api/user/favorite-lists/privacy', {
      method: 'POST',
      body: JSON.stringify({ isPublic })
    }),
    onSuccess: (_response, isPublic) => {
      queryClient.setQueryData(['profile', username, isAdminView, auth.isLoggedIn ? auth.username : null], (current) => current ? {
        ...current,
        user: { ...current.user, favoriteListsPublic: isPublic === true }
      } : current);
      toast(isPublic ? 'Favorite lists are now public' : 'Favorite lists are now private', 'success');
    },
    onError: (err) => toast(err.message, 'error')
  });

  const removeFavoriteListMutation = useMutation({
    mutationFn: (key) => apiFetch('/api/user/favorite-lists/remove', {
      method: 'POST',
      body: JSON.stringify({ key })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['profile'] });
      queryClient.invalidateQueries({ queryKey: ['favorite-lists'] });
      toast('Removed from favorite lists');
    },
    onError: (err) => toast(err.message, 'error')
  });

  const favoritePrivacyMutation = useMutation({
    mutationFn: (isPublic) => apiFetch('/api/user/favorites/privacy', {
      method: 'POST',
      body: JSON.stringify({ isPublic })
    }),
    onSuccess: (response) => {
      queryClient.setQueryData(['profile', username, isAdminView, auth.isLoggedIn ? auth.username : null], (current) => current ? {
        ...current,
        user: { ...current.user, favoritePeoplePublic: response.favoritePeoplePublic === true }
      } : current);
      toast(response.favoritePeoplePublic ? 'Favorite People are now public' : 'Favorite People are now private', 'success');
    },
    onError: (err) => toast(err.message, 'error')
  });

  const adminAvatarMutation = useMutation({
    mutationFn: (avatarUrl) => apiFetch(`/api/admin/users/${encodeURIComponent(username)}/avatar`, {
      method: 'POST',
      body: JSON.stringify({ avatarUrl })
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['profile', username] });
      toast('User avatar updated');
    },
    onError: (err) => toast(err.message, 'error')
  });

  // When viewing your own profile, sync avatar into localStorage so the navbar updates
  const profileUser = profilePayload?.user;
  const verifiedUser = verifiedProfile?.user || verifiedProfile;
  const isOwner = auth.isLoggedIn && auth.username === username && (
    profilePayload?.isOwner === true || verifiedUser?.username === username
  );

  const { collections: liveUserCollections } = useLiveCollections();

  useEffect(() => {
    if (isOwner && (!liveUserCollections || !liveUserCollections.length) && getToken()) {
      loadUserCollections().catch(() => {});
    }
  }, [isOwner, liveUserCollections?.length]);

  useEffect(() => {
    if (!isOwner || !profileUser) return;
    try {
      const stored = JSON.parse(localStorage.getItem('user') || '{}');
      const profileAvatar = profileUser.avatar || null;
      if (stored.avatar !== profileAvatar) {
        localStorage.setItem('user', JSON.stringify({ ...stored, avatar: profileAvatar }));
        emitAuthChange();
      }
    } catch {}
  }, [isOwner, profileUser?.avatar]);

  useEffect(() => {
    if (!isOwner || !Array.isArray(profileUser?.favoriteLists) || !profileUser.favoriteLists.length) return;
    seedFavoriteLetterboxdSyncs(profileUser.favoriteLists).catch(() => {});
  }, [isOwner, profileUser?.favoriteLists?.length]);

  if (loading) {
    return <UserProfileSkeleton />;
  }

  if (isError || !profilePayload?.user) {
    return <div className="app-error">{error?.message || 'Profile not found.'}</div>;
  }

  const user = profilePayload.user;
  const isAndroidApp = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  const isAdmin = isOwner && (auth.user?.admin === true || verifiedUser?.admin === true);
  const followersCount = user.followersCount || 0;
  const followingCount = user.followingCount || 0;
  const isFollowing = Boolean(profilePayload.isFollowing);
  const isFollowedBy = Boolean(profilePayload.isFollowedBy);
  const favoritePeople = Array.isArray(user.favoritePeople) ? user.favoritePeople : [];
  const favoriteLists = (Array.isArray(user.favoriteLists) ? user.favoriteLists : [])
    .filter((list) => LETTERBOXD_LIVE || list?.source !== 'letterboxd');

  const rawCollections = isOwner && Array.isArray(liveUserCollections) && liveUserCollections.length
    ? liveUserCollections
    : (Array.isArray(user.collections) && user.collections.length
        ? user.collections
        : (isOwner ? getCachedUserCollections() : []));

  const collections = normalizeCollections(rawCollections);
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.fullName || user.username;
  const watched = collections.find((collection) => collection.name === 'Watched');
  const watchlist = collections.find((collection) => collection.name === 'Watchlist');
  const customCollections = collections.filter((collection) => !['Watched', 'Watchlist'].includes(collection.name));
  const showFavorites = isOwner || favoritePeople.length;
  // Owner's starred/imported lists now live inside the "My Collections" tab under the Starred filter.
  const showFavoriteLists = !isOwner && user.favoriteListsPublic === true && favoriteLists.length > 0;

  return (
    <div className="space-y-7">
      <section className="rounded-[30px] bg-[linear-gradient(180deg,rgba(255,255,255,0.04),rgba(255,255,255,0.02))] p-5 md:p-7">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex min-w-0 items-start gap-4">
            <div className="flex flex-col items-start gap-2">
              <button 
                type="button"
                onClick={() => {
                  if (isAdminView) {
                    setAvatarSearchOpen(true);
                  } else {
                    setAvatarViewerOpen(true);
                  }
                }}
                className="group relative h-[96px] w-[96px] shrink-0 overflow-hidden rounded-full bg-white/[0.06] ring-1 ring-white/10 hover:ring-white/30 transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#64FFDA]"
              >
                <img
                  src={user.avatar || FALLBACK_AVATAR}
                  alt={user.username}
                  className="h-full w-full object-cover object-[center_top]"
                  onError={(event) => {
                    event.currentTarget.src = FALLBACK_AVATAR;
                  }}
                />
              </button>
              <div className="flex items-center gap-3 text-xs text-[#9f9f9f]">
                <button
                  type="button"
                  className="hover:text-white transition-colors"
                  onClick={() => navigate(`/user/${username}/followers`)}
                >
                  {followersCount} followers
                </button>
                <button
                  type="button"
                  className="hover:text-white transition-colors"
                  onClick={() => navigate(`/user/${username}/following`)}
                >
                  {followingCount} following
                </button>
              </div>
            </div>
            <div className="min-w-0">
              <p className="text-sm text-[#9f9f9f]">@{user.username}</p>
              <h1 className="mt-1 truncate text-xl sm:text-2xl md:text-3xl font-semibold text-white">{fullName}</h1>
              <p className="mt-3 max-w-3xl text-sm leading-6 text-[#b7b7b7]">{user.bio || 'No bio added yet.'}</p>
            </div>
          </div>

          <div className="flex w-full flex-col items-stretch gap-4 lg:w-auto lg:min-w-[340px] lg:items-end">
            <div className="grid w-full grid-cols-3 gap-2 lg:w-auto lg:min-w-[420px]">
              {isAdminView ? (
                <span className="col-span-3 inline-flex items-center justify-center gap-2 rounded-2xl bg-[#8f44f0]/20 px-4 py-3 text-sm font-medium text-[#8f44f0]">
                  <i className="fas fa-shield-alt"></i> Admin View
                </span>
              ) : isOwner ? (
                <>
                  <button
                    type="button"
                    onClick={() => navigate('/settings')}
                    className="inline-flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-white/[0.06] px-2 text-[13px] font-medium text-white transition-colors hover:bg-white/[0.12]"
                  >
                    <i className="fas fa-cog opacity-70"></i>
                    <span>Settings</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/edit')}
                    className="inline-flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-white/[0.06] px-2 text-[13px] font-medium text-white transition-colors hover:bg-white/[0.12]"
                  >
                    <i className="fas fa-edit opacity-70"></i>
                    <span>Edit Profile</span>
                  </button>
                  <button
                    type="button"
                    className="inline-flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-white/[0.06] px-2 text-[13px] font-medium text-white transition-colors hover:bg-white/[0.12]"
                    onClick={() => {
                      clearAuthSession();
                      toast('Logged out', 'success');
                      navigate('/login');
                    }}
                  >
                    Logout
                  </button>
                  {isAndroidApp && isAdmin ? (
                    <button
                      type="button"
                      onClick={() => navigate('/admin')}
                      className="col-span-3 inline-flex h-12 items-center justify-center gap-1.5 rounded-2xl bg-[#8f44f0]/20 px-2 text-[13px] font-medium text-[#d4b3ff] transition-colors hover:bg-[#8f44f0]/30"
                    >
                      <i className="fas fa-shield-alt"></i>
                      <span>Admin</span>
                    </button>
                  ) : null}
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (!auth.isLoggedIn) {
                      toast('Please login to follow users');
                      navigate('/login');
                      return;
                    }
                    if (isFollowing) unfollowMutation.mutate();
                    else followMutation.mutate();
                  }}
                  disabled={followMutation.isPending || unfollowMutation.isPending}
                  className={`col-span-3 inline-flex items-center justify-center gap-2 rounded-2xl px-6 py-3 text-sm font-medium transition-colors ${
                    isFollowing
                      ? 'bg-white/[0.06] text-white hover:bg-white/[0.12]'
                      : 'bg-[#8f44f0] text-white hover:bg-[#7a39d1]'
                  } disabled:opacity-50`}
                >
                  <i className={`fas ${isFollowing ? 'fa-user-check' : 'fa-user-plus'} ${!isFollowing && 'opacity-90'}`}></i>
                  <span>{isFollowing ? 'Following' : 'Follow'}</span>
                </button>
              )}
            </div>

            <div className="grid w-full grid-cols-3 gap-2 md:flex md:flex-wrap md:justify-start md:gap-3 lg:justify-end">
              <div className="rounded-2xl bg-white/[0.04] px-3 py-2.5 md:px-4 md:py-3">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#8f8f8f] md:text-[11px] md:tracking-[0.14em]">Watched</p>
                <p className="mt-1 text-lg font-semibold text-white md:text-xl">{collectionItemCount(watched)}</p>
              </div>
              <div className="rounded-2xl bg-white/[0.04] px-3 py-2.5 md:px-4 md:py-3">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#8f8f8f] md:text-[11px] md:tracking-[0.14em]">Watchlist</p>
                <p className="mt-1 text-lg font-semibold text-white md:text-xl">{collectionItemCount(watchlist)}</p>
              </div>
              <div className="rounded-2xl bg-white/[0.04] px-3 py-2.5 md:px-4 md:py-3">
                <p className="text-[10px] uppercase tracking-[0.12em] text-[#8f8f8f] md:text-[11px] md:tracking-[0.14em]">Collections</p>
                <p className="mt-1 text-lg font-semibold text-white md:text-xl">{customCollections.length}</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="rounded-[28px] bg-[rgba(255,255,255,0.025)] p-5 md:p-6">
        <div className="mb-5 flex items-center justify-between gap-4">
          <SectionHeader
            title="Collections"
            subtitle={isOwner ? '' : 'Public collections from this profile.'}
          />
          {isOwner ? (
            <button
              type="button"
              className="rounded-full bg-white/[0.08] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-white/[0.14]"
              onClick={() => navigate(`/user/${username}/collections`)}
            >
              Open Collections
            </button>
          ) : null}
        </div>

        {collections.length ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {collections.map((collection) => (
              <button
                key={collection._id || collection.name}
                type="button"
                className="overflow-hidden rounded-[22px] bg-white/[0.035] text-left transition-colors hover:bg-white/[0.06]"
                onClick={() => navigate(`/user/${username}/collection/${encodeURIComponent(collection.name)}`)}
              >
                <div className="aspect-[2.15/1] bg-[#121212]">
                  <img
                    src={resolveCollectionBanner(collection, 'w780') || FALLBACK_AVATAR}
                    alt={collection.name}
                    className="h-full w-full object-cover"
                    onError={(event) => {
                      event.currentTarget.src = FALLBACK_AVATAR;
                    }}
                  />
                </div>
                <div className="p-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="truncate text-base font-semibold text-white">
                        {collection.name}
                        {collection.isPublished && !['Watched', 'Watchlist'].includes(collection.name) ? (
                          <i className="fas fa-star ml-1.5 text-[#e6c56a] text-[11px] align-middle"></i>
                        ) : null}
                      </h3>
                      <div className="mt-2 flex items-center gap-2">
                        <CollectionVisibilityBadge collection={collection} />
                        <span className="text-[11px] uppercase tracking-[0.12em] text-[#8f8f8f]">{collection.movieCount || 0} saved</span>
                      </div>
                    </div>
                  </div>
                  <p className="mt-2 line-clamp-2 text-[13px] leading-5 text-[#b7b7b7]">{collection.description || 'No description yet.'}</p>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div className="empty-state">No collections available yet.</div>
        )}
      </section>

      {showFavorites ? (
        <section className="rounded-[28px] bg-[rgba(255,255,255,0.02)] p-5 md:p-6">
          <div className="mb-5 flex items-center justify-between gap-4">
            <SectionHeader title="Favorite People" />
            {isOwner ? (
              <button
                type="button"
                role="switch"
                aria-checked={user.favoritePeoplePublic === true}
                disabled={favoritePrivacyMutation.isPending}
                onClick={() => favoritePrivacyMutation.mutate(user.favoritePeoplePublic !== true)}
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-2 text-xs font-medium transition-colors disabled:opacity-60 ${user.favoritePeoplePublic === true ? 'border-[#64FFDA]/40 bg-[#64FFDA]/10 text-[#b9fff1]' : 'border-white/10 bg-white/[0.06] text-[#b7b7b7]'}`}
              >
                <span className={`h-2.5 w-2.5 rounded-full ${user.favoritePeoplePublic === true ? 'bg-[#64FFDA]' : 'bg-[#777]'}`}></span>
                {user.favoritePeoplePublic === true ? 'Public' : 'Private'}
              </button>
            ) : null}
          </div>
          {favoritePeople.length ? (
            <div className="grid gap-3 sm:gap-4 grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-7">
              {favoritePeople.map((person) => (
              <div key={person.id} className="group relative w-full rounded-[18px] border border-white/10 bg-white/[0.03] p-2 sm:p-2.5">
                <button
                  type="button"
                  className="w-full text-left"
                  onClick={() => navigate(`/person/${person.id}`)}
                >
                  <div className="aspect-[2/3] overflow-hidden rounded-[14px] bg-[#111111]">
                    <img
                      src={imageUrl(person.profile_path, 'w300_and_h450_face') || FALLBACK_AVATAR}
                      alt={person.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                      onError={(event) => {
                        event.currentTarget.src = FALLBACK_AVATAR;
                      }}
                    />
                  </div>
                  <div className="mt-2 px-0.5">
                    <h3 className="line-clamp-2 text-[13px] sm:text-[14px] font-semibold leading-snug text-white">{person.name}</h3>
                    <p className="mt-0.5 truncate text-[11px] text-[#9a9a9a]">{person.known_for_department || 'Known for'}</p>
                  </div>
                </button>
                {isOwner ? <button
                  type="button"
                  className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition-opacity group-hover:opacity-100"
                  onClick={() => setFavoriteRemoveTarget(person)}
                >
                  <i className="fas fa-times text-[9px]"></i>
                </button> : null}
              </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-[#9f9f9f]">No favorite people added yet.</p>
          )}
        </section>
      ) : null}

      {showFavoriteLists ? (
        <section className="rounded-[28px] bg-[rgba(255,255,255,0.02)] p-5 md:p-6">
          <div className="mb-5 flex items-center justify-between gap-4">
            <SectionHeader title="Favorite Lists" />
            {isOwner ? (
              <button
                type="button"
                role="switch"
                aria-checked={user.favoriteListsPublic === true}
                disabled={favoriteListsPrivacyMutation.isPending}
                onClick={() => favoriteListsPrivacyMutation.mutate(user.favoriteListsPublic !== true)}
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-2 text-xs font-medium transition-colors disabled:opacity-60 ${user.favoriteListsPublic === true ? 'border-[#64FFDA]/40 bg-[#64FFDA]/10 text-[#b9fff1]' : 'border-white/10 bg-white/[0.06] text-[#b7b7b7]'}`}
              >
                <span className={`h-2.5 w-2.5 rounded-full ${user.favoriteListsPublic === true ? 'bg-[#64FFDA]' : 'bg-[#777]'}`}></span>
                {user.favoriteListsPublic === true ? 'Public' : 'Private'}
              </button>
            ) : null}
          </div>
          {favoriteLists.length ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {favoriteLists.map((list) => (
                <FavoriteListRowCard
                  key={list.key}
                  list={list}
                  isOwner={isOwner}
                  onOpen={(card) => list.path && navigate(list.path, { state: { card } })}
                  onRemove={(key) => removeFavoriteListMutation.mutate(key)}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm text-[#9f9f9f]">No favorite lists yet.</p>
          )}
        </section>
      ) : null}

      <ConfirmModal
        open={!!favoriteRemoveTarget}
        title="Remove from favorites?"
        message={favoriteRemoveTarget ? `"${favoriteRemoveTarget.name}" will be removed from your favorites.` : ''}
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          if (!favoriteRemoveTarget) return;
          removeFavoriteMutation.mutate(favoriteRemoveTarget.id);
        }}
        onClose={() => setFavoriteRemoveTarget(null)}
      />

      {avatarViewerOpen && (
        <div 
          className="fixed inset-0 z-[9999] flex items-center justify-center animate-in fade-in duration-200"
          style={{ background: 'radial-gradient(circle at center, rgba(30, 30, 30, 0.8) 0%, rgba(0, 0, 0, 0.2) 60%, transparent 100%)' }}
          onClick={() => setAvatarViewerOpen(false)}
        >
          <img 
            src={user.avatar || FALLBACK_AVATAR}
            alt={user.username}
            className="relative z-10 max-h-[85vh] max-w-[90vw] rounded-2xl object-contain shadow-[0_0_80px_rgba(0,0,0,0.8)] animate-in zoom-in-95 duration-200"
            onClick={(e) => e.stopPropagation()}
            onError={(event) => {
              event.currentTarget.src = FALLBACK_AVATAR;
            }}
          />
        </div>
      )}

      <AvatarSearchModal 
        open={avatarSearchOpen} 
        onClose={() => setAvatarSearchOpen(false)} 
        onSelect={(url) => {
          adminAvatarMutation.mutate(url);
          setAvatarSearchOpen(false);
        }}
      />
    </div>
  );
}
