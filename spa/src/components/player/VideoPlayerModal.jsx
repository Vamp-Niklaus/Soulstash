import { setNativeScale } from '../../utils/formatters.js';
import { useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { SESSION_SCRAPED } from '../../utils/constants.js';
import { isDirectMediaUrl } from '../../utils/formatters.js';
import { DirectVideoControls } from './DirectVideoControls.jsx';
import { createExoVideoAdapter, isNativeExoAvailable } from './exoAdapter.js';
import { createVlcVideoAdapter } from './vlcAdapter.js';
import { useCastState } from './castService.js';
import { UnifiedYouTubePlayer, extractYouTubeVideoId } from './UnifiedYouTubePlayer.jsx';
import { YouTubePlayerChrome } from './YouTubePlayerChrome.jsx';
import { PlayerGestureHud, playerStageStyle, playerTap as NativeTap, playerZoom as ZoomPlugin, usePlayerGestures } from './playerGestures.jsx';
import { Capacitor } from '@capacitor/core';
import { ScreenOrientation } from '@capacitor/screen-orientation';
import React, { useState, useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from '../../utils/toast.js';
import { apiFetch } from '../../api/client.js';
import { ActionButton } from '../ui/ActionButton.jsx';
import {
  fetchKartoonsStremioStreams,
  resolveKartoonsEpisodeId,
  resolveKartoonsMovieId,
  searchKartoonsAll
} from '../../api/kartoons.js';
import { findKartoonsMatch } from '../../utils/kartoonsSearch.js';
import { cleanAnimeTitle, resolveAnimeEntry } from '../../utils/animeResolver.js';
import { reportPlayerIssue } from '../../utils/playerTelemetry.js';
import { inferSubtitleLabel, isFakeSubtitleUrl } from '../../utils/subtitleUtils.js';
import { normalizeAudioCode, recordUserAudioChoice, resolveDefaultAudioLang } from '../../utils/audioPrefs.js';
import { fetchTorrentioStreams } from '../../utils/torrentio.js';
import { useAppLayoutMode } from '../../hooks/useAppLayoutMode.js';
import { useAuthSession } from '../../hooks/useAuthSession.js';
import { restoreAppOrientation } from '../../utils/rotation.js';
import {
  DevSniffer,
  appendCoreDumpLocally,
  cancelProviderExtraction,
  drainNativeSnifferLogs,
  isNativeApk,
  openExternalVideoPlayer,
  safeSerializeDevValue,
  uploadDeveloperLog,
  useBetaProductionMode,
  useBetaTesterLive,
  useDeveloperMode,
  warmLocalProxyBaseUrl
} from '../../utils/devMode.js';
import { mediaIdentityKey, rebindLocalProxyUrl, useStreamMatrix } from './useStreamMatrix.js';
import { useBackgroundProber } from './useBackgroundProber.js';
import { createProviderAdapter } from './providerFactory.js';
import { UnifiedMatrixPanel } from './UnifiedMatrixPanel.jsx';
import { TesterLivePanel } from './TesterLivePanel.jsx';
import { getPrecisionSnapshot, recordServerOutcome } from './precisionMatrix.js';

function computeInlineCapable() {
  return false;
}

async function nativeTapCenter(el) {
  if (!Capacitor.isNativePlatform() || !el) return;
  const r = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  try {
    await NativeTap.tap({
      x: (r.left + r.width / 2) * dpr,
      y: (r.top + r.height / 2) * dpr,
    });
    console.info('[NativeTap] tapped center of iframe', {
      x: (r.left + r.width / 2) * dpr,
      y: (r.top + r.height / 2) * dpr,
    });
  } catch (err) {
    console.warn('[NativeTap] tap failed', err);
  }
}

// Assume PlayerErrorBoundary is imported
import { PlayerErrorBoundary } from './PlayerErrorBoundary.jsx';

// Assume buildPlayerSourceSlots is imported
import {
  buildPlayerSourceSlots,
  firstPlayableUrl,
  sourceKeyText,
  getCanonicalSourceKey,
  isDelayedPreferenceKey,
  buildAnimeSourcesList
} from '../../utils/playerUtils.js';
import {
  getCachedAnimeIds,
  saveCachedAnimeIds,
  resolvePreferredSource,
  recordStreamSelection,
  getContentItemStreamKey,
  hasSavedSeriesLastStream,
  sortSourcesByPreference
} from '../../utils/streamPreferences.js';
import { saveWatchProgress, removeWatchProgress, advanceToNextEpisodeOrRemove, getSavedProgress, markEpisodeWatched, saveNextEpisodeProgress } from '../../utils/watchProgress.js';

import { loadHlsJs, startHlsSession, safePlay } from './hlsSession.js';

export function VideoPlayerModal({ request, onClose, hasNextEpisode, onNextEpisode }) {
  const auth = useAuthSession();
  const [devMode] = useDeveloperMode();
  const prodMode = true;
  const testerLive = false;
  const isBetaApk = isNativeApk();
  const autoUnifiedDoneForUrlRef = useRef('');
  const failedUnifiedUrlsRef = useRef(new Set());
  // Permanent-per-movie blacklist of wrong-runtime streams (survives activeUrl switches!).
  // Stores both exact URL and canonical mediaIdentityKey so duplicate mirrors (e.g. VidBolt/Vidly/Filmu Atlas)
  // pointing to the exact same wrong MP4 are all skipped immediately.
  const runtimeRejectedKeysRef = useRef(new Set());
  const isRuntimeRejected = useCallback((url) => {
    const u = String(url || '');
    if (!u) return false;
    const set = runtimeRejectedKeysRef.current;
    if (set.has(u)) return true;
    const mk = mediaIdentityKey(u);
    return Boolean(mk && set.has(mk));
  }, []);
  const isUrlRejected = useCallback((url) => {
    const u = String(url || '');
    if (!u) return true;
    return failedUnifiedUrlsRef.current.has(u) || isRuntimeRejected(u);
  }, [isRuntimeRejected]);
  const devCaptureActive = false;
  const canUploadMongoDump = false;
  const [unifiedOverrideUrl, setUnifiedOverrideUrl] = useState('');
  const [unifiedError, setUnifiedError] = useState('');
  const [switchStatus, setSwitchStatus] = useState('');
  const [switchToast, setSwitchToast] = useState('');
  const switchToastTimerRef = useRef(0);
  const showSwitchToast = useCallback((msg, ms = 2600) => {
    window.clearTimeout(switchToastTimerRef.current);
    setSwitchToast(String(msg || ''));
    if (msg) {
      switchToastTimerRef.current = window.setTimeout(() => setSwitchToast(''), ms);
    }
  }, []);
  const [preferredAudioLang, setPreferredAudioLang] = useState(() => resolveDefaultAudioLang(request?.originalLanguage));
  const preferredQualityRef = useRef(0);
  const manualQualityLockRef = useRef(false);
  const [torrentStreams, setTorrentStreams] = useState([]);
  const [activeTorrentId, setActiveTorrentId] = useState('');
  const activeTorrentIdRef = useRef('');
  const activeTorrentUrlRef = useRef('');
  const autoTorrentTriedRef = useRef(false);
  const torrentStatsTimerRef = useRef(0);
  const [browseTorrentMode, setBrowseTorrentMode] = useState(false);
  // Single source of truth for highlights: ONLY what is actually PLAYING is blue!
  const [playingSourceUrl, setPlayingSourceUrl] = useState('');
  const [playingServerId, setPlayingServerId] = useState(null);
  const [pendingSourceUrl, setPendingSourceUrl] = useState('');
  const [pendingServerId, setPendingServerId] = useState(null);
  const pendingAttemptRef = useRef(null); // { sourceUrl, serverId, url, isTorrent, label }
  const userLockedChoiceRef = useRef(false);
  const [prodWaitTimedOut, setProdWaitTimedOut] = useState(false);
  const exoAdapterRef = useRef(null);
  const exoPlaybackRef = useRef(null);
  const [exoActive, setExoActive] = useState(false);
  const [exoTracks, setExoTracks] = useState({ audioTracks: [], subtitleTracks: [], warnings: [], video: {} });
  const startupTriedUrlsRef = useRef(new Set());
  const workingUrlsRef = useRef(new Set());
  const lastWorkingServerRef = useRef(null);
  const hasPlayedOnceRef = useRef(false);
  const manualSelectionPendingRef = useRef(false);
  const refreshedServerIdsRef = useRef(new Set());
  const pendingRefreshServerRef = useRef(null); // { serverId, oldUrl, label, timerId }
  const pendingSourceOverrideRef = useRef(null); // { sourceUrl, url, serverId }
  const fallbackTimerRef = useRef(0);
  const [brokenServerIds, setBrokenServerIds] = useState(() => new Set());
  const cancelFallbackCountdown = useCallback(() => {
    if (fallbackTimerRef.current) {
      window.clearInterval(fallbackTimerRef.current);
      fallbackTimerRef.current = 0;
    }
    if (pendingRefreshServerRef.current?.timerId) {
      window.clearTimeout(pendingRefreshServerRef.current.timerId);
    }
    pendingRefreshServerRef.current = null;
  }, []);
  useEffect(() => () => cancelFallbackCountdown(), [cancelFallbackCountdown]);
  const castState = useCastState();
  const isCastActive = Boolean(castState.connected);
  // Stop local HLS/MP4 decoding & prevent stale background auto-switches while casting to TV.
  const isCastActiveRef = useRef(false);
  isCastActiveRef.current = isCastActive;
  useEffect(() => {
    if (!isCastActive) return;
    if (hlsInstanceRef.current) {
      try { hlsInstanceRef.current.destroy(); } catch {}
      hlsInstanceRef.current = null;
    }
    hlsSessionActiveRef.current = false;
    try { directVideoRef.current?.pause?.(); } catch {}
  }, [isCastActive]);
  const [startupStatusMsg, setStartupStatusMsg] = useState('');
  const [ytQualities, setYtQualities] = useState([]);
  const [ytCurrentQuality, setYtCurrentQuality] = useState('auto');
  const [ytErrorCode, setYtErrorCode] = useState('');
  const [ytTime, setYtTime] = useState(0);
  const [ytDuration, setYtDuration] = useState(0);
  const [ytMuted, setYtMuted] = useState(false);
  const [favSourceKey, setFavSourceKey] = useState(() => {
    try {
      const single = localStorage.getItem('ss_fav_source_v1');
      if (single !== null) return single || '';
      const raw = localStorage.getItem('ss_fav_sources_v1');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) && arr.length ? String(arr[0] || '') : '';
    } catch { return ''; }
  });
  useEffect(() => {
    const syncFav = () => {
      try {
        const single = localStorage.getItem('ss_fav_source_v1');
        if (single !== null) { setFavSourceKey(single || ''); return; }
        const raw = localStorage.getItem('ss_fav_sources_v1');
        const arr = raw ? JSON.parse(raw) : [];
        setFavSourceKey(Array.isArray(arr) && arr.length ? String(arr[0] || '') : '');
      } catch { setFavSourceKey(''); }
    };
    window.addEventListener('ss-fav-source-changed', syncFav);
    window.addEventListener('storage', syncFav);
    return () => {
      window.removeEventListener('ss-fav-source-changed', syncFav);
      window.removeEventListener('storage', syncFav);
    };
  }, []);
  useEffect(() => {
    startupTriedUrlsRef.current = new Set();
    workingUrlsRef.current = new Set();
    runtimeRejectedKeysRef.current = new Set();
    failedUnifiedUrlsRef.current = new Set();
    lastWorkingServerRef.current = null;
    hasPlayedOnceRef.current = false;
    manualSelectionPendingRef.current = false;
    manualQualityLockRef.current = false;
    if (directVideoRef.current) directVideoRef.current.__ssManualQuality = false;
    refreshedServerIdsRef.current = new Set();
    resumeAfterRetryRef.current = 0;
    pendingSourceOverrideRef.current = null;
    autoUnifiedDoneForUrlRef.current = '';
    setUnifiedOverrideUrl('');
    setUnifiedError('');
    setSwitchStatus('');
    setIsDirectVideoPlaying(false);
    setActiveServerId(null);
    setExoTracks({ audioTracks: [], subtitleTracks: [], warnings: [], video: {} });
    if (exoAdapterRef.current) {
      try { exoAdapterRef.current.destroy(); } catch {}
      exoAdapterRef.current = null;
      exoPlaybackRef.current = null;
      setExoActive(false);
    }
    setPreferredAudioLang(resolveDefaultAudioLang(request?.originalLanguage));
    setTorrentStreams([]);
    setActiveTorrentId('');
    activeTorrentIdRef.current = '';
    activeTorrentUrlRef.current = '';
    autoTorrentTriedRef.current = false;
    setBrowseTorrentMode(false);
    setPlayingSourceUrl('');
    setPlayingServerId(null);
    setPendingSourceUrl('');
    setPendingServerId(null);
    pendingAttemptRef.current = null;
    userLockedChoiceRef.current = false;
    window.clearInterval(torrentStatsTimerRef.current);
    if (Capacitor.isNativePlatform()) {
      DevSniffer?.clearLogs?.().catch(() => {});
      DevSniffer?.stopTorrentStream?.().catch(() => {});
    }
    cancelFallbackCountdown();
    setBrokenServerIds(new Set());
    setStartupStatusMsg('');
    setYtQualities([]);
    setYtCurrentQuality('auto');
    setYtErrorCode('');
    setYtTime(0);
    setYtDuration(0);
    setYtMuted(false);
  }, [request?.tmdbId, request?.kartoonsSlug, request?.seasonNumber, request?.episodeNumber]);
  const [activeServerId, setActiveServerId] = useState(null);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [devDumpStatus, setDevDumpStatus] = useState(null);
  const devDumpStatusTimerRef = useRef(0);
  const devPostMessagesRef = useRef([]);
  const devUiEventsRef = useRef([]);
  const devFlushingRef = useRef(false);
  const isValidRequest = Boolean(request?.tmdbId || request?.kartoonsSlug || request?.kartoonsEpisodeId);
  const initialAnimeCache = useMemo(() => getCachedAnimeIds(request), [request]);
  const [selectedGroup, setSelectedGroup] = useState(request?.isTrailer ? 'subbed' : 'hindi');
  const [hindiSources, setHindiSources] = useState([]);
  const [animeSources, setAnimeSources] = useState(() =>
    initialAnimeCache?.anilistId > 0
      ? buildAnimeSourcesList(initialAnimeCache.anilistId, initialAnimeCache.malId, request?.episodeNumber || 1)
      : []
  );
  const [kartoonSources, setKartoonSources] = useState([]);
  const [kartoonResolveDone, setKartoonResolveDone] = useState(false);
  // True once we've waited long enough for Kartoon to resolve; after that other sources may start.
  const [kartoonGraceOver, setKartoonGraceOver] = useState(false);
  const [animeResolveDone, setAnimeResolveDone] = useState(() => Boolean(initialAnimeCache));
  const [animeGraceOver, setAnimeGraceOver] = useState(() => Boolean(initialAnimeCache));
  const [backendGraceOver, setBackendGraceOver] = useState(false);
  const [kartoonRetryKey, setKartoonRetryKey] = useState(0);
  const [hlsForcedUrl, setHlsForcedUrl] = useState('');
  const kartoonAutoRetriedRef = useRef(0); // number of fresh-URL re-resolves already tried
  const hlsSessionActiveRef = useRef(false);
  const resumeAfterRetryRef = useRef(0);
  const sessionRecordedRef = useRef(new Set());
  const [anilistId, setAnilistId] = useState(() =>
    initialAnimeCache?.anilistId > 0 ? initialAnimeCache.anilistId : null
  );
  const [activeUrl, setActiveUrl] = useState(() => {
    if (request?.isTrailer) {
      if (request?.youtubeTrailerKey) {
        return `https://www.youtube-nocookie.com/embed/${request.youtubeTrailerKey}?autoplay=1&rel=0`;
      }
      if (Array.isArray(request?.fallbackSources)) {
        const found = request.fallbackSources.find((s) => s.id === 'youtube');
        if (found?.url) return found.url;
      }
    }
    return '';
  });
  const [hasManualSourceSelection, setHasManualSourceSelection] = useState(false);
  const [sourceSignature, setSourceSignature] = useState('');
  const [failedUrls, setFailedUrls] = useState(() => new Set());
  const [verifiedUrls, setVerifiedUrls] = useState(() => new Set());
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [draggingPlayer, setDraggingPlayer] = useState(false);
  const [iframeReloadKey, setIframeReloadKey] = useState(0);
  const [scale, setScale] = useState(1.0);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [nativeChrome, setNativeChrome] = useState(false);
  const [directControlsShown, setDirectControlsShown] = useState(false);
  const [menuBtnVisible, setMenuBtnVisible] = useState(true);
  const [menuWakeTick, setMenuWakeTick] = useState(0);
  const [showMenuHint, setShowMenuHint] = useState(true);
  const [isUnifiedFs, setIsUnifiedFs] = useState(() => (
    typeof document !== 'undefined' && Boolean(document.fullscreenElement || document.webkitFullscreenElement)
  ));
  const [playerDisplayMode, setPlayerDisplayMode] = useState(3);
  const [isStreamLoading, setIsStreamLoading] = useState(true);
  const [isDirectVideoPlaying, setIsDirectVideoPlaying] = useState(false);
  const [isSizeFocusedVisual, setIsSizeFocusedVisual] = useState(false);
  const rootRef = useRef(null);
  const iframeRef = useRef(null);
  const directVideoRef = useRef(null);
  // Wraps the direct <video> and its on-screen controls. Fullscreen targets this, so the controls stay visible.
  const directWrapRef = useRef(null);
  const playLogRef = useRef({ url: '', t: 0, logged: false }); // for "video started playing" debug log
  const mediaAreaRef = useRef(null);
  const fullscreenButtonRef = useRef(null);
  const sourceToggleRef = useRef(null);
  const sourceHideRef = useRef(null);
  const focusSourceAfterExpandRef = useRef(false);
  const playerDisplayModeRef = useRef(3);
  // When the Back key was already handled by the key handler, the browser's history-back that
  // follows must not run a second action (the iframe path only gets the history-back).
  const lastBackHandledAtRef = useRef(0);
  const openerRef = useRef(typeof document !== 'undefined' ? document.activeElement : null);
  // Tracks active focus zone: 'playback' | 'controls'
  const focusZoneRef = useRef('playback');
  // Tracks where focus was last targeted in the player: 'size' | 'controls' | 'iframe'
  const playerFocusTargetRef = useRef('iframe');
  // Timestamp when Size button was last focused
  const sizeFocusLastAtRef = useRef(0);
  const sizeFocusedRef = useRef(false);
  const hlsInstanceRef = useRef(null);
  const hlsErrorHandlerRef = useRef(null);
  const scrollContainerRef = useRef(null);
  const lastTelemetryTimeRef = useRef(0);
  const autoSwitchedToKartoonRef = useRef(false);
  
  const playerBoxRef = useRef(null);
  const dragStateRef = useRef(null);
  const isDesktopViewport = typeof window !== 'undefined' ? window.innerWidth >= 768 : true;
  const isAndroidViewport = !isDesktopViewport;
  const modalPadding = 16;
  const controlsHeight = isAndroidViewport ? 40 : 44;
  const verticalInset = isDesktopViewport ? 10 : 36;
  const chromeAllowance = isDesktopViewport ? 134 : 126;
  const widthLimit = isDesktopViewport ? '99vw' : '96vw';
  const maxPlayerWidth = isDesktopViewport ? '1760px' : '1400px';
  const fallbackSources = Array.isArray(request?.fallbackSources)
    ? request.fallbackSources.filter((source) => source?.url)
    : [];

  const savedProgress = useMemo(() => getSavedProgress(request), [request]);
  const initialResumeTime = Number(request?.resumeTime || savedProgress?.currentTime) || 0;
  const latestPlaybackTimeRef = useRef(initialResumeTime);
  const requestRef = useRef(request);
  useEffect(() => {
    requestRef.current = request;
  }, [request]);

  useEffect(() => {
    return () => {
      if (latestPlaybackTimeRef.current >= 5 && requestRef.current) {
        const req = requestRef.current;
        const estDuration = Number(req?.duration) || (Number(req?.runtime) ? req.runtime * 60 : (req?.mediaType === 'movie' ? 7200 : 1440));
        saveWatchProgress(req, latestPlaybackTimeRef.current, estDuration);
      }
    };
  }, []);

  const resolvedEmbedUrl = useMemo(() => {
    if (!activeUrl) return '';
    let out = activeUrl;
    try {
      const u = new URL(out);
      const host = u.hostname.toLowerCase();
      if (initialResumeTime > 5) {
        const t = Math.floor(initialResumeTime);
        if (host.includes('vidbolt') || host.includes('vidfast') || host.includes('vidrift')) {
          if (!u.searchParams.has('startAt')) u.searchParams.set('startAt', String(t));
        }
        if (host.includes('framex') || host.includes('framextv')) {
          if (!u.searchParams.has('t') && !u.searchParams.has('start')) u.searchParams.set('t', String(t));
        }
      }
      // Never let hidden background probe iframes auto-play audio behind our Unified player!
      if (prodMode && !/youtube|youtu\.be/i.test(host) && (host.includes('vidbolt') || host.includes('vidrift') || host.includes('vidfast'))) {
        if (u.searchParams.has('autoPlay')) u.searchParams.set('autoPlay', 'false');
        if (u.searchParams.has('autoplay')) u.searchParams.set('autoplay', '0');
      }
      out = u.toString();
    } catch (_) {
      return activeUrl;
    }
    return out;
  }, [activeUrl, initialResumeTime, prodMode]);

  const { isTvLayout } = useAppLayoutMode();
  const isTv = isTvLayout || (typeof document !== 'undefined' && document.documentElement.classList.contains('layout-tv-mode'));
  const inlineCapableRef = useRef(undefined);
  if (inlineCapableRef.current === undefined) {
    inlineCapableRef.current = !isTv && computeInlineCapable();
  }
  const [presentation, setPresentation] = useState(inlineCapableRef.current ? 'inline' : 'fullscreen');
  const presentationRef = useRef(presentation);
  presentationRef.current = presentation;
  const passClickRef = useRef(false);
  const menuOpenRef = useRef(false);
  const directPlaybackRef = useRef(false);
  const nativeChromeRef = useRef(false);
  const hideMenuBtnRef = useRef(false);
  menuOpenRef.current = menuOpen;
  nativeChromeRef.current = nativeChrome;
  useEffect(() => {
    setDirectControlsShown(false);
  }, [activeUrl, iframeReloadKey]);

  const gestures = usePlayerGestures({
    // Merge gestures seamlessly with Unified/Stremio controls (playerGestures already ignores touches on buttons/sliders/menus!).
    enabled: presentation === 'fullscreen' && !isTv && !menuOpen,
    videoRef: directVideoRef,
    boxRef: mediaAreaRef,
    passClickRef,
    resetKey: `${activeUrl || ''}:${iframeReloadKey}`,
    buttonScale: scale,
    onFitChange: () => {
      setScale(1.0);
      setNativeScale(1.0);
    },
    onTap: () => {
      if (menuOpenRef.current) {
        hideMenuBtnRef.current = true;
        setSourcesExpanded(false);
        setMenuOpen(false);
        return;
      }
      if (directPlaybackRef.current && nativeChromeRef.current) {
        setNativeChrome(false);
        hideMenuBtnRef.current = true;
        setMenuBtnVisible(false);
        return;
      }
      wakeMenuBtn();
      if (directPlaybackRef.current) setNativeChrome(true);
    }
  });
  const gestureOn = presentation === 'fullscreen' && !isTv;

  const [tvControlsVisible, setTvControlsVisible] = useState(true);
  const tvHideTimerRef = useRef(null);

  const updatePlayerDisplayMode = useCallback((mode) => {
    playerDisplayModeRef.current = mode;
    if (mode >= 2) {
      setDragOffset({ x: 0, y: 0 });
    }
    setPlayerDisplayMode(mode);
  }, []);

  const focusPlaybackContext = useCallback((reason, preferredTarget = null) => {
    focusZoneRef.current = 'playback';
    playerFocusTargetRef.current = 'iframe';
    sizeFocusedRef.current = false;
    setIsSizeFocusedVisual(false);
    const resolveTarget = () => {
      if (preferredTarget?.isConnected) return preferredTarget;
      const target = isDirectMediaUrl(activeUrl) ? directVideoRef.current : iframeRef.current;
      return target?.isConnected ? target : null;
    };

    const initialTarget = resolveTarget();
    if (!initialTarget) {
      console.warn('[Soulstash Player Focus] playback target unavailable', {
        reason,
        mode: playerDisplayModeRef.current,
        activeUrlPresent: Boolean(activeUrl),
        iframePresent: Boolean(iframeRef.current?.isConnected),
        videoPresent: Boolean(directVideoRef.current?.isConnected)
      });
      return false;
    }

    // Wait for the mode/fullscreen layout to settle, then re-read the ref in
    // case a source change replaced the iframe while the request was pending.
    window.requestAnimationFrame(() => {
      const target = resolveTarget();
      if (!target) {
        console.warn('[Soulstash Player Focus] playback target disappeared before focus', {
          reason,
          mode: playerDisplayModeRef.current
        });
        return;
      }

      let focusError = null;
      try {
        target.focus({ preventScroll: true });
        if (target.tagName === 'IFRAME') target.contentWindow?.focus?.();
      } catch (error) {
        focusError = error;
      }

      const rect = target.getBoundingClientRect();
      console.info('[Soulstash Player Focus] playback focus result', {
        reason,
        mode: playerDisplayModeRef.current,
        target: target.tagName,
        connected: target.isConnected,
        parentDocumentFocusedFrame: document.activeElement === target,
        activeElement: document.activeElement?.tagName || null,
        frameCenter: {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2)
        },
        fullscreenElement: (document.fullscreenElement || document.webkitFullscreenElement)?.tagName || null,
        focusError: focusError?.message || null,
        crossOriginFrameContents: target.tagName === 'IFRAME'
          ? 'not inspectable or directly focusable from the parent document'
          : 'same-origin video element'
      });
    });
    return true;
  }, [activeUrl]);

  const focusSizeControl = useCallback(() => {
    focusZoneRef.current = 'controls';
    playerFocusTargetRef.current = 'size';
    sizeFocusLastAtRef.current = Date.now();
    sizeFocusedRef.current = true;
    setIsSizeFocusedVisual(true);
    window.requestAnimationFrame(() => {
      const target = fullscreenButtonRef.current || playerBoxRef.current?.querySelector('button[data-player-size="true"]');
      if (!target?.isConnected) {
        console.warn('[Soulstash Player Focus] size control unavailable');
        return;
      }
      document.querySelectorAll('.tv-focused').forEach((el) => el.classList.remove('tv-focused'));
      target.classList.add('tv-focused');
      document.documentElement.classList.add('tv-nav-active');
      document.documentElement.classList.remove('tv-nav-dim', 'tv-nav-hidden');
      target.focus({ preventScroll: true });
      console.info('[Soulstash Player Focus] size control focused', {
        parentDocumentFocusedControl: document.activeElement === target
      });
    });
  }, []);

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const isClosingRef = useRef(false);

  const wakeTvControls = useCallback(() => {
    setTvControlsVisible(true);
    if (tvHideTimerRef.current) clearTimeout(tvHideTimerRef.current);
    if (isTv) {
      tvHideTimerRef.current = setTimeout(() => {
        setTvControlsVisible(false);
      }, 4000);
    }
  }, [isTv]);

  const handleCloseClick = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;

    if (latestPlaybackTimeRef.current >= 5 && requestRef.current) {
      const req = requestRef.current;
      const estDuration = Number(req?.duration) || (Number(req?.runtime) ? req.runtime * 60 : (req?.mediaType === 'movie' ? 7200 : 1440));
      saveWatchProgress(req, latestPlaybackTimeRef.current, estDuration);
    }

    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      }
    } catch (e) {}

    if (window.history.state?.playerOpen) {
      try {
        window.history.back();
      } catch (e) {}
    }
    if (isNativeApk()) {
      cancelProviderExtraction('modal_unmount').catch(() => {});
    }
    if (onCloseRef.current) {
      onCloseRef.current();
    }
    window.requestAnimationFrame(() => {
      if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true });
    });
  }, []);

  const prevDisplayModeRef = useRef(playerDisplayMode);
  useEffect(() => {
    if ((playerDisplayMode === 1 || playerDisplayMode === 2) && prevDisplayModeRef.current === 3) {
      console.info(`[Soulstash Player Focus] Entered mode ${playerDisplayMode} from mode 3, focusing Size control`);
      focusSizeControl();
    } else if (playerDisplayMode === 1 && prevDisplayModeRef.current > 1) {
      console.info('[Soulstash Player Focus] Entered mode 1 from higher mode, focusing Size control');
      focusSizeControl();
    }
    prevDisplayModeRef.current = playerDisplayMode;
  }, [playerDisplayMode, focusSizeControl]);

  useEffect(() => {
    const isExpanded = playerDisplayMode >= 2 || presentation === 'fullscreen';
    document.body.classList.toggle('player-fullscreen-active', isExpanded);
    return () => {
      document.body.classList.remove('player-fullscreen-active');
    };
  }, [playerDisplayMode, presentation]);

  useEffect(() => {
    const handlePlaybackTelemetry = (event) => {
      const data = event?.data;
      if (!data) return;

      let time = null;
      let duration = null;
      let isEnded = false;

      // VidRift
      if (data.type === 'vidrift:progress') {
        time = Number(data.currentTime);
        duration = Number(data.duration);
      } else if (data.type === 'vidrift:ended') {
        isEnded = true;
      }
      // VidBolt
      else if (data.event === 'timeupdate' || data.type === 'timeupdate') {
        time = Number(data.time ?? data.currentTime);
        duration = Number(data.duration);
      } else if (data.event === 'ended' || data.type === 'ended') {
        isEnded = true;
      }
      // VidFast
      else if (data.type === 'PLAYER_EVENT' && data.data) {
        if (data.data.event === 'ended') {
          isEnded = true;
        } else if (data.data.event === 'timeupdate' || data.data.currentTime != null) {
          time = Number(data.data.currentTime);
          duration = Number(data.data.duration);
        }
      } else if (data.type === 'MEDIA_DATA' && data.data) {
        time = Number(data.data.currentTime);
        duration = Number(data.data.duration);
      }
      // FrameXTV
      else if (data.event === 'frameXTV:timeupdate') {
        time = Number(data.currentTime);
        duration = Number(data.duration);
      }
      // Vidly
      else if (data.type === 'VIDLY_PLAYER_EVENT' && data.data) {
        if (data.data.event === 'ended') {
          isEnded = true;
        } else if (data.data.currentTime != null) {
          time = Number(data.data.currentTime);
          duration = Number(data.data.duration);
        }
      } else if (data.type === 'SYNC_HISTORY' && data.data) {
        time = Number(data.data.watched);
        duration = Number(data.data.duration);
      }
      // Generic
      else if (typeof data.currentTime === 'number' && Number.isFinite(data.currentTime)) {
        time = data.currentTime;
        duration = Number(data.duration);
      }

      // Check for episode change events from internal player embeds
      const epData = data?.data || data;
      const detectedEp = Number(epData?.episode ?? epData?.episodeNumber ?? epData?.ep);
      const detectedSeason = Number(epData?.season ?? epData?.seasonNumber ?? epData?.s);
      if (detectedEp && Number.isFinite(detectedEp) && detectedEp > 0 && request?.episodeNumber) {
        const prevEp = Number(request.episodeNumber);
        const prevSeason = Number(request.seasonNumber || 1);
        const nextSeason = detectedSeason && Number.isFinite(detectedSeason) && detectedSeason > 0 ? detectedSeason : prevSeason;
        if (prevEp !== detectedEp || prevSeason !== nextSeason) {
          const seriesId = request.id || request.tmdbId || request.kartoonsSlug;
          markEpisodeWatched(seriesId, prevSeason, prevEp);
          request.episodeNumber = detectedEp;
          request.seasonNumber = nextSeason;
          saveNextEpisodeProgress(request, nextSeason, detectedEp);
          latestPlaybackTimeRef.current = 0;
        }
      }

      if (isEnded) {
        advanceToNextEpisodeOrRemove(request);
        return;
      }

      if (time != null && Number.isFinite(time) && time > 5) {
        lastTelemetryTimeRef.current = Date.now();
        latestPlaybackTimeRef.current = time;
        saveWatchProgress(request, time, duration);
      }
    };

    window.addEventListener('message', handlePlaybackTelemetry);
    return () => window.removeEventListener('message', handlePlaybackTelemetry);
  }, [request]);

  // Reliable watch-progress heartbeat timer for players/iframes that don't emit postMessage telemetry
  useEffect(() => {
    if (!activeUrl || isStreamLoading) return undefined;
    const startTime = Date.now();
    const baseResumeTime = Number(initialResumeTime) || 0;
    const estDuration = Number(request?.duration) || (Number(request?.runtime) ? request.runtime * 60 : (request?.mediaType === 'movie' ? 7200 : 1440));

    const interval = setInterval(() => {
      // If telemetry already gave us fresh updates within 10s, don't overwrite with elapsed
      if (Date.now() - lastTelemetryTimeRef.current < 10000) return;
      const elapsedSeconds = baseResumeTime + Math.floor((Date.now() - startTime) / 1000);
      if (elapsedSeconds >= 5) {
        latestPlaybackTimeRef.current = elapsedSeconds;
        saveWatchProgress(request, elapsedSeconds, estDuration);
      }
    }, 5000);

    return () => clearInterval(interval);
  }, [activeUrl, isStreamLoading, initialResumeTime, request]);

  useEffect(() => {
    const handleIframeActivate = (e) => {
      const frame = e.detail?.target || iframeRef.current;
      focusZoneRef.current = 'playback';
      playerFocusTargetRef.current = 'iframe';
      sizeFocusedRef.current = false;
      setIsSizeFocusedVisual(false);
      if (frame && Capacitor.isNativePlatform()) {
        console.info('[Soulstash Player] OK/Enter on iframe boundary -> calling nativeTapCenter');
        nativeTapCenter(frame);
      }
    };
    window.addEventListener('soulstash:player-iframe-activate', handleIframeActivate);
    return () => window.removeEventListener('soulstash:player-iframe-activate', handleIframeActivate);
  }, []);

  const returnToDefaultPlayerMode = useCallback(() => {
    try {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit && (document.fullscreenElement || document.webkitFullscreenElement)) {
        Promise.resolve(exit.call(document)).catch(() => {});
      }
    } catch (_) {}

    setSourcesExpanded(false);
    setNativeChrome(false);
    updatePlayerDisplayMode(1);
    setTvControlsVisible(true);
    if (tvHideTimerRef.current) clearTimeout(tvHideTimerRef.current);
    if (isTv) {
      tvHideTimerRef.current = setTimeout(() => setTvControlsVisible(false), 4000);
    }
  }, [isTv, updatePlayerDisplayMode]);

  const enterPlayerFullscreen = useCallback(() => {
    if (Capacitor.isNativePlatform()) {
      ScreenOrientation.lock({ orientation: 'landscape' }).catch(() => {});
      ZoomPlugin.setImmersive({ immersive: true }).catch(() => {});
    } else if (!document.fullscreenElement && !document.webkitFullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
      try { screen.orientation?.lock?.('landscape'); } catch (_) {}
    }
    setPresentation('fullscreen');
    try { window.history.pushState({ playerOpen: true, playerFs: true }, ''); } catch (_) {}
  }, []);

  const exitPlayerFullscreen = useCallback(async ({ fromSystem = false } = {}) => {
    if (Capacitor.isNativePlatform()) {
      await ZoomPlugin.setImmersive({ immersive: false }).catch(() => {});
      await ZoomPlugin.setBrightness({ value: -1 }).catch(() => {});
      await restoreAppOrientation();
    } else {
      if (!fromSystem && (document.fullscreenElement || document.webkitFullscreenElement)) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) await Promise.resolve(exit.call(document)).catch(() => {});
      }
      await screen.orientation?.unlock?.().catch(() => {});
    }
    setPresentation('inline');
  }, []);

  // Phones open inline under the status bar. Desktop and TV still open fullscreen.
  useEffect(() => {
    if (!inlineCapableRef.current) {
      if (Capacitor.isNativePlatform()) {
        ScreenOrientation.lock({ orientation: 'landscape' }).catch(() => {});
        ZoomPlugin.setImmersive({ immersive: true }).catch(() => {});
      } else {
        rootRef.current?.requestFullscreen?.().catch(() => {});
      }
    }
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      setIsUnifiedFs(active);
      if (!active && inlineCapableRef.current && presentationRef.current === 'fullscreen') {
        exitPlayerFullscreen({ fromSystem: true });
      }
    };
    onFsChange();
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
      document.documentElement.classList.remove('inline-player-open');
      if (Capacitor.isNativePlatform()) {
        ZoomPlugin.setImmersive({ immersive: false }).catch(() => {});
        ZoomPlugin.setBrightness({ value: -1 }).catch(() => {});
        restoreAppOrientation();
      }
    };
  }, [exitPlayerFullscreen]);

  const wakeMenuBtn = useCallback(() => {
    setMenuBtnVisible(true);
    setMenuWakeTick((t) => t + 1);
  }, []);

  // Show Menu button on start, mouse move, or touch; auto-hide after 2s when watching.
  useEffect(() => {
    if (menuOpen) {
      setShowMenuHint(false);
      setMenuBtnVisible(false);
      return undefined;
    }
    if (hideMenuBtnRef.current) {
      hideMenuBtnRef.current = false;
      setMenuBtnVisible(false);
      setShowMenuHint(false);
      return undefined;
    }
    setMenuBtnVisible(true);
    const t = window.setTimeout(() => {
      setMenuBtnVisible(false);
      setShowMenuHint(false);
    }, 2000);
    return () => window.clearTimeout(t);
  }, [menuOpen, menuWakeTick]);

  useEffect(() => {
    if (menuOpen) return undefined;
    const onActivity = () => wakeMenuBtn();
    window.addEventListener('mousemove', onActivity, { passive: true });
    window.addEventListener('pointermove', onActivity, { passive: true });
    window.addEventListener('touchstart', onActivity, { passive: true });
    window.addEventListener('soulstash:native-touch', onActivity, { passive: true });
    window.addEventListener('blur', onActivity, { passive: true });
    return () => {
      window.removeEventListener('mousemove', onActivity);
      window.removeEventListener('pointermove', onActivity);
      window.removeEventListener('touchstart', onActivity);
      window.removeEventListener('soulstash:native-touch', onActivity);
      window.removeEventListener('blur', onActivity);
    };
  }, [menuOpen, wakeMenuBtn]);

  const toggleUnifiedFs = useCallback(() => {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) Promise.resolve(exit.call(document)).catch(() => {});
    } else if (!Capacitor.isNativePlatform()) {
      const target = rootRef.current;
      const req = target?.requestFullscreen || target?.webkitRequestFullscreen;
      if (req) Promise.resolve(req.call(target)).catch(() => {});
    }
  }, []);

  const handlePlayerBackEvent = useCallback((event) => {
    event?.preventDefault?.();
    lastBackHandledAtRef.current = Date.now();
    if (window.__ssOverlayBack?.()) {
      return;
    }
    if (sourcesExpanded) {
      setSourcesExpanded(false);
      return;
    }
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    if (inlineCapableRef.current && presentationRef.current === 'fullscreen') {
      exitPlayerFullscreen();
      try { window.history.pushState({ playerOpen: true }, ''); } catch (_) {}
      return;
    }
    handleCloseClick();
  }, [exitPlayerFullscreen, handleCloseClick, menuOpen, sourcesExpanded]);

  useEffect(() => {
    window.addEventListener('soulstash:player-back', handlePlayerBackEvent);
    window.addEventListener('soulstash:native-back', handlePlayerBackEvent);
    const onDirectWake = () => setNativeChrome(true);
    window.addEventListener('soulstash:direct-wake', onDirectWake);
    return () => {
      window.removeEventListener('soulstash:player-back', handlePlayerBackEvent);
      window.removeEventListener('soulstash:native-back', handlePlayerBackEvent);
      window.removeEventListener('soulstash:direct-wake', onDirectWake);
    };
  }, [handlePlayerBackEvent]);

  useEffect(() => {
    if (!isTv) return;
    wakeTvControls();
    const handleActivity = () => wakeTvControls();
    window.addEventListener('mousemove', handleActivity);
    // The TV spatial-nav handler runs during document capture and may stop
    // propagation, so wake the chrome before the event reaches the document.
    window.addEventListener('keydown', handleActivity, true);
    return () => {
      if (tvHideTimerRef.current) clearTimeout(tvHideTimerRef.current);
      window.removeEventListener('mousemove', handleActivity);
      window.removeEventListener('keydown', handleActivity, true);
    };
  }, [isTv, wakeTvControls]);

  const handleToggleFullscreen = useCallback(async () => {
    const mode = playerDisplayModeRef.current;
    if (mode === 1) {
      setSourcesExpanded(true);
      updatePlayerDisplayMode(2);
      console.info('[Soulstash Player Focus] player mode transition', { from: 1, to: 2 });
      focusSizeControl();
      return;
    }

    if (mode === 2) {
      setSourcesExpanded(false);
      const target = isDirectMediaUrl(activeUrl) ? directVideoRef.current : iframeRef.current;
      if (!target?.isConnected) {
        console.warn('[Soulstash Player Focus] mode 3 requested without a live playback target', {
          activeUrlPresent: Boolean(activeUrl),
          iframePresent: Boolean(iframeRef.current?.isConnected),
          videoPresent: Boolean(directVideoRef.current?.isConnected)
        });
        return;
      }
      try {
        // Direct streams go fullscreen through the wrapper that holds the controls; iframes go fullscreen as before.
        const fsTarget = (target === directVideoRef.current && directWrapRef.current?.isConnected) ? directWrapRef.current : target;
        const request = (Capacitor.isNativePlatform() && target === directVideoRef.current)
          ? null // Android WebView would swap in its own native video controls; use the in-app full layout instead.
          : (fsTarget.requestFullscreen || fsTarget.webkitRequestFullscreen);
        if (request) {
          await Promise.resolve(request.call(fsTarget));
          console.info('[Soulstash Player Focus] fullscreen request resolved', {
            target: fsTarget.tagName,
            fullscreenElement: (document.fullscreenElement || document.webkitFullscreenElement)?.tagName || null
          });
        } else {
          console.info('[Soulstash Player Focus] fullscreen API unavailable; using mode 3 player layout', {
            target: target.tagName
          });
        }
      } catch (err) {
        console.warn('[Player] Stream fullscreen request failed; using the full player view:', err);
      }
      updatePlayerDisplayMode(3);
      console.info('[Soulstash Player Focus] player mode transition', { from: 2, to: 3, target: target.tagName });
      focusPlaybackContext('mode-3-enter', target);
      return;
    }

    returnToDefaultPlayerMode();
  }, [activeUrl, focusPlaybackContext, focusSizeControl, returnToDefaultPlayerMode, updatePlayerDisplayMode]);

  const handleToggleDirectPlayback = useCallback(() => {
    const video = directVideoRef.current;
    if (!video) return;
    if (video.paused) safePlay(video);
    else video.pause();
  }, []);

  useEffect(() => {
    const handleFs = () => {
      const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
      if (fullscreenElement && (fullscreenElement === iframeRef.current || fullscreenElement === directVideoRef.current || fullscreenElement === directWrapRef.current)) {
        setSourcesExpanded(false);
        updatePlayerDisplayMode(3);
        focusPlaybackContext('fullscreen-change', fullscreenElement === directWrapRef.current ? directVideoRef.current : fullscreenElement);
      } else if (fullscreenElement && fullscreenElement === playerBoxRef.current) {
        updatePlayerDisplayMode(2);
      } else if (!fullscreenElement && playerDisplayModeRef.current === 3) {
        setSourcesExpanded(false);
        updatePlayerDisplayMode(2);
        if (isTv) {
          console.info('[Soulstash Player Focus] fullscreen exited; returning to mode 2 and focusing Size');
          focusSizeControl();
        }
      }
    };
    document.addEventListener('fullscreenchange', handleFs);
    document.addEventListener('webkitfullscreenchange', handleFs);
    handleFs();
    return () => {
      document.removeEventListener('fullscreenchange', handleFs);
      document.removeEventListener('webkitfullscreenchange', handleFs);
    };
  }, [focusPlaybackContext, focusSizeControl, isTv, updatePlayerDisplayMode]);

  useEffect(() => {
    const cachedIds = getCachedAnimeIds(request);
    setSelectedGroup(request?.isTrailer ? 'subbed' : 'hindi');
    setHindiSources([]);
    setAnimeSources(
      cachedIds?.anilistId > 0
        ? buildAnimeSourcesList(cachedIds.anilistId, cachedIds.malId, request?.episodeNumber || 1)
        : []
    );
    setKartoonSources([]);
    setKartoonResolveDone(false);
    setKartoonGraceOver(false);
    setAnimeResolveDone(Boolean(cachedIds));
    setAnimeGraceOver(Boolean(cachedIds));
    setBackendGraceOver(false);
    setAnilistId(cachedIds?.anilistId > 0 ? cachedIds.anilistId : null);
    setActiveUrl(() => {
      if (request?.isTrailer) {
        if (request?.youtubeTrailerKey) {
          return `https://www.youtube-nocookie.com/embed/${request.youtubeTrailerKey}?autoplay=1&rel=0`;
        }
        if (Array.isArray(request?.fallbackSources)) {
          const found = request.fallbackSources.find((s) => s.id === 'youtube');
          if (found?.url) return found.url;
        }
      }
      return '';
    });
    setSourcesExpanded(false);
    setNativeChrome(false);
    updatePlayerDisplayMode(1);
    setHasManualSourceSelection(false);
    setSourceSignature('');
    setFailedUrls(new Set());
    setVerifiedUrls(new Set());
    setIframeReloadKey(0);
    setDragOffset({ x: 0, y: 0 });
    setDraggingPlayer(false);
    dragStateRef.current = null;
    setScale(1.0);
    setNativeScale(1.0);
    autoSwitchedToKartoonRef.current = false;
    kartoonAutoRetriedRef.current = 0;
    resumeAfterRetryRef.current = 0;
    setHlsForcedUrl('');
  }, [request, updatePlayerDisplayMode]);

  useEffect(() => {
    if (animeResolveDone) return undefined;
    const t = window.setTimeout(() => setAnimeGraceOver(true), 2500);
    return () => window.clearTimeout(t);
  }, [request, animeResolveDone]);

  useEffect(() => {
    const t = window.setTimeout(() => setBackendGraceOver(true), 2200);
    return () => window.clearTimeout(t);
  }, [request]);

  // Anime / AniList / MultiNime Resolution with local & cloud ID cache
  useEffect(() => {
    if (!request?.title && !request?.originalTitle) {
      setAnimeResolveDone(true);
      return undefined;
    }
    let cancelled = false;
    const ep = request.episodeNumber || 1;
    const rawTitle = String(request.seriesTitle || request.title || '');
    const rawOrig = String(request.originalTitle || request.originalName || '');

    const cleanTitle = rawTitle
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s*S\d+E\d+.*$/i, '')
      .replace(/\s*Season\s*\d+.*$/i, '')
      .replace(/\s*Episode\s*\d+.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanOrig = rawOrig
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s*S\d+E\d+.*$/i, '')
      .replace(/\s*Season\s*\d+.*$/i, '')
      .replace(/\s*Episode\s*\d+.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

    const isMovie = request.mediaType === 'movie';
    const formatIn = isMovie ? ['MOVIE'] : ['TV', 'TV_SHORT', 'ONA', 'OVA', 'SPECIAL'];
    const year = Number(request.year) || null;
    const slug = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

    const searchAniList = async (search, formats = null) => {
      try {
        const query = `
          query ($search: String, $formatIn: [MediaFormat]) {
            Page(page: 1, perPage: 8) {
              media(search: $search, type: ANIME, format_in: $formatIn) {
                id
                idMal
                title { romaji english native }
                format
                seasonYear
                startDate { year }
                episodes
              }
            }
          }
        `;
        const variables = { search };
        if (formats && formats.length) variables.formatIn = formats;
        const res = await fetch('https://graphql.anilist.co', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ query, variables })
        });
        if (!res.ok) return [];
        const data = await res.json();
        return data?.data?.Page?.media || [];
      } catch (e) {
        return [];
      }
    };

    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

    const pickBest = (list, searchTerms) => {
      if (!list || !list.length) return null;
      const termNorms = searchTerms.map(norm).filter(Boolean);

      // Strict matching ONLY: require exact normalized title match (and ±1 year when year is known)
      // so live-action movies like "Home Alone" NEVER falsely match random AniList entries (e.g. 8567).
      const exactTitleMatch = (m) => termNorms.some((t) =>
        norm(m.title?.english) === t || norm(m.title?.romaji) === t || norm(m.title?.native) === t
      );
      if (year) {
        const yearAndTitle = list.find((m) => {
          const mYear = m.seasonYear || m.startDate?.year;
          return mYear && Math.abs(mYear - year) <= 1 && exactTitleMatch(m);
        });
        return yearAndTitle || null;
      }
      return list.find(exactTitleMatch) || null;
    };

    const fetchMultiNime = async (resolvedAnilistId) => {
      try {
        const mnData = await apiFetch(`/api/anime/multinime-sources?slug=${encodeURIComponent(slug)}&ep=${encodeURIComponent(ep)}&aid=${encodeURIComponent(resolvedAnilistId)}`);
        if (!cancelled && mnData?.success && Array.isArray(mnData.sources) && mnData.sources.length) {
          setAnimeSources((prev) => {
            const combined = [...mnData.sources, ...prev];
            const seen = new Set();
            return combined.filter(s => {
              if (seen.has(s.url)) return false;
              seen.add(s.url);
              return true;
            });
          });
        }
      } catch (_) {}
    };

    const fetchAnime = async () => {
      try {
        const resolved = await resolveAnimeEntry(request);
        if (cancelled) return;
        if (!resolved?.anilistId) {
          setAnilistId(null);
          setAnimeSources([]);
          setAnimeResolveDone(true);
          return;
        }
        const { anilistId: resolvedAnilistId, malId, resolvedEpisode } = resolved;
        saveCachedAnimeIds(request, { anilistId: resolvedAnilistId, malId: malId || null });
        setAnilistId(resolvedAnilistId);
        console.log(`[Soulstash Player] Anime resolved: ${cleanAnimeTitle(request.seriesTitle || request.title)} | tmdb=${request.tmdbId} S${request.seasonNumber || 1}E${request.episodeNumber || 1} -> anilist=${resolvedAnilistId} mal=${malId} ep=${resolvedEpisode}`);
        setAnimeSources(buildAnimeSourcesList(resolvedAnilistId, malId, resolvedEpisode));
        setAnimeResolveDone(true);
        fetchMultiNime(resolvedAnilistId);
      } catch (err) {
        console.warn('[Soulstash Player] AniList lookup failed:', err.message);
        if (!cancelled) setAnimeResolveDone(true);
      }
    };

    fetchAnime();
    return () => { cancelled = true; };
  }, [request]);

  // Give Kartoon a short head start. Starting another source meanwhile and then swapping to
  // Kartoon is what interrupted playback, so the player waits (loading spinner) until Kartoon
  // resolves, fails, or this window ends.
  useEffect(() => {
    if (kartoonResolveDone) return undefined;
    const timer = window.setTimeout(() => setKartoonGraceOver(true), 3500);
    return () => window.clearTimeout(timer);
  }, [request, kartoonRetryKey, kartoonResolveDone]);

  // Resolve direct Kartoon streams so the shared player keeps the app controls without embedding the provider site.
  useEffect(() => {
    let cancelled = false;
    const resolveKartoons = async () => {
      try {
        const isMovie = request?.mediaType === 'movie';
        const season = Number(request?.seasonNumber) || 1;
        const episode = Number(request?.episodeNumber) || 1;
        const streamType = isMovie ? 'movie' : 'series';
        let streamId = null;

        // 1. If the request already identifies a Kartoon episode, use that stable episode ID.
        if (request?.kartoonsEpisodeId) {
          streamId = request.kartoonsEpisodeId;
        }

        // 2. Resolve a stream ID from an explicit Kartoon slug.
        if (!streamId && request?.kartoonsSlug) {
          if (isMovie) {
            streamId = await resolveKartoonsMovieId(request.kartoonsSlug).catch(() => null);
          } else {
            streamId = await resolveKartoonsEpisodeId(request.kartoonsSlug, season, episode).catch(() => null);
          }
        }

        // 3. Otherwise, search Kartoons by title (e.g. Dragon Ball, Ben 10, etc.).
        if (!streamId && (request?.title || request?.seriesTitle)) {
          const rawTitle = String(request.seriesTitle || request.title || '');
          const cleanTitle = rawTitle
            .replace(/\s*S\d+E\d+.*$/i, '')
            .replace(/\s*Season\s*\d+.*$/i, '')
            .replace(/\s*Episode\s*\d+.*$/i, '')
            .replace(/\s+/g, ' ')
            .trim();

          if (cleanTitle.length >= 2) {
            const kartoonQuery = cleanTitle.replace(/([a-z])(\d)/gi, '$1 $2').replace(/(\d)([a-z])/gi, '$1 $2').replace(/\s+/g, ' ').trim();
            const res = await searchKartoonsAll(kartoonQuery).catch(() => ({ data: [] }));
            const rows = (res?.data || []).filter((item) => (isMovie ? item.type === 'movie' : item.type !== 'movie'));
            const match = findKartoonsMatch(
              { ...request, media_type: isMovie ? 'movie' : 'tv', title: cleanTitle, name: cleanTitle },
              rows
            );
            if (match?.slug) {
              streamId = isMovie
                ? await resolveKartoonsMovieId(match.slug).catch(() => null)
                : await resolveKartoonsEpisodeId(match.slug, season, episode).catch(() => null);
            }
          }
        }

        if (cancelled || !streamId) return;

        console.info('[Soulstash Player] Kartoon resolving streams', { streamType, streamId, forceFresh: kartoonRetryKey > 0 });
        const t0 = performance.now();
        const rawStreams = await fetchKartoonsStremioStreams(streamType, streamId, kartoonRetryKey > 0).catch((err) => {
          console.warn('[Soulstash Player] Kartoon stream fetch failed:', err?.message || err);
          return [];
        });
        const streams = rawStreams.filter((stream) => {
          const url = String(stream?.url || '');
          return url.startsWith('http://') || url.startsWith('https://');
        });
        console.info(`[Soulstash Player] Kartoon streams resolved in ${Math.round(performance.now() - t0)}ms: ${streams.length} usable of ${rawStreams.length}`);
        if (rawStreams.length !== streams.length) {
          console.warn('[Soulstash Player] Kartoon streams dropped (not an http url):',
            rawStreams.filter((stream) => {
              const url = String(stream?.url || '');
              return !url.startsWith('http://') && !url.startsWith('https://');
            }).map((stream) => stream?.url));
        }
        if (cancelled || !streams.length) return;

        const seenURLs = new Set();
        const kSources = streams
          .filter((stream) => {
            if (seenURLs.has(stream.url)) return false;
            seenURLs.add(stream.url);
            return true;
          })
          .map((stream, index) => ({
            id: index === 0 ? 'kartoon' : `kartoon-${index + 1}`,
            key: 'kartoon',
            label: index === 0 ? 'Kartoon' : `Kartoon · ${stream.label || `Server ${index + 1}`}`,
            url: stream.url,
            embeddable: false,
            isDirect: true,
            group: 'hindi'
          }));

        setKartoonSources(kSources);
      } catch (err) {
        console.warn('[Soulstash Player] Kartoons resolution failed:', err.message);
      } finally {
        if (!cancelled) setKartoonResolveDone(true);
      }
    };

    resolveKartoons();
    return () => { cancelled = true; };
  }, [request, kartoonRetryKey]);

  useEffect(() => {
    return () => {
      setNativeScale(1.0); // Reset scale on unmount
    };
  }, []);

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const previousHtmlOverflow = html.style.overflow;
    const previousBodyOverflow = body.style.overflow;
    const previousBodyOverscroll = body.style.overscrollBehavior;
    const previousHtmlOverscroll = html.style.overscrollBehavior;

    if (presentationRef.current !== 'fullscreen') return undefined;
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';
    body.classList.add('player-modal-open');

    const preventPageScroll = (event) => {
      const modal = playerBoxRef.current?.closest('[data-player-modal]');
      if (!modal) return;
      if (event.target?.closest?.('[data-player-modal]')) return;
      event.preventDefault();
    };

    window.addEventListener('wheel', preventPageScroll, { passive: false, capture: true });
    window.addEventListener('touchmove', preventPageScroll, { passive: false, capture: true });

    return () => {
      html.style.overflow = previousHtmlOverflow;
      body.style.overflow = previousBodyOverflow;
      html.style.overscrollBehavior = previousHtmlOverscroll;
      body.style.overscrollBehavior = previousBodyOverscroll;
      body.classList.remove('player-modal-open');
      window.removeEventListener('wheel', preventPageScroll, { capture: true });
      window.removeEventListener('touchmove', preventPageScroll, { capture: true });
    };
  }, [presentation]);

  useEffect(() => {
    if (!window.history.state || !window.history.state.playerOpen) {
      try {
        window.history.pushState({ playerOpen: true }, '');
      } catch (e) {}
    }

    const handlePopState = () => {
      if (isClosingRef.current) return;
      // Debounce: if the back key or native back handler already handled this Back press, skip the history-back that follows.
      if (Date.now() - lastBackHandledAtRef.current < 500) {
        try { window.history.pushState({ playerOpen: true }, ''); } catch (e) {}
        return;
      }
      if (sourcesExpanded) {
        try { window.history.pushState({ playerOpen: true }, ''); } catch (e) {}
        setSourcesExpanded(false);
        return;
      }
      if (menuOpen) {
        try { window.history.pushState({ playerOpen: true }, ''); } catch (e) {}
        setMenuOpen(false);
        return;
      }
      if (inlineCapableRef.current && presentationRef.current === 'fullscreen') {
        exitPlayerFullscreen();
        try { window.history.pushState({ playerOpen: true }, ''); } catch (e) {}
        return;
      }
      handleCloseClick();
    };

    // Track focus zone from document focus events. Unlike window blur, focusin fires
    // for keyboard, remote and mouse focus moves into the cross-origin iframe.
    const handleFocusIn = (e) => {
      const target = e.target;
      if (target === iframeRef.current || target?.tagName === 'IFRAME' || target === directVideoRef.current || target?.tagName === 'VIDEO' || target?.closest?.('[data-direct-player]')) {
        focusZoneRef.current = 'playback';
        playerFocusTargetRef.current = 'iframe';
        sizeFocusedRef.current = false;
        setIsSizeFocusedVisual(false);
      } else {
        focusZoneRef.current = 'controls';
      }
    };

    const handleWindowBlur = () => {
      if (playerDisplayModeRef.current >= 1) {
        focusZoneRef.current = 'playback';
        playerFocusTargetRef.current = 'iframe';
        sizeFocusedRef.current = false;
        setIsSizeFocusedVisual(false);
      }
    };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        const backEvent = new CustomEvent('soulstash:player-back', { cancelable: true });
        window.dispatchEvent(backEvent);
        if (!backEvent.defaultPrevented) handleCloseClick();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        if (!inlineCapableRef.current) toggleUnifiedFs();
        else if (presentationRef.current === 'inline') enterPlayerFullscreen();
        else exitPlayerFullscreen();
      }
    };

    window.addEventListener('popstate', handlePopState);
    document.addEventListener('focusin', handleFocusIn, true);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('keydown', handleKeyDown);
    
    return () => {
      window.removeEventListener('popstate', handlePopState);
      document.removeEventListener('focusin', handleFocusIn, true);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [enterPlayerFullscreen, exitPlayerFullscreen, handleCloseClick, menuOpen, sourcesExpanded, toggleUnifiedFs]);

  const handleToggleZoom = () => {
    const next = gestures.fitMode !== 'normal' && scale === 1.0
      ? 1.0
      : (scale === 1.0 ? 1.15 : scale === 1.15 ? 1.3 : 1.0);
    setScale(next);
    setNativeScale(next);
    gestures.resetFit?.();
    gestures.showZoomHud?.(next === 1.0 ? 'Zoom: Fit' : next === 1.15 ? 'Zoom: Fill' : 'Zoom: Crop');
  };

  const getZoomLabel = () => {
    if (scale === 1.0) return 'Zoom: Fit';
    if (scale === 1.15) return 'Zoom: Fill';
    return 'Zoom: Crop';
  };

  useEffect(() => {
    const handleFullscreenChange = async () => {
      try {
        const fsElement = document.fullscreenElement || document.webkitFullscreenElement;
        
        if (fsElement && fsElement === iframeRef.current) {
          fsElement.style.width = '100vw';
          fsElement.style.height = '100vh';
          fsElement.style.overflow = 'hidden';
          fsElement.style.backgroundColor = 'black';
        } else if (iframeRef.current) {
          iframeRef.current.style.width = '100%';
          iframeRef.current.style.height = '100%';
          iframeRef.current.style.overflow = '';
          iframeRef.current.style.backgroundColor = '';
        }
      } catch (err) {
        console.warn('Fullscreen change handler error:', err);
      }
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);

    handleFullscreenChange();

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
    };
  }, [scale]);

  const queryParams = useMemo(() => {
    const params = new URLSearchParams({
      mediaType: request.mediaType,
      tmdbId: String(request.tmdbId),
      t: Date.now().toString()
    });
    if (request.imdbId) params.set('imdbId', request.imdbId);
    if (request.title) params.set('title', request.seriesTitle || request.title);
    if (request.originalTitle) params.set('originalTitle', request.originalTitle);
    if (request.year) params.set('year', String(request.year));
    if (request.mediaType === 'series') {
      params.set('seasonNumber', String(request.seasonNumber || 1));
      params.set('episodeNumber', String(request.episodeNumber || 1));
    }
    return params;
  }, [request]);

  const isPureKartoons = String(request?.tmdbId || '').startsWith('kartoons-');

  const { data: sourcePayload, isLoading: sourceLoading, error: sourceError, isFetching } = useQuery({
    queryKey: ['playerSources', request.mediaType, request.tmdbId, request.seasonNumber, request.episodeNumber, request.imdbId],
    queryFn: () => apiFetch(`/api/player/sources?${queryParams.toString()}`),
    enabled: !!request.tmdbId && !isPureKartoons,
    retry: (failureCount, error) => {
      if (error?.status === 503 && failureCount < 30) return true;
      return false;
    },
    retryDelay: 4000,
    refetchInterval: (query) => {
      // Keep polling if the backend says it's scraping
      if (query.state.data?.scraping) return 4000;
      return false;
    }
  });

  useEffect(() => {
    if (sourcePayload) {
      const nextSources = Array.isArray(sourcePayload.sources)
        ? sourcePayload.sources.filter((source) => source?.url || source?.pending)
        : [];
      const resolvedSources = [...nextSources, ...(fallbackSources || [])];
      const nextSignature = JSON.stringify({
        updatedAt: sourcePayload.updatedAt || '',
        urls: resolvedSources.map((source) => source?.url || '')
      });

      if (sourceSignature !== nextSignature) {
        setHindiSources(nextSources);
        setSourceSignature(nextSignature);
        
        if (!sourcePayload.scraping) {
          const sessionKey = `${request.tmdbId}-${request.seasonNumber || '0'}-${request.episodeNumber || '0'}`;
          SESSION_SCRAPED.add(sessionKey);
        }

      }
    }
  }, [sourcePayload, fallbackSources, request, sourceSignature]);

  const effectiveAnilistId = request?.anilistId || sourcePayload?.anilistId || anilistId;

  const combinedIncoming = useMemo(() => {
    const baseHindi = [...kartoonSources, ...hindiSources];
    // If no AniList ID, do not include anime sources
    if (!effectiveAnilistId) {
      return baseHindi.filter(
        (s) => !/\((Sub|Dub|Hindi)\)/i.test(s.label || '') && !/^(gogo|tryembed|vidhawk|vidnest-ani|vidnest-pahe)/i.test(s.id || s.key || '')
      );
    }
    const animeKeys = new Set(animeSources.map((s) => s.id));
    const cleanHindiSources = baseHindi.filter(
      (s) => !animeKeys.has(s.id) && !/^(gogo|tryembed|vidhawk|vidnest-ani|vidnest-pahe)/i.test(s.id || s.key || '')
    );
    // Keep TMDB-based sources (vidbolt.xyz/tv/{tmdbId}/{s}/{e}, kartoon) ranked #1;
    // append AniList/MAL anime-only mirrors (Gogo, VidNest, AnimePahe, VidHawk, TryEmbed) after!
    return [...cleanHindiSources, ...animeSources];
  }, [hindiSources, animeSources, kartoonSources, effectiveAnilistId]);

  const sources = useMemo(
    () => buildPlayerSourceSlots(combinedIncoming, fallbackSources, {
      isLoading: isFetching,
      failedUrls,
      verifiedUrls
    }),
    [combinedIncoming, fallbackSources, isFetching, failedUrls, verifiedUrls]
  );

  // Filter sources:
  // 1. Hide disabled / unhealthy sources with no stream url
  // 2. If no AniList ID, hide anime sources with (Sub), (Dub), (Hindi) in label (preserve Kartoon sources!)
  // 3. Hide entire dubbed section if no AniList ID
  // Check hdplay4u availability via Go backend proxy (CORS-safe, works on web + Android)
  const requestImdbId = String(request?.imdbId || request?.imdb_id || '').trim().toLowerCase();
  const requestMediaType = String(request?.mediaType || '').trim().toLowerCase();
  const requestSeason = Number(request?.seasonNumber || 0) || 0;
  const requestEpisode = Number(request?.episodeNumber || 0) || 0;
  const hdplay4uCheckKey = `${requestImdbId}:${requestMediaType}:${requestSeason}:${requestEpisode}`;
  const [hdplay4uCheck, setHdplay4uCheck] = useState(() => ({
    key: '',
    status: 'idle' // 'idle' | 'pending' | 'available' | 'unavailable'
  }));
  useEffect(() => {
    if (!/^tt\d{5,12}$/.test(requestImdbId)) {
      setHdplay4uCheck({ key: hdplay4uCheckKey, status: 'unavailable' });
      return undefined;
    }
    let cancelled = false;
    setHdplay4uCheck({ key: hdplay4uCheckKey, status: 'pending' });
    const timer = window.setTimeout(() => {
      if (!cancelled) {
        setHdplay4uCheck((prev) => (prev.key === hdplay4uCheckKey && prev.status === 'pending'
          ? { key: hdplay4uCheckKey, status: 'unavailable' }
          : prev));
      }
    }, 3500);
    const params = new URLSearchParams({ imdbId: requestImdbId });
    if (requestMediaType) params.set('mediaType', requestMediaType);
    if (requestSeason > 0) params.set('season', String(requestSeason));
    if (requestEpisode > 0) params.set('episode', String(requestEpisode));
    apiFetch(`/api/player/hdplay4u-check?${params.toString()}`)
      .then((data) => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setHdplay4uCheck({
          key: hdplay4uCheckKey,
          status: data?.available === true ? 'available' : 'unavailable'
        });
      })
      .catch(() => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setHdplay4uCheck({ key: hdplay4uCheckKey, status: 'unavailable' });
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hdplay4uCheckKey, requestImdbId, requestMediaType, requestSeason, requestEpisode]);

  const displayedSources = useMemo(() => {
    const hdplay4uUnavailable = hdplay4uCheck.key === hdplay4uCheckKey && hdplay4uCheck.status === 'unavailable';
    const hdplay4uPending = hdplay4uCheck.key === hdplay4uCheckKey && hdplay4uCheck.status === 'pending';
    return sources.filter((s) => {
      if (!s.url && !s.pending) return false;
      // Never show or select HDPlay4u when backend confirmed the movie/episode does not exist
      // (HDPlay4u silently redirects missing episodes like Dexter S1E1 to S2E9?cont=1!).
      if (hdplay4uUnavailable || hdplay4uPending) {
        const lower = `${s.id || ''} ${s.key || ''} ${s.label || ''} ${s.url || ''}`.toLowerCase();
        if (lower.includes('hdplay4u')) return false;
      }
      const isKartoon = /kartoon/i.test(s.id || s.key || s.label || '');
      if (!effectiveAnilistId && !isKartoon) {
        if (/\((Sub|Dub|Hindi)\)/i.test(s.label || '')) return false;
        if (/^(vidbolt-ani|vidnest-ani|vidnest-pahe|gogo|vidhawk|tryembed|multinime|vidstreaming)/i.test(s.id || s.key || '')) return false;
        if (/\/anime\//i.test(s.url || '')) return false;
        if (s.group === 'dubbed' || s.group === 'subbed') return false;
      }
      return true;
    });
  }, [sources, effectiveAnilistId, hdplay4uCheck, hdplay4uCheckKey]);

  const availableHindi = useMemo(() => displayedSources.filter((s) => s.group === 'hindi'), [displayedSources]);
  const availableOther = useMemo(() => displayedSources.filter((s) => s.group === 'other'), [displayedSources]);
  const availableDubbed = useMemo(() => displayedSources.filter((s) => s.group === 'dubbed'), [displayedSources]);
  const availableSubbed = useMemo(() => displayedSources.filter((s) => s.group === 'subbed'), [displayedSources]);

  const handleIframeError = useCallback((failedUrl) => {
    if (!failedUrl) return;
    console.warn('[Soulstash Player] Stream failed:', failedUrl);
    setFailedUrls((prev) => {
      const next = new Set(prev);
      next.add(failedUrl);
      return next;
    });
    setVerifiedUrls((prev) => {
      const next = new Set(prev);
      next.delete(failedUrl);
      return next;
    });

    // Auto-switch to next available healthy source across displayed sources
    const candidates = displayedSources.filter((s) => s.url && s.url !== failedUrl && !failedUrls.has(s.url));
    if (candidates.length > 0) {
      setActiveUrl(candidates[0].url);
      setIframeReloadKey(0);
    } else {
      setActiveUrl('');
    }
  }, [displayedSources, failedUrls]);

  useEffect(() => {
    hlsErrorHandlerRef.current = handleIframeError;
  }, [handleIframeError]);

  const isKartoonSource = (s) => {
    if (!s) return false;
    const lowerKey = String(s.key || s.id || '').toLowerCase();
    const lowerLabel = String(s.label || s.name || '').toLowerCase();
    return lowerKey.includes('kartoon') || lowerLabel.includes('kartoon');
  };

  const isHdplay4uSource = (s) => {
    if (!s) return false;
    const lowerKey = String(s.key || s.id || '').toLowerCase();
    const lowerLabel = String(s.label || s.name || '').toLowerCase();
    const url = String(s.url || '').toLowerCase();
    return lowerKey.includes('hdplay4u') || lowerLabel.includes('hdplay4u') || url.includes('hdplay4u');
  };

  const isVidboltSource = (s) => {
    if (!s) return false;
    const lowerKey = String(s.key || s.id || '').toLowerCase();
    const lowerLabel = String(s.label || s.name || '').toLowerCase();
    const url = String(s.url || '').toLowerCase();
    return lowerKey.includes('vidbolt') || lowerLabel.includes('vidbolt') || url.includes('vidbolt');
  };

  // Prefer Kartoon streams whenever available, then VidBolt. Manual source selection takes precedence.
  // Importantly, switching categories or viewing sources does NOT switch or interrupt the playing stream!
  const raceTokenRef = useRef(0);
  const playableKey = displayedSources.filter((s) => s.url && !failedUrls.has(s.url)).map((s) => s.url).join('|');

  useEffect(() => {
    const playable = displayedSources.filter((s) => s.url && !failedUrls.has(s.url));
    if (!playable.length) return undefined;

    // Unreleased trailer mode: default to YouTube trailer initially,
    // while keeping ALL real sources selectable if the user switches manually!
    if (request?.isTrailer) {
      if (hasManualSourceSelection && activeUrl && !failedUrls.has(activeUrl)) {
        return undefined;
      }
      if (!activeUrl) {
        const ytSource = playable.find((s) => s.id === 'youtube') || playable[0];
        if (ytSource) {
          setActiveUrl(ytSource.url);
          setVerifiedUrls((prev) => new Set(prev).add(ytSource.url));
        }
      }
      return undefined;
    }

    // Never auto-switch sources while actively casting to a TV (prevents phone/TV race conditions).
    if (isCastActiveRef.current) {
      return undefined;
    }

    // Once any stream has actually played a frame for this title, NEVER auto-switch it!
    if (hasPlayedOnceRef.current && activeUrl) {
      return undefined;
    }

    // Never yank activeUrl back to a preferred iframe source while Unified player is actively loading/playing a stream!
    if (unifiedOverrideRef.current) {
      return undefined;
    }

    // Keep explicit user-selected stream unless it failed
    if (userLockedChoiceRef.current || (hasManualSourceSelection && activeUrl && !failedUrls.has(activeUrl))) {
      return undefined;
    }

    // Hold auto-selection briefly while HDPlay4u backend check is pending so seriesLastStreams/VidBolt
    // cannot hijack episodes where HDPlay4u actually exists (e.g. Dexter S2E1).
    const hdplay4uStillChecking = /^tt\d{5,12}$/.test(requestImdbId)
      && (hdplay4uCheck.key !== hdplay4uCheckKey || hdplay4uCheck.status === 'pending');
    if (hdplay4uStillChecking && !activeUrl) {
      return undefined;
    }

    // Prioritize HDPlay4u (?embed=1) first on both web and Android when backend confirmed the exact
    // movie/episode exists (unless user explicitly starred another favorite, picked a per-episode stream,
    // or manually chose any source/server/torrent).
    const prefResult = resolvePreferredSource(request, playable);
    const hdplay4uConfirmed = hdplay4uCheck.key === hdplay4uCheckKey && hdplay4uCheck.status === 'available';
    const hdplay4uSource = hdplay4uConfirmed ? playable.find(isHdplay4uSource) : null;
    const isExplicitEpisodePref = prefResult?.source && prefResult?.sourceOrigin === 'episode';
    if (hdplay4uSource && !failedUrls.has(hdplay4uSource.url) && !favSourceKey && !isExplicitEpisodePref && !userLockedChoiceRef.current && !hasManualSourceSelection) {
      if (activeUrl !== hdplay4uSource.url) {
        console.info('[Soulstash Player] Selecting verified HDPlay4u stream:', hdplay4uSource.url);
        setActiveUrl(hdplay4uSource.url);
        setVerifiedUrls((prev) => new Set(prev).add(hdplay4uSource.url));
        setStartupStatusMsg(`Trying ${hdplay4uSource.label || 'HDPlay4u'}…`);
      }
      return undefined;
    }

    // Smart Stream Preference Resolution:
    // - Movies: per-movie remembered stream -> highest-rated movie stream
    // - Series: per-episode remembered stream -> series last-used stream (fresh ep) -> highest-rated series stream
    const waitedKind = isDelayedPreferenceKey(prefResult.waitingForKey);
    const shouldWaitForPreferred =
      !activeUrl &&
      Boolean(prefResult.waitingForKey) &&
      (!prefResult.source || getCanonicalSourceKey(prefResult.source) !== prefResult.waitingForKey) &&
      (
        (waitedKind === 'kartoon' && !kartoonResolveDone && !kartoonGraceOver) ||
        (waitedKind === 'backend' && (sourceLoading || isFetching) && !backendGraceOver) ||
        (waitedKind === 'anime' && !animeResolveDone && !animeGraceOver)
      );

    if (shouldWaitForPreferred) {
      return undefined;
    }

    if (prefResult.source) {
      const targetUrl = prefResult.source.url;
      if (activeUrl !== targetUrl) {
        const isExactTopCandidate = prefResult.candidates[0]?.key === prefResult.preferredKey;
        if (!activeUrl || failedUrls.has(activeUrl) || isExactTopCandidate) {
          console.info(`[Soulstash Player] Selecting preferred stream (${prefResult.sourceOrigin}):`, prefResult.source.label || prefResult.preferredKey);
          setActiveUrl(targetUrl);
          setVerifiedUrls((prev) => new Set(prev).add(targetUrl));
        }
      }
      return undefined;
    }

    // Fallback when no user preference/rating matched: prefer Kartoon -> VidBolt -> fastest responsive stream
    const kartoonSource = playable.find(isKartoonSource);
    if (kartoonSource && !failedUrls.has(kartoonSource.url)) {
      const activeSrc = displayedSources.find((s) => s.url === activeUrl);
      const otherIsPlaying = kartoonGraceOver && activeUrl && !failedUrls.has(activeUrl) && !isKartoonSource(activeSrc);
      if (!otherIsPlaying) {
        if (activeUrl !== kartoonSource.url && !autoSwitchedToKartoonRef.current) {
          autoSwitchedToKartoonRef.current = true;
          console.info('[Soulstash Player] Auto-selecting resolved Kartoon stream:', kartoonSource.label || kartoonSource.id);
          setActiveUrl(kartoonSource.url);
          setVerifiedUrls((prev) => new Set(prev).add(kartoonSource.url));
        }
        return undefined;
      }
    }

    if (!kartoonSource && !kartoonResolveDone && !kartoonGraceOver && !activeUrl) {
      return undefined;
    }

    if (activeUrl && !failedUrls.has(activeUrl)) {
      return undefined;
    }

    const releaseYear = Number(
      request?.releaseYear
      || request?.year
      || String(request?.releaseDate || request?.firstAirDate || '').slice(0, 4)
      || 0
    );
    const isOldTitle = releaseYear > 1900 && releaseYear < 2012;
    const origLang = String(request?.originalLanguage || '').toLowerCase();
    const isIndianTitle = /^(hi|ta|te|ml|kn|bn|pa|mr|gu)$/.test(origLang)
      || (Array.isArray(request?.originCountry) && request.originCountry.some((c) => String(c).toUpperCase() === 'IN'));
    const isOldIndian = isOldTitle && isIndianTitle;
    const isOldForeign = isOldTitle && !isIndianTitle;

    const favSource = favSourceKey
      ? playable.find((s) => (s.id || s.label) === favSourceKey && !failedUrls.has(s.url) && !/youtube|youtu\.be/i.test(String(s.url || '')))
      : null;
    if (favSource) {
      setActiveUrl(favSource.url);
      setVerifiedUrls((prev) => new Set(prev).add(favSource.url));
      setStartupStatusMsg(`Trying ${favSource.label || 'favorite'}…`);
      return undefined;
    }

    // Keep favorite source check above fallback; HDPlay4u primary check already ran above.
    const vidboltSource = playable.find(isVidboltSource);
    if (vidboltSource && !failedUrls.has(vidboltSource.url)) {
      setActiveUrl(vidboltSource.url);
      setVerifiedUrls((prev) => new Set(prev).add(vidboltSource.url));
      setStartupStatusMsg(`Trying ${vidboltSource.label || 'VidBolt'}…`);
      return undefined;
    }

    // Edge case: old Indian movies/shows -> try YouTube if available after VidBolt
    if (isOldIndian) {
      const ytSrc = playable.find((s) => /youtube|youtu\.be/i.test(String(s.url || s.id || s.key || '')) && !failedUrls.has(s.url));
      if (ytSrc) {
        setActiveUrl(ytSrc.url);
        setVerifiedUrls((prev) => new Set(prev).add(ytSrc.url));
        setStartupStatusMsg(`Trying ${ytSrc.label || 'YouTube'}…`);
        return undefined;
      }
    }

    // Edge case: old foreign movies/shows -> prioritize VidSrc PM after VidBolt
    if (isOldForeign) {
      const vpmSrc = playable.find((s) => /vidsrc-pm|vidsrc\.pm|vidprime/i.test(String(s.url || s.id || s.key || '')) && !failedUrls.has(s.url));
      if (vpmSrc) {
        setActiveUrl(vpmSrc.url);
        setVerifiedUrls((prev) => new Set(prev).add(vpmSrc.url));
        setStartupStatusMsg(`Trying ${vpmSrc.label || 'VidSrc PM'}…`);
        return undefined;
      }
    }

    const token = ++raceTokenRef.current;
    const controllers = [];
    let settled = false;

    const pick = (url) => {
      if (settled || raceTokenRef.current !== token) return;
      settled = true;
      controllers.forEach((c) => c.abort());
      setVerifiedUrls((prev) => new Set(prev).add(url));
      setActiveUrl(url);
    };

    const racePool = playable.filter((s) => !/youtube|youtu\.be/i.test(String(s.url || s.id || s.key || '')));
    if (!racePool.length) return undefined;
    racePool.slice(0, 6).forEach((s) => {
      const c = new AbortController();
      controllers.push(c);
      fetch(s.url, { mode: 'no-cors', signal: c.signal, cache: 'no-store' })
        .then(() => {
          setVerifiedUrls((prev) => new Set(prev).add(s.url));
          pick(s.url);
        })
        .catch(() => {});
    });

    const timer = window.setTimeout(() => {
      if (!settled && raceTokenRef.current === token && playable[0]) {
        pick(playable[0].url);
      }
    }, 2500);

    return () => {
      window.clearTimeout(timer);
      controllers.forEach((c) => c.abort());
    };
  }, [
    playableKey,
    activeUrl,
    failedUrls,
    displayedSources,
    hasManualSourceSelection,
    kartoonResolveDone,
    kartoonGraceOver,
    animeResolveDone,
    animeGraceOver,
    backendGraceOver,
    sourceLoading,
    isFetching,
    request,
    hdplay4uCheck,
    hdplay4uCheckKey
  ]);

  const preferredDefault = useMemo(() => {
    const playable = displayedSources.filter((s) => s.url && !s.failed);
    return resolvePreferredSource(request, playable)?.source || null;
  }, [request, displayedSources]);

  const defaultSource =
    (request?.isTrailer ? displayedSources.find((s) => s.id === 'youtube') : null) ||
    (favSourceKey ? displayedSources.find((s) => s.url && !s.failed && (s.id || s.label) === favSourceKey && !/youtube|youtu\.be/i.test(s.url)) : null) ||
    preferredDefault ||
    displayedSources.find((s) => s.url && !s.failed && isKartoonSource(s)) ||
    displayedSources.find((s) => s.url && !s.failed && isVidboltSource(s)) ||
    displayedSources.find((source) => source.url && !source.failed) ||
    displayedSources.find((source) => source.url) ||
    displayedSources[0];
  const activeSource = displayedSources.find((source) => source.url === activeUrl) || defaultSource;

  const pushDevUiEvent = useCallback((type, detail = null) => {
    if (!isBetaApk && !devCaptureActive) return;
    const list = devUiEventsRef.current;
    if (list.length >= 250) list.shift();
    list.push({ ts: Date.now(), type, detail: detail ? safeSerializeDevValue(detail, 600) : undefined });
  }, [isBetaApk, devCaptureActive]);

  const showDevDumpStatus = useCallback((text, tone = 'info', ms = 4000) => {
    setDevDumpStatus({ text, tone });
    window.clearTimeout(devDumpStatusTimerRef.current);
    devDumpStatusTimerRef.current = window.setTimeout(() => setDevDumpStatus(null), ms);
  }, []);

  useEffect(() => () => {
    window.clearTimeout(devDumpStatusTimerRef.current);
  }, []);

  const flushDeveloperLog = useCallback(async (reason = 'manual', overrideSource = null, overrideUrl = '') => {
    if ((!isBetaApk && !devCaptureActive) || devFlushingRef.current) return false;
    const src = overrideSource || activeSource;
    const url = overrideUrl || activeUrl || '';
    devFlushingRef.current = true;
    if (reason === 'manual') showDevDumpStatus('Saving...', 'info', 10000);
    try {
      const { networkEvents: rawNet, consoleEvents } = await drainNativeSnifferLogs();
      // Deduplicate player-only network events by URL to keep MongoDB & local file compact
      const seen = new Set();
      const networkEvents = [];
      for (const ev of rawNet) {
        if (!ev?.url) continue;
        const u = String(ev.url);
        if (seen.has(u)) continue;
        seen.add(u);
        networkEvents.push(ev);
      }
      const postMessages = devPostMessagesRef.current.splice(0, devPostMessagesRef.current.length);
      const uiEvents = devUiEventsRef.current.splice(0, devUiEventsRef.current.length);
      if (!networkEvents.length && !consoleEvents.length && !postMessages.length && !uiEvents.length && !matrixStateRef.current?.manifests?.length) {
        if (reason === 'manual') showDevDumpStatus('No new logs', 'info', 3000);
        return false;
      }
      const ms = matrixStateRef.current || {};
      const payload = {
        provider: src?.label || src?.id || 'unknown',
        sourceId: src?.id || '',
        streamUrl: url,
        mediaTitle: request?.seriesTitle || request?.title || '',
        mediaType: request?.mediaType || '',
        tmdbId: String(request?.tmdbId || request?.kartoonsSlug || ''),
        season: Number(request?.seasonNumber || 0) || 0,
        episode: Number(request?.episodeNumber || 0) || 0,
        reason,
        appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
        platform: Capacitor.getPlatform(),
        viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
        summary: {
          unifiedActive: Boolean(unifiedOverrideRef.current),
          unifiedError: unifiedErrorRef.current || '',
          manifestCount: ms.manifests?.length || 0,
          serverCount: ms.servers?.length || 0,
          audioCount: ms.audios?.length || 0,
          subtitleCount: ms.subtitles?.length || 0,
          servers: (ms.servers || []).slice(0, 8).map((s) => ({
            id: s.id,
            label: s.label,
            protocol: s.protocol,
            hasManifest: Boolean(s.manifestUrl)
          })),
          precisionMatrix: getPrecisionSnapshot()
        },
        networkEvents,
        consoleEvents,
        postMessages,
        uiEvents
      };
      // Always save a copy to the local coredump file (user can export from Settings)
      await appendCoreDumpLocally(payload);
      // Also upload to MongoDB when signed in as admin
      let mongoOk = false;
      let mongoErr = '';
      if (canUploadMongoDump) {
        try {
          await uploadDeveloperLog(payload);
          mongoOk = true;
        } catch (err) {
          mongoErr = String(err?.status || '') + (err?.message ? ` ${err.message}` : '');
        }
      }
      if (reason === 'manual') {
        if (mongoOk) {
          showDevDumpStatus(`Sent ${networkEvents.length}n/${postMessages.length}m`, 'ok', 4000);
        } else if (mongoErr) {
          showDevDumpStatus(`Saved local (DB err)`, 'err', 5000);
        } else {
          showDevDumpStatus(`Saved ${networkEvents.length}n/${postMessages.length}m`, 'ok', 4000);
        }
      }
      return true;
    } catch (err) {
      if (reason === 'manual') {
        const msg = String(err?.status || '') + (err?.message ? ` ${err.message}` : '');
        showDevDumpStatus(`Err: ${msg.trim().slice(0, 48) || 'failed'}`, 'err', 6000);
      }
      return false;
    } finally {
      devFlushingRef.current = false;
    }
  }, [isBetaApk, devCaptureActive, canUploadMongoDump, activeSource, activeUrl, request, showDevDumpStatus]);

  const flushDevLogRef = useRef(flushDeveloperLog);
  flushDevLogRef.current = flushDeveloperLog;
  const prevDevSourceRef = useRef({ source: null, url: '' });

  useEffect(() => {
    if (!isBetaApk && !devCaptureActive) {
      DevSniffer.setEnabled?.({ enabled: false }).catch(() => {});
      return undefined;
    }
    DevSniffer.clearLogs?.().catch(() => {});
    DevSniffer.setEnabled?.({ enabled: true }).catch(() => {});
    devPostMessagesRef.current = [];
    devUiEventsRef.current = [];
    const seenMsgSigs = new Set();
    const onMsg = (event) => {
      const serialized = safeSerializeDevValue(event?.data, 800);
      // Deduplicate repetitive timeupdate spam so MongoDB & local file dumps stay small
      if (/"event"\s*:\s*"timeupdate"|"type"\s*:\s*"timeupdate"/i.test(serialized)) {
        const sig = `${event?.origin || ''}:timeupdate`;
        if (seenMsgSigs.has(sig)) return;
        seenMsgSigs.add(sig);
      }
      const list = devPostMessagesRef.current;
      if (list.length >= 120) list.shift();
      list.push({
        ts: Date.now(),
        origin: event?.origin || '',
        data: serialized
      });
    };
    window.addEventListener('message', onMsg);
    return () => {
      window.removeEventListener('message', onMsg);
      if (devCaptureActive) {
        flushDevLogRef.current?.('close', prevDevSourceRef.current.source, prevDevSourceRef.current.url);
      }
      if (!isBetaApk) {
        DevSniffer.setEnabled?.({ enabled: false }).catch(() => {});
      }
    };
  }, [isBetaApk, devCaptureActive]);

  useEffect(() => {
    if (!devCaptureActive) return;
    const prev = prevDevSourceRef.current;
    if (prev.url && prev.url !== activeUrl) {
      flushDevLogRef.current?.('source_switch', prev.source, prev.url);
    }
    prevDevSourceRef.current = { source: activeSource, url: activeUrl };
    if (activeUrl) {
      pushDevUiEvent('source_selected', { provider: activeSource?.label || '', url: activeUrl });
    }
  }, [devCaptureActive, activeUrl, activeSource, pushDevUiEvent]);

  useEffect(() => {
    pushDevUiEvent('menu_toggle', { open: menuOpen });
  }, [menuOpen, pushDevUiEvent]);

  useEffect(() => {
    pushDevUiEvent('direct_controls', { shown: directControlsShown, nativeChrome });
  }, [directControlsShown, nativeChrome, pushDevUiEvent]);

  // Confirm active playback after a few seconds without failure so auto-selected streams
  // are remembered per item and counted once per session without crediting broken sources.
  useEffect(() => {
    if (!activeUrl || !activeSource || request?.isTrailer || failedUrls.has(activeUrl)) return undefined;
    if (activeSource.url !== activeUrl) return undefined;
    const canonical = getCanonicalSourceKey(activeSource);
    const itemKey = getContentItemStreamKey(request);
    if (!canonical || !itemKey) return undefined;
    const sessionKey = `${itemKey}:${canonical}`;
    if (sessionRecordedRef.current.has(sessionKey)) return undefined;

    const isDirect = isDirectMediaUrl(activeUrl);
    const delayMs = isDirect ? (isDirectVideoPlaying ? 2500 : 8000) : 5000;
    const timer = window.setTimeout(() => {
      if (failedUrls.has(activeUrl)) return;
      sessionRecordedRef.current.add(sessionKey);
      recordStreamSelection(request, activeSource, {
        incrementCount: true,
        updateSeriesLast: !hasSavedSeriesLastStream(request)
      });
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [activeUrl, activeSource, request, failedUrls, isDirectVideoPlaying]);

  // Reset Unified UI override & selected server whenever the base stream URL changes
  // (unless switching straight to an already-probed stream for that source, or playing an in-app torrent!).
  useEffect(() => {
    const pending = pendingSourceOverrideRef.current;
    if (pending && pending.sourceUrl === activeUrl && pending.url) {
      pendingSourceOverrideRef.current = null;
      setUnifiedError('');
      pendingAttemptRef.current = {
        sourceUrl: activeUrl,
        serverId: pending.serverId || null,
        url: pending.url,
        isTorrent: false,
        label: pending.label || ''
      };
      setPendingSourceUrl(activeUrl);
      setPendingServerId(pending.serverId || null);
      setUnifiedOverrideUrl(pending.url);
      autoUnifiedDoneForUrlRef.current = activeUrl;
      setProdWaitTimedOut(false);
      return;
    }
    if (activeTorrentUrlRef.current && unifiedOverrideRef.current === activeTorrentUrlRef.current) {
      return;
    }
    setUnifiedOverrideUrl('');
    setUnifiedError('');
    if (!hasPlayedOnceRef.current) {
      setActiveServerId(null);
    }
    autoUnifiedDoneForUrlRef.current = '';
    setProdWaitTimedOut(false);
  }, [activeUrl]);

  // Auto-advance across ALL non-YouTube sources during startup buffering so we never get stuck
  // waiting on one slow/dead source (e.g. "VidNest Anime (Hindi) didn't return a playable stream yet.").
  // Shows live progress ("VidBolt failed — trying Gogo Server (Dub)…") and plays the instant ANY source works.
  useEffect(() => {
    if (!prodMode || !activeUrl || unifiedOverrideUrl || isDirectMediaUrl(activeUrl)) {
      if (unifiedOverrideUrl || isDirectMediaUrl(activeUrl)) setStartupStatusMsg('');
      return undefined;
    }
    if (/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(activeUrl)) return undefined;
    startupTriedUrlsRef.current.add(activeUrl);
    const curLabel = activeSource?.label || 'Source';
    if (!startupStatusMsg) setStartupStatusMsg(`Trying ${curLabel}…`);

    const timer = window.setTimeout(() => {
      const candidates = displayedSources.filter(
        (s) => s?.url && !failedUrls.has(s.url) && !/youtube|youtu\.be/i.test(s.url)
      );
      const next = candidates.find((s) => !startupTriedUrlsRef.current.has(s.url));
      if (next && !hasManualSourceSelection) {
        startupTriedUrlsRef.current.add(next.url);
        const msg = `${curLabel} failed — trying ${next.label || 'next source'}…`;
        setStartupStatusMsg(msg);
        setSwitchStatus(msg);
        setProdWaitTimedOut(false);
        setActiveUrl(next.url);
        setVerifiedUrls((prev) => new Set(prev).add(next.url));
      } else {
        setStartupStatusMsg(`${curLabel} failed — still checking all sources…`);
        setProdWaitTimedOut(true);
      }
    }, 6500);
    return () => window.clearTimeout(timer);
  }, [prodMode, activeUrl, unifiedOverrideUrl, displayedSources, failedUrls, activeSource?.label, hasManualSourceSelection]);

  const effectiveUrl = unifiedOverrideUrl || activeUrl;
  const isYouTubeActive = !unifiedOverrideUrl && Boolean(extractYouTubeVideoId(activeUrl));
  const canUseVideoJs = Boolean(unifiedOverrideUrl) || isDirectMediaUrl(activeUrl) || isYouTubeActive;
  const matrixState = useStreamMatrix(activeSource || activeUrl, { enabled: isNativeApk() && Boolean(activeUrl) });
  const matrixStateRef = useRef(matrixState);
  matrixStateRef.current = matrixState;
  const unifiedOverrideRef = useRef(unifiedOverrideUrl);
  unifiedOverrideRef.current = unifiedOverrideUrl;
  const unifiedErrorRef = useRef(unifiedError);
  unifiedErrorRef.current = unifiedError;
  const preferredAudioLangRef = useRef(preferredAudioLang);
  preferredAudioLangRef.current = preferredAudioLang;
  const preserveCurrentTime = useCallback(() => {
    const v = directVideoRef.current;
    const t = (v && Number.isFinite(v.currentTime) && v.currentTime >= 1) ? v.currentTime : (latestPlaybackTimeRef.current || 0);
    if (t >= 1) {
      resumeAfterRetryRef.current = t;
      latestPlaybackTimeRef.current = t;
    }
  }, []);
  const providerAdapter = useMemo(
    () => createProviderAdapter({
      source: activeSource || activeUrl,
      isDirect: canUseVideoJs,
      matrixState,
      activeServerId
    }),
    [activeSource, activeUrl, canUseVideoJs, matrixState, activeServerId]
  );
  // Warm the native multi-threaded 127.0.0.1 loopback proxy as soon as the player opens
  useEffect(() => {
    if (isBetaApk) warmLocalProxyBaseUrl().catch(() => {});
  }, [isBetaApk]);

  const isAnimeTitle = useMemo(() => (
    animeSources.length > 0
    || Boolean(request?.isAnime)
    || (Array.isArray(request?.genres) && request.genres.some((g) => /animation|anime/i.test(String(g?.name || g))))
    || displayedSources.some((s) => /gogo|vidbolt-ani|vidhawk|tryembed|multinime|vidstreaming/i.test(String(s?.id || s?.key || s?.url || '')))
  ), [animeSources.length, request, displayedSources]);

  const { probedEntries, probedLanguages, probedSubtitles, probedThumbs, probeStatus, sourceStates, retrySource } = useBackgroundProber({
    request,
    sources: displayedSources,
    activeUrl,
    isAnime: isAnimeTitle,
    enabled: isBetaApk && !request?.isTrailer && displayedSources.length > 0,
    onProbeEvent: (ev) => {
      pushDevUiEvent(ev.type, ev);
      if (ev.type === 'extract_err' && ev.finalFailure) {
        reportPlayerIssue('extract_final_fail', {
          provider: ev.provider || '',
          reason: ev.failStage || ev.err || 'no_media_request',
          failStage: ev.failStage || ev.err || 'no_media_request',
          detail: ev.detail || '',
          attempts: ev.attempts || 0,
          timeoutMs: ev.timeoutMs || 0,
          firstMediaMs: ev.firstMediaMs ?? -1,
          networkType: ev.networkType || '',
          webviewVersion: ev.webviewVersion || '',
          networkEvents: ev.networkEvents || [],
          timeline: ev.timeline || [],
          logs: ev.logs || [],
          mediaTitle: request?.seriesTitle || request?.title || '',
          mediaType: request?.mediaType || (Number(request?.seasonNumber || 0) > 0 ? 'tv' : 'movie'),
          tmdbId: String(request?.tmdbId || ''),
          season: Number(request?.seasonNumber || 0) || 0,
          episode: Number(request?.episodeNumber || 0) || 0,
          url: ev.url || ''
        });
      }
      // Only toast when the currently active source permanently fails all retries
      // (background parallel workers retry silently so they don't spam the user).
      if (ev.type === 'extract_err' && ev.finalFailure && ev.url && ev.url === activeUrl && !prodMode) {
        const failedLabel = activeSource?.label || ev.provider || 'Source';
        setSwitchStatus('');
        showSwitchToast(`${failedLabel} not working — try another source or server`, 3500);
      }
      // Alpha production build: skip local beta coredump persistence
      if (false && isBetaApk && (ev.type === 'extract_start' || ev.type === 'extract_done' || ev.type === 'extract_err')) {
        appendCoreDumpLocally({
          provider: ev.provider || providerAdapter.providerId || 'unknown',
          sourceId: activeSource?.id || '',
          streamUrl: activeUrl || '',
          mediaType: request?.mediaType || (Number(request?.seasonNumber || 0) > 0 ? 'tv' : 'movie'),
          tmdbId: String(request?.tmdbId || ''),
          mediaTitle: request?.seriesTitle || request?.title || '',
          appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
          reason: ev.type,
          summary: ev,
          precisionMatrix: getPrecisionSnapshot()
        }).catch(() => {});
      }
    }
  });

  const mergedSubtitles = useMemo(() => {
    const byUrl = new Map();
    const pushSub = (sub) => {
      const u = String(sub?.url || '').trim();
      const prox = String(sub?.proxiedUrl || '').trim();
      if (!u || !prox || byUrl.has(u) || isFakeSubtitleUrl(u) || isFakeSubtitleUrl(sub?.label)) return;
      byUrl.set(u, { url: u, proxiedUrl: prox, baseLabel: inferSubtitleLabel(sub) });
    };
    for (const s of (providerAdapter.capturedSubtitles || [])) pushSub(s);
    for (const s of (probedSubtitles || [])) pushSub(s);
    const list = Array.from(byUrl.values());
    const counts = new Map();
    for (const s of list) {
      const k = s.baseLabel.toLowerCase();
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const idxMap = new Map();
    return list.map((s) => {
      const k = s.baseLabel.toLowerCase();
      if ((counts.get(k) || 0) <= 1) return { ...s, label: s.baseLabel };
      const idx = (idxMap.get(k) || 0) + 1;
      idxMap.set(k, idx);
      return { ...s, label: `${s.baseLabel} ${idx}` };
    });
  }, [providerAdapter.capturedSubtitles, probedSubtitles]);

  const handleOpenExternalPlayer = useCallback(async () => {
    const targetUrl = unifiedOverrideRef.current || activeUrl;
    if (!targetUrl) return;
    const isMp4 = targetUrl.includes('nr=1') || /\.mp4(\?|$)/i.test(targetUrl);
    try {
      await openExternalVideoPlayer({
        url: targetUrl,
        title: request?.seriesTitle || request?.title || 'Soulstash Stream',
        mimeType: isMp4 ? 'video/mp4' : 'application/x-mpegurl',
        preferPackage: 'org.videolan.vlc'
      });
    } catch (err) {
      toast(err?.message || 'No external video player found');
    }
  }, [activeUrl, request]);

  // Grouped sources for the Unified Sources button: Primary/Hindi -> Others -> Anime Dubbed -> Anime Subbed
  const unifiedSourceGroups = useMemo(() => ({
    hindi: availableHindi.filter((s) => s.url),
    other: availableOther.filter((s) => s.url),
    dubbed: availableDubbed.filter((s) => s.url),
    subbed: availableSubbed.filter((s) => s.url)
  }), [availableHindi, availableOther, availableDubbed, availableSubbed]);

  // Merge active provider servers (top section) + other sources' servers ("Other" below),
  // excluding any server removed because it failed, and pairing each server with:
  // type · maxQuality · HI/EN/TA (or Default).
  const mergedUnifiedServers = useMemo(() => {
    const formatServerMeta = (protocol, qualities, languages) => {
      const proto = String(protocol || 'hls').toUpperCase();
      const maxQ = Array.isArray(qualities) && qualities.length ? String(qualities[0]).trim() : '';
      const langCodes = Array.isArray(languages) && languages.length
        ? [...new Set(languages.map((l) => String(l.code || l.name || '').toUpperCase().slice(0, 2)).filter((c) => c && c !== 'ZZ' && c !== 'DE' && c !== 'UN'))].slice(0, 4).join('/')
        : '';
      return [proto, maxQ, langCodes || 'Default'].filter(Boolean).join(' · ');
    };

    const richProbedProviders = new Set();
    for (const pe of (probedEntries || [])) {
      const hasMeta = (Array.isArray(pe?.qualities) && pe.qualities.length > 0)
        || (Array.isArray(pe?.languages) && pe.languages.length > 0);
      if (hasMeta && pe?.providerId) richProbedProviders.add(String(pe.providerId).toLowerCase());
    }

    const activeProvLabel = providerAdapter.providerLabel || 'Current Source';
    const activeProvIdLower = String(providerAdapter.providerId || '').toLowerCase();
    const isUnstableFor = (id, url) => Boolean(brokenServerIds.has(id) || (url && (failedUnifiedUrlsRef.current.has(url) || isRuntimeRejected(url))));
    const raw = [];
    for (const s of (providerAdapter.servers || [])) {
      const hasMeta = (Array.isArray(s.qualities) && s.qualities.length > 0)
        || (Array.isArray(s.languages) && s.languages.length > 0);
      // Skip bare unparsed placeholder entries (e.g. "HLS · Default") when a parsed probed entry exists for the same provider.
      if (!hasMeta && richProbedProviders.has(activeProvIdLower)) continue;
      const url = s.proxiedUrl || s.manifestUrl || '';
      const isUnstable = isUnstableFor(s.id, url);
      raw.push({
        ...s,
        providerId: providerAdapter.providerId,
        sectionLabel: activeProvLabel,
        label: s.label,
        meta: formatServerMeta(s.protocol, s.qualities, s.languages),
        protocol: s.protocol || 'hls',
        manifestUrl: s.manifestUrl,
        proxiedUrl: url,
        isUnstable,
        sourceUrl: activeUrl
      });
    }
    const seenKeys = new Set(raw.map((s) => `${(s.label || '').toLowerCase()}:${(s.protocol || 'hls').toLowerCase()}:${(s.providerId || '').toLowerCase()}`));
    const seenUrls = new Set(raw.map((s) => (s.manifestUrl || '').split('?')[0]).filter(Boolean));
    for (const pe of probedEntries) {
      const playUrl = pe.proxiedUrl || pe.manifestUrl || '';
      const urlVariant = (pe.manifestUrl || '').match(/[?&]t=([^&]+)/i)?.[1] || '';
      const basePath = pe.manifestUrl ? `${pe.manifestUrl.split('?')[0]}${urlVariant ? `?t=${urlVariant}` : ''}` : '';
      const variantTag = /dub/i.test(`${pe.sourceLabel || ''} ${pe.sourceUrl || ''}`) ? 'dub'
        : (/sub/i.test(`${pe.sourceLabel || ''} ${pe.sourceUrl || ''}`) ? 'sub' : '');
      const labelKey = `${(pe.serverLabel || '').toLowerCase()}:${(pe.protocol || 'hls').toLowerCase()}:${(pe.providerId || '').toLowerCase()}:${variantTag}`;
      if ((basePath && seenUrls.has(basePath)) || seenKeys.has(labelKey)) continue;
      if (basePath) seenUrls.add(basePath);
      seenKeys.add(labelKey);
      // Globally unique server ID (never collides across dub/sub/mirrors/providers)
      let urlHash = 0;
      const hashSrc = `${pe.sourceUrl || ''}|${pe.manifestUrl || playUrl}`;
      for (let i = 0; i < hashSrc.length; i++) {
        urlHash = ((urlHash << 5) - urlHash + hashSrc.charCodeAt(i)) | 0;
      }
      const id = `probe:${pe.providerId}:${pe.serverId}:${(urlHash >>> 0).toString(36)}`;
      const isUnstable = Boolean(brokenServerIds.has(id) || (playUrl && (failedUnifiedUrlsRef.current.has(playUrl) || isRuntimeRejected(playUrl))));
      raw.push({
        id,
        providerId: pe.providerId,
        sectionLabel: pe.sourceLabel || pe.providerId || 'Other Sources',
        label: pe.serverLabel,
        meta: formatServerMeta(pe.protocol, pe.qualities, pe.languages),
        protocol: pe.protocol || 'hls',
        manifestUrl: pe.manifestUrl,
        proxiedUrl: playUrl,
        isUnstable,
        isProbed: true,
        sourceUrl: pe.sourceUrl
      });
    }

    // Add every unique Torrent (deduplicated strictly by infoHash:fileIdx) under providerId='torrent'.
    // Multi-language torrents appear ONCE with all languages on that single row!
    const seenTorrentIds = new Set();
    for (const tr of (Array.isArray(torrentStreams) ? torrentStreams : [])) {
      if (!tr?.id || seenTorrentIds.has(tr.id)) continue;
      seenTorrentIds.add(tr.id);
      const codecTag = [tr.isH264 ? 'x264' : '', tr.isAac ? 'AAC' : ''].filter(Boolean).join(' ');
      const tLabel = [tr.resolution || 'WEB', codecTag, tr.tracker].filter(Boolean).join(' · ');
      const minPeers = Number(tr.minSeedersRequired) || 0;
      const peerTag = tr.isLastResort
        ? `P:${tr.seeders ?? 0}/${minPeers} LOW`
        : `P:${tr.seeders ?? 0}`;
      const tMeta = [tr.container || '', tr.shortLangs || 'ORIG', tr.sizeText || '', peerTag].filter(Boolean).join(' · ');
      const isUnsupported = tr.container === 'AVI' || /\b(xvid|divx)\b/i.test(tr.title || '');
      raw.push({
        id: tr.id, // guaranteed unique: torrent:<infoHash>:<fileIdx>
        providerId: 'torrent',
        sectionLabel: 'Torrent',
        label: tLabel,
        meta: tMeta,
        protocol: 'p2p',
        manifestUrl: '',
        proxiedUrl: '',
        isTorrent: true,
        torrentSection: tr.isHindi ? 'hindi' : 'non-hindi',
        torrentObj: tr,
        isUnstable: Boolean(isUnsupported || tr.isLastResort || tr.seeders === 0 || brokenServerIds.has(tr.id)),
        sourceUrl: 'torrent://pool'
      });
    }

    // Group servers for the currently browsed source/provider at the top!
    const selectedSrv = raw.find((s) => s.id === (playingServerId || activeServerId));
    const activeProvId = browseTorrentMode
      ? 'torrent'
      : String(selectedSrv?.providerId || providerAdapter.providerId || '').toLowerCase();
    const mapped = raw.map((s) => {
      const sameProv = activeProvId && String(s.providerId || '').toLowerCase() === activeProvId;
      return { ...s, isOther: !sameProv };
    });
    return [...mapped.filter((s) => !s.isOther), ...mapped.filter((s) => s.isOther)];
  }, [providerAdapter.servers, providerAdapter.providerId, providerAdapter.providerLabel, probedEntries, brokenServerIds, activeServerId, playingServerId, browseTorrentMode, activeUrl, isRuntimeRejected, torrentStreams]);

  // If a manual server failed and we re-hit its source endpoint, switch straight to the fresh URL if one arrived!
  useEffect(() => {
    const pending = pendingRefreshServerRef.current;
    if (!pending) return;
    const match = (probedEntries || []).find((pe) => `probe-${pe.providerId}-${pe.serverId}` === pending.serverId);
    const freshUrl = match ? (match.proxiedUrl || match.manifestUrl || '') : '';
    if (freshUrl && freshUrl !== pending.oldUrl) {
      if (pending.timerId) window.clearTimeout(pending.timerId);
      pendingRefreshServerRef.current = null;
      failedUnifiedUrlsRef.current.delete(freshUrl);
      manualSelectionPendingRef.current = true;
      setSwitchStatus(`Retrying ${pending.label} with fresh link…`);
      setUnifiedOverrideUrl(freshUrl);
    }
  }, [probedEntries]);

  const activeUnifiedProviderId = useMemo(() => {
    const sel = mergedUnifiedServers.find((s) => s.id === activeServerId);
    return String(sel?.providerId || providerAdapter.providerId || '').toLowerCase();
  }, [mergedUnifiedServers, activeServerId, providerAdapter.providerId]);

  // Fetch scored Torrentio fallback streams (last-resort P2P pool with health flags)
  useEffect(() => {
    if (!requestImdbId || !/^tt\d{5,12}$/i.test(requestImdbId) || request?.isTrailer) {
      setTorrentStreams([]);
      return undefined;
    }
    let cancelled = false;
    fetchTorrentioStreams({
      imdbId: requestImdbId,
      mediaType: request?.mediaType === 'series' ? 'series' : 'movie',
      season: Number(request?.seasonNumber || 1) || 1,
      episode: Number(request?.episodeNumber || 1) || 1,
      preferredLang: preferredAudioLang || '',
      originalLang: request?.originalLanguage || ''
    }).then((items) => {
      if (!cancelled) setTorrentStreams(Array.isArray(items) ? items : []);
    });
    return () => { cancelled = true; };
  }, [requestImdbId, request?.isTrailer, request?.mediaType, request?.seasonNumber, request?.episodeNumber, request?.originalLanguage, preferredAudioLang]);

  const stopInAppTorrent = useCallback(() => {
    window.clearInterval(torrentStatsTimerRef.current);
    torrentStatsTimerRef.current = 0;
    if (activeTorrentUrlRef.current || activeTorrentIdRef.current || activeTorrentId) {
      activeTorrentUrlRef.current = '';
      activeTorrentIdRef.current = '';
      setActiveTorrentId('');
      if (Capacitor.isNativePlatform() && DevSniffer?.stopTorrentStream) {
        DevSniffer.stopTorrentStream().catch(() => {});
      }
    }
  }, [activeTorrentId]);

  const startInAppTorrent = useCallback(async (tr, { auto = false } = {}) => {
    if (!tr?.magnetUrl) return;
    if (!Capacitor.isNativePlatform() || !DevSniffer?.startTorrentStream) {
      try { navigator.clipboard?.writeText?.(tr.magnetUrl).catch(() => {}); } catch {}
      const a = document.createElement('a');
      a.href = tr.magnetUrl;
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast('Opening magnet link (copied)');
      return;
    }
    if (!auto) {
      userLockedChoiceRef.current = true;
      setHasManualSourceSelection(true);
    }
    cancelFallbackCountdown();
    window.clearInterval(torrentStatsTimerRef.current);
    pendingSourceOverrideRef.current = null;
    manualSelectionPendingRef.current = true;
    // Explicitly stop any previous torrent before starting the new one
    if (DevSniffer?.stopTorrentStream) {
      try { await DevSniffer.stopTorrentStream(); } catch {}
    }
    // Note: AVI/XviD/DivX now fall back automatically to embedded in-app LibVLC (no upfront rejection!)
    setBrowseTorrentMode(true);
    setIsDirectVideoPlaying(false);
    setIsStreamLoading(true);
    setUnifiedError('');
    // ONLY mark as pending (spinner); DO NOT move playing highlight until video actually starts!
    setPendingSourceUrl('torrent://pool');
    setPendingServerId(tr.id);
    pendingAttemptRef.current = {
      sourceUrl: 'torrent://pool',
      serverId: tr.id,
      url: '',
      isTorrent: true,
      label: tr.title || tr.resolution
    };
    setSwitchStatus(`Torrent: connecting to peers (${tr.resolution}${tr.container ? ` ${tr.container}` : ''})…`);
    try {
      const res = await DevSniffer.startTorrentStream({
        magnetUri: tr.magnetUrl,
        fileIdx: Number.isInteger(tr.fileIdx) ? tr.fileIdx : -1,
        mediaType: request?.mediaType === 'series' ? 'series' : 'movie',
        season: Number(request?.seasonNumber || 0) || 0,
        episode: Number(request?.episodeNumber || 0) || 0
      });
      if (!res?.ok || !res?.streamUrl) {
        throw new Error(res?.error || 'Could not start torrent stream');
      }
      // Guard against stale async start if user already picked something else
      if (pendingAttemptRef.current?.serverId !== tr.id) {
        try { DevSniffer.stopTorrentStream?.(); } catch {}
        return;
      }
      activeTorrentIdRef.current = tr.id;
      activeTorrentUrlRef.current = res.streamUrl;
      pendingAttemptRef.current.url = res.streamUrl;
      setActiveTorrentId(tr.id);
      setUnifiedOverrideUrl(res.streamUrl);
      let reportedTorrentErr = '';
      torrentStatsTimerRef.current = window.setInterval(async () => {
        try {
          const st = await DevSniffer.getTorrentStats();
          if (!st?.active) {
            window.clearInterval(torrentStatsTimerRef.current);
            return;
          }
          // Ignore stats if user switched to another server/torrent
          if (activeTorrentIdRef.current !== tr.id) {
            window.clearInterval(torrentStatsTimerRef.current);
            return;
          }
          const logTail = Array.isArray(st.logs) ? st.logs.slice(-12).join(' | ') : '';
          if (st.error && st.error !== reportedTorrentErr) {
            reportedTorrentErr = st.error;
            window.clearInterval(torrentStatsTimerRef.current);
            const stage = st.failStage || 'local_proxy_error';
            const reasonMsg = `${stage.replace(/_/g, ' ')}: ${st.error}`;
            setPendingServerId(null);
            setPendingSourceUrl('');
            pendingAttemptRef.current = null;
            manualSelectionPendingRef.current = false;
            setIsStreamLoading(false);
            setSwitchStatus('');
            setUnifiedError(reasonMsg);
            showSwitchToast(reasonMsg, 5000);
            setBrokenServerIds((prev) => new Set(prev).add(tr.id));
            if (exoAdapterRef.current) {
              exoAdapterRef.current.destroy();
              exoAdapterRef.current = null;
              exoPlaybackRef.current = null;
              setExoActive(false);
            }
            stopInAppTorrent();
            reportPlayerIssue('torrent_error', {
              provider: 'torrentio',
              server: `${tr.resolution || ''} ${tr.container || ''}`.trim() || 'torrent',
              reason: String(st.error),
              failStage: stage,
              detail: `engine=${exoAdapterRef.current?.__isVlcAdapter ? 'libvlc' : (exoAdapterRef.current ? 'exoplayer' : 'webview')} file=${st.fileName || ''} idx=${st.pickedFileIdx ?? -1} peers=${st.peers || 0} seeds=${st.seeders || 0} minPeers=${tr.minSeedersRequired || 0} lastResort=${tr.isLastResort ? 1 : 0} elapsedMs=${st.elapsedMs || 0} logs=[${logTail}]`,
              mediaTitle: request?.seriesTitle || request?.title || '',
              mediaType: request?.mediaType || 'movie',
              tmdbId: String(request?.tmdbId || ''),
              season: Number(request?.seasonNumber || 0) || 0,
              episode: Number(request?.episodeNumber || 0) || 0,
              url: tr.infoHash || ''
            });
            return;
          }
          const bps = Number(st.downloadBps) || 0;
          const speedText = bps >= 1024 * 1024
            ? `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
            : `${Math.round(bps / 1024)} KB/s`;
          const pct = Number(st.progress || 0).toFixed(1);
          const v = exoPlaybackRef.current || directVideoRef.current;
          const userPaused = Boolean(v && v.paused && v.readyState >= 1);
          const stillBuffering = !userPaused && (!st.ready || !v || v.readyState < 3);
          if (stillBuffering) {
            if (!st.ready) {
              setSwitchStatus(`Torrent: connecting (${st.peers || 0} peers · ${st.seeders || 0} seeds)…`);
            } else {
              setSwitchStatus(`Torrent: ${st.peers || 0} peers · ${speedText} · ${pct}%`);
            }
          } else {
            setSwitchStatus('');
          }
        } catch (pollErr) {
          if (reportedTorrentErr !== '__poll__') {
            reportedTorrentErr = '__poll__';
            reportPlayerIssue('torrent_poll_fail', {
              provider: 'torrentio',
              server: 'torrent',
              reason: String(pollErr?.message || pollErr || 'poll_failed'),
              failStage: 'local_proxy_error',
              mediaTitle: request?.seriesTitle || request?.title || '',
              tmdbId: String(request?.tmdbId || '')
            });
          }
        }
      }, 1200);
    } catch (err) {
      const msg = String(err?.message || err || 'Torrent failed to start');
      setPendingServerId(null);
      setPendingSourceUrl('');
      pendingAttemptRef.current = null;
      manualSelectionPendingRef.current = false;
      activeTorrentIdRef.current = '';
      activeTorrentUrlRef.current = '';
      setActiveTorrentId('');
      setIsStreamLoading(false);
      setSwitchStatus('');
      setUnifiedError(`local proxy error: ${msg}`);
      reportPlayerIssue('torrent_start_fail', {
        provider: 'torrentio',
        server: `${tr.resolution || ''} ${tr.container || ''}`.trim() || 'torrent',
        reason: msg,
        failStage: 'local_proxy_error',
        detail: `hash=${tr.infoHash || ''} fileIdx=${tr.fileIdx ?? -1} seeders=${tr.seeders || 0}`,
        mediaTitle: request?.seriesTitle || request?.title || '',
        mediaType: request?.mediaType || 'movie',
        tmdbId: String(request?.tmdbId || ''),
        season: Number(request?.seasonNumber || 0) || 0,
        episode: Number(request?.episodeNumber || 0) || 0,
        url: tr.infoHash || ''
      });
      toast(`Torrent unavailable: ${msg}`, 'error');
    }
  }, [cancelFallbackCountdown, request, showSwitchToast, stopInAppTorrent]);

  // Stop embedded torrent engine immediately on unmount
  useEffect(() => () => {
    window.clearInterval(torrentStatsTimerRef.current);
    if (Capacitor.isNativePlatform() && DevSniffer?.stopTorrentStream) {
      DevSniffer.stopTorrentStream().catch(() => {});
    }
  }, []);

  // Stop embedded torrent if user switches back to a normal HTTP/HLS stream
  useEffect(() => {
    if (activeTorrentUrlRef.current && unifiedOverrideUrl && unifiedOverrideUrl !== activeTorrentUrlRef.current) {
      stopInAppTorrent();
    }
  }, [unifiedOverrideUrl, stopInAppTorrent]);

  // Minimal last-resort auto-fallback: ONLY start torrent automatically when NOTHING worked initially!
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !DevSniffer?.startTorrentStream) return;
    if (!prodWaitTimedOut || hasPlayedOnceRef.current || unifiedOverrideUrl || autoTorrentTriedRef.current) return;
    if (!Array.isArray(torrentStreams) || torrentStreams.length === 0) return;
    const best = torrentStreams.find((t) => t.seeders > 0 && t.isWebViewCompatible && t.flags?.hasMinSeeders)
      || torrentStreams.find((t) => t.seeders > 0 && t.isWebViewCompatible)
      || torrentStreams.find((t) => t.seeders > 0);
    if (!best) return;
    autoTorrentTriedRef.current = true;
    setProdWaitTimedOut(false);
    startInAppTorrent(best, { auto: true });
  }, [prodWaitTimedOut, unifiedOverrideUrl, torrentStreams, startInAppTorrent]);

  // Seamless auto-upgrade: if a strictly higher quality variant arrives later for the SAME server + SAME language,
  // upgrade without switching servers or disturbing playback (HLS switches at next segment boundary; MP4 preserves time).
  useEffect(() => {
    if (manualQualityLockRef.current || !activeServerId || !unifiedOverrideUrl || isCastActiveRef.current) return;
    if (!Array.isArray(probedEntries) || !probedEntries.length) return;
    const curEntry = probedEntries.find((pe) => `probe-${pe.providerId}-${pe.serverId}` === activeServerId);
    if (!curEntry || !Array.isArray(curEntry.languages) || !curEntry.languages.length) return;
    const qRank = (q) => {
      const s = String(q || '').toUpperCase();
      if (s.includes('4K') || s.includes('2160')) return 2160;
      const m = s.match(/(\d{3,4})/);
      return m ? Number(m[1]) : 0;
    };
    const wantLang = normalizeAudioCode(preferredAudioLang || '');
    const sameLangVariants = curEntry.languages.filter((lv) => {
      const c = normalizeAudioCode(lv?.code || lv?.name || '');
      return !wantLang || c === wantLang;
    });
    if (!sameLangVariants.length) return;
    const curVariant = sameLangVariants.find((lv) => (lv.proxiedUrl || lv.url) === unifiedOverrideUrl);
    const curScore = curVariant ? qRank(curVariant.quality) : 0;
    // Upgrade HLS quality in-place seamlessly if hls.js already has higher levels
    const hls = hlsInstanceRef.current;
    if (hls && Array.isArray(hls.levels) && hls.levels.length > 1) {
      let maxIdx = 0;
      let maxH = -1;
      hls.levels.forEach((lv, i) => {
        const h = Number(lv?.height || 0);
        if (h > maxH) { maxH = h; maxIdx = i; }
      });
      if (hls.nextLevel !== maxIdx && hls.currentLevel !== maxIdx && maxH > 0) {
        hls.nextLevel = maxIdx;
      }
      return;
    }
    // Upgrade multi-URL MP4 on the exact same server + language only if strictly higher resolution arrived later
    if (curScore > 0 && hasPlayedOnceRef.current) {
      const best = [...sameLangVariants]
        .map((lv) => ({ lv, score: qRank(lv.quality), url: lv.proxiedUrl || lv.url || '' }))
        .filter((x) => x.url && x.score > curScore && !failedUnifiedUrlsRef.current.has(x.url) && !isRuntimeRejected(x.url))
        .sort((a, b) => b.score - a.score)[0];
      if (best && best.url !== unifiedOverrideUrl) {
        preserveCurrentTime();
        preferredQualityRef.current = best.score;
        setUnifiedOverrideUrl(best.url);
        showSwitchToast(`Upgraded to ${best.lv.quality}`, 2000);
      }
    }
  }, [probedEntries, activeServerId, unifiedOverrideUrl, preferredAudioLang, isRuntimeRejected, preserveCurrentTime, showSwitchToast]);

  const extraUnifiedLanguages = useMemo(() => {
    const curPlay = unifiedOverrideUrl || activeUrl || '';
    const curBase = curPlay.split('?')[0];
    const qScore = (q) => {
      const s = String(q || '').toUpperCase();
      if (s.includes('4K') || s.includes('2160')) return 2160;
      const m = s.match(/(\d{3,4})/);
      return m ? Number(m[1]) : 0;
    };
    const switchToEntry = (target, playUrl, langCode, langLabel, qualStr) => {
      if (!target) return;
      const targetUrl = playUrl || target.proxiedUrl || target.manifestUrl;
      if (!targetUrl) return;
      const nextSrvId = `probe-${target.providerId}-${target.serverId}`;
      const displayLabel = [target.serverLabel, qualStr].filter(Boolean).join(' · ') || 'server';
      const wantQ = qScore(qualStr);

      cancelFallbackCountdown();
      failedUnifiedUrlsRef.current.delete(targetUrl);
      preserveCurrentTime();
      if (langCode && langCode !== 'default') {
        const normLang = normalizeAudioCode(langCode) || String(langCode).toLowerCase();
        setPreferredAudioLang(normLang);
        const distinctLangs = new Set(
          (Array.isArray(target.languages) ? target.languages : [])
            .map((lv) => normalizeAudioCode(lv?.code || lv?.name || ''))
            .filter(Boolean)
        );
        // Only persist locally when 2+ distinct languages exist (avoids overwriting pref on dub-delayed anime)
        recordUserAudioChoice(normLang, distinctLangs.size);
      }
      if (wantQ > 0) preferredQualityRef.current = wantQ;
      setActiveServerId(nextSrvId);
      setUnifiedError('');

      // If it's the SAME manifest URL as the currently playing HLS stream, switch quality & audio track in-place!
      if (targetUrl === curPlay || (target.manifestUrl && curBase && target.manifestUrl.split('?')[0] === curBase)) {
        const hls = hlsInstanceRef.current;
        let switched = false;
        if (hls) {
          if (langCode && langCode !== 'default' && Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0) {
            const want = String(langCode).toLowerCase();
            const aIdx = hls.audioTracks.findIndex((t) => {
              const tl = String(t.lang || '').toLowerCase();
              const tn = String(t.name || '').toLowerCase();
              return tl === want || tl.startsWith(want) || tn.includes(String(langLabel || want).toLowerCase());
            });
            if (aIdx >= 0 && hls.audioTrack !== aIdx) {
              hls.audioTrack = aIdx;
              switched = true;
            }
          }
          if (wantQ > 0 && Array.isArray(hls.levels) && hls.levels.length > 0) {
            let bestIdx = -1;
            let bestH = 0;
            hls.levels.forEach((lv, i) => {
              const h = Number(lv.height || 0);
              if (h <= wantQ && h >= bestH) { bestH = h; bestIdx = i; }
            });
            if (bestIdx < 0) bestIdx = hls.levels.length - 1;
            if (bestIdx >= 0 && hls.currentLevel !== bestIdx) {
              hls.currentLevel = bestIdx;
              switched = true;
            }
          }
        }
        showSwitchToast(switched ? `Switched to ${displayLabel}` : `Already on ${displayLabel}`, 2500);
        return;
      }

      manualSelectionPendingRef.current = true;
      setSwitchStatus(`Switching to ${displayLabel}…`);
      showSwitchToast(`Trying ${displayLabel}…`, 2500);
      setUnifiedOverrideUrl(targetUrl);
      pushDevUiEvent('cross_source_lang_switch', {
        lang: langCode || '',
        quality: qualStr || '',
        server: target.serverLabel,
        provider: target.providerId
      });
    };

    const isSameSrv = (srvId, targetUrl, manifestUrl) => Boolean(
      (srvId && activeServerId === srvId)
      || (targetUrl && curPlay && targetUrl === curPlay)
      || (manifestUrl && curBase && manifestUrl.split('?')[0] === curBase)
    );

    const out = [];
    const seen = new Set();
    // 1) Emit ALL audio tracks belonging to EVERY live non-broken probed server (so current server shows all its languages on top!)
    for (const pe of (probedEntries || [])) {
      const srvId = `probe-${pe.providerId}-${pe.serverId}`;
      const basePlayUrl = pe.proxiedUrl || pe.manifestUrl || '';
      const isUnstable = Boolean(brokenServerIds.has(srvId) || (basePlayUrl && failedUnifiedUrlsRef.current.has(basePlayUrl)));
      const same = isSameSrv(srvId, basePlayUrl, pe.manifestUrl);
      const langs = Array.isArray(pe.languages) && pe.languages.length ? pe.languages : [];
      if (langs.length) {
        for (const lv of langs) {
          const code = String(lv.code || 'default').toLowerCase();
          const name = lv.name || lv.code || 'Default';
          const quality = lv.quality || pe.qualities?.[0] || pe.protocol?.toUpperCase() || '';
          const playUrl = lv.proxiedUrl || basePlayUrl;
          if (!playUrl) continue;
          const k = `${srvId}:${code}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push({
            code,
            name,
            quality,
            sourceLabel: pe.serverLabel || '',
            serverId: srvId,
            isCurrentServer: same,
            isUnstable: Boolean(isUnstable || failedUnifiedUrlsRef.current.has(playUrl)),
            active: same && String(preferredAudioLang || '').toLowerCase() === code,
            onSelect: () => switchToEntry(pe, playUrl, code, name, quality)
          });
        }
      } else if (basePlayUrl) {
        const k = `${srvId}:default`;
        if (!seen.has(k)) {
          seen.add(k);
          const maxQ = pe.qualities?.[0] || pe.protocol?.toUpperCase() || '';
          out.push({
            code: 'default',
            name: 'Default',
            quality: maxQ,
            sourceLabel: pe.serverLabel || '',
            serverId: srvId,
            isCurrentServer: same,
            isUnstable,
            active: same,
            onSelect: () => switchToEntry(pe, basePlayUrl, 'default', 'Default', maxQ)
          });
        }
      }
    }
    return out;
  }, [probedEntries, brokenServerIds, activeServerId, unifiedOverrideUrl, activeUrl, preferredAudioLang, pushDevUiEvent, preserveCurrentTime, showSwitchToast]);

  const extraUnifiedQualities = useMemo(() => {
    const out = [];
    const seen = new Set();
    const curUrl = unifiedOverrideUrl || activeUrl || '';
    const curBase = curUrl.split('?')[0];
    const qScore = (q) => {
      const s = String(q || '').toUpperCase();
      if (s.includes('4K') || s.includes('2160')) return 2160;
      const m = s.match(/(\d{3,4})/);
      return m ? Number(m[1]) : 0;
    };
    const isSameSrv = (pe) => {
      const srvId = `probe-${pe.providerId}-${pe.serverId}`;
      return Boolean(
        srvId === activeServerId
        || (curUrl && (pe.proxiedUrl === curUrl || pe.languages?.some((l) => l.proxiedUrl === curUrl)))
        || (curBase && pe.manifestUrl && pe.manifestUrl.split('?')[0] === curBase)
      );
    };

    for (const pe of (probedEntries || [])) {
      const srvId = `probe-${pe.providerId}-${pe.serverId}`;
      const basePlayUrl = pe.proxiedUrl || pe.manifestUrl || '';
      const isUnstable = Boolean(brokenServerIds.has(srvId) || (basePlayUrl && failedUnifiedUrlsRef.current.has(basePlayUrl)));
      const same = isSameSrv(pe);
      const langVariants = Array.isArray(pe.languages) && pe.languages.length
        ? pe.languages
        : (Array.isArray(pe.qualities) ? pe.qualities.map((q) => ({ code: '', name: '', quality: q, proxiedUrl: pe.proxiedUrl, url: pe.manifestUrl })) : []);
      if (same) {
        // Current server: list ONLY its actual quality options (deduped by quality string)
        for (const lv of langVariants) {
          const q = String(lv.quality || pe.qualities?.[0] || pe.protocol?.toUpperCase() || '').trim();
          if (!q || q.toUpperCase() === 'AUTO') continue;
          const targetUrl = lv.proxiedUrl || pe.proxiedUrl || lv.url || pe.manifestUrl;
          if (!targetUrl) continue;
          const key = `cur:${srvId}:${q}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            id: key,
            label: q,
            value: lv.name || lv.code || '',
            serverLabel: pe.serverLabel || '',
            isCurrentServer: true,
            isUnstable: Boolean(isUnstable || failedUnifiedUrlsRef.current.has(targetUrl)),
            active: Boolean(curUrl && targetUrl === curUrl),
            score: qScore(q),
            onSelect: () => {
              cancelFallbackCountdown();
              preserveCurrentTime();
              const qm = q.match(/(\d{3,4})/);
              if (qm) preferredQualityRef.current = Number(qm[1]);
              manualQualityLockRef.current = true;
              if (directVideoRef.current) directVideoRef.current.__ssManualQuality = true;
              if (lv.code) setPreferredAudioLang(String(lv.code).toLowerCase());
              setActiveServerId(srvId);
              setUnifiedError('');
              if (targetUrl !== curUrl) {
                manualSelectionPendingRef.current = true;
                setSwitchStatus(`Switching to ${pe.serverLabel || 'server'} · ${q}…`);
                setUnifiedOverrideUrl(targetUrl);
              }
            }
          });
        }
      } else {
        // Other servers: show ONE best entry per server (Server · maxQuality) under "Other"
        const ranked = [...langVariants]
          .map((lv) => ({ lv, q: String(lv.quality || pe.qualities?.[0] || pe.protocol?.toUpperCase() || '').trim(), score: qScore(lv.quality || pe.qualities?.[0] || '') }))
          .filter((x) => x.q && x.q.toUpperCase() !== 'AUTO')
          .sort((a, b) => b.score - a.score);
        const best = ranked[0];
        if (!best) continue;
        const targetUrl = best.lv.proxiedUrl || pe.proxiedUrl || best.lv.url || pe.manifestUrl;
        if (!targetUrl) continue;
        const key = `oth:${srvId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          id: key,
          label: best.q,
          value: [pe.serverLabel, best.q].filter(Boolean).join(' · '),
          serverLabel: pe.serverLabel || '',
          isCurrentServer: false,
          isUnstable: Boolean(isUnstable || failedUnifiedUrlsRef.current.has(targetUrl)),
          active: false,
          score: best.score,
          onSelect: () => {
            cancelFallbackCountdown();
            preserveCurrentTime();
            if (best.score > 0) preferredQualityRef.current = best.score;
            if (best.lv.code) setPreferredAudioLang(String(best.lv.code).toLowerCase());
            manualSelectionPendingRef.current = true;
            setActiveServerId(srvId);
            setUnifiedError('');
            setSwitchStatus(`Switching to ${pe.serverLabel || 'server'} · ${best.q}…`);
            setUnifiedOverrideUrl(targetUrl);
          }
        });
      }
    }
    return out.sort((a, b) => {
      if (a.isCurrentServer !== b.isCurrentServer) return a.isCurrentServer ? -1 : 1;
      return (b.score - a.score) || ((a.active ? -1 : 0) - (b.active ? -1 : 0));
    });
  }, [probedEntries, brokenServerIds, activeServerId, unifiedOverrideUrl, activeUrl, preserveCurrentTime]);

  const handleSelectMatrixServer = useCallback((srvId) => {
    const srv = mergedUnifiedServers.find((s) => s.id === srvId);
    if (!srv) return;
    if (srv.isTorrent && srv.torrentObj) {
      startInAppTorrent(srv.torrentObj, { auto: false });
      return;
    }
    const nextUrl = srv.proxiedUrl || srv.manifestUrl || '';
    const curPlayUrl = unifiedOverrideUrl || activeUrl || '';
    if (nextUrl && curPlayUrl && nextUrl === curPlayUrl && srvId === playingServerId) {
      showSwitchToast('Already playing this server');
      return;
    }
    userLockedChoiceRef.current = true;
    setHasManualSourceSelection(true);
    setBrowseTorrentMode(false);
    cancelFallbackCountdown();
    stopInAppTorrent();
    refreshedServerIdsRef.current.delete(srvId);
    failedUnifiedUrlsRef.current.delete(nextUrl);
    manualSelectionPendingRef.current = true;
    preserveCurrentTime();
    setUnifiedError('');
    // Show spinner on pending server; DO NOT move playing highlight until it starts playing!
    pendingAttemptRef.current = {
      sourceUrl: srv.sourceUrl || activeUrl || '',
      serverId: srvId,
      url: nextUrl,
      isTorrent: false,
      label: srv.label || 'server'
    };
    setPendingServerId(srvId);
    setPendingSourceUrl(srv.sourceUrl || activeUrl || '');
    if (srv.manifestUrl && (srv.protocol === 'hls' || srv.protocol === 'mp4' || /\.m3u8|\.m3u|\.m3v|\.mp4|\/v\/main\/|\/vd\/|\/vdb\//i.test(srv.manifestUrl))) {
      setSwitchStatus(`Switching to ${srv.label || 'server'}…`);
      setUnifiedOverrideUrl(nextUrl);
    } else if (srv.sourceUrl && srv.sourceUrl !== activeUrl) {
      pendingSourceOverrideRef.current = null;
      setSwitchStatus(`Switching to ${srv.label || 'server'}…`);
      setUnifiedOverrideUrl('');
      setActiveUrl(srv.sourceUrl);
    }
  }, [mergedUnifiedServers, unifiedOverrideUrl, activeUrl, playingServerId, preserveCurrentTime, showSwitchToast, cancelFallbackCountdown, stopInAppTorrent, startInAppTorrent]);
  const handleToggleUnifiedMode = useCallback(() => {
    if (unifiedOverrideUrl) {
      setUnifiedOverrideUrl('');
      setUnifiedError('');
      return;
    }
    if (providerAdapter.canTakeover && providerAdapter.takeoverUrl) {
      setUnifiedError('');
      setUnifiedOverrideUrl(providerAdapter.takeoverUrl);
      pushDevUiEvent('unified_enter', { provider: providerAdapter.providerId, server: providerAdapter.activeServer?.id || '' });
    } else {
      showDevDumpStatus('Press play first', 'info', 2500);
    }
  }, [unifiedOverrideUrl, providerAdapter, pushDevUiEvent, showDevDumpStatus]);
  // In Production Mode (and Alpha), automatically enter the clean Kartoons Unified UI
  // as soon as a playable HLS / MP4 stream is available from either the sniffer adapter OR probedEntries
  // (fixes anime vidbolt.st/anime/... cymru streams sticking on "Switching to best available stream...").
  useEffect(() => {
    if (!prodMode || !activeUrl || isDirectMediaUrl(activeUrl)) return;
    if (isCastActiveRef.current || activeTorrentUrlRef.current) return;
    if (hasPlayedOnceRef.current && !manualSelectionPendingRef.current) return;
    if (/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(activeUrl)) return;
    if (unifiedOverrideUrl || unifiedError) return;
    if (autoUnifiedDoneForUrlRef.current === activeUrl) return;
    let targetUrl = '';
    let targetServerId = '';
    if (providerAdapter.canTakeover && providerAdapter.takeoverUrl) {
      targetUrl = providerAdapter.takeoverUrl;
      targetServerId = providerAdapter.activeServer?.id || '';
    } else if (Array.isArray(probedEntries) && probedEntries.length > 0) {
      const pid = String(providerAdapter.providerId || '').toLowerCase();
      const usable = (pe) => {
        const u = pe?.proxiedUrl || pe?.manifestUrl || '';
        return Boolean(u && !isUrlRejected(u));
      };
      const sameUrl = probedEntries.filter((pe) => pe?.sourceUrl === activeUrl && usable(pe));
      const sameProv = probedEntries.filter((pe) => pe?.providerId?.toLowerCase() === pid && usable(pe));
      // When the user explicitly picked a source, NEVER hijack to another provider's probed stream!
      const pool = sameUrl.length
        ? sameUrl
        : ((userLockedChoiceRef.current || hasManualSourceSelection) ? [] : (sameProv.length ? sameProv : probedEntries.filter(usable)));
      const richness = (pe) => {
        const qCount = Array.isArray(pe?.qualities) ? pe.qualities.length : 0;
        const lCount = Array.isArray(pe?.languages) ? pe.languages.length : 0;
        const qMax = (pe?.qualities || []).reduce((mx, q) => {
          const s = String(q || '').toUpperCase();
          if (s.includes('4K') || s.includes('2160')) return Math.max(mx, 2160);
          const m = s.match(/(\d{3,4})/);
          return Math.max(mx, m ? Number(m[1]) : 0);
        }, 0);
        return (qCount > 0 || lCount > 0 ? 10000 : 0) + lCount * 100 + qMax;
      };
      const pick = [...pool].sort((a, b) => richness(b) - richness(a))[0];
      if (pick) {
        targetUrl = pick.proxiedUrl || pick.manifestUrl;
        let urlHash = 0;
        const hashSrc = `${pick.sourceUrl || ''}|${pick.manifestUrl || targetUrl}`;
        for (let i = 0; i < hashSrc.length; i++) {
          urlHash = ((urlHash << 5) - urlHash + hashSrc.charCodeAt(i)) | 0;
        }
        targetServerId = `probe:${pick.providerId}:${pick.serverId}:${(urlHash >>> 0).toString(36)}`;
      }
    }
    if (targetUrl && isUrlRejected(targetUrl)) {
      targetUrl = '';
    }
    if (targetUrl) {
      autoUnifiedDoneForUrlRef.current = activeUrl;
      pendingAttemptRef.current = {
        sourceUrl: activeUrl,
        serverId: targetServerId || null,
        url: targetUrl,
        isTorrent: false,
        label: ''
      };
      if (targetServerId) setPendingServerId(targetServerId);
      setPendingSourceUrl(activeUrl);
      setStartupStatusMsg('');
      setSwitchStatus('');
      setUnifiedOverrideUrl(targetUrl);
      pushDevUiEvent('prod_auto_unified', {
        provider: providerAdapter.providerId,
        server: targetServerId
      });
    }
  }, [prodMode, activeUrl, unifiedOverrideUrl, unifiedError, hasManualSourceSelection, providerAdapter.canTakeover, providerAdapter.takeoverUrl, providerAdapter.providerId, providerAdapter.activeServer, probedEntries, pushDevUiEvent]);

  directPlaybackRef.current = canUseVideoJs;
  passClickRef.current = Boolean(effectiveUrl) && !canUseVideoJs && !menuOpen && !matrixOpen;

  const stageStyle = (kind) => playerStageStyle({
    // Default YouTube playback to fit-to-screen (edge-to-edge on widescreen phones) unless the user changed fit mode.
    fitMode: (isYouTubeActive && gestures.fitMode === 'normal') ? 'fit' : gestures.fitMode,
    fitScale: gestures.fitScale,
    buttonScale: scale,
    brightness: gestures.brightness,
    boxAspect: gestures.boxAspect || (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerWidth / window.innerHeight : 16 / 9),
    kind
  });

  // Recover a direct stream that never starts, stalls for good, or errors out:
  // 1) retry via hls.js if it was being played natively, 2) re-resolve a fresh URL (up to 3 times,
  // since worker URLs/tokens can expire), 3) fall back to the normal failed-source handling.
  const handleDirectStuck = (reason = 'unknown') => {
    // While casting to TV, never let local player errors/stalls hijack or switch the TV stream!
    if (isCastActiveRef.current) {
      return;
    }

    // If playback has ALREADY started once and the user did NOT manually switch to a new server,
    // NEVER auto-switch away on pause/buffer/transient stall — just show buffering and stay put!
    if (hasPlayedOnceRef.current && !manualSelectionPendingRef.current) {
      setIsStreamLoading(true);
      return;
    }

    // When testing Unified UI on a captured embed manifest, NEVER blindly jump to another iframe source!
    if (unifiedOverrideRef.current) {
      const failedUrl = unifiedOverrideRef.current;
      failedUnifiedUrlsRef.current.add(failedUrl);
      const curSrv = mergedUnifiedServers.find((s) => s.id === activeServerId) || providerAdapter.activeServer;
      const failedId = curSrv?.id || activeServerId || '';
      if (failedId) {
        setBrokenServerIds((prev) => {
          const next = new Set(prev);
          next.add(failedId);
          return next;
        });
      }
      if (false && isBetaApk) {
        appendCoreDumpLocally({
          provider: providerAdapter.providerId || 'unknown',
          sourceId: activeSource?.id || '',
          streamUrl: activeUrl || '',
          unifiedUrl: failedUrl.slice(0, 180),
          serverId: curSrv?.id || activeServerId || '',
          mediaType: request?.mediaType || (Number(request?.seasonNumber || 0) > 0 ? 'tv' : 'movie'),
          tmdbId: String(request?.tmdbId || ''),
          mediaTitle: request?.seriesTitle || request?.title || '',
          appVersion: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
          reason: 'unified_error',
          summary: { error: String(reason || 'unknown') },
          precisionMatrix: getPrecisionSnapshot()
        }).catch(() => {});
      }
      recordServerOutcome(
        curSrv?.providerId || providerAdapter.providerId,
        curSrv?.label || curSrv?.id || 'main',
        false,
        reason
      );
      pushDevUiEvent('unified_error', {
        reason: String(reason || 'unknown'),
        provider: curSrv?.providerId || providerAdapter.providerId,
        server: curSrv?.label || providerAdapter.activeServer?.id || '',
        url: failedUrl
      });
      const vErrEl = directVideoRef.current;
      const vidDiag = vErrEl
        ? `readyState=${vErrEl.readyState} networkState=${vErrEl.networkState} t=${(vErrEl.currentTime || 0).toFixed(2)} paused=${Boolean(vErrEl.paused)} err=${vErrEl.error?.code || 0} hls=${Boolean(hlsInstanceRef.current)}`
        : 'no_video_el';
      reportPlayerIssue('unified_error', {
        provider: curSrv?.providerId || providerAdapter.providerId,
        server: curSrv?.label || activeServerId || '',
        reason: String(reason || 'unknown'),
        detail: vidDiag,
        mediaTitle: request?.seriesTitle || request?.title || '',
        mediaType: request?.mediaType || (Number(request?.seasonNumber || 0) > 0 ? 'tv' : 'movie'),
        tmdbId: String(request?.tmdbId || ''),
        season: Number(request?.seasonNumber || 0) || 0,
        episode: Number(request?.episodeNumber || 0) || 0,
        url: failedUrl
      });
      const failedName = curSrv?.label || 'Server';
      const isWrongRuntime = String(reason || '').startsWith('wrong-runtime-');
      if (isWrongRuntime) {
        const mk = mediaIdentityKey(failedUrl);
        runtimeRejectedKeysRef.current.add(failedUrl);
        if (mk) runtimeRejectedKeysRef.current.add(mk);
        workingUrlsRef.current.delete(failedUrl);
        if (lastWorkingServerRef.current?.url && isRuntimeRejected(lastWorkingServerRef.current.url)) {
          lastWorkingServerRef.current = null;
        }
        // Reject ALL language/quality URLs belonging to the SAME wrong-movie server entry
        // (e.g. VidBolt Atlas has separate MP4 hashes for HI 1080p, EN 1080p, EN 4K, etc.)
        const rejectIds = new Set();
        if (failedId) rejectIds.add(failedId);
        for (const pe of (probedEntries || [])) {
          const peSrvId = `probe-${pe.providerId}-${pe.serverId}`;
          const matchesId = Boolean(failedId && peSrvId === failedId);
          const matchesMk = Boolean(mk && (
            mediaIdentityKey(pe.proxiedUrl || pe.manifestUrl || '') === mk
            || (pe.languages || []).some((l) => mediaIdentityKey(l.proxiedUrl || l.url || '') === mk)
          ));
          if (matchesId || matchesMk) {
            rejectIds.add(peSrvId);
            if (pe.proxiedUrl) runtimeRejectedKeysRef.current.add(pe.proxiedUrl);
            if (pe.manifestUrl) runtimeRejectedKeysRef.current.add(pe.manifestUrl);
            const pmk = mediaIdentityKey(pe.manifestUrl || pe.proxiedUrl || '');
            if (pmk) runtimeRejectedKeysRef.current.add(pmk);
            for (const l of (pe.languages || [])) {
              if (l.proxiedUrl) runtimeRejectedKeysRef.current.add(l.proxiedUrl);
              if (l.url) runtimeRejectedKeysRef.current.add(l.url);
              const lmk = mediaIdentityKey(l.url || l.proxiedUrl || '');
              if (lmk) runtimeRejectedKeysRef.current.add(lmk);
            }
          }
        }
        if (rejectIds.size > 0) {
          setBrokenServerIds((prev) => {
            const next = new Set(prev);
            for (const id of rejectIds) next.add(id);
            return next;
          });
        }
        manualSelectionPendingRef.current = false;
      }
      // 1) Always fall back to the LAST WORKING server (the one that actually played a frame!).
      //    If s1 played, s2 failed, s3 failed -> always returns to s1!
      const startFallbackCountdown = (targetLabel, failedUrlCopy) => {
        cancelFallbackCountdown();
        manualSelectionPendingRef.current = false;
        let remaining = 4;
        setIsStreamLoading(true);
        setUnifiedError('');
        setSwitchStatus(`${targetLabel} not working — falling back in ${remaining}s`);
        fallbackTimerRef.current = window.setInterval(() => {
          remaining -= 1;
          if (remaining > 0) {
            setSwitchStatus(`${targetLabel} not working — falling back in ${remaining}s`);
            return;
          }
          cancelFallbackCountdown();
          // 1) Always fall back to the LAST WORKING server (the one that actually played a frame!).
          //    If s1 played, s2 failed, s3 failed -> always returns to s1!
          const lastGood = lastWorkingServerRef.current;
          if (lastGood?.url && lastGood.url !== failedUrlCopy && !isUrlRejected(lastGood.url)) {
            preserveCurrentTime();
            setSwitchStatus(`Falling back to ${lastGood.label || 'previous server'}…`);
            if (lastGood.id) setActiveServerId(lastGood.id);
            setUnifiedError('');
            setUnifiedOverrideUrl(lastGood.url);
            return;
          }
          // 2) No proven working server yet (or it also failed): fall back to VidBolt and try all its servers!
          const vidboltSrv = mergedUnifiedServers.find((s) => {
            const u = s.proxiedUrl || s.manifestUrl || '';
            const isVb = String(s.providerId || s.sectionLabel || '').toLowerCase().includes('vidbolt');
            return isVb && u && u !== failedUrlCopy && !isUrlRejected(u);
          });
          if (vidboltSrv) {
            preserveCurrentTime();
            const nextUrl = vidboltSrv.proxiedUrl || vidboltSrv.manifestUrl;
            setSwitchStatus(`Trying VidBolt · ${vidboltSrv.label || 'server'}…`);
            setActiveServerId(vidboltSrv.id);
            setUnifiedError('');
            setUnifiedOverrideUrl(nextUrl);
            return;
          }
          // 3) Any other untried server
          const anySrv = mergedUnifiedServers.find((s) => {
            const u = s.proxiedUrl || s.manifestUrl || '';
            return u && u !== failedUrlCopy && !isUrlRejected(u);
          });
          if (anySrv) {
            preserveCurrentTime();
            const nextUrl = anySrv.proxiedUrl || anySrv.manifestUrl;
            setSwitchStatus(`Trying ${anySrv.label || 'server'}…`);
            setActiveServerId(anySrv.id);
            setUnifiedError('');
            setUnifiedOverrideUrl(nextUrl);
            return;
          }
          const vbSrc = displayedSources.find((s) => s?.url && /vidbolt/i.test(`${s.id || ''} ${s.label || ''} ${s.url}`) && s.url !== activeUrl);
          if (vbSrc) {
            setSwitchStatus('Falling back to VidBolt…');
            setUnifiedOverrideUrl('');
            setActiveUrl(vbSrc.url);
          } else {
            setSwitchStatus('No working server found — choose another');
            setIsStreamLoading(false);
          }
        }, 1000);
      };

      // If the USER explicitly selected this source/server/torrent and it failed:
      // NEVER switch silently! Stop loading, clear pending spinner (keeping highlight on whatever is still playing),
      // show the exact reason, and let the user pick another server/source!
      if ((manualSelectionPendingRef.current || userLockedChoiceRef.current) && !isWrongRuntime) {
        const failReason = String(reason || 'stream failed');
        const isTorrentFail = Boolean(activeTorrentUrlRef.current && failedUrl === activeTorrentUrlRef.current);
        const friendlyReason = isTorrentFail
          ? (/mp4-err-4/i.test(failReason)
              ? 'Unsupported format on Android — pick an MP4/x264 torrent or open in VLC'
              : /mp4-err-3/i.test(failReason)
                ? 'Codec decode error on Android — try another torrent or open in VLC'
                : `Torrent playback failed (${failReason})`)
          : `${failedName} failed (${failReason}) — pick another server or source`;
        if (isTorrentFail) {
          stopInAppTorrent();
          reportPlayerIssue('torrent_fail', {
            provider: 'torrentio',
            failStage: /mp4-err-[34]/i.test(failReason) ? 'unsupported_format' : 'local_proxy_error',
            reason: friendlyReason,
            server: activeTorrentIdRef.current || failedId,
            mediaTitle: request?.seriesTitle || request?.title || '',
            tmdbId: String(request?.tmdbId || ''),
            url: failedUrl
          });
        }
        cancelFallbackCountdown();
        manualSelectionPendingRef.current = false;
        setPendingServerId(null);
        setPendingSourceUrl('');
        pendingAttemptRef.current = null;
        setIsStreamLoading(false);
        setSwitchStatus('');
        setUnifiedError(friendlyReason);
        showSwitchToast(friendlyReason, 5000);
        return;
      }

      const buildSwitchMsg = (nextLabel, nextUrl) => {
        const proven = Boolean(nextUrl && workingUrlsRef.current.has(nextUrl));
        return proven
          ? { status: `${failedName} failed — falling back to ${nextLabel}...`, toast: `${failedName} not working — falling back to ${nextLabel}` }
          : { status: `${failedName} failed — trying ${nextLabel}...`, toast: `${failedName} failed — trying ${nextLabel}` };
      };
      // 1) If a PREVIOUSLY WORKING server exists (user switched to a bad server), truly fall back to it first!
      const lastGood = lastWorkingServerRef.current;
      if (lastGood?.url && lastGood.url !== failedUrl && !isUrlRejected(lastGood.url)) {
        preserveCurrentTime();
        const m = buildSwitchMsg(lastGood.label || 'previous server', lastGood.url);
        setSwitchStatus(m.status);
        showSwitchToast(m.toast, 3000);
        if (lastGood.id) setActiveServerId(lastGood.id);
        setUnifiedError('');
        setUnifiedOverrideUrl(lastGood.url);
        return;
      }
      // 2) Language + Quality-aware next server (uses "trying <Name>" unless it already worked before!)
      const qNum = (q) => {
        const s = String(q || '').toUpperCase();
        if (s.includes('4K') || s.includes('2160')) return 2160;
        const m = s.match(/(\d{3,4})/);
        return m ? Number(m[1]) : 0;
      };
      const wantLang = String(preferredAudioLang || 'hi').toLowerCase();
      const wantQ = preferredQualityRef.current || 1080;
      const langMatches = (probedLanguages || [])
        .filter((l) => l.code === wantLang && l.playUrl && l.playUrl !== failedUrl && !isUrlRejected(l.playUrl))
        .sort((a, b) => {
          const da = Math.abs(qNum(a.quality) - wantQ);
          const db = Math.abs(qNum(b.quality) - wantQ);
          return da - db || qNum(b.quality) - qNum(a.quality);
        });
      if (langMatches.length > 0 && (prodMode || unifiedOverrideRef.current)) {
        preserveCurrentTime();
        const pick = langMatches[0];
        const nextName = pick.bestEntry?.serverLabel || 'backup';
        const m = buildSwitchMsg(nextName, pick.playUrl);
        setSwitchStatus(m.status);
        showSwitchToast(m.toast, 3000);
        setActiveServerId(`probe-${pick.bestEntry?.providerId}-${pick.bestEntry?.serverId}`);
        setUnifiedError('');
        setUnifiedOverrideUrl(pick.playUrl);
        pushDevUiEvent('lang_fallback', { lang: wantLang, quality: pick.quality, server: nextName });
        return;
      }
      if (prodMode) {
        const nextSrv = mergedUnifiedServers.find((s) => {
          const u = s.proxiedUrl || s.manifestUrl || '';
          return u && u !== failedUrl && !isUrlRejected(u);
        });
        if (nextSrv) {
          preserveCurrentTime();
          const nextUrl = nextSrv.proxiedUrl || nextSrv.manifestUrl;
          const m = buildSwitchMsg(nextSrv.label || 'next server', nextUrl);
          setSwitchStatus(m.status);
          showSwitchToast(m.toast, 3000);
          setActiveServerId(nextSrv.id);
          setUnifiedError('');
          setUnifiedOverrideUrl(nextUrl);
          return;
        }
        // No more probed servers right now: move silently to next untried source (NEVER show VLC / http-403 error modal in Alpha/Prod!)
        const nextSrc = displayedSources.find((s) => s?.url && s.url !== activeUrl && !failedUrls.has(s.url) && !startupTriedUrlsRef.current.has(s.url) && !/youtube|youtu\.be/i.test(s.url))
          || displayedSources.find((s) => s?.url && s.url !== activeUrl && !failedUrls.has(s.url) && !/youtube|youtu\.be/i.test(s.url));
        setUnifiedError('');
        if (nextSrc) {
          startupTriedUrlsRef.current.add(nextSrc.url);
          const nextMsg = `${failedName} failed — trying ${nextSrc.label || 'next source'}…`;
          setSwitchStatus(nextMsg);
          setStartupStatusMsg(nextMsg);
          setUnifiedOverrideUrl('');
          setActiveUrl(nextSrc.url);
        } else {
          setSwitchStatus('Searching for a working server…');
          setIsStreamLoading(true);
        }
        reportPlayerIssue('source_all_servers_failed', {
          provider: curSrv?.providerId || providerAdapter.providerId,
          reason: String(reason || 'exhausted'),
          mediaTitle: request?.seriesTitle || request?.title || '',
          tmdbId: String(request?.tmdbId || '')
        });
        return;
      }
      setSwitchStatus('');
      const msg = `Unified stream failed (${String(reason || 'error')}). Try another server or switch back to Native.`;
      setIsStreamLoading(false);
      setUnifiedError(msg);
      return;
    }
    const stuckUrl = activeUrl;
    if (!stuckUrl) return;
    if (!isKartoonSource(activeSource)) {
      hlsErrorHandlerRef.current?.(stuckUrl);
      return;
    }
    // Step 1: the worker URL may be an HLS playlist without ".m3u8" in the path,
    // which native <video> can't play in most browsers. Retry the same URL via hls.js.
    const alreadyHls = /\.m3u8(\?|$)/i.test(stuckUrl) || stuckUrl.includes('/playlist/') || stuckUrl.includes('workers.dev');
    if (hlsForcedUrl !== stuckUrl && !alreadyHls) {
      setHlsForcedUrl(stuckUrl);
      return;
    }
    // Step 2: re-resolve a fresh URL (bypasses the stream cache).
    if (kartoonAutoRetriedRef.current < 3) {
      kartoonAutoRetriedRef.current += 1;
      console.info(`[Soulstash Player] Re-resolving Kartoon stream (attempt ${kartoonAutoRetriedRef.current}/3)`);
      resumeAfterRetryRef.current = latestPlaybackTimeRef.current || 0;
      autoSwitchedToKartoonRef.current = false;
      setHasManualSourceSelection(false); // let the resolved Kartoon stream take over again
      setActiveUrl('');
      setKartoonSources([]);
      setKartoonResolveDone(false);
      setKartoonGraceOver(false);
      setKartoonRetryKey((k) => k + 1);
      return;
    }
    hlsErrorHandlerRef.current?.(stuckUrl);
  };
  const handleDirectStuckRef = useRef(handleDirectStuck);
  handleDirectStuckRef.current = handleDirectStuck;

  // Direct streams have no iframe, so move keyboard/remote focus onto the video itself
  // whenever a new direct stream becomes active. This keeps focus in the internal player.
  useEffect(() => {
    if (!canUseVideoJs || !activeUrl) return undefined;
    focusZoneRef.current = 'playback';
    playerFocusTargetRef.current = 'iframe';
    sizeFocusedRef.current = false;
    setIsSizeFocusedVisual(false);
    const t = window.setTimeout(() => {
      const playBtn = directWrapRef.current?.querySelector('[data-direct-row="1"] button[aria-label="Play"], [data-direct-row="1"] button[aria-label="Pause"]') ||
        directWrapRef.current?.querySelector('[data-direct-player] button:not(:disabled)');
      if (playBtn) {
        playBtn.focus({ preventScroll: true });
      } else {
        directVideoRef.current?.focus({ preventScroll: true });
      }
    }, 80);
    return () => window.clearTimeout(t);
  }, [activeUrl, canUseVideoJs]);

  useEffect(() => {
    if (activeUrl) {
      setIsStreamLoading(true);
    }
  }, [activeUrl, iframeReloadKey]);

  // Warm hls.js (bundled copy, CDN fallback) as soon as the player opens so the first stream starts fast.
  useEffect(() => { loadHlsJs(); }, []);

  // Direct stream playback. HLS streams run inside a self-healing session (see hlsSession.js):
  // fast start, stall detection, staged recovery, and escalation to a fresh URL / other source.
  useEffect(() => {
    if (!canUseVideoJs || !effectiveUrl || isYouTubeActive || isCastActive) return undefined;
    const video = directVideoRef.current;
    if (!video) return undefined;
    const url = rebindLocalProxyUrl(effectiveUrl);
    if (isRuntimeRejected(url)) {
      handleDirectStuckRef.current?.('wrong-runtime-cached');
      return undefined;
    }
    const isTorrentStream = url.includes('/torrent?');
    const isDirectMp4 = (/\.mp4(\?|$)/i.test(url) && !url.includes('__soulstash_proxy__')) || url.includes('nr=1') || isTorrentStream;
    const isHls = !isDirectMp4 && (Boolean(unifiedOverrideUrl) || /\.m3u8(\?|$)/i.test(url) || url.includes('/playlist/') || url.includes('workers.dev') || hlsForcedUrl === url);

    setIsStreamLoading(true);
    playLogRef.current = { url, t: performance.now(), logged: false };
    console.info('[Soulstash Player] Loading direct stream', {
      url,
      kind: isHls ? 'hls' : 'file',
      source: activeSource?.label || activeSource?.id || 'unknown'
    });

    if (hlsInstanceRef.current) {
      try { hlsInstanceRef.current.destroy(); } catch {}
      hlsInstanceRef.current = null;
    }
    if (exoAdapterRef.current) {
      exoAdapterRef.current.destroy();
      exoAdapterRef.current = null;
      exoPlaybackRef.current = null;
      setExoActive(false);
      setExoTracks({ audioTracks: [], subtitleTracks: [], warnings: [], video: {} });
    }
    video.removeAttribute('src');

    // Play /torrent? streams natively with Media3 ExoPlayer (+ Jellyfin FFmpeg audio) behind the transparent WebView UI.
    // On any unsupported video codec (e.g. DV-only / AVI / XviD / DivX), automatically switch IN-APP to embedded LibVLC!
    if (isTorrentStream && isNativeExoAvailable()) {
      try { video.pause(); } catch {}
      try { video.load(); } catch {}
      const targetResume = resumeAfterRetryRef.current >= 1 ? resumeAfterRetryRef.current : initialResumeTime;
      let switchedToVlc = false;
      let effectDisposed = false;

      const makeCommonCallbacks = () => ({
        onTracks: (info) => {
          if (effectDisposed) return;
          setExoTracks({
            audioTracks: info.audioTracks || [],
            subtitleTracks: info.subtitleTracks || [],
            warnings: info.warnings || [],
            video: info.video || {}
          });
        },
        onPlaying: (ad) => {
          if (effectDisposed) return;
          const pa = pendingAttemptRef.current;
          hasPlayedOnceRef.current = true;
          manualSelectionPendingRef.current = false;
          cancelFallbackCountdown();
          setIsStreamLoading(false);
          setSwitchStatus('');
          setStartupStatusMsg('');
          setUnifiedError('');
          setIsDirectVideoPlaying(true);
          if (pa && pa.url && pa.url === url) {
            setPlayingSourceUrl('torrent://pool');
            setPlayingServerId(pa.serverId || activeTorrentIdRef.current || null);
            if (pa.serverId) setActiveServerId(pa.serverId);
            setPendingSourceUrl('');
            setPendingServerId(null);
            pendingAttemptRef.current = null;
          } else {
            setPlayingSourceUrl('torrent://pool');
            if (activeTorrentIdRef.current) {
              setPlayingServerId(activeTorrentIdRef.current);
              setActiveServerId(activeTorrentIdRef.current);
            }
          }
          const log = playLogRef.current;
          if (log && !log.logged) {
            log.logged = true;
            console.info(`[Soulstash Player][${ad.__isVlcAdapter ? 'LibVLC' : 'Exo+FFmpeg'}] ▶ Playing after ${Math.round(performance.now() - log.t)}ms`, {
              url: log.url,
              resolution: `${ad.videoWidth}x${ad.videoHeight}`,
              position: Math.round(ad.currentTime)
            });
          }
        },
        onTimeUpdate: (ad) => {
          if (effectDisposed) return;
          if (ad.currentTime > 5 && ad.duration > 0) {
            latestPlaybackTimeRef.current = ad.currentTime;
            saveWatchProgress(request, ad.currentTime, ad.duration);
          }
        },
        onPause: () => { if (!effectDisposed) setIsDirectVideoPlaying(false); },
        onEnded: () => { if (!effectDisposed) advanceToNextEpisodeOrRemove(request); }
      });

      const startVlcFallback = (keepPosSec, reason) => {
        if (effectDisposed || switchedToVlc) return;
        switchedToVlc = true;
        console.info('[Soulstash Player] Falling back IN-APP to LibVLC:', reason, 'pos=', keepPosSec);
        setUnifiedError('');
        setSwitchStatus('Switching to VLC engine…');
        if (exoAdapterRef.current) {
          exoAdapterRef.current.destroy();
          exoAdapterRef.current = null;
        }
        const common = makeCommonCallbacks();
        const vlcAd = createVlcVideoAdapter({
          url,
          startAtSec: keepPosSec >= 1 ? keepPosSec : 0,
          aspect: gestures.fitMode === 'fit' ? 'cover' : 'contain',
          ...common,
          onError: (ev) => {
            if (effectDisposed) return;
            const msg = ev.message || 'Could not play torrent stream';
            setIsStreamLoading(false);
            setSwitchStatus('');
            setPendingServerId(null);
            setPendingSourceUrl('');
            pendingAttemptRef.current = null;
            manualSelectionPendingRef.current = false;
            setUnifiedError(msg);
            showSwitchToast(msg, 5000);
          }
        });
        exoAdapterRef.current = vlcAd;
        exoPlaybackRef.current = vlcAd;
        setExoActive(true);
      };

      const common = makeCommonCallbacks();
      const adapter = createExoVideoAdapter({
        url,
        startAtSec: targetResume >= 1 ? targetResume : 0,
        aspect: gestures.fitMode === 'fit' ? 'cover' : 'contain',
        ...common,
        onWarnings: (warnings, info) => {
          if (effectDisposed || switchedToVlc) return;
          const vidUnsup = warnings.find((w) => String(w).startsWith('VIDEO_UNSUPPORTED:'));
          if (vidUnsup) {
            startVlcFallback(exoAdapterRef.current?.currentTime || targetResume || 0, vidUnsup);
            return;
          }
          const msg = warnings.join(' · ');
          console.warn('[Soulstash ExoPlayer] Format warning:', msg, info?.video);
          setUnifiedError(msg);
        },
        onRetry: (ev) => {
          if (!effectDisposed && !switchedToVlc) setSwitchStatus(`Retrying torrent (${ev.attempt}/${ev.max})…`);
        },
        onError: (ev) => {
          if (effectDisposed || switchedToVlc) return;
          if (ev.isFormatError) {
            startVlcFallback(exoAdapterRef.current?.currentTime || targetResume || 0, ev.message || ev.stage);
            return;
          }
          const msg = ev.message || 'Torrent playback error';
          setIsStreamLoading(false);
          setSwitchStatus('');
          setPendingServerId(null);
          setPendingSourceUrl('');
          pendingAttemptRef.current = null;
          manualSelectionPendingRef.current = false;
          setUnifiedError(msg);
          showSwitchToast(msg, 5000);
        }
      });
      exoAdapterRef.current = adapter;
      exoPlaybackRef.current = adapter;
      setExoActive(true);
      return () => {
        effectDisposed = true;
        const cur = exoAdapterRef.current;
        if (cur === adapter || (switchedToVlc && cur?.__isVlcAdapter)) {
          exoAdapterRef.current = null;
          exoPlaybackRef.current = null;
          cur?.destroy();
        }
        setExoActive(false);
        setExoTracks({ audioTracks: [], subtitleTracks: [], warnings: [], video: {} });
      };
    }

    if (!isHls) {
      const targetResume = resumeAfterRetryRef.current >= 1 ? resumeAfterRetryRef.current : initialResumeTime;
      const applyMp4Resume = () => {
        if (targetResume >= 1 && Math.abs((video.currentTime || 0) - targetResume) > 1.5) {
          try { video.currentTime = targetResume; } catch (_) {}
        }
      };
      video.addEventListener('canplay', applyMp4Resume, { once: true });
      video.src = url;
      video.load();
      safePlay(video);
      const plainWatchdog = window.setTimeout(() => {
        if (isTorrentStream || video.paused || isCastActive) return;
        if (hasPlayedOnceRef.current && !manualSelectionPendingRef.current) return;
        if (video.readyState < 2 && video.currentTime === 0) handleDirectStuckRef.current?.('mp4-timeout');
      }, 14000);
      return () => {
        video.removeEventListener('canplay', applyMp4Resume);
        window.clearTimeout(plainWatchdog);
      };
    }

    let disposed = false;
    let session = null;
    hlsSessionActiveRef.current = true;

    loadHlsJs().then((Hls) => {
      if (disposed || directVideoRef.current !== video) return;
      const startAt = resumeAfterRetryRef.current >= 1 ? resumeAfterRetryRef.current : initialResumeTime;
      session = startHlsSession({
        Hls,
        video,
        url,
        startAt: startAt >= 1 ? startAt : 0,
        isTv,
        resumeRef: resumeAfterRetryRef,
        hlsRef: hlsInstanceRef,
        preferredLang: preferredAudioLangRef.current || 'hi',
        onManifest: () => setVerifiedUrls((prev) => (prev.has(url) ? prev : new Set(prev).add(url))),
        onBuffered: () => setIsStreamLoading(false),
        onEscalate: (errReason) => {
          if (!disposed) handleDirectStuckRef.current?.(errReason || 'hls-error');
        }
      });
    });

    return () => {
      disposed = true;
      hlsSessionActiveRef.current = false;
      if (session) session.destroy();
    };
  }, [effectiveUrl, unifiedOverrideUrl, canUseVideoJs, hlsForcedUrl, isCastActive]);

  // Switch HLS audio track in-place without tearing down/restarting playback from 00:00
  useEffect(() => {
    const hls = hlsInstanceRef.current;
    const tracks = hls?.audioTracks;
    if (!hls || !tracks?.length || !preferredAudioLang) return;
    const norm = (t) => `${t?.lang || ''} ${t?.name || ''}`.toLowerCase();
    const code = String(preferredAudioLang).toLowerCase();
    const idx = code === 'hi'
      ? tracks.findIndex((t) => /\b(hi|hin|hindi)\b/.test(norm(t)))
      : code === 'en'
        ? tracks.findIndex((t) => /\b(en|eng|english)\b/.test(norm(t)))
        : tracks.findIndex((t) => norm(t).includes(code));
    if (idx >= 0 && hls.audioTrack !== idx) {
      hls.audioTrack = idx;
    }
  }, [preferredAudioLang]);

  useEffect(() => {
    return () => {
      if (hlsInstanceRef.current) {
        try { hlsInstanceRef.current.destroy(); } catch {}
        hlsInstanceRef.current = null;
      }
    };
  }, []);

  // Deadlock watchdog: runs ONLY before first playback (or after a manual switch pending start).
  // Never fires while paused or after playback has already started once!
  useEffect(() => {
    if (!unifiedOverrideUrl || isDirectVideoPlaying || isYouTubeActive || isCastActive) return undefined;
    // Embedded P2P torrent has its own 45s metadata/piece-wait lifecycle in LocalTorrentProxy
    if (String(unifiedOverrideUrl).includes('/torrent?')) return undefined;
    if (hasPlayedOnceRef.current && !manualSelectionPendingRef.current) return undefined;
    const t = window.setTimeout(() => {
      const v = directVideoRef.current;
      if (v?.paused) return;
      if (hasPlayedOnceRef.current && !manualSelectionPendingRef.current) return;
      const curTime = v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
      if (v && !v.paused && curTime > 0.25) {
        hasPlayedOnceRef.current = true;
        manualSelectionPendingRef.current = false;
        cancelFallbackCountdown();
        setIsStreamLoading(false);
        setSwitchStatus('');
        setIsDirectVideoPlaying(true);
        return;
      }
      reportPlayerIssue('stall_watchdog', {
        provider: providerAdapter.providerId || '',
        server: activeServerId || '',
        reason: 'no_playback_18s',
        detail: v
          ? `readyState=${v.readyState} networkState=${v.networkState} t=${curTime.toFixed(2)} err=${v.error?.code || 0} hls=${Boolean(hlsInstanceRef.current)}`
          : 'no_video_el',
        mediaTitle: request?.seriesTitle || request?.title || '',
        tmdbId: String(request?.tmdbId || ''),
        url: unifiedOverrideUrl
      });
      handleDirectStuckRef.current?.('stall-watchdog');
    }, 18000);
    return () => window.clearTimeout(t);
  }, [unifiedOverrideUrl, isDirectVideoPlaying, isYouTubeActive, activeServerId, providerAdapter.providerId, request]);

  const canEmbedSource = canUseVideoJs || activeSource?.embeddable !== false;
  // Keep the VidBolt iframe mounted silently off-screen while Unified Mode is active and Strategy A is still probing,
  // so React never unmounts/kills the in-iframe fetch loop before Atlas/Comet/Quantum/Vega/Dracula/Stray finish!
  const keepProbeIframeAlive = Boolean(
    isBetaApk
    && canUseVideoJs
    && unifiedOverrideUrl
    && /vidbolt\./i.test(resolvedEmbedUrl || '')
    && sourceStates?.vidbolt?.state === 'loading'
  );
  // Continuously enforce ss-probe-silent whenever any iframe is hidden behind our black startup cover OR off-screen
  const shouldSilenceIframe = keepProbeIframeAlive || (prodMode && !canUseVideoJs && !isYouTubeActive);
  useEffect(() => {
    if (!shouldSilenceIframe) return undefined;
    const sendSilent = () => {
      try { iframeRef.current?.contentWindow?.postMessage({ type: 'ss-probe-silent' }, '*'); } catch {}
    };
    sendSilent();
    const id = window.setInterval(sendSilent, 450);
    return () => window.clearInterval(id);
  }, [shouldSilenceIframe, resolvedEmbedUrl]);
  // Modern movie aspect ratio (16:9 widescreen) with increased desktop height and ratio.
  // Dynamically contracts when the bottom sources panel is expanded so sources never clip offscreen.
  const desktopMediaMaxH = sourcesExpanded ? 'min(44vh, 460px)' : 'min(64vh, 660px)';
  const mobileMediaMaxH = sourcesExpanded ? 'min(28vh, 200px)' : 'min(44vh, 56.25vw)';
  const mediaMaxH = isDesktopViewport ? desktopMediaMaxH : mobileMediaMaxH;
  const isExpandedPlayerShell = playerDisplayMode >= 2;
  const isMode2 = playerDisplayMode === 2;
  const isMode3 = playerDisplayMode === 3;

  const inlineOpen = presentation === 'inline';

  const isNative = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform();
  const isAndroid = isNative && Capacitor.getPlatform() === 'android';
  const topSafeInset = isTv
    ? '0px'
    : (isAndroid || isAndroidViewport
        ? 'max(env(safe-area-inset-top, 0px), 36px)'
        : 'env(safe-area-inset-top, 0px)');
  const bottomSafeInset = isTv ? '0px' : 'env(safe-area-inset-bottom, 0px)';
  useEffect(() => {
    const html = document.documentElement;
    if (!inlineOpen) {
      html.classList.remove('inline-player-open');
      html.style.removeProperty('--inline-player-top');
      html.style.removeProperty('--inline-player-h');
      return undefined;
    }
    html.classList.add('inline-player-open');
    html.style.setProperty('--inline-player-top', topSafeInset);
    html.style.setProperty('--inline-player-h', 'min(56.25vw, 45vh)');
    return () => {
      html.classList.remove('inline-player-open');
      html.style.removeProperty('--inline-player-top');
      html.style.removeProperty('--inline-player-h');
    };
  }, [inlineOpen, topSafeInset]);
  const mode2Height = `calc(100dvh - ${topSafeInset} - ${bottomSafeInset})`;

  const videoBoxStyle = isTv ? {
    width: isExpandedPlayerShell ? '100vw' : 'min(94vw, 1760px)',
    maxWidth: isExpandedPlayerShell ? '100vw' : '94vw',
    height: isExpandedPlayerShell ? '100dvh' : '80dvh',
    maxHeight: isExpandedPlayerShell ? '100dvh' : '80dvh',
    margin: '0',
    borderRadius: '0',
    border: 'none',
    display: 'flex',
    flexDirection: 'column'
  } : {
    width: isExpandedPlayerShell ? '100vw' : isDesktopViewport
      ? `min(94vw, 1340px, calc(${desktopMediaMaxH} * 16 / 9))`
      : 'min(96vw, calc(96vw))',
    maxWidth: isExpandedPlayerShell ? '100vw' : isDesktopViewport ? '1340px' : '96vw',
    height: isMode3 ? '100dvh' : isMode2 ? mode2Height : sourcesExpanded ? (isDesktopViewport ? 'min(92dvh, 880px)' : '94dvh') : undefined,
    maxHeight: isMode3 ? '100dvh' : isMode2 ? mode2Height : isDesktopViewport ? 'min(92dvh, 880px)' : '94dvh',
    margin: isExpandedPlayerShell ? '0' : '0 auto',
    display: 'flex',
    flexDirection: 'column'
  };
  const mediaAreaStyle = (isExpandedPlayerShell || isTv) ? {
    width: '100%',
    flex: '1 1 0%',
    minHeight: 0,
    backgroundColor: exoActive ? 'transparent' : 'black'
  } : {
    width: '100%',
    aspectRatio: '16 / 9',
    maxHeight: mediaMaxH,
    backgroundColor: exoActive ? 'transparent' : 'black'
  };
  const baseVerticalShift = isTv ? 0 : (sourcesExpanded ? 0 : (isDesktopViewport ? -16 : -10));
  const sourceButtonClass = isAndroidViewport
    ? 'shrink-0 rounded-full px-2.5 py-1 text-[10px] font-semibold transition-colors'
    : 'shrink-0 rounded-full px-3 py-1.5 text-[11px] font-semibold transition-colors sm:text-xs';
  const actionButtonClass = isAndroidViewport
    ? 'rounded-full bg-white/10 px-2.5 py-1 text-[10px] font-medium text-white hover:bg-white/20 transition-colors disabled:cursor-not-allowed disabled:opacity-40'
    : 'rounded-full bg-white/10 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-white/20 transition-colors sm:text-xs disabled:cursor-not-allowed disabled:opacity-40';
  const iconButtonClass = isAndroidViewport
    ? 'flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors disabled:cursor-not-allowed disabled:opacity-40'
    : 'flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors disabled:cursor-not-allowed disabled:opacity-40';

  const getZoomIcon = () => {
    if (scale === 1.0) return 'fas fa-compress';
    if (scale === 1.15) return 'fas fa-expand';
    return 'fas fa-expand-arrows-alt';
  };

  const recordUserSourcePick = useCallback((source) => {
    if (!source || request?.isTrailer) return;
    const canonical = getCanonicalSourceKey(source);
    const itemKey = getContentItemStreamKey(request);
    if (!canonical || !itemKey) return;
    const sessionKey = `${itemKey}:${canonical}`;
    const alreadyCounted = sessionRecordedRef.current.has(sessionKey);
    sessionRecordedRef.current.add(sessionKey);
    recordStreamSelection(request, source, {
      incrementCount: !alreadyCounted,
      updateSeriesLast: true
    });
  }, [request]);

  const handleSwitchSource = () => {
    const candidates = displayedSources.filter((s) => s.url && !failedUrls.has(s.url));
    if (!candidates.length) return;
    const currentIndex = candidates.findIndex((source) => source.url === activeUrl);
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % candidates.length : 0;
    const chosen = candidates[nextIndex];
    setHasManualSourceSelection(true);
    setActiveUrl(chosen?.url || '');
    setIframeReloadKey(0);
    recordUserSourcePick(chosen);
  };

  const handleSelectSource = useCallback((source) => {
    if (!source?.url || source.failed || failedUrls.has(source.url)) return;
    if (source.url === activeUrl) return;
    userLockedChoiceRef.current = true;
    setBrowseTorrentMode(false);
    stopInAppTorrent();
    setHasManualSourceSelection(true);
    setActiveUrl(source.url);
    setIframeReloadKey((current) => current + 1);
    recordUserSourcePick(source);
  }, [activeUrl, failedUrls, recordUserSourcePick, stopInAppTorrent]);

  const handleUnifiedSelectSource = useCallback((src, grp) => {
    if (!src?.url) return;
    // Virtual "Torrent" source: do NOT alter playing stream; just open Torrent list under Servers!
    if (src.url === 'torrent://pool') {
      setBrowseTorrentMode(true);
      return;
    }
    setBrowseTorrentMode(false);
    userLockedChoiceRef.current = true;
    setHasManualSourceSelection(true);
    cancelFallbackCountdown();
    stopInAppTorrent();
    const curPlay = unifiedOverrideUrl || activeUrl || '';
    const richness = (pe) => (pe?.languages?.length || 0) * 100 + (pe?.qualities?.length || 0) * 10;
    const makeProbeId = (pe) => {
      let urlHash = 0;
      const hashSrc = `${pe?.sourceUrl || ''}|${pe?.manifestUrl || pe?.proxiedUrl || ''}`;
      for (let i = 0; i < hashSrc.length; i++) {
        urlHash = ((urlHash << 5) - urlHash + hashSrc.charCodeAt(i)) | 0;
      }
      return `probe:${pe?.providerId}:${pe?.serverId}:${(urlHash >>> 0).toString(36)}`;
    };
    if (src.url === activeUrl) {
      // Check if this source has another/richer server stream URL different from what is currently playing
      const altCandidates = (probedEntries || []).filter((pe) => {
        const pu = pe?.proxiedUrl || pe?.manifestUrl || '';
        return pe?.sourceUrl === src.url && pu && pu !== curPlay && !isRuntimeRejected(pu) && !failedUnifiedUrlsRef.current.has(pu);
      });
      if (altCandidates.length > 0) {
        const bestAlt = [...altCandidates].sort((a, b) => richness(b) - richness(a))[0];
        const nextUrl = bestAlt.proxiedUrl || bestAlt.manifestUrl;
        const nextSrvId = makeProbeId(bestAlt);
        manualSelectionPendingRef.current = true;
        preserveCurrentTime();
        pendingAttemptRef.current = {
          sourceUrl: src.url,
          serverId: nextSrvId,
          url: nextUrl,
          isTorrent: false,
          label: bestAlt.serverLabel || src.label || 'server'
        };
        setPendingSourceUrl(src.url);
        setPendingServerId(nextSrvId);
        setUnifiedError('');
        setSwitchStatus(`Switching to ${bestAlt.serverLabel || src.label || 'server'}…`);
        setUnifiedOverrideUrl(nextUrl);
        return;
      }
      showSwitchToast('Same stream — change in Servers tab');
      return;
    }
    manualSelectionPendingRef.current = true;
    if (grp) setSelectedGroup(grp);
    setSwitchStatus(`Switching to ${src.label || 'source'}…`);
    setUnifiedError('');
    setPendingSourceUrl(src.url);
    // If this source already has extracted HLS/MP4 streams, pick the richest non-rejected one and jump straight in
    const matching = (probedEntries || []).filter(
      (pe) => pe?.sourceUrl === src.url && (pe.proxiedUrl || pe.manifestUrl) && !isRuntimeRejected(pe.proxiedUrl || pe.manifestUrl)
    );
    const existingMatch = matching.length ? [...matching].sort((a, b) => richness(b) - richness(a))[0] : null;
    if (existingMatch && !isDirectMediaUrl(src.url)) {
      const nextUrl = existingMatch.proxiedUrl || existingMatch.manifestUrl;
      const nextSrvId = makeProbeId(existingMatch);
      setPendingServerId(nextSrvId);
      pendingSourceOverrideRef.current = {
        sourceUrl: src.url,
        url: nextUrl,
        serverId: nextSrvId,
        label: existingMatch.serverLabel || src.label || ''
      };
    } else {
      setPendingServerId(null);
      pendingSourceOverrideRef.current = null;
      // ALWAYS clear unifiedOverrideUrl when switching to a source without a probed entry yet
      // so the previous provider (e.g. HDPlay4u) can NEVER keep playing underneath!
      setUnifiedOverrideUrl('');
    }
    handleSelectSource(src);
  }, [activeUrl, unifiedOverrideUrl, probedEntries, isRuntimeRejected, cancelFallbackCountdown, stopInAppTorrent, preserveCurrentTime, showSwitchToast, handleSelectSource]);

  const resolvedHasNextEpisode = useMemo(() => {
    if (typeof hasNextEpisode === 'boolean') return hasNextEpisode;
    if (!request || request.mediaType !== 'series' || request.isTrailer) return false;
    const curSeason = Number(request.seasonNumber || 1);
    const curEp = Number(request.episodeNumber || 1);
    const nextEpNum = curEp + 1;
    if (Array.isArray(request.seasonEpisodes) && request.seasonEpisodes.length > 0) {
      const nextObj = request.seasonEpisodes.find((ep) => Number(ep?.episode_number ?? ep?.episodeNumber) === nextEpNum);
      if (!nextObj) return false;
      const airTs = Date.parse(nextObj?.air_date || nextObj?.airDate || '');
      return !(Number.isFinite(airTs) && airTs > Date.now() + 36 * 60 * 60 * 1000);
    }
    const matchedSeason = Array.isArray(request.seasons)
      ? request.seasons.find((s) => Number(s?.season_number ?? s?.seasonNumber) === curSeason)
      : null;
    const epCount = Number(request.seasonEpisodeCount || matchedSeason?.episode_count || matchedSeason?.episodeCount || 0);
    return epCount > 0 && nextEpNum <= epCount;
  }, [hasNextEpisode, request]);

  const canShowNextEpisode = Boolean(resolvedHasNextEpisode && typeof onNextEpisode === 'function');

  const handleNextEpisodeClick = useCallback(() => {
    if (!canShowNextEpisode) return;
    latestPlaybackTimeRef.current = 0;
    onNextEpisode();
  }, [canShowNextEpisode, onNextEpisode]);

  const handleOpenSources = useCallback(() => {
    focusSourceAfterExpandRef.current = true;
    setSourcesExpanded(true);
  }, []);

  const handleCloseSources = useCallback(() => {
    focusSourceAfterExpandRef.current = false;
    setSourcesExpanded(false);
    window.requestAnimationFrame(() => sourceToggleRef.current?.focus({ preventScroll: true }));
  }, []);

  useEffect(() => {
    if (!sourcesExpanded || !focusSourceAfterExpandRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      const panel = playerBoxRef.current?.querySelector('[data-player-sources-panel]');
      const target = panel?.querySelector('button[data-active-source="true"]:not(:disabled)') ||
        panel?.querySelector('button[data-player-source="true"]:not(:disabled)') ||
        sourceHideRef.current;
      if (!target) return;
      focusSourceAfterExpandRef.current = false;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeUrl, displayedSources.length, selectedGroup, sourcesExpanded]);

  const reloadActiveSource = useCallback(() => {
    if (!activeUrl) return;
    if (canUseVideoJs && directVideoRef.current) {
      if (hlsInstanceRef.current) {
        try { hlsInstanceRef.current.destroy(); } catch {}
        hlsInstanceRef.current = null;
      }
      directVideoRef.current.removeAttribute('src');
      const u = activeUrl;
      setActiveUrl('');
      setTimeout(() => setActiveUrl(u), 30);
      return;
    }
    setIframeReloadKey((current) => current + 1);
  }, [activeUrl, canUseVideoJs]);

  const settlePlayerPosition = useCallback((currentOffset) => {
    const playerNode = playerBoxRef.current;
    if (!playerNode || typeof window === 'undefined') {
      setDragOffset({ x: 0, y: currentOffset?.y || 0 });
      return;
    }

    const rect = playerNode.getBoundingClientRect();
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    const edgePadding = 12;
    let nextY = currentOffset?.y || 0;

    if (rect.top < edgePadding) {
      nextY += edgePadding - rect.top;
    } else if (rect.bottom > viewportHeight - edgePadding) {
      nextY -= rect.bottom - (viewportHeight - edgePadding);
    }

    setDragOffset({ x: 0, y: nextY });
  }, []);

  const stopPlayerDrag = useCallback(() => {
    const dragState = dragStateRef.current;
    if (!dragState) return;
    dragStateRef.current = null;
    setDraggingPlayer(false);
    settlePlayerPosition(dragState.lastOffset || dragOffset);
  }, [dragOffset, settlePlayerPosition]);

  const handlePlayerPointerDown = useCallback((event) => {
    if (!isAndroidViewport || isExpandedPlayerShell || event.pointerType !== 'touch') return;
    if (!event.target.closest('[data-player-drag-handle]')) return;
    if (event.target.closest('button, a')) return;

    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffsetX: dragOffset.x,
      startOffsetY: dragOffset.y,
      lastOffset: dragOffset,
      activated: false
    };
  }, [dragOffset, isAndroidViewport, isExpandedPlayerShell]);

  useEffect(() => {
    if (!isAndroidViewport) return undefined;

    const handlePointerMove = (event) => {
      const dragState = dragStateRef.current;
      if (!dragState || event.pointerId !== dragState.pointerId) return;

      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;

      if (!dragState.activated) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        dragState.activated = true;
        setDraggingPlayer(true);
      }

      event.preventDefault();
      const nextOffset = {
        x: dragState.startOffsetX + dx,
        y: dragState.startOffsetY + dy
      };
      dragState.lastOffset = nextOffset;
      setDragOffset(nextOffset);
    };

    const handlePointerEnd = (event) => {
      const dragState = dragStateRef.current;
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      if (dragState.activated) {
        stopPlayerDrag();
      } else {
        dragStateRef.current = null;
      }
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerEnd, true);
    window.addEventListener('pointercancel', handlePointerEnd, true);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd, true);
      window.removeEventListener('pointercancel', handlePointerEnd, true);
    };
  }, [isAndroidViewport, stopPlayerDrag]);

  useEffect(() => {
    if (!activeUrl || !scrollContainerRef.current) return;
    const activeBtn = scrollContainerRef.current.querySelector('button[data-active-source="true"]');
    if (activeBtn) {
      activeBtn.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'center'
      });
    }
  }, [activeUrl, displayedSources.length, selectedGroup]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const modal = playerBoxRef.current?.closest('[data-player-modal]');
      if (!modal) return;
      const isKeyboardNav = document.documentElement.classList.contains('tv-nav-active');
      if (!isKeyboardNav) return;
      if (modal.contains(document.activeElement)) return;
      const sourceButton =
        playerBoxRef.current?.querySelector('button[data-player-size="true"]') ||
        playerBoxRef.current?.querySelector('button[data-active-source="true"]:not(:disabled)') ||
        playerBoxRef.current?.querySelector('button[data-player-source="true"]:not(:disabled)') ||
        playerBoxRef.current?.querySelector('button[data-player-action="true"]:not(:disabled), a[data-player-action="true"]');
      if (sourceButton) {
        sourceButton.focus({ preventScroll: true });
        sourceButton.classList.add('tv-focused');
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeUrl, displayedSources.length, playerDisplayMode, selectedGroup]);

  const errorDisplay = sourceError 
    ? (fallbackSources.length ? '' : sourceError?.message || 'Failed to load sources.')
    : '';

  const playableSourcesCount = displayedSources.filter((s) => s.url && !failedUrls.has(s.url)).length;
  const quickSources = useMemo(() => {
    const playable = displayedSources.filter((s) => s.url && !failedUrls.has(s.url));
    return sortSourcesByPreference(request, playable);
  }, [displayedSources, failedUrls, request]);

  const renderSourceDrawerItem = (source) => {
    const isActive = Boolean(activeUrl && source.url && activeUrl === source.url);
    const isFailed = source.failed || failedUrls.has(source.url);
    const isWorking = source.working || verifiedUrls.has(source.url) || isActive;
    return (
      <li key={source.id}>
        <button
          type="button"
          data-player-source="true"
          data-active-source={isActive}
          disabled={!source.url || isFailed}
          onClick={() => {
            if (!source.url || isFailed) return;
            handleSelectSource(source);
            setSourcesExpanded(false);
            setMenuOpen(false);
          }}
          className={`flex w-full items-center justify-between gap-3 rounded-lg px-4 py-3 text-left text-sm transition-colors ${
            isActive
              ? 'bg-red-600 text-white font-semibold'
              : isFailed
              ? 'opacity-45 bg-red-950/40 text-red-300 cursor-not-allowed'
              : 'bg-white/5 text-white/90 hover:bg-white/15'
          }`}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span className={`h-2 w-2 shrink-0 rounded-full ${isActive ? 'bg-white' : isWorking ? 'bg-emerald-400' : 'bg-white/40'}`} />
            <span className="truncate">{source.label}</span>
          </span>
          {isActive && <i className="fas fa-check text-xs shrink-0" />}
        </button>
      </li>
    );
  };

  const inlineHost = inlineOpen && typeof document !== 'undefined'
    ? document.getElementById('detail-hero-player-host')
    : null;

  const modalContent = (
    <div
      ref={(node) => {
        rootRef.current = node;
        playerBoxRef.current = node;
      }}
      className={inlineHost
        ? `absolute inset-0 z-30 h-full w-full overflow-hidden ${exoActive ? 'bg-transparent exo-transparent-host' : 'bg-black'} text-white select-none`
        : `fixed inset-0 z-[1000002] overflow-hidden ${exoActive ? 'bg-transparent exo-transparent-host' : 'bg-black'} text-white select-none`}
      data-player-modal="true"
      data-player-mode={playerDisplayMode}
      onMouseMove={wakeMenuBtn}
      onPointerMove={wakeMenuBtn}
      onTouchStart={wakeMenuBtn}
    >
      {/* Source's own player / Direct HLS video */}
      <div
        ref={mediaAreaRef}
        className={`absolute inset-0 overflow-hidden ${exoActive ? 'bg-transparent' : 'bg-black'}`}
        onPointerDown={() => {
          focusZoneRef.current = 'playback';
          playerFocusTargetRef.current = 'iframe';
          sizeFocusedRef.current = false;
          setIsSizeFocusedVisual(false);
        }}
      >
        {(!activeUrl && (isFetching || (!kartoonResolveDone && (isPureKartoons || !kartoonGraceOver)))) ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-6">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-white" />
            <div className="animate-pulse text-sm font-medium tracking-widest text-white/40 uppercase">
              Loading Player
            </div>
          </div>
        ) : !activeUrl ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-white/75">
            <i className="fas fa-film text-2xl text-white/35" />
            <p className="font-medium">{errorDisplay || 'Not released yet — no stream available.'}</p>
            <p className="text-xs text-white/45">Try another source or check back later.</p>
          </div>
        ) : canUseVideoJs && isYouTubeActive ? (
          (() => {
            const ytVideoId = extractYouTubeVideoId(activeUrl);
            const nextAlt = displayedSources.find((s) => s?.url && s.url !== activeUrl && !failedUrls.has(s.url) && !/youtube|youtu\.be/i.test(s.url));
            const switchAwayFromYt = () => {
              if (!nextAlt) return;
              setFailedUrls((prev) => new Set(prev).add(activeUrl));
              setYtErrorCode('');
              showSwitchToast(`Switching to ${nextAlt.label || 'next source'}…`, 2800);
              handleSelectSource(nextAlt);
            };
            const ytSourcesList = displayedSources
              .filter((s) => s?.url && !failedUrls.has(s.url))
              .slice(0, 20)
              .map((s) => ({
                url: s.url,
                label: s.label || s.name || s.id || 'Source',
                current: s.url === activeUrl
              }));
            const ytServersList = mergedUnifiedServers
              .filter((sv) => sv?.id && sv?.label && Boolean(sv.proxiedUrl || sv.manifestUrl))
              .slice(0, 24)
              .map((sv) => ({
                id: sv.id,
                label: sv.meta ? `${sv.label} · ${sv.meta}` : sv.label,
                active: sv.id === activeServerId
              }));
            const handleYtPickSourceUrl = (pickedUrl) => {
              const found = displayedSources.find((s) => s?.url === pickedUrl);
              if (!found) return;
              setYtErrorCode('');
              showSwitchToast(`Switching to ${found.label || 'source'}…`, 2800);
              handleSelectSource(found);
            };
            return (
              <YouTubePlayerChrome
                title={request?.seriesTitle || request?.title || 'YouTube'}
                videoId={ytVideoId}
                playing={isDirectVideoPlaying}
                currentTime={ytTime}
                duration={ytDuration}
                muted={ytMuted}
                qualities={ytQualities}
                currentQuality={ytCurrentQuality}
                errorCode={ytErrorCode}
                hasAlternatives={Boolean(nextAlt)}
                sources={ytSourcesList}
                servers={ytServersList}
                onBack={() => onCloseRef.current?.()}
                onTogglePlay={() => {
                  const p = directVideoRef.current;
                  if (!p) return;
                  if (p.paused) p.play?.();
                  else p.pause?.();
                }}
                onSeek={(t) => {
                  const p = directVideoRef.current;
                  if (!p) return;
                  p.currentTime = t;
                  setYtTime(t);
                }}
                onToggleMute={() => {
                  const p = directVideoRef.current;
                  if (!p) return;
                  const next = !ytMuted;
                  p.muted = next;
                  setYtMuted(next);
                }}
                onToggleCaptions={(on) => directVideoRef.current?.setCaptions?.(on)}
                onSelectQuality={(q) => directVideoRef.current?.setQuality?.(q)}
                onSelectSourceUrl={handleYtPickSourceUrl}
                onSelectServer={handleSelectMatrixServer}
                onNextSource={nextAlt ? switchAwayFromYt : undefined}
                onNextEpisode={canShowNextEpisode ? handleNextEpisodeClick : undefined}
                onToggleFullscreen={inlineOpen ? enterPlayerFullscreen : (inlineCapableRef.current ? exitPlayerFullscreen : toggleUnifiedFs)}
                fullscreenActive={inlineCapableRef.current ? !inlineOpen : isUnifiedFs}
              >
                <UnifiedYouTubePlayer
                  ref={directVideoRef}
                  url={activeUrl}
                  title={request?.seriesTitle || request?.title || 'YouTube'}
                  autoPlay
                  hasAlternatives={Boolean(nextAlt)}
                  hasNextEpisode={Boolean(canShowNextEpisode)}
                  sources={ytSourcesList}
                  servers={ytServersList}
                  style={{ width: '100%', height: '100%' }}
                  onSelectSourceUrl={handleYtPickSourceUrl}
                  onSelectServer={handleSelectMatrixServer}
                  onNextEpisode={canShowNextEpisode ? handleNextEpisodeClick : undefined}
                  onQualitiesChange={(list, cur) => {
                    setYtQualities(list || []);
                    setYtCurrentQuality(cur || 'auto');
                  }}
                  onPlaying={() => {
                    workingUrlsRef.current.add(activeUrl);
                    lastWorkingServerRef.current = { id: activeServerId || 'youtube', label: activeSource?.label || 'YouTube', url: activeUrl };
                    setIsStreamLoading(false);
                    setSwitchStatus('');
                    setStartupStatusMsg('');
                    setUnifiedError('');
                    setYtErrorCode('');
                    setIsDirectVideoPlaying(true);
                  }}
                  onTimeUpdate={(ct, dur) => {
                    if (Number.isFinite(ct)) setYtTime(ct);
                    if (Number.isFinite(dur) && dur > 0) setYtDuration(dur);
                    if (ct > 0.2) {
                      workingUrlsRef.current.add(activeUrl);
                      setIsStreamLoading(false);
                      setSwitchStatus('');
                      setStartupStatusMsg('');
                      setIsDirectVideoPlaying(true);
                    }
                  }}
                  onPause={() => setIsDirectVideoPlaying(false)}
                  onWaiting={() => setIsStreamLoading(true)}
                  onEnded={() => advanceToNextEpisodeOrRemove(request)}
                  onError={(code) => {
                    const codeStr = String(code || 'error');
                    setIsStreamLoading(false);
                    setSwitchStatus('');
                    setIsDirectVideoPlaying(false);
                    setYtErrorCode(codeStr);
                    reportPlayerIssue('youtube_error', {
                      provider: 'youtube',
                      reason: `yt-${codeStr}`,
                      mediaTitle: request?.seriesTitle || request?.title || '',
                      tmdbId: String(request?.tmdbId || ''),
                      url: activeUrl
                    });
                  }}
                  onSwitchSource={switchAwayFromYt}
                  onClose={() => onCloseRef.current?.()}
                  onDiag={(kind, message) => {
                    reportPlayerIssue('youtube_diag', {
                      provider: 'youtube',
                      reason: `${kind}: ${message}`.slice(0, 320),
                      mediaTitle: request?.seriesTitle || request?.title || '',
                      tmdbId: String(request?.tmdbId || ''),
                      url: activeUrl
                    });
                  }}
                />
              </YouTubePlayerChrome>
            );
          })()
        ) : canUseVideoJs ? (
          <div ref={directWrapRef} className={`relative flex h-full w-full items-center justify-center ${exoActive ? 'exo-transparent-host' : 'bg-black'}`}>
            <div
              className="relative w-full overflow-hidden"
              style={isCastActive ? { height: '100%' } : (isAndroidViewport ? { aspectRatio: '16 / 9', maxHeight: '100%' } : { height: '100%' })}
            >
              <video
                ref={directVideoRef}
                controls={false}
                tabIndex={0}
                autoPlay={!isCastActive && !exoActive}
                playsInline
                style={(isCastActive || exoActive) ? { opacity: 0, pointerEvents: 'none' } : undefined}
                onFocus={() => {
                  focusZoneRef.current = 'playback';
                  playerFocusTargetRef.current = 'iframe';
                  sizeFocusedRef.current = false;
                  setIsSizeFocusedVisual(false);
                }}
                onPlay={() => {
                  focusZoneRef.current = 'playback';
                }}
                onError={(e) => {
                  if (hlsSessionActiveRef.current) return;
                  const code = e?.currentTarget?.error?.code;
                  const cur = unifiedOverrideRef.current || activeUrl || '';
                  if (cur.includes('/torrent?')) {
                    const detail = code === 4
                      ? 'Unsupported format/codec on Android — pick an MP4/x264 torrent or open in VLC'
                      : code === 3
                        ? 'Decode error on Android — try another torrent or open in VLC'
                        : `Local torrent stream error (code ${code || 0})`;
                    handleDirectStuckRef.current?.(`mp4-err-${code || 0}: ${detail}`);
                    return;
                  }
                  handleDirectStuckRef.current?.(code ? `mp4-err-${code}` : 'mp4-error');
                }}
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  const expectedMin = Number(request?.runtime || 0);
                  const curPlay = unifiedOverrideRef.current || activeUrl;
                  if (request?.mediaType === 'movie' && expectedMin > 0 && !isCastActive && !isYouTubeActive && Number.isFinite(v.duration) && v.duration > 60) {
                    const actualMin = Math.round(v.duration / 60);
                    if (Math.abs(actualMin - expectedMin) > 15) {
                      if (!isRuntimeRejected(curPlay)) {
                        const mk = mediaIdentityKey(curPlay);
                        if (curPlay) runtimeRejectedKeysRef.current.add(curPlay);
                        if (mk) runtimeRejectedKeysRef.current.add(mk);
                        try { v.pause(); } catch (_) {}
                        console.warn(`[Soulstash Player] Discarding wrong movie runtime: got ${actualMin}m, expected ${expectedMin}m`);
                        hasPlayedOnceRef.current = false;
                        manualSelectionPendingRef.current = false;
                        showSwitchToast(`Wrong movie (${actualMin}m vs ${expectedMin}m) — switching…`, 3500);
                        handleDirectStuckRef.current?.(`wrong-runtime-${actualMin}m`);
                      }
                      return;
                    }
                  }
                  const resumeAt = resumeAfterRetryRef.current >= 1 ? resumeAfterRetryRef.current : initialResumeTime;
                  if (resumeAt >= 1) {
                    try { v.currentTime = resumeAt; } catch (_) {}
                  }
                }}
                onDurationChange={(e) => {
                  const v = e.currentTarget;
                  const expectedMin = Number(request?.runtime || 0);
                  const curPlay = unifiedOverrideRef.current || activeUrl;
                  if (request?.mediaType === 'movie' && expectedMin > 0 && !isCastActive && !isYouTubeActive && Number.isFinite(v.duration) && v.duration > 60) {
                    const actualMin = Math.round(v.duration / 60);
                    if (Math.abs(actualMin - expectedMin) > 15 && !isRuntimeRejected(curPlay)) {
                      const mk = mediaIdentityKey(curPlay);
                      if (curPlay) runtimeRejectedKeysRef.current.add(curPlay);
                      if (mk) runtimeRejectedKeysRef.current.add(mk);
                      try { v.pause(); } catch (_) {}
                      console.warn(`[Soulstash Player] Discarding wrong movie runtime (durationchange): got ${actualMin}m, expected ${expectedMin}m`);
                      hasPlayedOnceRef.current = false;
                      manualSelectionPendingRef.current = false;
                      showSwitchToast(`Wrong movie (${actualMin}m vs ${expectedMin}m) — switching…`, 3500);
                      handleDirectStuckRef.current?.(`wrong-runtime-${actualMin}m`);
                    }
                  }
                }}
                onTimeUpdate={(e) => {
                  const v = e.currentTarget;
                  const curPlay = unifiedOverrideRef.current || activeUrl;
                  if (isRuntimeRejected(curPlay)) return;
                  if (!v.paused && v.currentTime > 0.15) {
                    hasPlayedOnceRef.current = true;
                    manualSelectionPendingRef.current = false;
                    cancelFallbackCountdown();
                    if (curPlay) {
                      workingUrlsRef.current.add(curPlay);
                      failedUnifiedUrlsRef.current.delete(curPlay);
                    }
                    if (activeServerId) {
                      setBrokenServerIds((prev) => {
                        if (!prev.has(activeServerId)) return prev;
                        const next = new Set(prev);
                        next.delete(activeServerId);
                        return next;
                      });
                    }
                    setIsStreamLoading(false);
                    setSwitchStatus('');
                    setStartupStatusMsg('');
                    setUnifiedError('');
                    setIsDirectVideoPlaying(true);
                    // Commit single blue highlight ONLY when the EXACT pending URL is genuinely playing!
                    const pa = pendingAttemptRef.current;
                    if (pa && pa.url && pa.url === curPlay) {
                      setPlayingSourceUrl(pa.sourceUrl || (pa.isTorrent ? 'torrent://pool' : activeUrl));
                      setPlayingServerId(pa.serverId || null);
                      if (pa.serverId) setActiveServerId(pa.serverId);
                      setPendingSourceUrl('');
                      setPendingServerId(null);
                      pendingAttemptRef.current = null;
                    } else if (!pa && (!playingSourceUrl || !playingServerId)) {
                      const isTor = Boolean(activeTorrentUrlRef.current && curPlay === activeTorrentUrlRef.current);
                      setPlayingSourceUrl(isTor ? 'torrent://pool' : activeUrl);
                      if (isTor && activeTorrentIdRef.current) setPlayingServerId(activeTorrentIdRef.current);
                      else if (activeServerId) setPlayingServerId(activeServerId);
                    }
                  }
                  if (v.currentTime > 5) {
                    latestPlaybackTimeRef.current = v.currentTime;
                    saveWatchProgress(request, v.currentTime, v.duration);
                  }
                }}
                onEnded={() => advanceToNextEpisodeOrRemove(request)}
                onWaiting={() => {
                  setIsStreamLoading(true);
                  if (!hasPlayedOnceRef.current) setIsDirectVideoPlaying(false);
                }}
                onPlaying={(e) => {
                  const curPlay = unifiedOverrideRef.current || activeUrl;
                  if (isRuntimeRejected(curPlay)) return;
                  hasPlayedOnceRef.current = true;
                  manualSelectionPendingRef.current = false;
                  cancelFallbackCountdown();
                  setIsStreamLoading(false);
                  setSwitchStatus('');
                  setStartupStatusMsg('');
                  setUnifiedError('');
                  setIsDirectVideoPlaying(true);
                  // Commit single blue highlight strictly to the stream that actually started playing!
                  {
                    const pa = pendingAttemptRef.current;
                    const isTor = Boolean(activeTorrentUrlRef.current && curPlay === activeTorrentUrlRef.current);
                    if (pa && pa.url && pa.url === curPlay) {
                      const nextSrc = pa.isTorrent ? 'torrent://pool' : (pa.sourceUrl || activeUrl);
                      const nextSrv = pa.serverId || (isTor ? activeTorrentIdRef.current : activeServerId);
                      setPlayingSourceUrl(nextSrc);
                      setPlayingServerId(nextSrv || null);
                      if (nextSrv) setActiveServerId(nextSrv);
                      setPendingSourceUrl('');
                      setPendingServerId(null);
                      pendingAttemptRef.current = null;
                    } else if (!pa && isTor) {
                      setPlayingSourceUrl('torrent://pool');
                      if (activeTorrentIdRef.current) setPlayingServerId(activeTorrentIdRef.current);
                    } else if (!pa) {
                      const matched = mergedUnifiedServers.find((s) => (s.proxiedUrl || s.manifestUrl) === curPlay);
                      setPlayingSourceUrl(matched?.sourceUrl || activeUrl);
                      if (matched?.id) {
                        setPlayingServerId(matched.id);
                        setActiveServerId(matched.id);
                      } else if (activeServerId) {
                        setPlayingServerId(activeServerId);
                      }
                    }
                  }
                  if (curPlay) {
                    const curSrv = mergedUnifiedServers.find((s) => s.id === activeServerId) || providerAdapter.activeServer;
                    workingUrlsRef.current.add(curPlay);
                    lastWorkingServerRef.current = {
                      id: activeServerId || curSrv?.id || '',
                      label: curSrv?.label || activeSource?.label || 'previous server',
                      url: curPlay
                    };
                  }
                  if (unifiedOverrideRef.current) {
                    const curSrv = mergedUnifiedServers.find((s) => s.id === activeServerId) || providerAdapter.activeServer;
                    recordServerOutcome(
                      curSrv?.providerId || providerAdapter.providerId,
                      curSrv?.label || curSrv?.id || 'main',
                      true
                    );
                  }
                  const log = playLogRef.current;
                  if (log && !log.logged) {
                    log.logged = true;
                    const v = e.currentTarget;
                    const hls = hlsInstanceRef.current;
                    console.info(`[Soulstash Player] ▶ Playing after ${Math.round(performance.now() - log.t)}ms`, {
                      url: log.url,
                      muted: v.muted,
                      position: Math.round(v.currentTime),
                      resolution: `${v.videoWidth}x${v.videoHeight}`,
                      hlsLevel: hls?.currentLevel,
                      bandwidthKbps: hls?.bandwidthEstimate ? Math.round(hls.bandwidthEstimate / 1000) : undefined
                    });
                  }
                }}
                onPause={() => setIsDirectVideoPlaying(false)}
                onLoadedData={() => { setIsStreamLoading(false); setSwitchStatus(''); }}
                onCanPlay={() => { setIsStreamLoading(false); setSwitchStatus(''); }}
                referrerPolicy="no-referrer"
                className="w-full h-full bg-black object-contain"
                style={stageStyle('video')}
              >
                {mergedSubtitles.map((sub, i) => (
                  <track
                    key={`${sub.url}-${i}`}
                    kind="subtitles"
                    src={sub.proxiedUrl}
                    label={sub.label}
                  />
                ))}
              </video>
              {unifiedError && (
                <div className="pointer-events-auto absolute inset-x-0 top-12 z-40 flex flex-col items-center justify-center px-4">
                  <div className="flex max-w-md flex-col items-center gap-1.5 rounded-xl border border-amber-400/30 bg-black/90 px-3.5 py-2.5 text-center shadow-lg backdrop-blur-md">
                    <p className="text-[11px] sm:text-xs text-amber-200 leading-snug">{unifiedError}</p>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => setUnifiedError('')}
                        className="rounded-full bg-white/15 px-3 py-1 text-[11px] font-semibold text-white hover:bg-white/25"
                      >
                        Dismiss
                      </button>
                      {!prodMode && unifiedOverrideUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            preserveCurrentTime();
                            const retry = unifiedOverrideUrl;
                            setUnifiedError('');
                            setUnifiedOverrideUrl('');
                            window.setTimeout(() => setUnifiedOverrideUrl(retry), 60);
                          }}
                          className="rounded-full bg-blue-600/90 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-500"
                        >
                          Retry
                        </button>
                      )}
                      {(isBetaApk || exoActive || String(unifiedOverrideUrl || '').includes('/torrent?')) && (
                        <button
                          type="button"
                          onClick={handleOpenExternalPlayer}
                          className="rounded-full bg-purple-600/90 px-3 py-1 text-[11px] font-semibold text-white hover:bg-purple-500"
                        >
                          Open in VLC
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
              <DirectVideoControls
                videoRef={exoActive ? exoPlaybackRef : directVideoRef}
                hlsRef={hlsInstanceRef}
                mediaKey={effectiveUrl}
                mediaRequest={request}
                isNativeExo={exoActive}
                nativeAudioTracks={exoTracks.audioTracks}
                nativeSubtitleTracks={exoTracks.subtitleTracks}
                onSelectNativeAudio={(groupIdx, trackIdx) => {
                  exoAdapterRef.current?.selectAudioTrack?.(groupIdx, trackIdx).then((res) => {
                    if (res?.supported === false) {
                      showSwitchToast('Selected audio codec is not supported on this device — Open in VLC for audio', 5000);
                    }
                  }).catch(() => {});
                }}
                onSelectNativeSubtitle={(groupIdx, trackIdx) => {
                  exoAdapterRef.current?.selectSubtitleTrack?.(groupIdx, trackIdx).catch(() => {});
                }}
                isTv={isTv}
                title={request?.seriesTitle || request?.title || ''}
                onToggleFullscreen={inlineOpen ? enterPlayerFullscreen : (inlineCapableRef.current ? exitPlayerFullscreen : toggleUnifiedFs)}
                fullscreenActive={inlineCapableRef.current ? !inlineOpen : isUnifiedFs}
                onNextEpisode={canShowNextEpisode ? handleNextEpisodeClick : undefined}
                gestureBind={Capacitor.isNativePlatform() && gestureOn ? gestures.bind : null}
                controlChrome={Capacitor.isNativePlatform() && gestureOn}
                chromeOpen={nativeChrome}
                onHideChrome={() => setNativeChrome(false)}
                onShownChange={setDirectControlsShown}
                lockObjectFit={gestures.fitMode !== 'normal'}
                servers={mergedUnifiedServers}
                thumbsVttUrl={probedThumbs?.[0]?.proxiedUrl || ''}
                activeServerId={playingServerId || (hasPlayedOnceRef.current ? activeServerId : null)}
                pendingServerId={pendingServerId}
                activeProviderId={activeUnifiedProviderId}
                onSelectServer={handleSelectMatrixServer}
                sourceGroups={unifiedSourceGroups}
                torrentItems={torrentStreams}
                onSelectTorrent={startInAppTorrent}
                browseTorrentMode={browseTorrentMode}
                onBrowseTorrent={() => setBrowseTorrentMode(true)}
                sourceStates={sourceStates}
                onRetrySource={(src) => retrySource(src)}
                activeSourceUrl={playingSourceUrl || (hasPlayedOnceRef.current ? activeUrl : '')}
                pendingSourceUrl={pendingSourceUrl}
                onSelectSource={handleUnifiedSelectSource}
                extraLanguages={extraUnifiedLanguages}
                extraQualities={extraUnifiedQualities}
                externalSubtitles={mergedSubtitles}
                mediaRequest={request}
                youtubeQualities={ytQualities}
                youtubeCurrentQuality={ytCurrentQuality}
                onSelectYouTubeQuality={(q) => directVideoRef.current?.setQuality?.(q)}
                isYouTube={isYouTubeActive}
                youtubeVideoId={extractYouTubeVideoId(activeUrl) || ''}
                onCastStopped={(sec) => {
                  if (Number.isFinite(sec) && sec >= 1) resumeAfterRetryRef.current = sec;
                }}
                onOpenExternal={isBetaApk ? handleOpenExternalPlayer : null}
                statusText={switchStatus}
                statusToast={switchToast}
              />
            </div>
          </div>
        ) : !canEmbedSource ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center">
            <p className="max-w-lg text-sm leading-6 text-white/70 sm:text-base">
              {Capacitor.isNativePlatform() ? 'This source cannot play inside the app.' : 'This source opens best in a new tab.'}
            </p>
            {Capacitor.isNativePlatform() ? (
              <p className="text-xs text-white/60">Open Menu → Sources to pick another stream.</p>
            ) : (
              <a
                className="inline-flex items-center justify-center rounded-full bg-white px-5 py-3 text-sm font-semibold text-black transition-colors hover:bg-[#e8e8e8]"
                href={activeUrl}
                target="_blank"
                rel="noreferrer"
              >
                Open Provider
              </a>
            )}
          </div>
        ) : null}
        {activeUrl && activeSource?.embeddable !== false && !isDirectMediaUrl(activeUrl) && resolvedEmbedUrl && (!canUseVideoJs || keepProbeIframeAlive) && (
          <div
            className={
              canUseVideoJs && keepProbeIframeAlive
                ? 'fixed -left-[9999px] top-0 h-px w-px overflow-hidden opacity-0 pointer-events-none'
                : `relative h-full w-full overflow-hidden ${activeSource?.id?.includes('cinesu') ? 'cine-crop-wrapper' : ''}`
            }
          >
            <div className="h-full w-full" style={canUseVideoJs ? undefined : stageStyle('iframe')}>
            <iframe
              ref={iframeRef}
              key={`${resolvedEmbedUrl}:${iframeReloadKey}`}
              data-player-frame="true"
              tabIndex={0}
              src={resolvedEmbedUrl}
              scrolling={activeSource?.id?.includes('cinesu') ? 'no' : 'auto'}
              onFocus={() => {
                focusZoneRef.current = 'playback';
                playerFocusTargetRef.current = 'iframe';
                sizeFocusedRef.current = false;
                setIsSizeFocusedVisual(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  if (Capacitor.isNativePlatform() && iframeRef.current) {
                    nativeTapCenter(iframeRef.current);
                  }
                }
              }}
              onLoad={() => {
                focusZoneRef.current = 'playback';
                console.log('[Soulstash Player Debug] Iframe loaded for URL:', activeUrl);
                pushDevUiEvent('iframe_load', { url: activeUrl });
                setIsStreamLoading(false);
                setVerifiedUrls((prev) => new Set(prev).add(activeUrl));

                if (iframeRef.current?.contentWindow) {
                  const win = iframeRef.current.contentWindow;
                  try {
                    win.postMessage({ type: 'vidrift:get-state' }, '*');
                    win.postMessage({ type: 'getstatus' }, '*');
                    win.postMessage({ type: 'PLAYER_EVENT', data: { event: 'playerstatus' } }, '*');
                    win.postMessage({ action: 'getState' }, '*');
                    win.postMessage({ type: 'ping' }, '*');
                  } catch (_) {}
                }

                if (initialResumeTime > 5 && iframeRef.current?.contentWindow) {
                  const win = iframeRef.current.contentWindow;
                  const t = Math.floor(initialResumeTime);
                  try {
                    win.postMessage({ type: 'vidrift:resume', currentTime: t }, '*');
                    win.postMessage({ type: 'seek', time: t }, '*');
                    win.postMessage({ command: 'seek', time: t }, '*');
                    win.postMessage({ action: 'seek', time: t }, '*');
                    win.postMessage({ type: 'PLAYER_EVENT', data: { event: 'seek', time: t } }, '*');
                  } catch (_) {}
                }

                if (isTv) {
                  focusPlaybackContext('iframe-onload', iframeRef.current);
                  if (Capacitor.isNativePlatform() && iframeRef.current) {
                    nativeTapCenter(iframeRef.current);
                  }
                }
              }}
              onError={(e) => {
                console.log('[Soulstash Player Debug] Iframe error for URL:', activeUrl, e);
                pushDevUiEvent('iframe_error', { url: activeUrl });
                setIsStreamLoading(false);
                handleIframeError(activeUrl);
              }}
              className={`h-full w-full border-0 bg-black ${activeSource?.id?.includes('cinesu') ? 'cine-crop-iframe' : ''}`}
              style={{
                backgroundColor: 'black',
                opacity: (prodMode && !unifiedOverrideUrl && !isDirectMediaUrl(activeUrl) && !/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(activeUrl)) ? 0 : 1,
                pointerEvents: (prodMode && !unifiedOverrideUrl && !isDirectMediaUrl(activeUrl) && !/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(activeUrl)) ? 'none' : 'auto'
              }}
              // Omit fullscreen on Android APK so the source's own fullscreen button cannot hijack Top Layer and hide our Menu;
              // omit autoplay whenever the iframe is hidden behind the black startup cover so third-party embeds never leak audio.
              allow={shouldSilenceIframe
                ? 'encrypted-media *; picture-in-picture *; display-capture *'
                : (Capacitor.isNativePlatform()
                    ? 'autoplay *; encrypted-media *; picture-in-picture *; display-capture *'
                    : 'autoplay *; fullscreen *; encrypted-media *; picture-in-picture *; display-capture *')}
              allowFullScreen={!Capacitor.isNativePlatform()}
              referrerPolicy={activeUrl.includes('youtube.com') || activeUrl.includes('youtube-nocookie.com') || activeUrl.includes('kartoons') ? 'strict-origin-when-cross-origin' : 'no-referrer'}
              title="Soulstash Player"
            />
            {!canUseVideoJs && prodMode && !unifiedOverrideUrl && !isDirectMediaUrl(activeUrl) && !/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(activeUrl) && (
              <div className="absolute inset-0 z-10 bg-black pointer-events-none" />
            )}
            {!canUseVideoJs && prodMode && !unifiedOverrideUrl && !isDirectMediaUrl(activeUrl) && !/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(activeUrl) && (
              <div className="absolute inset-0 z-20">
                <DirectVideoControls
                  videoRef={directVideoRef}
                  hlsRef={hlsInstanceRef}
                  mediaKey={effectiveUrl}
                  mediaRequest={request}
                  isTv={isTv}
                  title={request?.seriesTitle || request?.title || ''}
                  onToggleFullscreen={inlineOpen ? enterPlayerFullscreen : (inlineCapableRef.current ? exitPlayerFullscreen : toggleUnifiedFs)}
                  fullscreenActive={inlineCapableRef.current ? !inlineOpen : isUnifiedFs}
                  onNextEpisode={canShowNextEpisode ? handleNextEpisodeClick : undefined}
                  gestureBind={null}
                  controlChrome={false}
                  chromeOpen={false}
                  onShownChange={setDirectControlsShown}
                  lockObjectFit={gestures.fitMode !== 'normal'}
                  servers={mergedUnifiedServers}
                  thumbsVttUrl={probedThumbs?.[0]?.proxiedUrl || ''}
                  activeServerId={playingServerId || (hasPlayedOnceRef.current ? activeServerId : null)}
                  pendingServerId={pendingServerId}
                  activeProviderId={activeUnifiedProviderId}
                  onSelectServer={handleSelectMatrixServer}
                  sourceGroups={unifiedSourceGroups}
                  torrentItems={torrentStreams}
                  onSelectTorrent={startInAppTorrent}
                  browseTorrentMode={browseTorrentMode}
                  onBrowseTorrent={() => setBrowseTorrentMode(true)}
                  sourceStates={sourceStates}
                  onRetrySource={(src) => retrySource(src)}
                  activeSourceUrl={playingSourceUrl || (hasPlayedOnceRef.current ? activeUrl : '')}
                  pendingSourceUrl={pendingSourceUrl}
                  onSelectSource={handleUnifiedSelectSource}
                  extraLanguages={extraUnifiedLanguages}
                  extraQualities={extraUnifiedQualities}
                  externalSubtitles={mergedSubtitles}
                  mediaRequest={request}
                  youtubeQualities={ytQualities}
                  youtubeCurrentQuality={ytCurrentQuality}
                  onSelectYouTubeQuality={(q) => directVideoRef.current?.setQuality?.(q)}
                  onOpenExternal={isBetaApk ? handleOpenExternalPlayer : null}
                  statusText={switchStatus || startupStatusMsg || 'Finding best stream…'}
                  statusToast={switchToast}
                />
                {prodWaitTimedOut && (
                  <div className="pointer-events-none absolute inset-x-0 bottom-24 z-30 flex flex-wrap items-center justify-center gap-2 px-6">
                    <button
                      type="button"
                      onClick={() => {
                        const curIdx = displayedSources.findIndex((s) => s.url === activeUrl);
                        const next = displayedSources.slice(curIdx + 1).find((s) => s.url && !failedUrls.has(s.url) && !/youtube|youtu\.be/i.test(s.url))
                          || displayedSources.find((s) => s.url && s.url !== activeUrl && !failedUrls.has(s.url) && !/youtube|youtu\.be/i.test(s.url));
                        if (next) {
                          setProdWaitTimedOut(false);
                          setSwitchStatus(`Switching to ${next.label || 'next source'}...`);
                          handleSelectSource(next);
                        } else {
                          setMenuOpen(true);
                        }
                      }}
                      className="pointer-events-auto rounded-full bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-white/90"
                    >
                      Try Next Source
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProdWaitTimedOut(false);
                        retrySource(activeSource || activeUrl);
                      }}
                      className="pointer-events-auto rounded-full border border-white/25 bg-white/10 px-4 py-2 text-xs font-semibold text-white hover:bg-white/20"
                    >
                      Retry
                    </button>
                  </div>
                )}
              </div>
            )}
            </div>
            {!canUseVideoJs && gestureOn && Capacitor.isNativePlatform() && (
              <div
                data-gesture-surface="true"
                className="absolute inset-0 z-10"
                style={{ touchAction: 'none', pointerEvents: 'auto' }}
                {...gestures.bind}
              />
            )}
          </div>
        )}
      </div>

      {!isYouTubeActive && !Capacitor.isNativePlatform() && !isTv && !menuOpen && !menuBtnVisible && (
        <div
          aria-hidden="true"
          className="absolute left-0 top-0 z-20 h-20 w-40 bg-transparent"
          onMouseEnter={wakeMenuBtn}
          onMouseMove={wakeMenuBtn}
          onTouchStart={wakeMenuBtn}
        />
      )}

      {!isYouTubeActive && isTv && !menuOpen && !menuBtnVisible && (
        <div
          aria-hidden="true"
          className="absolute inset-0 z-20 bg-transparent"
          onMouseMove={wakeMenuBtn}
          onPointerMove={wakeMenuBtn}
          onPointerDown={wakeMenuBtn}
          onTouchStart={wakeMenuBtn}
          onClick={wakeMenuBtn}
        />
      )}

      {/* Watching: Beta testing pills — positioned next to Menu on LEFT in Unified mode so they NEVER overlap right-side dropdowns */}
      {!isYouTubeActive && !prodMode && (devCaptureActive || isBetaApk) && !menuOpen && (
        <div
          className={`absolute z-20 flex items-center gap-1.5 transition-opacity duration-300 ${
            unifiedOverrideUrl ? (menuBtnVisible ? 'opacity-100' : 'opacity-0 pointer-events-none') : 'opacity-100'
          }`}
          style={unifiedOverrideUrl
            ? { top: inlineOpen ? '8px' : (isAndroid ? '48px' : '56px'), left: inlineOpen ? '48px' : '114px' }
            : { top: inlineOpen ? '8px' : (isAndroid ? '48px' : '56px'), right: '12px' }}
        >
          {/* Mode Toggle FIRST: Native (embed) <-> Unified (Kartoons-style controls) */}
          {!isDirectMediaUrl(activeUrl) && (
            <button
              type="button"
              data-player-action="true"
              onClick={handleToggleUnifiedMode}
              aria-label="Toggle Native or Unified player mode"
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[11px] font-semibold shadow-lg backdrop-blur-sm transition ${
                unifiedOverrideUrl
                  ? 'border-emerald-400/70 bg-emerald-950/90 text-emerald-200'
                  : providerAdapter.canTakeover
                    ? 'border-white/25 bg-black/80 text-white hover:bg-emerald-500/20'
                    : 'border-white/15 bg-black/65 text-white/55'
              }`}
            >
              <i className={`fas ${unifiedOverrideUrl ? 'fa-sliders-h' : 'fa-tv'} text-[10px]`} />
              <span>{unifiedOverrideUrl ? 'Unified' : 'Native'}</span>
            </button>
          )}
          {/* Matrix SECOND */}
          <button
            type="button"
            data-player-action="true"
            onClick={() => setMatrixOpen(true)}
            aria-label="Open stream matrix"
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[11px] font-semibold shadow-lg backdrop-blur-sm transition ${
              providerAdapter.canTakeover
                ? 'border-blue-400/60 bg-black/80 text-blue-200 hover:bg-blue-500/20'
                : 'border-white/20 bg-black/75 text-white/85 hover:bg-white/10'
            }`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${providerAdapter.canTakeover ? 'bg-emerald-400' : 'bg-white/35'}`} />
            <span>Matrix</span>
          </button>
          {/* Send Coredump THIRD (saves local JSONL + uploads to MongoDB if admin) */}
          <button
            type="button"
            data-player-action="true"
            onClick={() => flushDeveloperLog('manual')}
            aria-label="Send player coredump"
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[11px] font-semibold shadow-lg backdrop-blur-sm ${
              devDumpStatus?.tone === 'err'
                ? 'border-red-400/70 bg-red-950/90 text-red-200'
                : devDumpStatus?.tone === 'ok'
                  ? 'border-emerald-400/70 bg-emerald-950/90 text-emerald-200'
                  : 'border-amber-400/50 bg-black/80 text-amber-200 hover:bg-amber-500/20'
            }`}
          >
            <i className={`fas ${devDumpStatus?.tone === 'ok' ? 'fa-check' : devDumpStatus?.tone === 'err' ? 'fa-exclamation-triangle' : 'fa-bug'} text-[10px]`} />
            <span className="max-w-36 truncate">{devDumpStatus?.text || 'Dump'}</span>
          </button>
        </div>
      )}
      <UnifiedMatrixPanel
        open={matrixOpen}
        onClose={() => setMatrixOpen(false)}
        adapter={providerAdapter}
        activeServerId={activeServerId}
        onSelectServer={handleSelectMatrixServer}
        unifiedOverrideUrl={unifiedOverrideUrl}
        onEnterUnified={(url, lang) => {
          if (lang) setPreferredAudioLang(String(lang).toLowerCase());
          setUnifiedError('');
          setUnifiedOverrideUrl(url);
        }}
        onExitUnified={() => { setUnifiedOverrideUrl(''); setUnifiedError(''); }}
        probeStatus={probeStatus}
        probedEntries={probedEntries}
      />
      {isBetaApk && testerLive && !menuOpen && (
        <TesterLivePanel
          activeProviderId={providerAdapter.providerId || ''}
          sourceStates={sourceStates}
          onRetry={(pid) => retrySource(pid || providerAdapter.providerId)}
        />
      )}
      {!isYouTubeActive && !menuOpen && !prodMode && (
        <div
          className={`absolute left-3 z-20 flex items-center gap-2 transition-opacity duration-300 ${
            menuBtnVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          style={{ top: inlineOpen ? '8px' : (isAndroid ? '48px' : '56px') }}
        >
            <button
            type="button"
            data-player-action="true"
            onClick={() => setMenuOpen(true)}
            aria-label="Open menu"
            className={`flex items-center justify-center rounded-full bg-black/70 font-medium text-white/95 backdrop-blur-sm transition-colors hover:bg-black/85 border border-white/15 shadow-lg ${inlineOpen ? 'h-8 w-8' : 'gap-2 px-4 py-2 text-xs sm:text-sm'}`}
          >
            <i className="fas fa-bars text-xs" />
            {inlineOpen ? null : <span>Menu</span>}
          </button>
        </div>
      )}

      {/* Overlay Menu */}
      {menuOpen && (
        <div
          data-player-controls="true"
          className="pointer-events-none absolute inset-0 z-30 flex flex-col justify-between bg-black/50"
        >
          {/* Top Bar */}
          <div className="pointer-events-none flex items-center gap-2 bg-gradient-to-b from-black/90 to-transparent px-3 pb-8 pt-3 sm:px-6">
            <div className="mr-auto min-w-0 px-1">
              <div className="truncate text-lg sm:text-2xl font-bold tracking-wide text-white">
                {request?.seriesTitle || request?.title || 'Soulstash Player'}
              </div>
              <div className="truncate text-xs sm:text-sm text-white/65">
                {request?.mediaType === 'series'
                  ? `Season ${request?.seasonNumber || 1} · Episode ${request?.episodeNumber || 1}`
                  : request?.year || 'Movie'}
              </div>
            </div>
            <div className="pointer-events-auto flex items-center gap-2">
            {!Capacitor.isNativePlatform() && activeUrl && (
              <a
                href={activeUrl}
                target="_blank"
                rel="noreferrer"
                data-player-action="true"
                className="flex shrink-0 items-center gap-2 rounded-full bg-white/10 px-3.5 py-2 text-xs sm:text-sm font-medium text-white hover:bg-white/20 transition-colors"
                title="Open in new tab"
              >
                <i className="fas fa-external-link-alt text-xs" />
                <span className="hidden sm:inline">Open tab</span>
              </a>
            )}
            <button
              type="button"
              data-player-action="true"
              onClick={() => {
                reloadActiveSource();
                setMenuOpen(false);
              }}
              disabled={!activeUrl}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors disabled:opacity-40"
              aria-label="Reload"
              title="Reload"
            >
              <i className="fas fa-redo text-xs" />
            </button>
            {activeUrl && (
              <button
                type="button"
                data-player-action="true"
                onClick={handleToggleZoom}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors"
                aria-label={getZoomLabel()}
                title={getZoomLabel()}
              >
                <i className={`${getZoomIcon()} text-xs`} />
              </button>
            )}
            <button
              type="button"
              data-player-action="true"
              data-player-source-toggle="true"
              ref={sourceToggleRef}
              onClick={() => setSourcesExpanded((prev) => !prev)}
              aria-label="All sources"
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-3 text-xs font-medium text-white hover:bg-white/20 transition-colors"
            >
              <i className="fas fa-layer-group text-xs" />
              <span className="max-w-24 truncate">{activeSource?.label || 'Sources'}</span>
            </button>
            </div>
          </div>

          <div
            className="min-h-16 flex-1 pointer-events-auto"
            onClick={() => {
              hideMenuBtnRef.current = true;
              setSourcesExpanded(false);
              setMenuOpen(false);
            }}
          />

          {/* Bottom Bar */}
          <div className="pointer-events-none bg-gradient-to-t from-black/95 via-black/75 to-transparent px-4 pb-5 pt-12 sm:px-6">
            <div className="pointer-events-auto flex items-center gap-2">
              <div
                className="flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain hide-scrollbar"
                onWheel={(e) => {
                  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    e.currentTarget.scrollLeft += e.deltaY;
                  }
                }}
              >
                {quickSources.map((source) => {
                  const isActive = Boolean(activeUrl && source.url && activeUrl === source.url);
                  return (
                    <button
                      key={source.id}
                      type="button"
                      data-player-source="true"
                      data-active-source={isActive}
                      onClick={() => {
                        if (source.url !== activeUrl) {
                          if (isBetaApk) cancelProviderExtraction('user_switch_source').catch(() => {});
                          handleSelectSource(source);
                        }
                        setMenuOpen(false);
                      }}
                      className={`shrink-0 rounded-full border px-4 py-1.5 text-xs sm:text-sm font-medium transition-colors ${
                        isActive
                          ? 'border-red-600 bg-red-600 text-white'
                          : 'border-white/20 bg-white/5 text-white/90 hover:bg-white/15'
                      }`}
                    >
                      {source.label}
                    </button>
                  );
                })}
              </div>
              {canShowNextEpisode && (
                <button
                  type="button"
                  data-player-action="true"
                  data-player-next-episode="true"
                  onClick={() => {
                    handleNextEpisodeClick();
                    setMenuOpen(false);
                  }}
                  className="ml-4 shrink-0 inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/5 px-4 py-1.5 text-xs font-medium text-white/90 transition-colors hover:bg-white/15 sm:ml-6 sm:text-sm"
                  aria-label="Next"
                >
                  <i className="fas fa-forward text-[10px]" />
                  Next
                </button>
              )}
              {(inlineCapableRef.current || !Capacitor.isNativePlatform()) && (
                <button
                  type="button"
                  data-player-action="true"
                  ref={fullscreenButtonRef}
                  onClick={() => {
                    if (!inlineCapableRef.current) toggleUnifiedFs();
                    else if (inlineOpen) enterPlayerFullscreen();
                    else exitPlayerFullscreen();
                  }}
                  aria-label={(!inlineCapableRef.current ? isUnifiedFs : !inlineOpen) ? 'Exit full screen' : 'Full screen'}
                  title={(!inlineCapableRef.current ? isUnifiedFs : !inlineOpen) ? 'Exit full screen' : 'Full screen'}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 transition-colors"
                >
                  <i className={`fas ${(!inlineCapableRef.current ? isUnifiedFs : !inlineOpen) ? 'fa-compress' : 'fa-expand'} text-sm`} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {!isYouTubeActive && <PlayerGestureHud hud={gestures.hud} />}

      {/* Slide-over Sources Drawer */}
      {menuOpen && sourcesExpanded && (
        <aside
          data-player-sources-panel="true"
          className={inlineOpen
            ? 'fixed inset-x-0 bottom-0 z-[1000003] flex max-h-[52dvh] flex-col border-t border-white/10 bg-zinc-950/95 backdrop-blur-md'
            : 'absolute inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-white/10 bg-zinc-950/95 backdrop-blur-md'}
        >
          <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
            <h2 className="text-xl font-bold tracking-wide text-white">Sources</h2>
            <button
              ref={sourceHideRef}
              type="button"
              data-player-action="true"
              data-player-hide-sources="true"
              onClick={handleCloseSources}
              aria-label="Close sources"
              className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-white/10 text-white/80 hover:text-white transition-colors"
            >
              <i className="fas fa-times text-base" />
            </button>
          </div>
          <div ref={scrollContainerRef} className="flex-1 overflow-y-auto p-4 grid gap-6 filter-scrollbar">
            {availableHindi.length > 0 && (
              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-white/50">Hindi</h3>
                <ul className="grid gap-1.5">{availableHindi.map(renderSourceDrawerItem)}</ul>
              </section>
            )}
            {effectiveAnilistId && availableDubbed.length > 0 && (
              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-white/50">Dubbed</h3>
                <ul className="grid gap-1.5">{availableDubbed.map(renderSourceDrawerItem)}</ul>
              </section>
            )}
            {availableSubbed.length > 0 && (
              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-white/50">Subbed / Original</h3>
                <ul className="grid gap-1.5">{availableSubbed.map(renderSourceDrawerItem)}</ul>
              </section>
            )}
          </div>
        </aside>
      )}
    </div>
  );

  if (!isValidRequest) return null;
  const portalTarget = inlineHost || (typeof document !== 'undefined' ? document.body : null);
  return portalTarget ? createPortal(modalContent, portalTarget) : modalContent;
}
