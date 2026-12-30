import { useEffect, useMemo, useRef, useState } from 'react';
import { handleDirectOverlayKey, seekVideo, changeVideoVolume } from './directOverlayNav.js';
import { getMediaDuration, seekTo } from './hlsSession.js';
import { applyPlayerPrefs, saveRatePref, saveVolumePref } from './playerPrefs.js';
import { normalizeLanguage } from './precisionMatrix.js';
import { resolveProviderConfig } from './providerMatrix.js';
import { fetchOnlineSubtitles, inferSubtitleLabel, isFakeSubtitleCue, isFakeSubtitleUrl, parseSubtitleCues } from '../../utils/subtitleUtils.js';
import { Capacitor } from '@capacitor/core';
import { CastIcon, CastSheetModal } from './CastSheetModal.jsx';
import {
  castCurrentMedia,
  castDisconnect,
  castPause,
  castPlay,
  castSeek,
  castSetMuted,
  castSetSubtitle,
  castSetVolume,
  normalizeCastSubtitles,
  openSystemCastSettings,
  useCastState
} from './castService.js';
import { toast } from '../../utils/toast.js';

const isNative = Capacitor.isNativePlatform();
const compact = isNative;

const KARTOONS_ICONS = {
  play: '/kartoons-icons/1.png',
  pause: '/kartoons-icons/2.png',
  volumeUp: '/kartoons-icons/10.png',
  volumeMute: '/kartoons-icons/11.png',
  volumeDown: '/kartoons-icons/9.png',
  expand: '/kartoons-icons/13.png',
  compress: '/kartoons-icons/15.png',
  settings: '/kartoons-icons/17.png',
  list: '/kartoons-icons/18.png',
  prevEp: '/kartoons-icons/5.png',
  nextEp: '/kartoons-icons/6.png',
  skipBackward: '/kartoons-icons/19.png',
  skipForward: '/kartoons-icons/20.png',
  check: '/kartoons-icons/24.png',
  subtitles: '/kartoons-icons/27.png',
  audio: '/kartoons-icons/29.png',
  buffering: '/kartoons-icons/running.gif'
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const ASPECTS = [
  { key: 'contain', label: 'Original' },
  { key: 'cover', label: 'Zoom' },
  { key: 'fill', label: 'Stretch' }
];
const AUTONEXT_KEY = 'soulstash_autonext';
const EVENTS = ['play', 'pause', 'timeupdate', 'durationchange', 'loadedmetadata', 'volumechange', 'ratechange', 'waiting', 'playing', 'canplay', 'progress', 'seeking', 'seeked'];
const TOP_ICON_BTN = 'relative flex h-7 w-7 sm:h-10 sm:w-10 items-center justify-center rounded-full text-white transition-all duration-300 hover:bg-white/20 hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]';
const TRANSPORT_BTN = 'relative flex h-7 w-7 sm:h-9 sm:w-9 items-center justify-center rounded-full text-white transition-all duration-300 hover:bg-white/20 hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]';

const pad = (n) => String(n).padStart(2, '0');

function formatTime(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function levelLabel(level) {
  if (!level) return '';
  if (level.height >= 2160) return '4K';
  if (level.height) return `${level.height}p`;
  return `${Math.round((level.bitrate || 0) / 1000)}k`;
}

function readAutoNext() {
  try { return localStorage.getItem(AUTONEXT_KEY) === '1'; } catch (_) { return false; }
}

function togglePlayEl(el) {
  if (el.paused) el.play().catch(() => {});
  else el.pause();
}

// Double-tap timing on touch screens: two taps this close together count as a double-tap,
// and once a seek streak has started each further tap within the streak window seeks again.
const DOUBLE_TAP_MS = 300;
const TAP_STREAK_MS = 600;
const TAP_SEEK_SECONDS = 10;

const canPictureInPicture = !isNative && typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled);

/**
 * Letter and number shortcuts for the direct player (F for fullscreen is handled by the player modal).
 * K play/pause, J / L seek 10 seconds, M mute, 0-9 jump to that tenth of the video.
 * Returns true when the key was used.
 */
function runShortcut(e, video, hls) {
  if (!video || e.altKey || e.ctrlKey || e.metaKey) return false;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key === 'k') togglePlayEl(video);
  else if (key === 'j') seekVideo(video, -TAP_SEEK_SECONDS);
  else if (key === 'l') seekVideo(video, TAP_SEEK_SECONDS);
  else if (key === 'm') {
    video.muted = !video.muted;
    saveVolumePref(video);
  } else if (key >= '0' && key <= '9' && key.length === 1) {
    const duration = getMediaDuration(video, hls);
    if (!Number.isFinite(duration) || duration <= 0) return false;
    seekTo(video, (duration * Number(key)) / 10, hls);
  } else return false;
  return true;
}

function bufferedEndAt(el) {
  try {
    const b = el.buffered;
    const t = el.currentTime || 0;
    for (let i = 0; i < b.length; i += 1) {
      if (t >= b.start(i) - 0.05 && t <= b.end(i) + 0.05) return b.end(i);
    }
  } catch (_) { /* ignore */ }
  return 0;
}

const FAV_SOURCE_KEY = 'ss_fav_source_v1';
const LEGACY_FAV_SOURCES_KEY = 'ss_fav_sources_v1';
function readFavSource() {
  try {
    const single = localStorage.getItem(FAV_SOURCE_KEY);
    if (single !== null) return single || '';
    const raw = localStorage.getItem(LEGACY_FAV_SOURCES_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) && arr.length ? String(arr[0] || '') : '';
  } catch {
    return '';
  }
}

function parseVttTimeSec(raw) {
  const parts = String(raw || '').trim().replace(',', '.').split(':');
  if (parts.length === 3) return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  if (parts.length === 2) return Number(parts[0]) * 60 + Number(parts[1]);
  return Number(parts[0]) || 0;
}

function parseThumbVttCues(text, baseUrl) {
  const cues = [];
  let proxyOrigin = '';
  let proxyRef = '';
  let proxyOrg = '';
  let proxyNoRef = '';
  let upstreamBase = baseUrl;
  try {
    const bu = new URL(baseUrl);
    if (bu.pathname === '/p' && bu.searchParams.get('u')) {
      proxyOrigin = bu.origin;
      upstreamBase = bu.searchParams.get('u');
      proxyRef = bu.searchParams.get('r') || '';
      proxyOrg = bu.searchParams.get('o') || '';
      proxyNoRef = bu.searchParams.get('nr') || '';
    }
  } catch (_) {}
  const blocks = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const arrowIdx = lines.findIndex((l) => l.includes('-->'));
    if (arrowIdx < 0 || arrowIdx + 1 >= lines.length) continue;
    const [startRaw, endRaw] = lines[arrowIdx].split('-->').map((s) => s.trim().split(' ')[0]);
    const start = parseVttTimeSec(startRaw);
    const end = parseVttTimeSec(endRaw);
    const refLine = lines[arrowIdx + 1];
    const [imgPart, hashPart = ''] = refLine.split('#');
    let imgUrl = imgPart.trim();
    const alreadyProxied = Boolean(proxyOrigin && imgUrl.startsWith(`${proxyOrigin}/p?`));
    if (!alreadyProxied) {
      try { imgUrl = new URL(imgUrl, upstreamBase).toString(); } catch (_) {}
      if (proxyOrigin && imgUrl.startsWith('http')) {
        const qp = new URLSearchParams();
        qp.set('u', imgUrl);
        if (proxyNoRef === '1') qp.set('nr', '1');
        else {
          if (proxyRef) qp.set('r', proxyRef);
          if (proxyOrg) qp.set('o', proxyOrg);
        }
        imgUrl = `${proxyOrigin}/p?${qp.toString()}`;
      }
    }
    const m = hashPart.match(/xywh=(\d+),(\d+),(\d+),(\d+)/i);
    cues.push({
      start,
      end,
      url: imgUrl,
      x: m ? Number(m[1]) : 0,
      y: m ? Number(m[2]) : 0,
      w: m ? Number(m[3]) : 0,
      h: m ? Number(m[4]) : 0
    });
  }
  return cues;
}

