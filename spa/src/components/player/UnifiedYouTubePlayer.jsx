// Clean, production-grade YouTube IFrame API adapter exposing an HTML5 <video>-compatible shim
// so DirectVideoControls can drive YouTube trailers/embeds with Soulstash's own UI & TV D-pad!
//
// Fixes applied over naive samples:
//   - Correct API URL: https://www.youtube.com/iframe_api (module-level singleton promise)
//   - Imperative child <div> inside containerRef so React never fights YT.Player.destroy()
//   - Ref-backed event listeners & interval (no interval churn)
//   - onError handling for 101 / 105 / 150 / 153 with Watch-on-YouTube fallback
//   - pointer-events-none on iframe so taps/clicks always hit Soulstash's overlay

import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';

const REMOTE_WRAPPER_URL = 'https://soulstash.onrender.com/youtube-embed.html';
let remoteWrapperConfirmed = false;
function checkRemoteWrapperAvailable() {
  if (!Capacitor.isNativePlatform()) return Promise.resolve(false);
  // Only cache TRUE so a transient offline/deploy check never disables the wrapper for the whole session.
  if (remoteWrapperConfirmed) return Promise.resolve(true);
  const ctrl = new AbortController();
  const t = window.setTimeout(() => ctrl.abort(), 3500);
  return fetch(REMOTE_WRAPPER_URL, { signal: ctrl.signal, cache: 'no-store' })
    .then((r) => (r.ok ? r.text() : ''))
    .then((txt) => {
      const ok = txt.includes('ss-yt-wrapper');
      if (ok) remoteWrapperConfirmed = true;
      return ok;
    })
    .catch(() => false)
    .finally(() => window.clearTimeout(t));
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
  { url, autoPlay = true, style, onPlaying, onPause, onTimeUpdate, onEnded, onWaiting, onError, onQualitiesChange },
  ref
) {
  const hostRef = useRef(null);
  const ytRef = useRef(null);
  const wrapperIframeRef = useRef(null);
  const listenersRef = useRef(new Map());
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
  const cbsRef = useRef({ onPlaying, onPause, onTimeUpdate, onEnded, onWaiting, onError, onQualitiesChange });
  cbsRef.current = { onPlaying, onPause, onTimeUpdate, onEnded, onWaiting, onError, onQualitiesChange };
  const [ytError, setYtError] = useState('');
  const [useRemoteWrapper, setUseRemoteWrapper] = useState(false);
  const [wrapperChecked, setWrapperChecked] = useState(() => !Capacitor.isNativePlatform());
  const videoId = extractYouTubeVideoId(url);

  const sendToWrapper = (cmd, payload = {}) => {
    try {
      wrapperIframeRef.current?.contentWindow?.postMessage(
        { target: 'ss-yt-wrapper', cmd, ...payload },
        'https://soulstash.onrender.com'
      );
    } catch {}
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

  const emit = (type) => {
    const ev = { type, target: shimRef.current, currentTarget: shimRef.current };
    const set = listenersRef.current.get(type);
    if (set) {
      for (const fn of Array.from(set)) {
        try { fn(ev); } catch {}
      }
    }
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
        if (wrapperIframeRef.current) sendToWrapper('seek', { time: t });
        else try { ytRef.current?.seekTo?.(t, true); } catch {}
        emit('timeupdate');
      },
      get duration() { return stateRef.current.duration || 0; },
      get volume() { return stateRef.current.volume; },
      set volume(val) {
        const v = Math.max(0, Math.min(1, Number(val)));
        stateRef.current.volume = v;
        if (wrapperIframeRef.current) sendToWrapper('volume', { value: v });
        else try { ytRef.current?.setVolume?.(Math.round(v * 100)); } catch {}
        emit('volumechange');
      },
      get muted() { return stateRef.current.muted; },
      set muted(val) {
        const m = Boolean(val);
        stateRef.current.muted = m;
        if (wrapperIframeRef.current) sendToWrapper('mute', { muted: m });
        else try { if (m) ytRef.current?.mute?.(); else ytRef.current?.unMute?.(); } catch {}
        emit('volumechange');
      },
      get playbackRate() { return stateRef.current.rate; },
      set playbackRate(val) {
        const r = Number(val) || 1;
        stateRef.current.rate = r;
        if (wrapperIframeRef.current) sendToWrapper('rate', { rate: r });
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
        if (wrapperIframeRef.current) {
          sendToWrapper('quality', { quality: nextQ });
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
      play() {
        if (wrapperIframeRef.current) sendToWrapper('play');
        else try { ytRef.current?.playVideo?.(); } catch {}
        stateRef.current.paused = false;
        emit('play');
        return Promise.resolve();
      },
      pause() {
        if (wrapperIframeRef.current) sendToWrapper('pause');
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

  // Detect whether https://soulstash.onrender.com/youtube-embed.html is live on native APK.
  // When live, YouTube sees a real public HTTPS origin & Referer (fixes 60s Error 5 / Error 153!).
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return undefined;
    let alive = true;
    checkRemoteWrapperAvailable().then((ok) => {
      if (!alive) return;
      setUseRemoteWrapper(Boolean(ok));
      setWrapperChecked(true);
    });
    return () => { alive = false; };
  }, []);

  // Receive relayed player events from the hosted youtube-embed.html wrapper
  useEffect(() => {
    if (!useRemoteWrapper || !videoId) return undefined;
    setYtError('');
    stateRef.current.ready = false;
    stateRef.current.readyState = 0;
    const onMsg = (ev) => {
      if (ev.origin !== 'https://soulstash.onrender.com') return;
      const d = ev.data;
      if (!d || d.source !== 'ss-yt-wrapper') return;
      if (d.type === 'ready') {
        stateRef.current.ready = true;
        stateRef.current.readyState = 4;
        if (Number(d.duration) > 0) stateRef.current.duration = Number(d.duration);
        sendToWrapper('volume', { value: stateRef.current.volume });
        if (stateRef.current.muted) sendToWrapper('mute', { muted: true });
        if (autoPlay) {
          stateRef.current.paused = false;
          stateRef.current.isPlayingNow = true;
          sendToWrapper('play');
          emit('playing');
          cbsRef.current.onPlaying?.();
        }
        emit('loadedmetadata');
        emit('canplay');
      } else if (d.type === 'state') {
        if (d.state === 'playing') {
          stateRef.current.paused = false;
          stateRef.current.isPlayingNow = true;
          stateRef.current.readyState = 4;
          if (Number(d.duration) > 0) stateRef.current.duration = Number(d.duration);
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
          if (stateRef.current.loop) {
            sendToWrapper('seek', { time: 0 });
            sendToWrapper('play');
          } else {
            emit('ended');
            cbsRef.current.onEnded?.();
          }
        }
      } else if (d.type === 'time') {
        const ct = Number(d.currentTime) || 0;
        const dur = Number(d.duration) || 0;
        if (dur > 0) stateRef.current.duration = dur;
        const advancing = ct > stateRef.current.currentTime + 0.04;
        if (Number(d.state) === 1 || advancing) {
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
        emit('canplay');
        emit('error');
        setYtError(`YouTube playback blocked (${code}).`);
        cbsRef.current.onError?.(code);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [useRemoteWrapper, videoId, autoPlay]);

  useEffect(() => {
    if (!wrapperChecked || useRemoteWrapper) return undefined;
    if (!videoId || !hostRef.current) return undefined;
    let cancelled = false;
    setYtError('');
    stateRef.current.ready = false;
    stateRef.current.readyState = 0;

    // Create imperative child <div> so React never fights YT.Player.destroy()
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
        iframeEl.setAttribute('tabindex', '-1');
        iframeEl.setAttribute('aria-hidden', 'true');
        iframeEl.style.pointerEvents = 'none';
        if (document.activeElement === iframeEl) {
          iframeEl.blur?.();
        }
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
          disablekb: 1,
          fs: 0,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
          cc_load_policy: 0,
          origin: appOrigin,
          widget_referrer: 'https://soulstash.onrender.com/'
        },
        events: {
          onReady: (ev) => {
            if (cancelled) return;
            stateRef.current.ready = true;
            stateRef.current.readyState = 4;
            hardenIframe(ev.target.getIframe?.() || hostRef.current?.querySelector('iframe'));
            try {
              ev.target.unloadModule?.('captions');
              ev.target.unloadModule?.('cc');
              ev.target.setOption?.('captions', 'track', {});
            } catch {}
            try {
              const dur = Number(ev.target.getDuration?.() || 0);
              if (dur > 0) stateRef.current.duration = dur;
              ev.target.setVolume?.(Math.round(stateRef.current.volume * 100));
              if (autoPlay) ev.target.playVideo?.();
            } catch {}
            syncQualities(ev.target);
            emit('loadedmetadata');
            emit('canplay');
            if (autoPlay) {
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              emit('playing');
              cbsRef.current.onPlaying?.();
            }
          },
          onPlaybackQualityChange: (ev) => {
            if (cancelled) return;
            syncQualities(ev.target);
          },
          onStateChange: (ev) => {
            if (cancelled) return;
            const YTState = YT.PlayerState;
            const s = ev.data;
            if (s === YTState.PLAYING) {
              stateRef.current.paused = false;
              stateRef.current.isPlayingNow = true;
              stateRef.current.readyState = 4;
              try {
                ev.target.unloadModule?.('captions');
                ev.target.unloadModule?.('cc');
                ev.target.setOption?.('captions', 'track', {});
              } catch {}
              try { stateRef.current.duration = Number(ev.target.getDuration?.() || stateRef.current.duration); } catch {}
              syncQualities(ev.target);
              emit('playing');
              emit('play');
              cbsRef.current.onPlaying?.();
            } else if (s === YTState.PAUSED) {
              stateRef.current.paused = true;
              stateRef.current.isPlayingNow = false;
              emit('pause');
              cbsRef.current.onPause?.();
            } else if (s === YTState.BUFFERING) {
              // Avoid flashing buffering spinner if time is already moving right now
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
            emit('canplay');
            emit('error');
            setYtError(`YouTube playback blocked (${code}).`);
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
          if (Math.abs(ct - prevCt) > 0.05 || (dur > 0 && Math.abs(dur - stateRef.current.duration) > 0.1)) {
            stateRef.current.currentTime = ct;
            emit('timeupdate');
            cbsRef.current.onTimeUpdate?.(ct, dur);
          }
          if (!stateRef.current.qualities.length || ps === 1) {
            syncQualities(ytRef.current);
          }
        } catch {}
      }, 250);
    }).catch((err) => {
      if (!cancelled) setYtError(err?.message || 'YouTube API failed');
    });

    return () => {
      cancelled = true;
      mo.disconnect();
      window.clearInterval(pollTimer);
      try { ytRef.current?.destroy?.(); } catch {}
      ytRef.current = null;
      if (hostRef.current) hostRef.current.innerHTML = '';
    };
  }, [videoId, wrapperChecked, useRemoteWrapper]);

  return (
    <div className="relative h-full w-full bg-black overflow-hidden">
      {/* pointer-events-none prevents YouTube's tap overlay from stealing focus from Soulstash controls */}
      {useRemoteWrapper && videoId ? (
        <div
          className="h-full w-full pointer-events-none origin-center transition-transform duration-150"
          style={style}
        >
          <iframe
            ref={wrapperIframeRef}
            src={`${REMOTE_WRAPPER_URL}?v=${encodeURIComponent(videoId)}&autoplay=${autoPlay ? '1' : '0'}`}
            allow="autoplay; encrypted-media; picture-in-picture"
            referrerPolicy="strict-origin-when-cross-origin"
            tabIndex={-1}
            aria-hidden="true"
            title="YouTube Player"
            className="h-full w-full border-0 pointer-events-none"
          />
        </div>
      ) : (
        <div
          ref={hostRef}
          className="h-full w-full pointer-events-none origin-center transition-transform duration-150"
          style={style}
        />
      )}
      {ytError ? (
        <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-end gap-2.5 bg-black/95 px-6 pb-20 sm:pb-28 text-center">
          <p className="text-sm text-amber-200">{ytError}</p>
          <a
            href={`https://www.youtube.com/watch?v=${videoId}`}
            target="_blank"
            rel="noreferrer"
            className="pointer-events-auto rounded-full bg-white px-4 py-1.5 text-xs font-semibold text-black hover:bg-white/90"
          >
            Watch on YouTube
          </a>
        </div>
      ) : null}
    </div>
  );
});
