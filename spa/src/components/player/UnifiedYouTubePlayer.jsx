// Compliant YouTube IFrame API adapter exposing an HTML5 <video>-compatible shim.
//
// Policy & reliability rules enforced here:
// - On native Android APKs (when YouTubePlayerPlugin is available), opens a SEPARATE
//   native Android WebView with:
//     * default Android System WebView User-Agent (no desktop overrideUserAgent)
//     * no shouldInterceptRequest interception / sniffer
//     * loadDataWithBaseURL("https://<applicationId>/", ...) so Referer/origin matches the app ID
//     * strictly non-overlapping ONE UI top & bottom bars (ZERO overlays over the player)
// - On Web / Desktop, uses the official YouTube IFrame API with ZERO overlays inside
//   this component; VideoPlayerModal renders the ONE UI bars strictly above and below it.

import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';

const YouTubePlayer = registerPlugin('YouTubePlayer');

function canUseNativeYouTubePlugin() {
  try {
    return (
      Capacitor.isNativePlatform() &&
      Capacitor.getPlatform() === 'android' &&
      (typeof Capacitor.isPluginAvailable !== 'function' || Capacitor.isPluginAvailable('YouTubePlayer'))
    );
  } catch {
    return false;
  }
}

let ytApiPromise = null;
function loadYouTubeApi() {
  if (typeof window === 'undefined') return Promise.reject(new Error('No window'));
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevReady === 'function') try { prevReady(); } catch {}
      resolve(window.YT);
    };
    const existing = document.querySelector('script[src*="youtube.com/iframe_api"]');
    if (!existing) {
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.async = true;
      s.onerror = () => { ytApiPromise = null; reject(new Error('YouTube API failed to load')); };
      document.head.appendChild(s);
    }
  });
  return ytApiPromise;
}

