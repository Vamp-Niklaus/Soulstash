// 1. The Core Engines (React & Router)
import React, { useEffect, useRef, useState } from 'react';
import { Routes, Route, Navigate, Outlet, useParams, useLocation, useNavigate, matchPath } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';

// 2. The Layout & Global UI
import { ReactNavbar } from './components/layout/Navbar.jsx';
import { SmartFooter } from './components/layout/SmartFooter.jsx';
import { UpdateNotificationModal } from './components/ui/Modals/UpdateNotificationModal.jsx';

// 3. Authentication & State
import { getToken, getCurrentUsername } from './api/client.js';
import { syncAccountWatchProgress } from './utils/watchProgress.js';
import { syncAccountStreamPreferences } from './utils/streamPreferences.js';

// 4. TV Remote
import { useTvFocus } from './utils/tvNav.js';

// 5. The Pages
import { TermsPage } from './pages/Policy/TermsPage.jsx';
import { PrivacyPage } from './pages/Policy/PrivacyPage.jsx';
import { RegisterPage } from './pages/Auth/RegisterPage.jsx';
import { ForgotPasswordPage } from './pages/Auth/ForgotPasswordPage.jsx';
import { LoginPage } from './pages/Auth/LoginPage.jsx';
import { UserProfilePage } from './pages/Profile/UserProfilePage.jsx';
import { SettingsPage } from './pages/Profile/SettingsPage.jsx';
import { useThemeColor } from './hooks/useThemeColor.js';
import { EditProfilePage } from './pages/Profile/EditProfilePage.jsx';
import { FollowListPage } from './pages/Explore/FollowListPage.jsx';
import { AdminPage } from './pages/Admin/AdminPage.jsx';

import { UserCollectionDetailPage } from './pages/Collections/UserCollectionDetailPage.jsx';
import { PostedCollectionsPage } from './pages/Collections/PostedCollectionsPage.jsx';
import { PostedLetterboxdPage } from './pages/Collections/PostedLetterboxdPage.jsx';
import { LetterboxdListPage } from './pages/Collections/LetterboxdListPage.jsx';
import { warmKlBackend } from './api/klClient.js';
import { initLetterboxdBgSync, schedulePump } from './api/letterboxd/bgSync.js';
import { LETTERBOXD_LIVE } from './api/letterboxd/env.js';
import { CollectionsLayout } from './pages/Collections/CollectionsLayout.jsx';

import { HomePage } from './pages/Explore/HomePage.jsx';
import { TrendingPage } from './pages/Explore/TrendingPage.jsx';
import { PopularPage } from './pages/Explore/PopularPage.jsx';
import { UpcomingPage } from './pages/Explore/UpcomingPage.jsx';
import { ContinueWatchingPage } from './pages/Explore/ContinueWatchingPage.jsx';
import { GenrePage } from './pages/Explore/GenrePage.jsx';
import { DetailPage } from './pages/Content/DetailPage.jsx';
import { PersonPage } from './pages/Content/PersonPage.jsx';
import { KartoonDetailPage } from './pages/Content/KartoonDetailPage.jsx';




let lastHandledLaunchUrl = '';

