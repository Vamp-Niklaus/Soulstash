import { Capacitor, registerPlugin } from '@capacitor/core';

export const ExoPlayer = registerPlugin('ExoPlayer');

export function isNativeExoAvailable() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

let nextSessionId = 1;

/**
 * Lightweight HTMLVideoElement-compatible adapter backed by Android Media3 ExoPlayer.
 * Lets DirectVideoControls keep 100% of its existing Kartoons UI over native MKV/MP4/HDR playback.
 */
export function createExoVideoAdapter({
  url,
  startAtSec = 0,
  aspect = 'contain',
  onTracks = null,
  onWarnings = null,
  onError = null,
  onRetry = null,
  onPlaying = null,
  onTimeUpdate = null,
  onPause = null,
  onEnded = null
} = {}) {
  const sessionId = nextSessionId++;
  let disposed = false;
  let paused = false;
  let playWhenReady = true;
  let currentTime = Math.max(0, Number(startAtSec) || 0);
  let duration = 0;
  let bufferedEnd = 0;
  let volume = 1;
  let muted = false;
  let playbackRate = 1;
  let readyState = 0;
  let videoWidth = 0;
  let videoHeight = 0;
  let lastError = null;
  let seekPendingUntil = 0;
  let startedOnce = false;
  let listeners = new Map();
  let subHandles = [];
  let tracksInfo = { audioTracks: [], subtitleTracks: [], video: {}, warnings: [] };

  const emit = (type) => {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try { fn({ type, target: adapter, currentTarget: adapter }); } catch {}
    }
  };

  const applyTransparent = (on) => {
    try {
      const root = document.documentElement;
      if (on) {
        root.classList.add('exo-active');
        document.body.classList.add('exo-active');
      } else {
        root.classList.remove('exo-active');
        document.body.classList.remove('exo-active');
      }
    } catch {}
  };

  const adapter = {
    __isExoAdapter: true,
    sessionId,
    get paused() { return paused; },
    get ended() { return duration > 0 && currentTime >= duration - 0.5 && paused; },
    get currentTime() { return currentTime; },
    set currentTime(val) {
      const sec = Math.max(0, Number(val) || 0);
      currentTime = sec;
      seekPendingUntil = Date.now() + 900;
      emit('seeking');
      emit('timeupdate');
      if (!disposed) {
        ExoPlayer.seekTo({ sec }).catch(() => {});
      }
    },
    get duration() { return duration; },
    get volume() { return volume; },
    set volume(val) {
      volume = Math.max(0, Math.min(1, Number(val) || 0));
      emit('volumechange');
      if (!disposed) ExoPlayer.setVolume({ volume, muted }).catch(() => {});
    },
    get muted() { return muted; },
    set muted(val) {
      muted = Boolean(val);
      emit('volumechange');
      if (!disposed) ExoPlayer.setVolume({ volume, muted }).catch(() => {});
    },
    get playbackRate() { return playbackRate; },
    set playbackRate(val) {
      playbackRate = Math.max(0.25, Math.min(3, Number(val) || 1));
      emit('ratechange');
      if (!disposed) ExoPlayer.setSpeed({ rate: playbackRate }).catch(() => {});
    },
    get loop() { return false; },
    set loop(_v) {},
    get readyState() { return readyState; },
    get networkState() { return disposed ? 0 : 2; },
    get videoWidth() { return videoWidth; },
    get videoHeight() { return videoHeight; },
    get error() { return lastError; },
    get currentSrc() { return url || ''; },
    get src() { return url || ''; },
    get style() {
      return {
        get objectFit() { return 'contain'; },
        set objectFit(v) { adapter.setAspect(v); }
      };
    },
    get buffered() {
      return {
        length: bufferedEnd > 0 ? 1 : 0,
        start: () => 0,
        end: () => bufferedEnd
      };
    },
    play() {
      if (disposed) return Promise.resolve();
      // Instant optimistic UI response
      paused = false;
      playWhenReady = true;
      emit('play');
      ExoPlayer.play().catch(() => {});
      return Promise.resolve();
    },
    pause() {
      if (disposed) return;
      // Instant optimistic UI response (spinner clears immediately!)
      paused = true;
      playWhenReady = false;
      emit('pause');
      onPause?.();
      ExoPlayer.pause().catch(() => {});
    },
    load() {},
    focus() {},
    setAspect(mode) {
      if (!disposed) ExoPlayer.setAspect({ mode }).catch(() => {});
    },
    selectAudioTrack(groupIndex, trackIndex) {
      if (disposed) return Promise.resolve();
      return ExoPlayer.selectAudioTrack({ groupIndex, trackIndex });
    },
    selectSubtitleTrack(groupIndex, trackIndex) {
      if (disposed) return Promise.resolve();
      return ExoPlayer.selectSubtitleTrack({ groupIndex, trackIndex });
    },
    getTracksInfo() {
      return tracksInfo;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    removeAttribute() {},
    async destroy() {
      if (disposed) return;
      disposed = true;
      applyTransparent(false);
      for (const h of subHandles) {
        try { await h.remove(); } catch {}
      }
      subHandles = [];
      listeners.clear();
      try { await ExoPlayer.stop(); } catch {}
    }
  };

  const init = async () => {
    try {
      const hState = await ExoPlayer.addListener('exoState', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        const wasPaused = paused;
        const prevReady = readyState;
        const st = ev.state;
        const isSeekGrace = Date.now() < seekPendingUntil;
        if (!isSeekGrace && Number.isFinite(ev.position)) {
          currentTime = Math.max(0, Number(ev.position));
        }
        if (Number.isFinite(ev.duration) && ev.duration > 0) {
          duration = Number(ev.duration);
        }
        if (Number.isFinite(ev.buffered)) {
          bufferedEnd = Math.max(0, Number(ev.buffered));
        }
        if (Number(ev.videoWidth) > 0) videoWidth = Number(ev.videoWidth);
        if (Number(ev.videoHeight) > 0) videoHeight = Number(ev.videoHeight);
        playWhenReady = Boolean(ev.playWhenReady);

        if (st === 'ready') {
          readyState = 4;
          if (prevReady < 1) emit('loadedmetadata');
          if (prevReady < 4) emit('canplay');
          if (isSeekGrace && ev.playing) {
            seekPendingUntil = 0;
            emit('seeked');
          }
          if (ev.playing) {
            paused = false;
            if (!startedOnce) {
              startedOnce = true;
            }
            emit('playing');
            onPlaying?.(adapter);
          } else if (!ev.playWhenReady) {
            paused = true;
            if (!wasPaused) {
              emit('pause');
              onPause?.();
            }
          }
        } else if (st === 'buffering') {
          // Only signal waiting when playback SHOULD be running (never while paused!)
          if (ev.playWhenReady && !paused) {
            emit('waiting');
          }
          if (!ev.playWhenReady) {
            paused = true;
            if (!wasPaused) {
              emit('pause');
              onPause?.();
            }
          }
        } else if (st === 'ended') {
          paused = true;
          emit('ended');
          onEnded?.();
        }
        emit('timeupdate');
        onTimeUpdate?.(adapter);
      });

      const hTracks = await ExoPlayer.addListener('exoTracks', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        tracksInfo = {
          engine: ev.engine || 'exoplayer',
          audioTracks: Array.isArray(ev.audioTracks) ? ev.audioTracks : [],
          subtitleTracks: Array.isArray(ev.subtitleTracks) ? ev.subtitleTracks : [],
          video: ev.video || {},
          warnings: Array.isArray(ev.warnings) ? ev.warnings : [],
          ffmpegAudioAvailable: Boolean(ev.ffmpegAudioAvailable),
          deviceAc3Supported: Boolean(ev.deviceAc3Supported),
          deviceEac3Supported: Boolean(ev.deviceEac3Supported)
        };
        onTracks?.(tracksInfo);
        if (tracksInfo.warnings.length > 0) {
          onWarnings?.(tracksInfo.warnings, tracksInfo);
        }
      });

      const hErr = await ExoPlayer.addListener('exoError', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        lastError = { code: ev.isFormatError ? 4 : 2, message: ev.message || 'Playback error', stage: ev.stage || 'playback_error' };
        paused = true;
        emit('error');
        onError?.(ev);
      });

      const hRetry = await ExoPlayer.addListener('exoRetry', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        onRetry?.(ev);
      });

      subHandles = [hState, hTracks, hErr, hRetry];
      if (disposed) {
        for (const h of subHandles) { try { await h.remove(); } catch {} }
        return;
      }

      applyTransparent(true);
      await ExoPlayer.load({ url, startAtSec: currentTime, sessionId, aspect });
    } catch (err) {
      if (!disposed) {
        applyTransparent(false);
        onError?.({ sessionId, stage: 'local_proxy_error', message: String(err?.message || err || 'ExoPlayer failed'), isFormatError: false });
      }
    }
  };

  init();
  return adapter;
}