export function extractYouTubeVideoId(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (host.includes('youtu.be')) return u.pathname.replace(/^\//, '').split('/')[0] || '';
    if (host.includes('youtube.com') || host.includes('youtube-nocookie.com')) {
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/\/(?:embed|shorts|v)\/([A-Za-z0-9_-]{6,})/);
      if (m) return m[1];
    }
  } catch {
    const m = s.match(/(?:embed\/|v=|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
    if (m) return m[1];
  }
  return '';
}

const YT_QUALITY_LABELS = {
  auto: 'Auto',
  highres: '4K+',
  hd2160: '2160p',
  hd1440: '1440p',
  hd1080: '1080p',
  hd720: '720p',
  large: '480p',
  medium: '360p',
  small: '240p',
  tiny: '144p'
};

export const UnifiedYouTubePlayer = React.forwardRef(function UnifiedYouTubePlayer(
  {
    url,
    title = '',
    autoPlay = true,
    hasAlternatives = false,
    sources = [],
    servers = [],
    hasNextEpisode = false,
    style,
    onPlaying,
    onPause,
    onTimeUpdate,
    onEnded,
    onWaiting,
    onError,
    onQualitiesChange,
    onSwitchSource,
    onSelectSourceUrl,
    onSelectServer,
    onNextEpisode,
    onClose,
    onDiag
  },
  ref
) {
  const hostRef = useRef(null);
  const ytRef = useRef(null);
  const listenersRef = useRef(new Map());
  const useNative = canUseNativeYouTubePlugin();
  const [nativeFallbackToWeb, setNativeFallbackToWeb] = useState(false);
  const nativeActive = useNative && !nativeFallbackToWeb;

  const stateRef = useRef({
    paused: !autoPlay,
    isPlayingNow: false,
    currentTime: 0,
    duration: 0,
    volume: 1,
    muted: false,
    rate: 1,
    ready: false,
    loop: false,
    seeking: false,
    readyState: 0,
    qualities: [],
    currentQuality: 'auto'
  });

  const initMetaRef = useRef({ title, hasAlternatives, hasNextEpisode, sources, servers });
  initMetaRef.current = { title, hasAlternatives, hasNextEpisode, sources, servers };

  const cbsRef = useRef({
    onPlaying, onPause, onTimeUpdate, onEnded, onWaiting,
    onError, onQualitiesChange, onSwitchSource, onSelectSourceUrl, onSelectServer, onNextEpisode, onClose, onDiag
  });
  cbsRef.current = {
    onPlaying, onPause, onTimeUpdate, onEnded, onWaiting,
    onError, onQualitiesChange, onSwitchSource, onSelectSourceUrl, onSelectServer, onNextEpisode, onClose, onDiag
  };

  const videoId = extractYouTubeVideoId(url);

  const emit = (type) => {
    const ev = { type, target: shimRef.current, currentTarget: shimRef.current };
    const set = listenersRef.current.get(type);
    if (set) {
      for (const fn of Array.from(set)) {
        try { fn(ev); } catch {}
      }
    }
  };

  const syncQualities = (player) => {
    try {
      const levels = player?.getAvailableQualityLevels?.();
      const cur = String(player?.getPlaybackQuality?.() || 'auto');
      if (Array.isArray(levels) && levels.length > 0) {
        const mapped = ['auto', ...levels.filter((q) => q && q !== 'auto')];
        const prevKey = `${stateRef.current.qualities.join(',')}|${stateRef.current.currentQuality}`;
        const nextKey = `${mapped.join(',')}|${cur}`;
        stateRef.current.qualities = mapped;
        stateRef.current.currentQuality = cur;
        if (prevKey !== nextKey) {
          cbsRef.current.onQualitiesChange?.(
            mapped.map((q) => ({ id: q, label: YT_QUALITY_LABELS[q] || q })),
            cur
          );
          emit('qualitychange');
        }
      }
    } catch {}
  };

  const shimRef = useRef(null);
  if (!shimRef.current) {
    shimRef.current = {
      style: { objectFit: 'contain' },
      textTracks: [],
      buffered: { length: 0, start: () => 0, end: () => 0 },
      get paused() { return stateRef.current.paused; },
      get currentTime() { return stateRef.current.currentTime; },
      set currentTime(val) {
        const t = Math.max(0, Number(val) || 0);
        stateRef.current.currentTime = t;
        if (nativeActive) YouTubePlayer.seek({ time: t }).catch(() => {});
        else try { ytRef.current?.seekTo?.(t, true); } catch {}
        emit('timeupdate');
      },
      get duration() { return stateRef.current.duration || 0; },
      get volume() { return stateRef.current.volume; },
      set volume(val) {
        const v = Math.max(0, Math.min(1, Number(val)));
        stateRef.current.volume = v;
        if (nativeActive) YouTubePlayer.setVolume({ value: v }).catch(() => {});
        else try { ytRef.current?.setVolume?.(Math.round(v * 100)); } catch {}
        emit('volumechange');
      },
      get muted() { return stateRef.current.muted; },
      set muted(val) {
        const m = Boolean(val);
        stateRef.current.muted = m;
        if (nativeActive) YouTubePlayer.setMute({ muted: m }).catch(() => {});
        else try { if (m) ytRef.current?.mute?.(); else ytRef.current?.unMute?.(); } catch {}
        emit('volumechange');
      },
      get playbackRate() { return stateRef.current.rate; },
      set playbackRate(val) {
        const r = Number(val) || 1;
        stateRef.current.rate = r;
        if (nativeActive) YouTubePlayer.setPlaybackRate({ rate: r }).catch(() => {});
        else try { ytRef.current?.setPlaybackRate?.(r); } catch {}
        emit('ratechange');
      },
      get defaultPlaybackRate() { return stateRef.current.rate; },
      set defaultPlaybackRate(val) { stateRef.current.rate = Number(val) || 1; },
      get loop() { return stateRef.current.loop; },
      set loop(val) { stateRef.current.loop = Boolean(val); },
      get seeking() { return stateRef.current.seeking; },
      get readyState() { return stateRef.current.readyState; },
      get isYouTube() { return true; },
      getAvailableQualities() {
        return (stateRef.current.qualities || []).map((q) => ({ id: q, label: YT_QUALITY_LABELS[q] || q }));
      },
      getCurrentQuality() { return stateRef.current.currentQuality || 'auto'; },
      setQuality(q) {
        const nextQ = String(q || 'auto');
        stateRef.current.currentQuality = nextQ;
        if (nativeActive) {
          YouTubePlayer.setQuality({ quality: nextQ }).catch(() => {});
        } else {
          try {
            if (nextQ === 'auto') {
              ytRef.current?.setPlaybackQuality?.('default');
            } else {
              ytRef.current?.setPlaybackQualityRange?.(nextQ, nextQ);
              ytRef.current?.setPlaybackQuality?.(nextQ);
            }
          } catch {}
        }
        cbsRef.current.onQualitiesChange?.(
          (stateRef.current.qualities || []).map((id) => ({ id, label: YT_QUALITY_LABELS[id] || id })),
          nextQ
        );
        emit('qualitychange');
      },
      setCaptions(on) {
        if (nativeActive) return;
        try {
          if (on) {
            ytRef.current?.loadModule?.('captions');
            ytRef.current?.loadModule?.('cc');
          } else {
            ytRef.current?.unloadModule?.('captions');
            ytRef.current?.unloadModule?.('cc');
          }
        } catch {}
      },
      openExternal() {
        if (!videoId) return;
        if (nativeActive) {
          YouTubePlayer.openExternal({ videoId }).catch(() => {
            try { window.open(`https://www.youtube.com/watch?v=${videoId}`, '_blank', 'noreferrer'); } catch {}
          });
        } else {
          try { window.open(`https://www.youtube.com/watch?v=${videoId}`, '_blank', 'noreferrer'); } catch {}
        }
      },
      play() {
        if (nativeActive) YouTubePlayer.play().catch(() => {});
        else try { ytRef.current?.playVideo?.(); } catch {}
        stateRef.current.paused = false;
        emit('play');
        return Promise.resolve();
      },
      pause() {
        if (nativeActive) YouTubePlayer.pause().catch(() => {});
        else try { ytRef.current?.pauseVideo?.(); } catch {}
        stateRef.current.paused = true;
        emit('pause');
      },
      addEventListener(type, fn) {
        if (!listenersRef.current.has(type)) listenersRef.current.set(type, new Set());
        listenersRef.current.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listenersRef.current.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        if (ev?.type) emit(ev.type);
        return true;
      },
      focus() {}
    };
  }

  useImperativeHandle(ref, () => shimRef.current, []);

  // =========================================================================
  // Native Android Path: separate native WebView + non-overlapping ONE UI
  // =========================================================================
  useEffect(() => {
    if (!nativeActive || !videoId) return undefined;
    let cancelled = false;
    let listenerHandle = null;

    stateRef.current.ready = false;
    stateRef.current.readyState = 0;

    (async () => {
      try {
        listenerHandle = await YouTubePlayer.addListener('ytEvent', (d) => {
          if (cancelled || !d) return;
          if (d.type === 'ready') {
            stateRef.current.ready = true;
            stateRef.current.readyState = 4;
            if (Number(d.duration) > 0) stateRef.current.duration = Number(d.duration);
            if (autoPlay) {
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              emit('playing');
              cbsRef.current.onPlaying?.();
            }
            emit('loadedmetadata');
            emit('canplay');
          } else if (d.type === 'state') {
            if (Number(d.duration) > 0) stateRef.current.duration = Number(d.duration);
            if (Number(d.currentTime) >= 0) stateRef.current.currentTime = Number(d.currentTime);
            if (d.state === 'playing') {
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              stateRef.current.readyState = 4;
              emit('playing');
              emit('play');
              cbsRef.current.onPlaying?.();
            } else if (d.state === 'paused') {
              stateRef.current.paused = true;
              stateRef.current.isPlayingNow = false;
              emit('pause');
              cbsRef.current.onPause?.();
            } else if (d.state === 'buffering') {
              if (!stateRef.current.isPlayingNow) {
                emit('waiting');
                cbsRef.current.onWaiting?.();
              }
            } else if (d.state === 'ended') {
              stateRef.current.paused = true;
              stateRef.current.isPlayingNow = false;
              emit('ended');
              cbsRef.current.onEnded?.();
            }
          } else if (d.type === 'time') {
            const ct = Number(d.currentTime) || 0;
            const dur = Number(d.duration) || 0;
            if (dur > 0) stateRef.current.duration = dur;
            if (Number(d.state) === 1 || ct > stateRef.current.currentTime + 0.05) {
              const wasNotPlaying = stateRef.current.paused || !stateRef.current.isPlayingNow;
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              stateRef.current.readyState = 4;
              if (wasNotPlaying) {
                emit('playing');
                emit('play');
                cbsRef.current.onPlaying?.();
              }
            }
            stateRef.current.currentTime = ct;
            emit('timeupdate');
            cbsRef.current.onTimeUpdate?.(ct, dur);
          } else if (d.type === 'qualities' && Array.isArray(d.levels)) {
            stateRef.current.qualities = d.levels.map((l) => l.id);
            stateRef.current.currentQuality = d.current || 'auto';
            cbsRef.current.onQualitiesChange?.(d.levels, d.current || 'auto');
            emit('qualitychange');
          } else if (d.type === 'error') {
            const code = d.code || 'error';
            stateRef.current.paused = true;
            stateRef.current.isPlayingNow = false;
            stateRef.current.readyState = 0;
            emit('error');
            cbsRef.current.onError?.(code);
          } else if (d.type === 'switchSource') {
            cbsRef.current.onSwitchSource?.();
          } else if (d.type === 'selectSource') {
            cbsRef.current.onSelectSourceUrl?.(d.url || '');
          } else if (d.type === 'selectServer') {
            cbsRef.current.onSelectServer?.(d.serverId || '');
          } else if (d.type === 'nextEpisode') {
            cbsRef.current.onNextEpisode?.();
          } else if (d.type === 'closed') {
            cbsRef.current.onClose?.(d.reason || 'back');
          } else if (d.type === 'diag') {
            cbsRef.current.onDiag?.(d.kind || 'diag', d.message || '');
          }
        });

        await YouTubePlayer.open({
          videoId,
          title: initMetaRef.current.title || 'YouTube',
          autoPlay: Boolean(autoPlay),
          startAt: 0,
          hasAlternatives: Boolean(initMetaRef.current.hasAlternatives),
          hasNextEpisode: Boolean(initMetaRef.current.hasNextEpisode),
          sources: Array.isArray(initMetaRef.current.sources) ? initMetaRef.current.sources : [],
          servers: Array.isArray(initMetaRef.current.servers) ? initMetaRef.current.servers : []
        });
      } catch (err) {
        if (!cancelled) {
          console.warn('Native YouTubePlayerPlugin unavailable, falling back to web iframe:', err);
          setNativeFallbackToWeb(true);
        }
      }
    })();

    return () => {
      cancelled = true;
      try { listenerHandle?.remove?.(); } catch {}
      YouTubePlayer.close().catch(() => {});
    };
  }, [nativeActive, videoId, autoPlay]);

  // Push live-discovered sources & servers to the open native YouTube player without reloading video.
  const metaSyncKey = `${(sources || []).map((s) => `${s.url}:${s.current ? 1 : 0}`).join('|')}__${(servers || []).map((sv) => `${sv.id}:${sv.label}:${sv.active ? 1 : 0}`).join('|')}`;
  useEffect(() => {
    if (!nativeActive || !videoId) return;
    if (typeof YouTubePlayer.updateMeta !== 'function') return;
    YouTubePlayer.updateMeta({
      sources: Array.isArray(sources) ? sources : [],
      servers: Array.isArray(servers) ? servers : []
    }).catch(() => {});
  }, [nativeActive, videoId, metaSyncKey]);

  // =========================================================================
  // Web / Desktop Path: official IFrame API (ZERO overlays inside!)
  // =========================================================================
  useEffect(() => {
    if (nativeActive) return undefined;
    if (!videoId || !hostRef.current) return undefined;
    let cancelled = false;
    stateRef.current.ready = false;
    stateRef.current.readyState = 0;

    const mountEl = document.createElement('div');
    mountEl.style.width = '100%';
    mountEl.style.height = '100%';
    hostRef.current.innerHTML = '';
    hostRef.current.appendChild(mountEl);

    let pollTimer = 0;
    const hardenIframe = (iframeEl) => {
      if (!iframeEl) return;
      try {
        iframeEl.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
        iframeEl.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
        iframeEl.style.width = '100%';
        iframeEl.style.height = '100%';
        iframeEl.style.border = '0';
        iframeEl.style.display = 'block';
      } catch {}
    };
    const mo = new MutationObserver(() => {
      const f = hostRef.current?.querySelector('iframe');
      if (f) hardenIframe(f);
    });
    mo.observe(hostRef.current, { childList: true, subtree: true });

    loadYouTubeApi().then((YT) => {
      if (cancelled) return;
      const appOrigin = (typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin))
        ? window.location.origin
        : 'https://soulstash.onrender.com';
      ytRef.current = new YT.Player(mountEl, {
        videoId,
        width: '100%',
        height: '100%',
        host: 'https://www.youtube.com',
        playerVars: {
          autoplay: autoPlay ? 1 : 0,
          enablejsapi: 1,
          controls: 0,
          playsinline: 1,
          rel: 0,
          origin: appOrigin
        },
        events: {
          onReady: (ev) => {
            if (cancelled) return;
            stateRef.current.ready = true;
            stateRef.current.readyState = 4;
            hardenIframe(ev.target.getIframe?.() || hostRef.current?.querySelector('iframe'));
            try {
              const dur = Number(ev.target.getDuration?.() || 0);
              if (dur > 0) stateRef.current.duration = dur;
              ev.target.setVolume?.(Math.round(stateRef.current.volume * 100));
              if (autoPlay) ev.target.playVideo?.();
            } catch {}
            emit('loadedmetadata');
            emit('canplay');
            if (autoPlay) {
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              emit('playing');
              cbsRef.current.onPlaying?.();
            }
          },
          onStateChange: (ev) => {
            if (cancelled) return;
            const YTState = YT.PlayerState;
            const s = ev.data;
            if (s === YTState.PLAYING) {
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              stateRef.current.readyState = 4;
              try { stateRef.current.duration = Number(ev.target.getDuration?.() || stateRef.current.duration); } catch {}
              emit('playing');
              emit('play');
              cbsRef.current.onPlaying?.();
            } else if (s === YTState.PAUSED) {
              stateRef.current.paused = true;
              stateRef.current.isPlayingNow = false;
              emit('pause');
              cbsRef.current.onPause?.();
            } else if (s === YTState.BUFFERING) {
              if (!stateRef.current.isPlayingNow) {
                emit('waiting');
                cbsRef.current.onWaiting?.();
              }
            } else if (s === YTState.ENDED) {
              stateRef.current.paused = true;
              stateRef.current.isPlayingNow = false;
              if (stateRef.current.loop) {
                try { ev.target.seekTo?.(0, true); ev.target.playVideo?.(); } catch {}
              } else {
                emit('ended');
                cbsRef.current.onEnded?.();
              }
            }
          },
          onError: (ev) => {
            if (cancelled) return;
            const code = ev?.data || 'error';
            stateRef.current.paused = true;
            stateRef.current.isPlayingNow = false;
            stateRef.current.readyState = 0;
            emit('error');
            cbsRef.current.onError?.(code);
          }
        }
      });

      pollTimer = window.setInterval(() => {
        if (cancelled || !ytRef.current || !stateRef.current.ready) return;
        try {
          const ct = Number(ytRef.current.getCurrentTime?.() || 0);
          const dur = Number(ytRef.current.getDuration?.() || 0);
          const ps = Number(ytRef.current.getPlayerState?.());
          if (dur > 0) stateRef.current.duration = dur;
          const prevCt = stateRef.current.currentTime;
          const advancing = ct > prevCt + 0.04;
          if (ps === 1 || advancing) {
            const wasNotPlaying = stateRef.current.paused || !stateRef.current.isPlayingNow;
            stateRef.current.paused = false;
            stateRef.current.isPlayingNow = true;
            stateRef.current.readyState = 4;
            if (wasNotPlaying) {
              emit('playing');
              emit('play');
              cbsRef.current.onPlaying?.();
            }
          }
          if (Math.abs(ct - prevCt) >= 0.4 || (dur > 0 && Math.abs(dur - stateRef.current.duration) > 0.5)) {
            stateRef.current.currentTime = ct;
            emit('timeupdate');
            cbsRef.current.onTimeUpdate?.(ct, dur);
          }
        } catch {}
      }, 500);
    }).catch(() => {
      if (!cancelled) cbsRef.current.onError?.('api_load_failed');
    });

    return () => {
      cancelled = true;
      mo.disconnect();
      window.clearInterval(pollTimer);
      try { ytRef.current?.destroy?.(); } catch {}
      ytRef.current = null;
      if (hostRef.current) hostRef.current.innerHTML = '';
    };
  }, [nativeActive, videoId, autoPlay]);

  return (
    <div className="relative h-full w-full bg-black overflow-hidden">
      {!nativeActive ? (
        <div
          ref={hostRef}
          className="h-full w-full origin-center transition-transform duration-150"
          style={style}
        />
      ) : null}
    </div>
  );
});