export function AppShell() {
  useThemeColor();
  const location = useLocation();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  
  const isCollectionRoute = 
    matchPath('/user/:username/collections/*', location.pathname) || 
    matchPath('/user/:username/collections', location.pathname) ||
    matchPath('/user/:username/collection/:collectionName', location.pathname);
    
  const isAuthRoute = ['/login', '/register', '/forgot-password'].includes(location.pathname);

  //  TV / remote D-pad navigation 
  useTvFocus(location);

  // Sync Continue Watching & Watched Episodes across devices when logged in
  useEffect(() => {
    warmKlBackend();
    initLetterboxdBgSync();
    const triggerSync = (force = false) => {
      if (getToken()) {
        syncAccountWatchProgress(force).catch(() => {});
        syncAccountStreamPreferences(force).catch(() => {});
      }
      schedulePump(2000);
    };

    triggerSync(true);

    const handleAuthChanged = () => triggerSync(true);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') triggerSync(false);
    };
    const handleFocus = () => triggerSync(false);

    window.addEventListener('soulstash:auth-changed', handleAuthChanged);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);

    let cancelled = false;
    let appStateHandle = null;
    let urlOpenHandle = null;
    if (Capacitor.isNativePlatform()) {
      CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) triggerSync(false);
      })
        .then((h) => {
          if (cancelled) h?.remove?.();
          else appStateHandle = h;
        })
        .catch(() => {});

      const handleDeepLink = (rawUrl, { isInitialLaunch = false } = {}) => {
        if (!rawUrl || cancelled) return;
        if (isInitialLaunch) {
          if (lastHandledLaunchUrl === rawUrl) return;
          lastHandledLaunchUrl = rawUrl;
        }
        try {
          const parsed = new URL(rawUrl);
          const target = `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
          const current = `${window.location.pathname || '/'}${window.location.search || ''}${window.location.hash || ''}`;
          if (target && target !== current) {
            const isMobileCollectionDetail = /^\/user\/[^/]+\/collections\/[^/]+/i.test(parsed.pathname || '');
            navigateRef.current(target, isMobileCollectionDetail ? { state: { mobileDetail: true } } : undefined);
          }
        } catch (_) {}
      };

      CapApp.getLaunchUrl()
        .then((res) => { if (res?.url) handleDeepLink(res.url, { isInitialLaunch: true }); })
        .catch(() => {});

      CapApp.addListener('appUrlOpen', ({ url }) => handleDeepLink(url))
        .then((h) => {
          if (cancelled) h?.remove?.();
          else urlOpenHandle = h;
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      window.removeEventListener('soulstash:auth-changed', handleAuthChanged);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
      if (appStateHandle && typeof appStateHandle.remove === 'function') {
        appStateHandle.remove();
      }
      if (urlOpenHandle && typeof urlOpenHandle.remove === 'function') {
        urlOpenHandle.remove();
      }
    };
  }, []);

  // Automatically reset scroll position on route change (except when returning to pages with preserved scroll)
  useEffect(() => {
    if (location.pathname === '/posted-collections') {
      const saved = sessionStorage.getItem('posted_collections:scrollY');
      if (saved && parseInt(saved, 10) > 0) {
        return;
      }
    }
    if (location.pathname === '/posted-letterbox' || location.pathname === '/posted-letterboxd') {
      const saved = sessionStorage.getItem('posted_letterbox:scrollY');
      if (saved && parseInt(saved, 10) > 0) {
        return;
      }
    }
    window.scrollTo(0, 0);
  }, [location.pathname]);

  // Handle hardware / gesture back button on Android devices
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    let cancelled = false;
    let subHandle = null;

    const setupBackListener = async () => {
      const handle = await CapApp.addListener('backButton', ({ canGoBack }) => {
        // 1. If player modal is open, let player modal handle or dispatch player-back
        const playerModal = document.querySelector('[data-player-modal]');
        if (playerModal) {
          const backEvt = new CustomEvent('soulstash:player-back', { cancelable: true });
          window.dispatchEvent(backEvt);
          return;
        }

        // 2. If any other modal, dialog, or search overlay is open, dismiss it
        const openModal = document.querySelector('[data-open-modal], [data-search-overlay], dialog[open]');
        if (openModal) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return;
        }

        // 3. If on Home page ('/' or ''), exit the app!
        const path = window.location.pathname;
        if (path === '/' || path === '') {
          CapApp.exitApp();
          return;
        }

        // 4. Otherwise navigate back in history
        if (canGoBack) {
          navigateRef.current(-1);
        } else {
          navigateRef.current('/', { replace: true });
        }
      });
      if (cancelled) {
        handle?.remove?.();
      } else {
        subHandle = handle;
      }
    };

    setupBackListener();

    return () => {
      cancelled = true;
      if (subHandle && typeof subHandle.remove === 'function') {
        subHandle.remove();
      }
    };
  }, []);



  const routeTree = (
    <Routes>
      {/* Policy */}
      <Route path="/terms-of-service" element={<TermsPage />} />
      <Route path="/privacy-policy" element={<PrivacyPage />} />

      {/* Auth */}
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/login" element={<LoginPage />} />

      {/* Profile */}
      <Route path="/user/:username" element={<UserProfilePage />} />
      <Route path="/admin/user/:username" element={<UserProfilePage />} />
      <Route path="/edit" element={<EditProfilePage />} />
      <Route path="/settings" element={<SettingsPage />} />

      {/* Follow List */}
      <Route path="/user/:username/followers" element={<FollowListPage listType="followers" />} />
      <Route path="/user/:username/following" element={<FollowListPage listType="following" />} />

      {/* Admin */}
      <Route path="/admin" element={<AdminPage />} />

      {/* Collections */}
      <Route path="/user/:username/collection/:collectionName" element={<UserCollectionDetailPage />} />
      <Route path="/user/:username/collections" element={<CollectionsLayout />}>
        <Route index element={<Navigate to="Watched" replace />} />
        <Route path=":collectionName" element={<UserCollectionDetailPage />} />
      </Route>
      <Route path="/user/:username/collection" element={<Navigate to="../collections" replace relative="path" />} />


      {/* Explore */}
      <Route path="/" element={<HomePage />} />
      <Route path="/trending" element={<TrendingPage />} />
      <Route path="/popular" element={<PopularPage />} />
      <Route path="/upcoming" element={<UpcomingPage />} />
      <Route path="/continue-watching" element={<ContinueWatchingPage />} />
      <Route path="/posted-collections" element={<PostedCollectionsPage />} />
      <Route path="/letterboxd/:owner/:listSlug" element={LETTERBOXD_LIVE ? <LetterboxdListPage /> : <Navigate to="/posted-collections" replace />} />
      <Route path="/posted-letterbox" element={LETTERBOXD_LIVE ? <PostedLetterboxdPage /> : <Navigate to="/posted-collections" replace />} />
      <Route path="/posted-letterboxd" element={LETTERBOXD_LIVE ? <PostedLetterboxdPage /> : <Navigate to="/posted-collections" replace />} />
      <Route path="/genre/" element={<Navigate to="/" replace />} />
      <Route path="/genre" element={<Navigate to="/" replace />} />
      <Route path="/genre/:id/:name?" element={<GenrePage />} />

      {/* Content */}
      <Route path="/kartoons/:slug" element={<KartoonDetailPage />} />
      <Route path="/movie/:id" element={<DetailPage type="movie" />} />
      <Route path="/series/:id" element={<DetailPage type="series" />} />
      <Route path="/person/:id" element={<PersonPage />} />
    </Routes>
  );

  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return (
    <div className={`app-shell app-shell--textured ${isCollectionRoute ? 'collection-react-shell' : ''}`}>
      {!isOnline && (
        <div className="sticky top-0 z-[10000] flex items-center justify-between bg-amber-600/95 px-4 py-2 text-xs font-medium text-white shadow-md backdrop-blur">
          <div className="flex items-center gap-2">
            <i className="fas fa-wifi-slash text-sm"></i>
            <span>Offline — Showing saved data from local cache</span>
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded bg-black/30 px-2.5 py-1 text-[11px] font-semibold hover:bg-black/50 transition-colors"
          >
            Retry
          </button>
        </div>
      )}
      <ReactNavbar />
      <main className={`app-main ${isAuthRoute ? 'app-main--auth' : ''}`}>
        <div className={`app-container ${isCollectionRoute ? 'app-container--collections' : ''}`}>
          {routeTree}
        </div>
        <SmartFooter />
      </main>
      <UpdateNotificationModal />
    </div>
  );
}