export function DirectVideoControls({ videoRef, hlsRef, mediaKey = '', mediaRequest = null, isTv, title, onToggleFullscreen, onPrevEpisode, onNextEpisode, fullscreenActive, gestureBind = null, controlChrome = false, chromeOpen = false, onHideChrome = null, onShownChange = null, lockObjectFit = false, servers = [], activeServerId = null, pendingServerId = null, activeProviderId = '', onSelectServer = null, sourceGroups = null, torrentItems = [], onSelectTorrent = null, browseTorrentMode = false, onBrowseTorrent = null, sourceStates = null, onRetrySource = null, activeSourceUrl = '', pendingSourceUrl = '', onSelectSource = null, extraLanguages = [], extraQualities = [], externalSubtitles = [], nativeAudioTracks = [], nativeSubtitleTracks = [], onSelectNativeAudio = null, onSelectNativeSubtitle = null, isNativeExo = false, thumbsVttUrl = '', youtubeQualities = [], youtubeCurrentQuality = 'auto', onSelectYouTubeQuality = null, onOpenExternal = null, statusText = '', statusToast = '', isYouTube = false, youtubeVideoId = '', onCastStopped = null }) {
  const castState = useCastState();
  const isCasting = Boolean(castState.connected);
  const [castOpen, setCastOpen] = useState(false);
  const lastCastKeyRef = useRef('');
  const [brightnessPct, setBrightnessPct] = useState(100);
  const [subOffsetSec, setSubOffsetSec] = useState(0);
  const [selectedSubUrl, setSelectedSubUrl] = useState('');
  const [selectedSubCues, setSelectedSubCues] = useState([]);
  const [onlineSubs, setOnlineSubs] = useState([]);
  const [onlineSubsLoading, setOnlineSubsLoading] = useState(false);
  const [onlineSubsDone, setOnlineSubsDone] = useState(false);
  const subCacheRef = useRef(new Map());
  useEffect(() => {
    setOnlineSubs([]);
    setOnlineSubsLoading(false);
    setOnlineSubsDone(false);
    setSelectedSubUrl('');
    setSelectedSubCues([]);
  }, [mediaRequest?.tmdbId, mediaRequest?.seasonNumber, mediaRequest?.episodeNumber]);

  const castUrlCandidate = mediaKey || activeSourceUrl || '';
  const castPosterCandidate = mediaRequest?.poster || mediaRequest?.backdrop || '';
  const castSubtitleCandidate = (mediaRequest?.seasonNumber && mediaRequest?.episodeNumber)
    ? `S${mediaRequest.seasonNumber} E${mediaRequest.episodeNumber}`
    : (mediaRequest?.year ? String(mediaRequest.year) : '');
  const castSubtitlesList = [...(externalSubtitles || []), ...(onlineSubs || [])];

  // Sync TV ONLY when the user switches to a different stream/server/episode while already casting.
  // Seed lastCastKeyRef on initial connect so connecting never double-loads the stream!
  const prevCastConnectedRef = useRef(false);
  useEffect(() => {
    const wasConnected = prevCastConnectedRef.current;
    prevCastConnectedRef.current = castState.connected;
    if (!castState.connected) {
      lastCastKeyRef.current = '';
      return;
    }
    if (!wasConnected) {
      lastCastKeyRef.current = castUrlCandidate;
      return;
    }
    if (isYouTube || !castUrlCandidate) return;
    if (/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(castUrlCandidate)) return;
    if (lastCastKeyRef.current === castUrlCandidate) return;
    lastCastKeyRef.current = castUrlCandidate;
    castCurrentMedia({
      url: castUrlCandidate,
      title,
      subtitle: castSubtitleCandidate,
      poster: castPosterCandidate,
      position: Number(castState.position || 0),
      subtitles: castSubtitlesList
    }).catch((err) => {
      toast(err?.message || 'Could not switch stream on TV', 'error');
    });
  }, [castState.connected, isYouTube, castUrlCandidate]);
  const handleLoadOnlineSubs = async () => {
    if (onlineSubsLoading || !mediaRequest?.tmdbId) return;
    setOnlineSubsLoading(true);
    try {
      const list = await fetchOnlineSubtitles(mediaRequest);
      setOnlineSubs(list);
      setOnlineSubsDone(true);
    } catch {
      setOnlineSubsDone(true);
    } finally {
      setOnlineSubsLoading(false);
    }
  };
  const applySubOffset = (nextOffset) => {
    const clamped = Math.max(-10, Math.min(10, Math.round(nextOffset * 2) / 2));
    setSubOffsetSec(clamped);
  };
  useEffect(() => {
    if (!selectedSubUrl || selectedSubUrl.startsWith('native:')) {
      setSelectedSubCues([]);
      return undefined;
    }
    const cached = subCacheRef.current.get(selectedSubUrl);
    if (cached) {
      setSelectedSubCues(cached);
      return undefined;
    }
    let cancelled = false;
    fetch(selectedSubUrl)
      .then((r) => (r.ok ? r.text() : ''))
      .then((txt) => {
        if (cancelled) return;
        const parsed = parseSubtitleCues(txt);
        if (parsed.length) subCacheRef.current.set(selectedSubUrl, parsed);
        setSelectedSubCues(parsed);
      })
      .catch(() => { if (!cancelled) setSelectedSubCues([]); });
    return () => { cancelled = true; };
  }, [selectedSubUrl]);
  const [volumeToastPct, setVolumeToastPct] = useState(null);
  const volumeToastTimerRef = useRef(0);
  const showVolumeToast = (pct) => {
    setVolumeToastPct(Math.round(pct));
    window.clearTimeout(volumeToastTimerRef.current);
    volumeToastTimerRef.current = window.setTimeout(() => setVolumeToastPct(null), 1500);
  };
  useEffect(() => () => window.clearTimeout(volumeToastTimerRef.current), []);
  const lastAdvTimeRef = useRef(-1);
  const [seenServerCount, setSeenServerCount] = useState(servers.length);
  const [favSource, setFavSource] = useState(readFavSource);
  const hasNewServer = servers.length > seenServerCount;
  // Single favorite source: starring a new source automatically unstars the previous one.
  const toggleFavSource = (key) => {
    setFavSource((prev) => {
      const next = prev === key ? '' : key;
      try {
        localStorage.setItem(FAV_SOURCE_KEY, next);
        localStorage.setItem(LEGACY_FAV_SOURCES_KEY, JSON.stringify(next ? [next] : []));
      } catch {}
      try { window.dispatchEvent(new Event('ss-fav-source-changed')); } catch {}
      return next;
    });
  };
  const [snap, setSnap] = useState({ paused: true, time: 0, duration: 0, buffered: 0, seeking: false, waiting: false, volume: 1, muted: false, rate: 1, loop: false });
  const [scrub, setScrub] = useState(null);
  const [hoverSeek, setHoverSeek] = useState(null);
  const [seekFocused, setSeekFocused] = useState(false);
  const [thumbCues, setThumbCues] = useState([]);
  const [seekPendingTarget, setSeekPendingTarget] = useState(null);
  const pendingSeekRef = useRef(null); // { target, from, startedAt, timer, seekedMs, buffered }
  useEffect(() => {
    if (!thumbsVttUrl) {
      setThumbCues([]);
      return undefined;
    }
    let cancelled = false;
    fetch(thumbsVttUrl)
      .then((r) => (r.ok ? r.text() : ''))
      .then((txt) => {
        if (cancelled) return;
        setThumbCues(parseThumbVttCues(txt, thumbsVttUrl));
      })
      .catch(() => { if (!cancelled) setThumbCues([]); });
    return () => { cancelled = true; };
  }, [thumbsVttUrl]);

  const scrubRef = useRef(null);
  const scrubTimer = useRef(0);
  const seekWrapRef = useRef(null);
  const centerPlayBtnRef = useRef(null);
  const [menu, setMenu] = useState(null);
  const [wakeTick, setWakeTick] = useState(0);
  const [visible, setVisible] = useState(true);
  const shown = isCasting ? true : (controlChrome ? (chromeOpen || Boolean(menu)) : visible);
  const [aspectIndex, setAspectIndex] = useState(0);
  const [autoNext, setAutoNext] = useState(readAutoNext);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const fullscreenNow = fullscreenActive === undefined ? isFullscreen : fullscreenActive;
  const [inPip, setInPip] = useState(false);
  // { side: 'back' | 'forward', total: seconds, id } while the double-tap seek badge is shown.
  const [seekFlash, setSeekFlash] = useState(null);
  const pointerTypeRef = useRef('mouse');
  const wasVisibleOnDownRef = useRef(false);
  const tapRef = useRef({ at: 0, side: '', streak: false, total: 0, playTimer: 0, flashTimer: 0 });
  const overlayRef = useRef(null);
  const autoNextRef = useRef(autoNext);
  const onNextRef = useRef(onNextEpisode);
  const onHideChromeRef = useRef(onHideChrome);
  const onShownChangeRef = useRef(onShownChange);
  autoNextRef.current = autoNext;
  onNextRef.current = onNextEpisode;
  onHideChromeRef.current = onHideChrome;
  onShownChangeRef.current = onShownChange;

  useEffect(() => {
    onShownChangeRef.current?.(shown);
    if (shown && !isCasting) {
      const vEl = videoRef.current;
      if (vEl && !pendingSeekRef.current) {
        setSnap((prev) => ({
          ...prev,
          paused: vEl.paused,
          time: vEl.currentTime || 0,
          duration: getMediaDuration(vEl, hlsRef?.current),
          buffered: bufferedEndAt(vEl)
        }));
      }
    }
  }, [shown, isCasting, videoRef, hlsRef]);

  const wake = () => {
    setVisible(true);
    setWakeTick((t) => t + 1);
    window.dispatchEvent(new Event('soulstash:direct-wake'));
  };

  useEffect(() => {
    Object.values(KARTOONS_ICONS).forEach((src) => {
      const img = new Image();
      img.src = src;
    });
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement || document.webkitFullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    onFs();
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
    };
  }, []);

  const menuOpenerRef = useRef(null);
  const prevMenuRef = useRef(null);
  useEffect(() => {
    const wasOpen = prevMenuRef.current !== null;
    prevMenuRef.current = menu;
    if (!menu) {
      const opener = menuOpenerRef.current;
      menuOpenerRef.current = null;
      if (wasOpen && opener?.isConnected) {
        window.requestAnimationFrame(() => opener.focus({ preventScroll: true }));
      }
      return undefined;
    }
    if (!wasOpen) menuOpenerRef.current = document.activeElement;
    const frame = window.requestAnimationFrame(() => {
      const list = overlayRef.current?.querySelector('[data-direct-menu]');
      const items = list ? Array.from(list.querySelectorAll('button:not(:disabled)')) : [];
      const target = items.find((b) => b.getAttribute('data-active') === 'true') || items[0];
      if (target) target.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [menu]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    lastAdvTimeRef.current = el.currentTime || 0;
    const sync = (ev) => setSnap((prev) => {
      const evType = ev?.type;
      const curTime = el.currentTime || 0;
      const pending = pendingSeekRef.current;
      if (pending) {
        if (evType === 'seeked' || (Math.abs(curTime - pending.target) < 1.5 && evType === 'timeupdate')) {
          if (!pending.seekedMs) {
            pending.seekedMs = Math.round(performance.now() - pending.startedAt);
          }
          if (evType === 'seeked' || evType === 'playing' || evType === 'canplay') {
            window.clearTimeout(pending.timer);
            const totalMs = Math.round(performance.now() - pending.startedAt);
            console.info('[SeekPerf]', {
              from: Math.round(pending.from),
              to: Math.round(pending.target),
              seekToSeekedMs: pending.seekedMs,
              seekToPlaybackMs: totalMs,
              buffered: pending.buffered,
              hlsActive: Boolean(hlsRef?.current),
              srcType: /^blob:/i.test(el.currentSrc || '') ? 'mse_hls' : 'direct_http'
            });
            pendingSeekRef.current = null;
            setSeekPendingTarget(null);
          }
        } else if (evType === 'waiting' && previewVideoRef.current && !previewDisabledRef.current) {
          // Disable secondary preview decoder if main playback stalls while seeking/previewing
          previewDisabledRef.current = true;
          setPreviewFailed(true);
          setPreviewReady(false);
        }
      }
      const advanced = !el.paused && Math.abs(curTime - lastAdvTimeRef.current) > 0.02;
      if (advanced) lastAdvTimeRef.current = curTime;
      let waiting = prev.waiting;
      if (evType === 'pause' || evType === 'error' || el.paused) {
        waiting = false;
      } else if (evType === 'playing' || evType === 'canplay' || evType === 'canplaythrough' || evType === 'seeked') {
        waiting = false;
      } else if (evType === 'seeking') {
        waiting = true;
      } else if (evType === 'waiting') {
        waiting = !(advanced || (el.readyState >= 3 && !el.seeking && !pending));
      } else if (el.readyState >= 3 || advanced || (!pending && curTime > 0.15)) {
        waiting = false;
      }
      return {
        paused: el.paused,
        time: pendingSeekRef.current ? pendingSeekRef.current.target : curTime,
        duration: getMediaDuration(el, hlsRef?.current),
        buffered: bufferedEndAt(el),
        seeking: el.seeking || Boolean(pendingSeekRef.current),
        waiting,
        volume: el.volume,
        muted: el.muted,
        rate: el.playbackRate,
        loop: el.loop
      };
    });
    applyPlayerPrefs(el);
    EVENTS.forEach((ev) => el.addEventListener(ev, sync));
    sync();
    return () => EVENTS.forEach((ev) => el.removeEventListener(ev, sync));
  }, [videoRef, hlsRef, mediaKey]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !canPictureInPicture) return undefined;
    const onEnter = () => setInPip(true);
    const onLeave = () => setInPip(false);
    el.addEventListener('enterpictureinpicture', onEnter);
    el.addEventListener('leavepictureinpicture', onLeave);
    return () => {
      el.removeEventListener('enterpictureinpicture', onEnter);
      el.removeEventListener('leavepictureinpicture', onLeave);
    };
  }, [videoRef]);

  useEffect(() => () => {
    window.clearTimeout(tapRef.current.playTimer);
    window.clearTimeout(tapRef.current.flashTimer);
  }, []);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    const onEnded = () => {
      if (autoNextRef.current && onNextRef.current) onNextRef.current();
    };
    el.addEventListener('ended', onEnded);
    return () => el.removeEventListener('ended', onEnded);
  }, [videoRef]);

  useEffect(() => {
    if (isTv) return undefined;
    const el = videoRef.current;
    if (!el) return undefined;
    const onKey = (e) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      switch (e.key) {
        case 'ArrowLeft':
        case 'MediaRewind':
          seekVideo(el, -10, hlsRef?.current);
          e.preventDefault();
          e.stopPropagation();
          return;
        case 'ArrowRight':
        case 'MediaFastForward':
          seekVideo(el, 10, hlsRef?.current);
          e.preventDefault();
          e.stopPropagation();
          return;
        case 'ArrowUp': changeVideoVolume(el, 0.1); break;
        case 'ArrowDown': changeVideoVolume(el, -0.1); break;
        case 'Enter':
        case ' ': {
          const willPause = !el.paused;
          togglePlayEl(el);
          e.preventDefault();
          e.stopPropagation();
          if (willPause) wake();
          return;
        }
        default:
          if (!runShortcut(e, el, hlsRef?.current)) return;
      }
      e.preventDefault();
      e.stopPropagation();
      wake();
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [videoRef, hlsRef, isTv]);

  useEffect(() => {
    if (!isTv) return undefined;
    const onKey = () => setWakeTick((t) => t + 1);
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isTv]);

  useEffect(() => {
    if (lockObjectFit) return undefined;
    const el = videoRef.current;
    if (!el) return undefined;
    const mode = ASPECTS[aspectIndex]?.key || 'contain';
    if (el.__isExoAdapter && el.setAspect) {
      el.setAspect(mode);
    } else if (el.style) {
      el.style.objectFit = mode;
    }
    return undefined;
  }, [videoRef, aspectIndex, lockObjectFit]);

  useEffect(() => {
    if (controlChrome && !chromeOpen) setMenu(null);
  }, [controlChrome, chromeOpen]);

  useEffect(() => {
    if (controlChrome) {
      if (!chromeOpen || menu || draggingSeekRef.current) return undefined;
      const t = window.setTimeout(() => {
        if (overlayRef.current?.contains(document.activeElement)) {
          try { document.activeElement.blur(); } catch (_) {}
        }
        onHideChromeRef.current?.();
      }, 3200);
      return () => window.clearTimeout(t);
    }
    if (menu) {
      setVisible(true);
      return undefined;
    }
    if (draggingSeekRef.current) return undefined;
    const t = window.setTimeout(() => {
      if (overlayRef.current?.contains(document.activeElement)) {
        try { document.activeElement.blur(); } catch (_) {}
      }
      setVisible(false);
    }, 3200);
    return () => window.clearTimeout(t);
  }, [controlChrome, chromeOpen, snap.paused, menu, wakeTick, isTv]);

  // Register synchronous back handler for Android TV hardware Back / Capacitor backButton
  useEffect(() => {
    const handleBack = () => {
      if (menu) {
        setMenu(null);
        return true;
      }
      // If still searching/buffering with no playable media loaded yet (or casting),
      // let Back immediately close the player instead of getting trapped hiding buttons.
      const curDuration = el()?.duration || 0;
      const curTime = el()?.currentTime || 0;
      const noMediaYet = !isCasting && (!Number.isFinite(curDuration) || curDuration <= 0) && curTime < 0.25;
      if (isCasting || noMediaYet) {
        return false;
      }
      if (shown) {
        // Guard against hidden/faded HUD accidentally swallowing Back when buttons are not visible
        const hudEl = overlayRef.current;
        const opacity = hudEl ? Number.parseFloat(window.getComputedStyle(hudEl).opacity || '1') : 1;
        if (opacity <= 0.05) {
          return false;
        }
        if (hudEl?.contains(document.activeElement)) {
          try { document.activeElement.blur(); } catch (_) {}
        }
        setVisible(false);
        onHideChromeRef.current?.();
        return true;
      }
      return false;
    };
    window.__ssOverlayBack = handleBack;
    const onPlayerBack = (e) => {
      if (handleBack()) {
        e.preventDefault();
        e.stopImmediatePropagation?.();
      }
    };
    window.addEventListener('soulstash:player-back', onPlayerBack, true);
    window.addEventListener('soulstash:native-back', onPlayerBack, true);
    return () => {
      if (window.__ssOverlayBack === handleBack) delete window.__ssOverlayBack;
      window.removeEventListener('soulstash:player-back', onPlayerBack, true);
      window.removeEventListener('soulstash:native-back', onPlayerBack, true);
    };
  }, [menu, shown, isCasting, statusText]);

  const el = () => videoRef.current;

  const uiSnap = isCasting
    ? {
        paused: castState.state !== 'playing',
        time: Number(castState.position) || 0,
        duration: Number(castState.duration) || 0,
        buffered: 0,
        seeking: castState.state === 'buffering' || castState.state === 'connecting',
        waiting: castState.state === 'buffering' || castState.state === 'connecting',
        volume: Number.isFinite(Number(castState.volume)) ? Number(castState.volume) : 1,
        muted: Boolean(castState.muted),
        rate: snap.rate,
        loop: snap.loop
      }
    : snap;

  const handleStopCast = async () => {
    try {
      const res = await castDisconnect();
      const resumeAt = Number(res?.lastPosition ?? castState.position ?? 0);
      if (Number.isFinite(resumeAt) && resumeAt >= 1) {
        onCastStopped?.(resumeAt);
      }
      const vEl = el();
      if (vEl) {
        if (Number.isFinite(resumeAt) && resumeAt >= 1) {
          try { vEl.currentTime = resumeAt; } catch {}
        }
        vEl.play?.().catch?.(() => {});
      }
      toast('Disconnected from TV');
    } catch (err) {
      toast(err?.message || 'Could not disconnect', 'error');
    }
  };

  const togglePlay = () => {
    if (isCasting) {
      if (castState.state === 'playing') castPause();
      else castPlay();
      return;
    }
    const v = el();
    if (v) togglePlayEl(v);
  };
  const skip = (delta) => {
    setHoverSeek(null);
    if (isCasting) {
      const dur = Number(castState.duration) || 0;
      const next = Math.max(0, (Number(castState.position) || 0) + delta);
      castSeek(dur > 0 ? Math.min(dur, next) : next);
      return;
    }
    const v = el();
    if (!v) return;
    const dur = getMediaDuration(v, hlsRef?.current);
    const base = pendingSeekRef.current ? pendingSeekRef.current.target : (v.currentTime || 0);
    const rawTarget = Math.max(0, base + delta);
    const target = dur > 0 ? Math.min(rawTarget, Math.max(0, dur - 0.25)) : rawTarget;
    commitSeek(target);
  };

  const previewVideoRef = useRef(null);
  const previewSeekTimerRef = useRef(0);
  const previewSeekStartedAtRef = useRef(0);
  const previewDisabledRef = useRef(false);
  const [previewReady, setPreviewReady] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const previewTargetTime = scrub !== null ? scrub : (hoverSeek ? hoverSeek.time : null);
  const matchedThumbCue = useMemo(() => {
    if (!thumbCues.length || previewTargetTime === null) return null;
    return thumbCues.find((c) => previewTargetTime >= c.start && previewTargetTime < c.end) || null;
  }, [thumbCues, previewTargetTime]);
  const activeVideoSrc = el()?.currentSrc || el()?.src || '';
  const canVideoPreview = Boolean(
    !matchedThumbCue
    && activeVideoSrc
    && !previewFailed
    && !isCasting
    && !/^blob:/i.test(activeVideoSrc)
    && /^https?:\/\//i.test(activeVideoSrc)
    && !/\.m3u8(\?|$)/i.test(activeVideoSrc)
  );
  useEffect(() => {
    previewDisabledRef.current = false;
    setPreviewReady(false);
    setPreviewFailed(false);
  }, [activeVideoSrc]);
  useEffect(() => {
    if (!canVideoPreview || previewTargetTime === null) return undefined;
    window.clearTimeout(previewSeekTimerRef.current);
    previewSeekTimerRef.current = window.setTimeout(() => {
      const pv = previewVideoRef.current;
      if (!pv || !Number.isFinite(previewTargetTime) || previewDisabledRef.current) return;
      try {
        if (Math.abs((pv.currentTime || 0) - previewTargetTime) > 0.5) {
          previewSeekStartedAtRef.current = performance.now();
          pv.currentTime = Math.max(0, previewTargetTime);
        }
      } catch (_) {}
    }, 180);
    return () => window.clearTimeout(previewSeekTimerRef.current);
  }, [canVideoPreview, previewTargetTime]);

  const commitSeek = (explicitTarget = null) => {
    window.clearTimeout(scrubTimer.current);
    const target = explicitTarget !== null && Number.isFinite(explicitTarget) ? explicitTarget : scrubRef.current;
    if (target === null) return;
    scrubRef.current = null;
    setScrub(null);
    if (isCasting) {
      castSeek(target);
      return;
    }
    const v = el();
    if (!v) return;
    if (pendingSeekRef.current?.timer) window.clearTimeout(pendingSeekRef.current.timer);
    let targetBuffered = false;
    try {
      for (let i = 0; i < v.buffered.length; i += 1) {
        if (target >= v.buffered.start(i) - 0.5 && target <= v.buffered.end(i) + 0.5) {
          targetBuffered = true;
          break;
        }
      }
    } catch (_) {}
    const timer = window.setTimeout(() => {
      pendingSeekRef.current = null;
      setSeekPendingTarget(null);
    }, 4000);
    pendingSeekRef.current = {
      target,
      from: v.currentTime || 0,
      startedAt: performance.now(),
      buffered: targetBuffered,
      seekedMs: 0,
      timer
    };
    setSeekPendingTarget(target);
    setSnap((prev) => ({ ...prev, time: target, seeking: true, waiting: true }));
    seekTo(v, target, hlsRef?.current);
  };
  const seekTimeFromClientX = (clientX) => {
    const rect = seekWrapRef.current?.getBoundingClientRect();
    const dur = uiSnap.duration || 0;
    if (!rect || !rect.width || !dur) return null;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * dur;
  };
  const previewSeek = (value) => {
    const n = Number(value) || 0;
    scrubRef.current = n;
    setScrub(n);
    // While dragging, update ONLY the UI — seek commits once on release.
  };
  useEffect(() => () => {
    window.clearTimeout(scrubTimer.current);
    if (pendingSeekRef.current?.timer) window.clearTimeout(pendingSeekRef.current.timer);
  }, []);

  const draggingSeekRef = useRef(false);
  const handleSeekChange = (value) => {
    setWakeTick((t) => t + 1);
    const n = Number(value) || 0;
    if (draggingSeekRef.current) {
      previewSeek(n);
      return;
    }
    commitSeek(n);
  };
  const endSeekDrag = () => {
    draggingSeekRef.current = false;
    setWakeTick((t) => t + 1);
    commitSeek();
  };
  const toggleMute = () => {
    if (isCasting) {
      castSetMuted(!castState.muted);
      return;
    }
    const v = el();
    if (!v) return;
    v.muted = !v.muted;
    saveVolumePref(v);
  };
  const setVolume = (value) => {
    const next = Math.max(0, Math.min(1, Number(value)));
    if (isCasting) {
      castSetMuted(next === 0);
      castSetVolume(next);
      return;
    }
    const v = el();
    if (!v) return;
    v.volume = next;
    v.muted = next === 0;
    saveVolumePref(v);
  };
  const togglePip = () => {
    const v = el();
    if (!v) return;
    const done = document.pictureInPictureElement === v
      ? document.exitPictureInPicture()
      : v.requestPictureInPicture();
    // Rejected when the stream has not loaded yet or the browser refuses; the button simply does nothing.
    Promise.resolve(done).catch(() => {});
  };

  const tapSeek = (side) => {
    const tap = tapRef.current;
    tap.total += TAP_SEEK_SECONDS;
    skip(side === 'forward' ? TAP_SEEK_SECONDS : -TAP_SEEK_SECONDS);
    setSeekFlash({ side, total: tap.total, id: tap.at });
    window.clearTimeout(tap.flashTimer);
    tap.flashTimer = window.setTimeout(() => setSeekFlash(null), 700);
  };

  // Click or tap on the empty video area (not on a control).
  // Play and pause happen only from the play button. A double-tap on the left or right
  // side seeks 10 seconds (further taps keep seeking), and a double-tap in the middle
  // toggles fullscreen.
  const onBackgroundClick = (e) => {
    if (controlChrome) return;
    if (e.target !== e.currentTarget) return;
    if (menu) { setMenu(null); return; }
    if (pointerTypeRef.current !== 'touch') {
      if (wasVisibleOnDownRef.current) setVisible(false);
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const x = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    const side = x < 0.35 ? 'back' : x > 0.65 ? 'forward' : 'centre';
    const tap = tapRef.current;
    const now = performance.now();
    const gap = now - tap.at;
    const sameSide = tap.side === side;
    tap.at = now;
    tap.side = side;
    window.clearTimeout(tap.playTimer);

    if (tap.streak && sameSide && gap < TAP_STREAK_MS) {
      tapSeek(side);
      return;
    }
    if (sameSide && gap < DOUBLE_TAP_MS) {
      if (side === 'centre') {
        tap.at = 0;
        onToggleFullscreen?.();
        return;
      }
      tap.streak = true;
      tap.total = 0;
      tapSeek(side);
      return;
    }
    tap.streak = false;
    if (wasVisibleOnDownRef.current) {
      tap.playTimer = window.setTimeout(() => {
        setVisible(false);
      }, DOUBLE_TAP_MS);
    }
  };

  const onOverlayKey = (e) => {
    if (castOpen) return;
    wake();
    // Back / Escape closes open menu first (never closes the whole player while a menu is open)
    if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'BrowserBack') {
      if (menu) {
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
        return;
      }
    }
    if (isTv) return;
    const handled = handleDirectOverlayKey(
      e.key,
      document.activeElement,
      overlayRef.current,
      videoRef.current,
      (target) => target.focus({ preventScroll: true })
    );
    if (handled || runShortcut(e, videoRef.current, hlsRef?.current)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // Handle custom overlay nav events (seek delta with instant pin, Cast side sliders, TV volume)
  const skipRef = useRef(skip);
  skipRef.current = skip;
  const setVolumeRef = useRef(setVolume);
  setVolumeRef.current = setVolume;
  const castVolRef = useRef(uiSnap);
  castVolRef.current = uiSnap;
  useEffect(() => {
    const ov = overlayRef.current;
    if (!ov) return undefined;
    const onSeekDelta = (e) => {
      const delta = Number(e?.detail?.delta || 0);
      if (!delta) return;
      e.preventDefault();
      skipRef.current?.(delta);
    };
    const onVolDelta = (e) => {
      const delta = Number(e?.detail?.delta || 0);
      if (!delta) return;
      e.preventDefault();
      const cur = castVolRef.current.muted ? 0 : castVolRef.current.volume;
      setVolumeRef.current?.(cur + delta);
    };
    const onCastSideStep = (e) => {
      const side = e?.detail?.side;
      const step = Number(e?.detail?.step || 0);
      if (side === 'brightness') {
        setBrightnessPct((prev) => Math.max(30, Math.min(100, prev + step * 5)));
      } else if (side === 'volume') {
        const cur = castVolRef.current.muted ? 0 : castVolRef.current.volume;
        setVolumeRef.current?.(cur + step * 0.05);
      }
    };
    ov.addEventListener('soulstash:direct-seek-delta', onSeekDelta);
    ov.addEventListener('soulstash:direct-vol-delta', onVolDelta);
    ov.addEventListener('soulstash:cast-side-step', onCastSideStep);
    return () => {
      ov.removeEventListener('soulstash:direct-seek-delta', onSeekDelta);
      ov.removeEventListener('soulstash:direct-vol-delta', onVolDelta);
      ov.removeEventListener('soulstash:cast-side-step', onCastSideStep);
    };
  }, []);

  // Global TV / keyboard Back + arrow navigation when controls are hidden
  useEffect(() => {
    const onKey = (e) => {
      if (castOpen) return;
      if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'BrowserBack') {
        if (menu) {
          e.preventDefault();
          e.stopPropagation();
          setMenu(null);
          return;
        }
        if (shown) {
          e.preventDefault();
          e.stopPropagation();
          setVisible(false);
          onHideChromeRef.current?.();
          return;
        }
        return;
      }
      // When nothing is open/visible on screen:
      //   Up/Down = volume-only bar, Left/Right/Rewind/FastForward = seek ±10s WITHOUT showing buttons,
      //   Enter/Space/PlayPause = toggle play (show buttons only when pausing!)
      if (!shown && !menu) {
        const vEl = el();
        if (!vEl && !isCasting) return;
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          const curVol = isCasting ? (uiSnap.muted ? 0 : uiSnap.volume) : (vEl.muted ? 0 : vEl.volume);
          const nextVol = e.key === 'ArrowUp'
            ? Math.min(1, curVol + 0.05)
            : Math.max(0, curVol - 0.05);
          setVolume(nextVol);
          showVolumeToast(nextVol * 100);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'MediaRewind' || e.key === 'MediaFastForward') {
          e.preventDefault();
          e.stopPropagation();
          tapSeek((e.key === 'ArrowRight' || e.key === 'MediaFastForward') ? 'forward' : 'back');
        } else if (e.key === 'Enter' || e.key === 'MediaPlayPause' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          const willPause = isCasting ? (castState.state === 'playing') : !vEl.paused;
          togglePlay();
          if (willPause) {
            wake();
            window.requestAnimationFrame(() => {
              window.requestAnimationFrame(() => {
                centerPlayBtnRef.current?.focus({ preventScroll: true });
              });
            });
          }
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [menu, shown, castOpen, isCasting, castState.state, uiSnap.muted, uiSnap.volume]);

  const v = el();
  const isYtMode = Boolean(v?.isYouTube && youtubeQualities.length > 0);
  const subtitleTracks = v ? Array.from(v.textTracks || []).filter((t) => t.kind === 'subtitles' || t.kind === 'captions') : [];
  const activeNativeSubtitle = subtitleTracks.find((t) => t.mode === 'showing' || t.mode === 'hidden');
  const activeSubItems = (() => {
    const out = [];
    const seenUrls = new Set();
    for (const s of [...(externalSubtitles || []), ...(onlineSubs || [])]) {
      const u = s?.proxiedUrl || s?.url || '';
      if (!u || seenUrls.has(u) || isFakeSubtitleUrl(s?.url || u)) continue;
      seenUrls.add(u);
      const lbl = s.isOnline ? s.label : inferSubtitleLabel(s);
      out.push({ key: u, label: lbl, url: u, rawUrl: s?.url || u, track: null, isOnline: Boolean(s.isOnline) });
    }
    subtitleTracks.forEach((t, i) => {
      const lbl = inferSubtitleLabel({ label: t.label, language: t.language });
      if (isFakeSubtitleUrl(lbl)) return;
      if (out.some((x) => x.label.toLowerCase() === lbl.toLowerCase())) return;
      out.push({ key: `native:${i}`, label: lbl, url: `native:${i}`, track: t, isOnline: false });
    });
    return out;
  })();
  // Compute currently active subtitle cue(s) with instant sync offset (skip sprite cues)
  const activeCueText = (() => {
    const targetTime = (snap.time || 0) - subOffsetSec;
    if (selectedSubUrl && !selectedSubUrl.startsWith('native:') && selectedSubCues.length > 0) {
      return selectedSubCues
        .filter((c) => targetTime >= c.start && targetTime <= c.end && !isFakeSubtitleCue(c.text))
        .map((c) => c.text)
        .join('\n');
    }
    if (selectedSubUrl.startsWith('native:')) {
      const idx = Number(selectedSubUrl.slice(7));
      const t = subtitleTracks[idx];
      if (t && t.cues) {
        const lines = [];
        for (const c of Array.from(t.cues)) {
          if (targetTime >= c.startTime && targetTime <= c.endTime && c.text && !isFakeSubtitleCue(c.text)) {
            lines.push(c.text);
          }
        }
        return lines.join('\n');
      }
    }
    return '';
  })();
  const hls = hlsRef?.current || null;
  const audioTracks = hls?.audioTracks || [];
  const qualityLevels = hls?.levels || [];
  const currentLevel = hls && hls.currentLevel >= 0 ? qualityLevels[hls.currentLevel] : null;
  const currentYtQualityObj = isYtMode ? (youtubeQualities.find((q) => q.id === youtubeCurrentQuality) || { label: 'Auto' }) : null;

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(snap.rate);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    const e = el();
    if (!e) return;
    e.defaultPlaybackRate = next;
    e.playbackRate = next;
    saveRatePref(next);
  };
  const stepSpeed = (dir) => {
    const idx = Math.max(0, SPEEDS.indexOf(snap.rate));
    const next = SPEEDS[(idx + dir + SPEEDS.length) % SPEEDS.length];
    const e = el();
    if (!e) return;
    e.defaultPlaybackRate = next;
    e.playbackRate = next;
    saveRatePref(next);
  };
  const stepBrightness = (dir) => setBrightnessPct((p) => Math.max(30, Math.min(100, p + dir * 10)));
  const cycleAspect = () => {
    setAspectIndex((i) => {
      const next = (i + 1) % ASPECTS.length;
      const e = el();
      if (e?.__isExoAdapter && e.setAspect) {
        const mode = ASPECTS[next]?.key || 'contain';
        e.setAspect(mode);
      }
      return next;
    });
  };
  const toggleLoop = () => { const e = el(); if (e) e.loop = !e.loop; };
  const toggleAutoNext = () => {
    const next = !autoNext;
    setAutoNext(next);
    try { localStorage.setItem(AUTONEXT_KEY, next ? '1' : '0'); } catch (_) {}
  };

  useEffect(() => {
    const ov = overlayRef.current;
    if (!ov) return undefined;
    const onCloseMenu = () => setMenu(null);
    ov.addEventListener('ss-close-menu', onCloseMenu);
    return () => ov.removeEventListener('ss-close-menu', onCloseMenu);
  }, []);

  // Auto-close dropdown whenever focus leaves both the dropdown AND its trigger button
  useEffect(() => {
    if (!menu) return undefined;
    const onFocusIn = (e) => {
      const t = e.target;
      if (!t || !overlayRef.current) return;
      if (t.closest?.('[data-direct-menu]')) return;
      if (t.getAttribute?.('aria-expanded') === 'true') return;
      setMenu(null);
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [menu]);

  const menus = {
    subtitles: {
      title: 'Subtitles',
      items: [
        {
          label: 'Sync',
          isSyncRow: true,
          syncText: `${subOffsetSec > 0 ? `+${subOffsetSec.toFixed(1)}` : subOffsetSec.toFixed(1)}s`,
          keepOpen: true,
          onSelect: () => {},
          onStep: (d) => applySubOffset(subOffsetSec + d * 0.5)
        },
        ...(isNativeExo && nativeSubtitleTracks.length > 0 ? [
          {
            id: 'exo-sub-off',
            label: 'Off',
            active: !nativeSubtitleTracks.some((t) => t.selected) && !selectedSubUrl,
            onSelect: () => {
              setSelectedSubUrl('');
              setSelectedSubCues([]);
              onSelectNativeSubtitle?.(-1, -1);
            }
          },
          ...nativeSubtitleTracks.map((t) => ({
            id: `exo-sub-${t.groupIndex}-${t.trackIndex}`,
            label: t.label || String(t.language || 'Sub').toUpperCase(),
            value: t.supported === false ? 'Unsupported' : 'Embedded',
            active: Boolean(t.selected),
            isUnstable: t.supported === false,
            keepOpen: true,
            onSelect: () => {
              setSelectedSubUrl('');
              setSelectedSubCues([]);
              subtitleTracks.forEach((x) => { x.mode = 'disabled'; });
              onSelectNativeSubtitle?.(t.groupIndex, t.trackIndex);
            }
          }))
        ] : []),
        ...(!isNativeExo && activeSubItems.length > 0 ? [
          {
            label: 'Off',
            active: !selectedSubUrl && !activeNativeSubtitle,
            onSelect: () => {
              setSelectedSubUrl('');
              setSelectedSubCues([]);
              subtitleTracks.forEach((t) => { t.mode = 'disabled'; });
              if (isCasting) {
                castSetSubtitle(-1).catch(() => {});
                toast('TV Subtitles: Off');
              }
            }
          },
          ...activeSubItems.map((it) => ({
            id: `sub-${it.key}`,
            label: it.label,
            active: selectedSubUrl === it.key,
            keepOpen: true,
            onSelect: () => {
              setSelectedSubUrl(it.key);
              if (isCasting) {
                const castList = normalizeCastSubtitles(castSubtitlesList);
                const idx = castList.findIndex((c) => c.url === it.url || (it.rawUrl && c.url === it.rawUrl));
                if (idx >= 0) {
                  castSetSubtitle(idx).catch(() => {});
                  toast(`TV Subtitles: ${it.label}`);
                } else {
                  toast('Load subtitles on TV by re-selecting server', 'info');
                }
                return;
              }
              if (it.track) {
                subtitleTracks.forEach((x) => { x.mode = x === it.track ? 'hidden' : 'disabled'; });
              } else {
                subtitleTracks.forEach((x) => { x.mode = 'disabled'; });
              }
            }
          }))
        ] : []),
        ...(mediaRequest?.tmdbId ? [{
          id: 'sub-load-online',
          label: onlineSubsLoading ? 'Loading online…' : (onlineSubsDone && onlineSubs.length > 0 ? `Reload online (${onlineSubs.length})` : onlineSubsDone ? 'No online subs (retry)' : 'Load online'),
          value: onlineSubsLoading ? '…' : '↓',
          keepOpen: true,
          onSelect: handleLoadOnlineSubs
        }] : [])
      ]
    },
    audio: {
      title: 'Audio',
      items: (() => {
        const qualNum = (q) => {
          const s = String(q || '').toUpperCase();
          if (s.includes('4K') || s.includes('2160')) return 2160;
          const m = s.match(/(\d{3,4})/);
          return m ? Number(m[1]) : 0;
        };
        // When native Media3 ExoPlayer is active for a torrent, show ONLY the real file tracks
        // (if the file has 1 audio track, show 1; never promise fake flags/languages!).
        if (isNativeExo) {
          const realItems = (nativeAudioTracks || []).map((t) => {
            const codec = String(t.mimeType || '').toLowerCase();
            const codecShort = codec.includes('eac3-joc') ? 'Atmos'
              : codec.includes('eac3') ? 'EAC3'
              : codec.includes('ac3') ? 'AC3'
              : codec.includes('dts') ? 'DTS'
              : codec.includes('true-hd') || codec.includes('truehd') ? 'TrueHD'
              : codec.includes('mp4a') ? 'AAC'
              : codec.includes('opus') ? 'Opus'
              : codec.includes('flac') ? 'FLAC' : '';
            const ch = t.channels >= 6 ? '5.1' : (t.channels === 2 ? '2.0' : (t.channels > 0 ? `${t.channels}ch` : ''));
            const meta = [codecShort, ch, t.supported === false ? 'Unsupported' : ''].filter(Boolean).join(' · ');
            return {
              id: `exo-aud-${t.groupIndex}-${t.trackIndex}`,
              label: t.label || String(t.language || 'Track').toUpperCase(),
              value: meta || 'Track',
              active: Boolean(t.selected),
              isUnstable: t.supported === false,
              keepOpen: true,
              onSelect: () => { onSelectNativeAudio?.(t.groupIndex, t.trackIndex); }
            };
          });
          if (realItems.length > 0) return realItems;
          return [{ id: 'exo-aud-none', label: 'Loading audio tracks…', value: '', active: false, onSelect: () => {} }];
        }
        const hasActiveRemote = (extraLanguages || []).some((l) => Boolean(l.active));
        const activeQual = currentLevel ? levelLabel(currentLevel) : '';
        const localItems = audioTracks.map((t, i) => {
          const nl = normalizeLanguage(t.lang, t.name);
          return {
            code: nl.code,
            label: nl.name,
            quality: activeQual,
            value: activeQual ? `${activeQual} · Current` : 'Current',
            active: !hasActiveRemote && hls?.audioTrack === i,
            isCurrent: true,
            onSelect: () => { if (hls) hls.audioTrack = i; }
          };
        });
        const mapRemote = (lang) => {
          const isUnknown = !lang.code || lang.code === 'default' || lang.code === 'und';
          const nl = isUnknown ? { code: 'zz', name: lang.name || 'Default' } : normalizeLanguage(lang.code, lang.name);
          return {
            id: `aud-${lang.serverId || lang.sourceLabel || nl.code}-${nl.code}`,
            code: nl.code,
            label: nl.name,
            serverKey: String(lang.sourceLabel || '').toLowerCase(),
            quality: lang.quality || '',
            value: lang.isCurrentServer
              ? (lang.quality || 'Current')
              : [lang.sourceLabel, lang.quality].filter(Boolean).join(' · '),
            active: Boolean(lang.active),
            isCurrent: Boolean(lang.isCurrentServer),
            isUnstable: Boolean(lang.isUnstable),
            onSelect: () => { lang.onSelect?.(); }
          };
        };
        const currentRemote = [];
        const otherRemote = [];
        for (const l of (extraLanguages || [])) {
          const m = mapRemote(l);
          if (m.isCurrent) currentRemote.push(m);
          else otherRemote.push(m);
        }
        const sortLangs = (arr) => arr.sort((a, b) => {
          const rank = (x) => (x.code === 'hi' ? 0 : x.code === 'en' ? 1 : x.code === 'zz' ? 3 : 2);
          const rDiff = rank(a) - rank(b);
          if (rDiff !== 0) return rDiff;
          const nDiff = a.label.localeCompare(b.label);
          if (nDiff !== 0) return nDiff;
          if (a.active !== b.active) return a.active ? -1 : 1;
          return qualNum(b.quality) - qualNum(a.quality);
        });
        // Current server: dedupe by language (keep best quality); local HLS tracks take precedence if present.
        const curDedup = new Map();
        for (const it of [...localItems, ...currentRemote]) {
          if (!curDedup.has(it.code) || qualNum(it.quality) > qualNum(curDedup.get(it.code).quality)) {
            curDedup.set(it.code, it);
          }
        }
        // Other servers: dedupe by (language, server) keeping highest quality available per pair.
        const othDedup = new Map();
        for (const it of otherRemote) {
          const k = `${it.code}:${it.serverKey}`;
          if (!othDedup.has(k) || qualNum(it.quality) > qualNum(othDedup.get(k).quality)) {
            othDedup.set(k, it);
          }
        }
        const topList = sortLangs(Array.from(curDedup.values()));
        const botList = sortLangs(Array.from(othDedup.values()));
        const out = [...topList];
        if (botList.length) {
          out.push({ type: 'header', id: 'aud-hdr-other', label: 'Other' });
          out.push(...botList);
        }
        return out;
      })()
    },
    quality: {
      title: 'Quality',
      items: (() => {
        if (isYtMode) {
          return youtubeQualities.map((q) => ({
            id: `ytq-${q.id}`,
            label: q.label,
            active: youtubeCurrentQuality === q.id,
            onSelect: () => {
              if (onSelectYouTubeQuality) onSelectYouTubeQuality(q.id);
              else v?.setQuality?.(q.id);
            }
          }));
        }
        // Top section: ONLY qualities available for the currently selected stream/server!
        const currentItems = qualityLevels.length > 0
          ? [
              { id: 'q-auto', label: 'Auto', active: !hls || hls.currentLevel === -1, onSelect: () => { if (hls) hls.currentLevel = -1; } },
              ...qualityLevels.map((level, i) => ({
                id: `q-lvl-${i}`,
                label: levelLabel(level),
                active: hls?.currentLevel === i,
                onSelect: () => { if (hls) hls.currentLevel = i; }
              }))
            ]
          : (extraQualities || []).filter((q) => q.isCurrentServer).map((q) => ({
              id: q.id,
              label: q.label,
              value: q.value,
              active: Boolean(q.active),
              isUnstable: Boolean(q.isUnstable),
              onSelect: q.onSelect
            }));
        // Bottom section ("Other"): best quality copy from each other server (Server · maxQuality in blue)
        const otherItems = (extraQualities || []).filter((q) => !q.isCurrentServer).map((q) => ({
          id: q.id,
          label: q.label,
          value: q.value,
          active: false,
          isUnstable: Boolean(q.isUnstable),
          onSelect: q.onSelect
        }));
        const out = [...currentItems];
        if (otherItems.length) {
          out.push({ type: 'header', id: 'q-hdr-other', label: 'Other' });
          out.push(...otherItems);
        }
        return out;
      })()
    },
    servers: {
      title: browseTorrentMode ? 'Servers · Torrent' : 'Servers',
      items: (() => {
        const activeList = servers.filter((s) => !s.isOther);
        const otherList = servers.filter((s) => s.isOther);
        const mapItem = (srv) => {
          const isPlaying = Boolean(activeServerId && srv.id === activeServerId);
          const isPending = Boolean(pendingServerId && srv.id === pendingServerId && !isPlaying);
          return {
            id: srv.id,
            label: srv.label,
            value: srv.meta || (srv.protocol ? srv.protocol.toUpperCase() : ''),
            active: isPlaying,
            pending: isPending,
            isUnstable: Boolean(srv.isUnstable),
            onSelect: () => { onSelectServer?.(srv.id); }
          };
        };
        const out = [];
        if (browseTorrentMode) {
          const hindiTorrents = activeList.filter((s) => s.isTorrent && s.torrentSection === 'hindi');
          const nonHindiTorrents = activeList.filter((s) => s.isTorrent && s.torrentSection !== 'hindi');
          const restActive = activeList.filter((s) => !s.isTorrent);
          if (hindiTorrents.length) {
            out.push({ type: 'header', id: 'hdr-tor-hindi', label: 'Hindi' });
            out.push(...hindiTorrents.map(mapItem));
          }
          if (nonHindiTorrents.length) {
            out.push({ type: 'header', id: 'hdr-tor-non-hindi', label: 'Non-Hindi' });
            out.push(...nonHindiTorrents.map(mapItem));
          }
          if (restActive.length) {
            out.push(...restActive.map(mapItem));
          }
        } else if (activeList.length) {
          out.push(...activeList.map(mapItem));
        }
        if (otherList.length) {
          out.push({ type: 'header', id: 'hdr-other', label: 'Others' });
          out.push(...otherList.map(mapItem));
        }
        return out;
      })()
    },
    sources: {
      title: 'Sources',
      items: (() => {
        if (!sourceGroups) return [];
        const sections = [
          ['hindi', 'Hindi / Primary'],
          ['other', 'Others'],
          ['dubbed', 'Anime · Dubbed'],
          ['subbed', 'Anime · Subbed']
        ];
        // Strictly ONE blue highlight: the single source actually playing!
        // (When a torrent is playing, activeSourceUrl is 'torrent://pool'.)
        const activeHighlightUrl = activeSourceUrl || '';
        let highlightedOnce = false;
        const out = [];
        for (const [key, titleText] of sections) {
          const list = Array.isArray(sourceGroups[key]) ? sourceGroups[key] : [];
          if (!list.length) continue;
          const sorted = [...list].sort((a, b) => {
            const af = favSource && favSource === (a.id || a.label) ? 1 : 0;
            const bf = favSource && favSource === (b.id || b.label) ? 1 : 0;
            return bf - af;
          });
          out.push({ type: 'header', id: `src-hdr-${key}`, label: titleText });
          for (const src of sorted) {
            const favKey = src.id || src.label;
            const resolvedPid = resolveProviderConfig(src)?.id || '';
            const st = sourceStates && (
              sourceStates[src.url]
              || (resolvedPid && sourceStates[resolvedPid])
              || sourceStates[(src.providerId || '').toLowerCase()]
            );
            const statusText = st?.state === 'loading' ? '…'
              : st?.state === 'retrying' ? `↻${st.attempts || 1}`
                : st?.state === 'done' ? (st.count > 0 ? `${st.count}` : '—')
                  : st?.state === 'failed' ? '!'
                    : undefined;
            const matchesActive = !highlightedOnce && Boolean(activeHighlightUrl && src.url === activeHighlightUrl);
            if (matchesActive) highlightedOnce = true;
            const isPendingRow = Boolean(pendingSourceUrl && src.url === pendingSourceUrl && !matchesActive);
            out.push({
              id: `src-${key}-${src.url}`,
              label: src.label || 'Source',
              value: statusText,
              statusState: st?.state === 'done' && st?.count === 0 ? 'empty' : (st?.state || 'idle'),
              active: matchesActive,
              pending: isPendingRow,
              fav: Boolean(favSource && favSource === favKey),
              onToggleFav: () => toggleFavSource(favKey),
              onRetry: (st?.state === 'failed' && onRetrySource) ? () => onRetrySource(src) : null,
              onSelect: () => { if (!matchesActive) onSelectSource?.(src, key); }
            });
          }
        }
        // EXACTLY ONE "Torrent" entry under Sources; selecting it opens all unique torrents under Servers!
        if (Array.isArray(torrentItems) && torrentItems.length > 0) {
          const isTorActive = !highlightedOnce && activeHighlightUrl === 'torrent://pool';
          if (isTorActive) highlightedOnce = true;
          const isTorPending = pendingSourceUrl === 'torrent://pool' && !isTorActive;
          out.push({ type: 'header', id: 'src-hdr-torrent', label: 'P2P' });
          out.push({
            id: 'source-torrent',
            label: 'Torrent',
            value: `${torrentItems.length}`,
            statusState: 'done',
            active: isTorActive,
            pending: isTorPending,
            keepOpen: true,
            onSelect: () => {
              onBrowseTorrent?.();
              onSelectSource?.({ id: 'source-torrent', label: 'Torrent', url: 'torrent://pool' }, 'torrent');
              setMenu('servers');
            }
          });
        }
        return out;
      })()
    },
    settings: {
      title: 'Settings',
      items: [
        ...(audioTracks.length > 0 ? [{
          label: 'Audio',
          value: audioTracks[hls?.audioTrack || 0]?.name || 'Default',
          keepOpen: true,
          onSelect: () => setMenu('audio')
        }] : []),
        { label: 'Brightness', value: `‹ ${brightnessPct}% ›`, keepOpen: true, onSelect: () => stepBrightness(brightnessPct >= 100 ? -1 : 1), onStep: stepBrightness },
        { label: 'Playback speed', value: `‹ ${snap.rate}x ›`, keepOpen: true, onSelect: cycleSpeed, onStep: stepSpeed },
        { label: 'Aspect ratio', value: `‹ ${ASPECTS[aspectIndex].label} ›`, keepOpen: true, onSelect: cycleAspect, onStep: (d) => setAspectIndex((i) => (i + d + ASPECTS.length) % ASPECTS.length) },
        { label: 'Loop', value: `‹ ${snap.loop ? 'On' : 'Off'} ›`, keepOpen: true, onSelect: toggleLoop, onStep: toggleLoop },
        { label: 'Auto next', value: `‹ ${autoNext ? 'On' : 'Off'} ›`, keepOpen: true, onSelect: toggleAutoNext, onStep: toggleAutoNext },
        ...(onOpenExternal ? [{
          label: 'Open in VLC / MX / Next',
          value: '4K/AC3',
          onSelect: () => onOpenExternal()
        }] : [])
      ]
    }
  };
  const openMenu = menus[menu];

  const volIcon = (uiSnap.muted || uiSnap.volume === 0)
    ? KARTOONS_ICONS.volumeMute
    : uiSnap.volume < 0.5
    ? KARTOONS_ICONS.volumeDown
    : KARTOONS_ICONS.volumeUp;

  // Buffering spinner rule:
  // - NEVER show while paused or while video is actively playing (readyState >= 3 and advancing).
  // - Show only when playback should be running and is genuinely stalled/seeking.
  // - Debounce by 300ms so brief seeks/re-buffers don't flicker; clear instantly on play/pause/error/source change.
  const elNow = el();
  const hasError = Boolean(elNow?.error);
  const isActivelyPlaying = Boolean(elNow && !elNow.paused && elNow.readyState >= 3 && !elNow.seeking && !pendingSeekRef.current);
  const rawBuffering = !hasError && !uiSnap.paused && (
    isCasting
      ? Boolean(uiSnap.waiting)
      : (!isActivelyPlaying && (uiSnap.waiting || uiSnap.seeking))
  );
  const [delayedSpinner, setDelayedSpinner] = useState(false);
  useEffect(() => {
    if (!rawBuffering) {
      setDelayedSpinner(false);
      return undefined;
    }
    const t = window.setTimeout(() => setDelayedSpinner(true), 300);
    return () => window.clearTimeout(t);
  }, [rawBuffering, mediaKey, uiSnap.paused]);
  const showBuffering = delayedSpinner;

  return (
    <div
      ref={overlayRef}
      data-direct-player="true"
      className="absolute inset-0 z-10 flex flex-col justify-between select-none"
      style={{
        background: isCasting
          ? '#000000'
          : shown
            ? 'linear-gradient(to bottom, rgba(0,0,0,0.7) 0%, rgba(0,0,0,0) 20%, rgba(0,0,0,0) 80%, rgba(0,0,0,0.7) 100%)'
            : 'transparent',
        transition: 'background 0.3s ease',
        touchAction: gestureBind ? 'none' : undefined
      }}
      onPointerMove={(e) => {
        if (gestureBind) gestureBind.onPointerMove(e);
        else wake();
      }}
      onPointerDownCapture={() => setWakeTick((t) => t + 1)}
      onPointerDown={(e) => {
        pointerTypeRef.current = e.pointerType || 'mouse';
        wasVisibleOnDownRef.current = visible;
        if (gestureBind) gestureBind.onPointerDown(e);
        else wake();
      }}
      onPointerUp={(e) => gestureBind?.onPointerUp(e)}
      onPointerCancel={(e) => gestureBind?.onPointerCancel(e)}
      onTouchStart={(e) => gestureBind?.onTouchStart?.(e)}
      onFocusCapture={wake}
      onKeyDown={onOverlayKey}
      onClick={onBackgroundClick}
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget && pointerTypeRef.current !== 'touch' && !menu) onToggleFullscreen?.();
      }}
    >
      {/* Solid black layer in TV Cast Remote mode so the last video frame never peeks through */}
      {isCasting && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 bg-black" />
      )}

      {/* Row 0: Kartoons top header — Title (+ SxEy for episodes) & Subtitles / Audio / Quality / Servers / Sources / Cast / Stop Cast / Settings */}
      <div
        data-direct-row="0"
        className={`flex items-center justify-between gap-2 p-2 sm:p-2.5 transition-opacity duration-300 ${shown ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
      >
        <div
          className="min-w-0 max-w-[55%] sm:max-w-[65%] truncate pr-2 text-sm sm:text-base font-semibold text-white"
          style={{ textShadow: '0 0 4px rgba(0, 0, 0, 0.8)' }}
        >
          {(() => {
            const baseTitle = String(title || '').trim();
            const isEp = mediaRequest?.seasonNumber != null && mediaRequest?.episodeNumber != null && String(mediaRequest?.mediaType || '').toLowerCase() !== 'movie';
            const hasTag = /\bS\d+E\d+\b/i.test(baseTitle);
            const displayTitle = (isEp && !hasTag)
              ? `${baseTitle} · S${Number(mediaRequest.seasonNumber)}E${Number(mediaRequest.episodeNumber)}`
              : baseTitle;
            return isCasting
              ? `${castState.deviceName} · ${displayTitle}`
              : displayTitle;
          })()}
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            className={TOP_ICON_BTN}
            title="Subtitles"
            aria-label="Subtitles"
            aria-expanded={menu === 'subtitles'}
            onClick={() => setMenu(menu === 'subtitles' ? null : 'subtitles')}
          >
            <img src={KARTOONS_ICONS.subtitles} alt="subtitles" className="h-5 w-5 sm:h-6 sm:w-6 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
          </button>
          <button
            type="button"
            className={TOP_ICON_BTN}
            title="Audio"
            aria-label="Audio"
            aria-expanded={menu === 'audio'}
            onClick={() => setMenu(menu === 'audio' ? null : 'audio')}
          >
            <img src={KARTOONS_ICONS.audio} alt="audio" className="h-5 w-5 sm:h-6 sm:w-6 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
          </button>
          <button
            type="button"
            className={TOP_ICON_BTN}
            title={`Quality (${isYtMode ? (currentYtQualityObj?.label || 'Auto') : (currentLevel ? levelLabel(currentLevel) : 'Auto')})`}
            aria-label="Quality"
            aria-expanded={menu === 'quality'}
            onClick={() => setMenu(menu === 'quality' ? null : 'quality')}
          >
            <img src={KARTOONS_ICONS.list} alt="quality" className="h-5 w-5 sm:h-6 sm:w-6 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
          </button>
          {servers.length > 0 && (
            <button
              type="button"
              className={TOP_ICON_BTN}
              title={`Server (${servers.find((s) => s.id === activeServerId)?.label || servers[0]?.label || 'Default'})`}
              aria-label="Servers"
              aria-expanded={menu === 'servers'}
              onClick={() => {
                setSeenServerCount(servers.length);
                setMenu(menu === 'servers' ? null : 'servers');
              }}
            >
              <i className="fas fa-server text-sm sm:text-base text-white" />
              {hasNewServer && (
                <span className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-black/70" aria-label="New server available" />
              )}
            </button>
          )}
          {sourceGroups && (
            <button
              type="button"
              className={TOP_ICON_BTN}
              title="Sources"
              aria-label="Sources"
              aria-expanded={menu === 'sources'}
              onClick={() => setMenu(menu === 'sources' ? null : 'sources')}
            >
              <i className="fas fa-layer-group text-sm sm:text-base text-white" />
            </button>
          )}
          {isCasting ? (
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handleStopCast();
              }}
              aria-label="Stop casting"
              title="Stop casting & continue on phone"
              className="flex h-7 sm:h-8 shrink-0 items-center gap-1.5 rounded-full border border-white/25 bg-white/12 px-2.5 text-[10px] sm:text-xs font-semibold text-white transition-colors hover:bg-white/22 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <i className="fas fa-stop text-[9px]" />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="button"
              className={`${TOP_ICON_BTN} text-white`}
              title="Cast to TV"
              aria-label="Cast to TV"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                setCastOpen(true);
              }}
            >
              <CastIcon className="h-5 w-5 sm:h-6 sm:w-6" active={false} />
            </button>
          )}
          <button
            type="button"
            className={TOP_ICON_BTN}
            title="Settings"
            aria-label="Settings"
            aria-expanded={menu === 'settings'}
            onClick={() => setMenu(menu === 'settings' ? null : 'settings')}
          >
            <img src={KARTOONS_ICONS.settings} alt="settings" className="h-5 w-5 sm:h-6 sm:w-6 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
          </button>
        </div>
      </div>

      {/* Kartoons frosted popup menu (key={menu} prevents stale DOM rows when switching menus!) */}
      {openMenu && (
        <div
          key={menu}
          data-direct-menu="true"
          className={`absolute right-2.5 top-10 sm:right-4 sm:top-12 z-30 max-h-[calc(100vh-84px)] sm:max-h-[min(420px,calc(100vh-92px))] ${menu === 'servers' ? 'w-64 sm:w-80' : 'w-48 sm:w-64'} overflow-y-auto rounded-[6px] p-1.5 sm:p-2.5 text-xs sm:text-sm text-white shadow-[0_4px_12px_rgba(0,0,0,0.25)]`}
          style={{ backgroundColor: 'rgba(25, 25, 25, 0.9)', backdropFilter: 'blur(10px)' }}
        >
          <div className="px-2 pb-1.5 text-[11px] font-bold uppercase tracking-wider text-white/60">
            {openMenu.title}
          </div>
          {openMenu.items.length === 0 ? (
            <div className="px-2 py-2 text-xs text-white/60">Not available for this stream</div>
          ) : openMenu.items.map((item, idx) => (
            item.type === 'header' ? (
              <div
                key={item.id || `hdr-${idx}`}
                className="px-2 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-white/45 border-t border-white/10 first:border-t-0 first:pt-0"
              >
                {item.label}
              </div>
            ) : (
              <div
                key={`${menu}:${item.id || item.label}:${idx}`}
                data-menu-row="true"
                className="flex items-center gap-1"
              >
                <button
                  data-active={item.active ? 'true' : undefined}
                  data-step-item={item.onStep ? 'true' : undefined}
                  type="button"
                  ref={item.onStep ? (btn) => {
                    if (!btn) return;
                    btn._ssStep = item.onStep;
                    if (!btn._ssStepBound) {
                      btn._ssStepBound = true;
                      btn.addEventListener('ss-step', (ev) => btn._ssStep?.(ev.detail));
                    }
                  } : undefined}
                  onClick={() => {
                    item.onSelect();
                    // Keep dropdown open and keep focus right on the chosen item!
                  }}
                  onKeyDown={(e) => {
                    if (item.onStep && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                      e.preventDefault();
                      e.stopPropagation();
                      item.onStep(e.key === 'ArrowRight' ? 1 : -1);
                    }
                  }}
                  className="flex flex-1 min-w-0 items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 sm:py-2 text-left transition-all hover:bg-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {item.pending ? (
                      <i
                        className="fas fa-circle-notch fa-spin shrink-0 text-[10px] text-amber-300"
                        aria-label="Switching"
                      />
                    ) : item.isUnstable ? (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                        title="Temporarily not working — tap to retry"
                        aria-label="Temporarily unstable"
                      />
                    ) : null}
                    <span className={`truncate ${item.active ? 'font-bold text-[#3b82f6]' : (item.pending ? 'text-amber-200' : 'text-white')}`}>{item.label}</span>
                  </span>
                  {item.isSyncRow ? (
                    <span className="flex shrink-0 items-center gap-2 text-[11px] font-semibold text-white">
                      <span
                        role="button"
                        aria-label="Sync minus 0.5s"
                        onClick={(e) => { e.stopPropagation(); item.onStep?.(-1); }}
                        className="flex h-6 w-7 items-center justify-center rounded bg-white/15 hover:bg-white/25 text-white"
                      >
                        −
                      </span>
                      <span className="min-w-[42px] text-center text-[#3b82f6]">{item.syncText}</span>
                      <span
                        role="button"
                        aria-label="Sync plus 0.5s"
                        onClick={(e) => { e.stopPropagation(); item.onStep?.(1); }}
                        className="flex h-6 w-7 items-center justify-center rounded bg-white/15 hover:bg-white/25 text-white"
                      >
                        +
                      </span>
                    </span>
                  ) : item.value !== undefined ? (
                    <span className={`shrink-0 text-[10px] font-semibold ${
                      item.statusState === 'failed' ? 'text-rose-400'
                        : (item.statusState === 'loading' || item.statusState === 'retrying') ? 'text-amber-300'
                          : item.statusState === 'done' ? 'text-emerald-400'
                            : item.statusState === 'empty' ? 'text-white/40'
                              : 'text-[#3b82f6]'
                    }`}>{item.value}</span>
                  ) : (
                    item.active && <img src={KARTOONS_ICONS.check} alt="selected" className="h-3.5 w-3.5 shrink-0 object-contain" />
                  )}
                </button>
                {item.onRetry && (
                  <button
                    type="button"
                    aria-label="Retry source"
                    title="Retry"
                    onClick={(e) => {
                      e.stopPropagation();
                      item.onRetry();
                    }}
                    className="shrink-0 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-rose-300 hover:bg-rose-500/35"
                  >
                    Retry
                  </button>
                )}
                {item.onToggleFav && (
                  <button
                    type="button"
                    aria-label={item.fav ? 'Remove favorite source' : 'Favorite source'}
                    onClick={(e) => {
                      e.stopPropagation();
                      const btn = e.currentTarget;
                      item.onToggleFav();
                      window.requestAnimationFrame(() => btn?.focus?.({ preventScroll: true }));
                    }}
                    className={`shrink-0 rounded-full p-1.5 text-[11px] hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] ${item.fav ? 'text-amber-400' : 'text-white/45'}`}
                  >
                    <i className={`${item.fav ? 'fas' : 'far'} fa-star`} />
                  </button>
                )}
              </div>
            )
          ))}
        </div>
      )}

      {/* Center controls: Big Play/Pause & Bold Centered Skip -10s / +10s */}
      <div
        data-direct-row="1"
        className={`pointer-events-none relative flex-1 flex items-center justify-center gap-12 sm:gap-20 transition-opacity duration-300 ${shown ? 'opacity-100' : 'opacity-0'}`}
      >
        <button
          type="button"
          onClick={() => skip(-10)}
          aria-label="Skip 10 seconds backward"
          className={`flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-full transition-transform hover:scale-115 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] ${shown ? 'pointer-events-auto' : 'pointer-events-none'}`}
          style={{ filter: 'drop-shadow(0 0 6px rgba(0, 0, 0, 0.75))' }}
        >
          <img
            src={KARTOONS_ICONS.skipBackward}
            alt="skipBackward"
            className="h-8 w-8 sm:h-9 sm:w-9 object-contain"
            style={{ filter: 'brightness(0) invert(1) drop-shadow(0 0 1px rgba(255,255,255,0.85))' }}
          />
        </button>

        {!showBuffering ? (
          <button
            ref={centerPlayBtnRef}
            type="button"
            onClick={togglePlay}
            aria-label={uiSnap.paused ? 'Play' : 'Pause'}
            className={`flex h-16 w-16 sm:h-20 sm:w-20 items-center justify-center rounded-full transition-transform hover:scale-120 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] ${shown ? 'pointer-events-auto' : 'pointer-events-none'}`}
            style={{ filter: 'drop-shadow(0 0 8px rgba(0, 0, 0, 0.75))' }}
          >
            <img
              src={uiSnap.paused ? KARTOONS_ICONS.play : KARTOONS_ICONS.pause}
              alt={uiSnap.paused ? 'play' : 'pause'}
              className="h-11 w-11 sm:h-12 sm:w-12 object-contain"
              style={{ filter: 'brightness(0) invert(1)' }}
            />
          </button>
        ) : (
          <div className="h-16 w-16 sm:h-20 sm:w-20" />
        )}

        <button
          type="button"
          onClick={() => skip(10)}
          aria-label="Skip 10 seconds forward"
          className={`flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-full transition-transform hover:scale-115 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] ${shown ? 'pointer-events-auto' : 'pointer-events-none'}`}
          style={{ filter: 'drop-shadow(0 0 6px rgba(0, 0, 0, 0.75))' }}
        >
          <img
            src={KARTOONS_ICONS.skipForward}
            alt="skipForward"
            className="h-8 w-8 sm:h-9 sm:w-9 object-contain"
            style={{ filter: 'brightness(0) invert(1) drop-shadow(0 0 1px rgba(255,255,255,0.85))' }}
          />
        </button>
      </div>

      {/* Double-tap seek badge */}
      {seekFlash && (
        <div
          key={seekFlash.id}
          aria-hidden="true"
          className={`pointer-events-none absolute top-1/2 z-20 flex h-20 w-20 -translate-y-1/2 flex-col items-center justify-center rounded-full bg-black/55 text-white ${seekFlash.side === 'forward' ? 'right-[8%]' : 'left-[8%]'}`}
          style={{ backdropFilter: 'blur(6px)' }}
        >
          <img
            src={seekFlash.side === 'forward' ? KARTOONS_ICONS.skipForward : KARTOONS_ICONS.skipBackward}
            alt=""
            className="h-6 w-6 object-contain"
            style={{ filter: 'brightness(0) invert(1)' }}
          />
          <span className="mt-0.5 text-[11px] font-semibold">
            {seekFlash.side === 'forward' ? '+' : '-'}{seekFlash.total}s
          </span>
        </div>
      )}

      {/* Volume-only indicator bar (TV Up/Down when controls are hidden) */}
      {volumeToastPct !== null && !shown && (
        <div className="pointer-events-none absolute right-6 top-1/2 z-30 flex -translate-y-1/2 flex-col items-center gap-2 rounded-full border border-white/15 bg-black/75 px-2.5 py-3 shadow-lg backdrop-blur-sm">
          <div className="relative h-24 w-1.5 overflow-hidden rounded-full bg-white/25">
            <div className="absolute inset-x-0 bottom-0 rounded-full bg-white" style={{ height: `${volumeToastPct}%` }} />
          </div>
          <span className="text-[10px] font-semibold text-white">{volumeToastPct}%</span>
        </div>
      )}
      {/* Brightness dimmer overlay controlled by Settings -> Brightness */}
      {brightnessPct < 100 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 bg-black"
          style={{ opacity: Math.min(0.7, (100 - brightnessPct) / 100) }}
        />
      )}
      {/* Custom synced subtitle renderer (supports WebVTT, SRT, HLS textTracks + instant Sync offset) */}
      {activeCueText && (
        <div
          data-subtitle-overlay="true"
          className={`pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4 text-center transition-all duration-200 ${shown ? 'bottom-16 sm:bottom-20' : 'bottom-6 sm:bottom-8'}`}
        >
          <div
            className="max-w-[85%] whitespace-pre-line rounded px-2.5 py-1 text-sm sm:text-lg font-semibold leading-snug text-white"
            style={{
              backgroundColor: 'rgba(0, 0, 0, 0.55)',
              textShadow: '0 1px 3px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95)'
            }}
          >
            {activeCueText}
          </div>
        </div>
      )}
      {/* Monochrome Cast notification / error banner inside the player UI */}
      {isCasting && castState.error && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute left-1/2 top-14 z-30 flex max-w-[90%] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl border border-white/20 bg-white/10 px-3.5 py-2 text-center text-[11px] sm:text-xs text-white shadow-xl backdrop-blur-md"
        >
          <i className="fas fa-exclamation-triangle text-xs text-white/85" aria-hidden="true" />
          <span className="font-medium">{castState.error}</span>
          <button
            type="button"
            onClick={() => setMenu('servers')}
            className="rounded-full border border-white/25 bg-white/15 px-2.5 py-0.5 text-[10px] font-semibold text-white hover:bg-white/25"
          >
            Servers
          </button>
          <button
            type="button"
            onClick={() => openSystemCastSettings().catch(() => {})}
            className="rounded-full border border-white/25 bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold text-white hover:bg-white/20"
          >
            System Cast
          </button>
          <button
            type="button"
            onClick={handleStopCast}
            className="rounded-full border border-white/25 bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold text-white hover:bg-white/20"
          >
            Stop
          </button>
        </div>
      )}

      {/* Left-edge Brightness quick slider (monochrome white) while casting */}
      {isCasting && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute left-7 sm:left-12 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-2 rounded-full border border-white/20 bg-white/[0.06] px-2 py-3 backdrop-blur-sm"
        >
          <i className="fas fa-sun text-[11px] text-white" aria-hidden="true" />
          <input
            type="range"
            aria-label="Brightness"
            data-cast-side="brightness"
            min={30}
            max={100}
            step={5}
            value={brightnessPct}
            onChange={(e) => setBrightnessPct(Number(e.target.value))}
            className="h-24 w-1.5 cursor-pointer accent-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] rounded"
            style={{ writingMode: 'vertical-lr', direction: 'rtl' }}
          />
          <span className="text-[9px] font-mono text-white/80">{brightnessPct}%</span>
        </div>
      )}

      {/* Right-edge Volume quick slider (monochrome white, mirrors Brightness bar) while casting */}
      {isCasting && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute right-7 sm:right-12 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-2 rounded-full border border-white/20 bg-white/[0.06] px-2 py-3 backdrop-blur-sm"
        >
          <button
            type="button"
            onClick={toggleMute}
            aria-label={uiSnap.muted ? 'Unmute TV' : 'Mute TV'}
            className="flex h-5 w-5 items-center justify-center text-white hover:opacity-80"
          >
            <i className={`fas ${uiSnap.muted || uiSnap.volume === 0 ? 'fa-volume-mute' : 'fa-volume-up'} text-[11px]`} aria-hidden="true" />
          </button>
          <input
            type="range"
            aria-label="TV Volume"
            data-cast-side="volume"
            min={0}
            max={1}
            step={0.05}
            value={uiSnap.muted ? 0 : uiSnap.volume}
            onChange={(e) => setVolume(e.target.value)}
            className="h-24 w-1.5 cursor-pointer accent-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] rounded"
            style={{ writingMode: 'vertical-lr', direction: 'rtl' }}
          />
          <span className="text-[9px] font-mono text-white/80">{uiSnap.muted ? '0%' : `${Math.round(uiSnap.volume * 100)}%`}</span>
        </div>
      )}

      {/* Buffering overlay with running.gif + live switch status (takes priority over Play/Pause) */}
      {showBuffering && (
        <div className="pointer-events-none absolute left-1/2 top-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1.5 p-3 text-center">
          <img src={KARTOONS_ICONS.buffering} alt="Buffering..." className="h-[60px] sm:h-[80px] w-auto object-contain" />
          <div className="text-[10px] sm:text-[11px] font-medium text-white max-w-[260px]" style={{ textShadow: '0 0 4px rgba(0,0,0,0.8)' }}>
            {statusText || (isCasting ? (castState.state === 'connecting' ? 'Connecting to TV…' : 'Buffering on TV…') : 'Buffering...')}
          </div>
        </div>
      )}

      {/* Transient bottom toast (e.g. Same stream — change in Servers tab) */}
      {statusToast ? (
        <div className="pointer-events-none absolute bottom-16 left-1/2 z-30 -translate-x-1/2 rounded-full border border-white/20 bg-black/85 px-3.5 py-1.5 text-[11px] font-medium text-white/95 shadow-lg backdrop-blur-sm whitespace-nowrap">
          {statusToast}
        </div>
      ) : null}

      {/* Bottom: Kartoons seek bar & transport row */}
      <div
        style={{ paddingBottom: compact ? 'calc(env(safe-area-inset-bottom, 0px) + 6px)' : 'calc(env(safe-area-inset-bottom, 0px) + 10px)' }}
        className={`px-2 sm:px-3 pt-2 transition-opacity duration-300 ${shown ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
      >
        <div
          ref={seekWrapRef}
          data-direct-row="2"
          className="group relative mb-2 flex h-6 items-center cursor-pointer touch-none"
          onMouseMove={(e) => {
            const rect = seekWrapRef.current?.getBoundingClientRect();
            const dur = uiSnap.duration || 0;
            if (!rect || !dur) return;
            const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
            setHoverSeek({ leftPx: x, time: (x / rect.width) * dur });
          }}
          onMouseLeave={() => setHoverSeek(null)}
        >
          {(scrub !== null || seekFocused || hoverSeek) && (
            <div
              className="pointer-events-none absolute bottom-full mb-2 -translate-x-1/2 flex flex-col items-center gap-1 rounded-[8px] bg-black/90 p-1 text-[11px] font-medium text-white shadow-lg ring-1 ring-white/15"
              style={{
                left: (scrub !== null || seekFocused) && uiSnap.duration > 0
                  ? `${Math.max(10, Math.min(90, (((scrub !== null ? scrub : uiSnap.time) / uiSnap.duration) * 100)))}%`
                  : `${Math.max(40, Math.min((seekWrapRef.current?.clientWidth || 300) - 40, hoverSeek?.leftPx || 0))}px`
              }}
            >
              {matchedThumbCue && matchedThumbCue.w > 0 && matchedThumbCue.h > 0 ? (
                <div className="relative overflow-hidden rounded-[5px] bg-black" style={{ width: '128px', height: '72px' }}>
                  <div
                    style={{
                      width: `${matchedThumbCue.w}px`,
                      height: `${matchedThumbCue.h}px`,
                      backgroundImage: `url("${matchedThumbCue.url}")`,
                      backgroundPosition: `-${matchedThumbCue.x}px -${matchedThumbCue.y}px`,
                      backgroundRepeat: 'no-repeat',
                      transform: `scale(${128 / matchedThumbCue.w}, ${72 / matchedThumbCue.h})`,
                      transformOrigin: 'top left'
                    }}
                  />
                </div>
              ) : matchedThumbCue && matchedThumbCue.url ? (
                <img
                  src={matchedThumbCue.url}
                  alt=""
                  className="h-[72px] w-[128px] rounded-[5px] bg-black object-cover"
                />
              ) : canVideoPreview ? (
                <video
                  ref={previewVideoRef}
                  src={activeVideoSrc}
                  muted
                  playsInline
                  preload="metadata"
                  onLoadedData={(e) => {
                    if (e.currentTarget.videoWidth > 0) setPreviewReady(true);
                  }}
                  onSeeked={(e) => {
                    const seekMs = previewSeekStartedAtRef.current ? (performance.now() - previewSeekStartedAtRef.current) : 0;
                    if (seekMs > 1200) {
                      previewDisabledRef.current = true;
                      setPreviewFailed(true);
                      setPreviewReady(false);
                      return;
                    }
                    if (e.currentTarget.videoWidth > 0) setPreviewReady(true);
                  }}
                  onError={() => {
                    setPreviewReady(false);
                    setPreviewFailed(true);
                  }}
                  className={previewReady
                    ? 'h-[72px] w-[128px] rounded-[5px] bg-black object-cover'
                    : 'pointer-events-none absolute h-0 w-0 opacity-0'}
                />
              ) : null}
              <span className="px-1.5 pb-0.5 tabular-nums">
                {formatTime(scrub !== null ? scrub : (seekFocused ? uiSnap.time : (hoverSeek?.time || 0)))}
              </span>
            </div>
          )}
          {(() => {
            const dur = uiSnap.duration || 0;
            const shownTime = scrub !== null ? scrub : (seekPendingTarget !== null ? seekPendingTarget : uiSnap.time);
            const pct = (x) => (dur > 0 ? Math.max(0, Math.min(100, (x / dur) * 100)) : 0);
            return (
              <>
                <div className={`pointer-events-none relative w-full rounded-[6px] bg-white/30 transition-all ${seekFocused ? 'h-1.5 ring-2 ring-[#3b82f6]/50' : 'h-1'}`}>
                  <div className="absolute inset-y-0 left-0 bg-white/50 rounded-[1.5px]" style={{ width: `${pct(uiSnap.buffered)}%` }} />
                  <div className="absolute inset-y-0 left-0 bg-[#3b82f6] rounded-[1.5px]" style={{ width: `${pct(shownTime)}%` }}>
                    <div
                      className={`pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 rounded-full bg-[#3b82f6] shadow-[0_0_5px_rgba(0,0,0,0.5)] opacity-100 transition-all ${seekFocused ? 'h-3.5 w-3.5 sm:h-4 sm:w-4 ring-2 ring-white' : 'h-2.5 w-2.5 sm:h-3 sm:w-3'} ${uiSnap.seeking ? 'animate-pulse' : ''}`}
                    />
                  </div>
                </div>
                <input
                  type="range"
                  aria-label="Seek"
                  data-direct-slider="seek"
                  min={0}
                  max={dur || 1}
                  step={0.1}
                  value={Math.min(shownTime, dur || 1)}
                  onChange={(e) => handleSeekChange(e.target.value)}
                  onFocus={() => {
                    setSeekFocused(true);
                    if (!isCasting) {
                      const vEl = el();
                      if (vEl && !pendingSeekRef.current) {
                        setSnap((prev) => ({
                          ...prev,
                          time: vEl.currentTime || 0,
                          duration: getMediaDuration(vEl, hlsRef?.current),
                          buffered: bufferedEndAt(vEl)
                        }));
                      }
                    }
                  }}
                  onPointerDown={(e) => {
                    draggingSeekRef.current = true;
                    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch (_) {}
                    const target = seekTimeFromClientX(e.clientX);
                    if (target !== null) {
                      scrubRef.current = target;
                      setScrub(target);
                    }
                  }}
                  onPointerMove={(e) => {
                    if (!draggingSeekRef.current) return;
                    const target = seekTimeFromClientX(e.clientX);
                    if (target !== null) {
                      scrubRef.current = target;
                      setScrub(target);
                    }
                  }}
                  onPointerUp={(e) => {
                    draggingSeekRef.current = false;
                    setWakeTick((t) => t + 1);
                    const target = seekTimeFromClientX(e.clientX);
                    commitSeek(target);
                  }}
                  onPointerCancel={() => {
                    draggingSeekRef.current = false;
                    commitSeek();
                  }}
                  onBlur={() => {
                    setSeekFocused(false);
                    commitSeek();
                  }}
                  disabled={!dur}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0 touch-none"
                />
              </>
            );
          })()}
        </div>

        <div data-direct-row="3" className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center">
            {onPrevEpisode && (
              <button type="button" className={TRANSPORT_BTN} onClick={onPrevEpisode} aria-label="Previous episode" title="Previous">
                <img src={KARTOONS_ICONS.prevEp} alt="previous" className="h-4 w-4 sm:h-5 sm:w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
              </button>
            )}
            <div className="mx-1 min-w-0 truncate font-mono text-[10px] sm:mx-2.5 sm:text-[13px] text-white">
              {formatTime(scrub !== null ? scrub : uiSnap.time)} / {formatTime(uiSnap.duration)}
            </div>
            <div className="flex items-center">
              <button type="button" className={TRANSPORT_BTN} onClick={toggleMute} aria-label={uiSnap.muted ? 'Unmute' : 'Mute'} title={uiSnap.muted ? 'Unmute' : 'Mute'}>
                <img src={volIcon} alt="volume" className="h-4 w-4 sm:h-5 sm:w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
              </button>
              <div className={`${isCasting ? 'hidden' : 'hidden sm:flex w-20 hover:w-24'} items-center ml-1.5 transition-all duration-300`}>
                <input
                  type="range"
                  aria-label="Volume"
                  data-direct-slider="volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={uiSnap.muted ? 0 : uiSnap.volume}
                  onChange={(e) => setVolume(e.target.value)}
                  className="h-1 w-full cursor-pointer accent-white"
                />
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {canPictureInPicture && !isTv && (
              <button type="button" className={TRANSPORT_BTN} onClick={togglePip} aria-label={inPip ? 'Exit picture in picture' : 'Picture in picture'} aria-pressed={inPip} title={inPip ? 'Exit picture in picture' : 'Picture in picture'}>
                <svg viewBox="0 0 24 24" className="h-4 w-4 sm:h-5 sm:w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2" y="4" width="20" height="16" rx="2" />
                  <rect x="12" y="11" width="7" height="6" rx="1" fill={inPip ? 'currentColor' : 'none'} />
                </svg>
              </button>
            )}
            {onNextEpisode && (
              <button
                type="button"
                onClick={onNextEpisode}
                aria-label="Next episode"
                title="Next episode"
                className="flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 sm:px-3.5 sm:py-1.5 text-xs sm:text-sm font-semibold text-white transition-colors hover:bg-white/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]"
              >
                <img src={KARTOONS_ICONS.nextEp} alt="" className="h-4 w-4 sm:h-4.5 sm:w-4.5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
                <span>Next</span>
              </button>
            )}
            {onToggleFullscreen && (
              <button type="button" className={TRANSPORT_BTN} onClick={onToggleFullscreen} aria-label={fullscreenNow ? 'Exit Fullscreen' : 'Enter Fullscreen'} title={fullscreenNow ? 'Exit Fullscreen' : 'Enter Fullscreen'}>
                <img src={fullscreenNow ? KARTOONS_ICONS.compress : KARTOONS_ICONS.expand} alt="fullscreen" className="h-4 w-4 sm:h-5 sm:w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
              </button>
            )}
          </div>
        </div>
      </div>
      <CastSheetModal
        open={castOpen}
        onClose={() => setCastOpen(false)}
        videoEl={videoRef?.current || null}
        streamUrl={castUrlCandidate}
        title={title}
        subtitle={castSubtitleCandidate}
        poster={castPosterCandidate}
        currentTime={Number(isCasting ? uiSnap.time : (videoRef?.current?.currentTime || snap.time || 0))}
        subtitles={castSubtitlesList}
        isYouTube={isYouTube || /youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(castUrlCandidate)}
        youtubeVideoId={youtubeVideoId}
        onPauseLocal={() => {
          try { videoRef?.current?.pause?.(); } catch {}
        }}
        onResumeLocalAt={(sec) => {
          const v = videoRef?.current;
          if (!v) return;
          try {
            if (Number.isFinite(sec) && sec >= 1) v.currentTime = sec;
            v.play?.().catch?.(() => {});
          } catch {}
        }}
      />
    </div>
  );
}
