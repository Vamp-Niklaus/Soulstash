import { registerPlugin } from '@capacitor/core';

export const LibVlcPlayer = registerPlugin('LibVlcPlayer');

let nextVlcSessionId = 50000;

/**
 * Stremio-style embedded LibVLC adapter matching exoAdapter's HTMLVideoElement interface.
 * Renders behind the exact same transparent Capacitor WebView Kartoons UI.
 */
export function createVlcVideoAdapter({
  url,
  startAtSec = 0,
  aspect = 'contain',
  onTracks = null,
  onError = null,
  onPlaying = null,
  onTimeUpdate = null,
  onPause = null,
  onEnded = null
} = {}) {
  const sessionId = nextVlcSessionId++;
  let disposed = false;
  let paused = false;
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
      if (on) {
        document.documentElement.classList.add('exo-active');
        document.body.classList.add('exo-active');
      } else {
        document.documentElement.classList.remove('exo-active');
        document.body.classList.remove('exo-active');
      }
    } catch {}
  };

  const adapter = {
    __isExoAdapter: true,
    __isVlcAdapter: true,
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
      if (!disposed) LibVlcPlayer.seekTo({ sec }).catch(() => {});
    },
    get duration() { return duration; },
    get volume() { return volume; },
    set volume(val) {
      volume = Math.max(0, Math.min(1, Number(val) || 0));
      emit('volumechange');
      if (!disposed) LibVlcPlayer.setVolume({ volume, muted }).catch(() => {});
    },
    get muted() { return muted; },
    set muted(val) {
      muted = Boolean(val);
      emit('volumechange');
      if (!disposed) LibVlcPlayer.setVolume({ volume, muted }).catch(() => {});
    },
    get playbackRate() { return playbackRate; },
    set playbackRate(val) {
      playbackRate = Math.max(0.25, Math.min(3, Number(val) || 1));
      emit('ratechange');
      if (!disposed) LibVlcPlayer.setSpeed({ rate: playbackRate }).catch(() => {});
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
      return { length: bufferedEnd > 0 ? 1 : 0, start: () => 0, end: () => bufferedEnd };
    },
    play() {
      if (disposed) return Promise.resolve();
      paused = false;
      emit('play');
      LibVlcPlayer.play().catch(() => {});
      return Promise.resolve();
    },
    pause() {
      if (disposed) return;
      paused = true;
      emit('pause');
      onPause?.();
      LibVlcPlayer.pause().catch(() => {});
    },
    load() {},
    focus() {},
    setAspect(mode) {
      if (!disposed) LibVlcPlayer.setAspect({ mode }).catch(() => {});
    },
    selectAudioTrack(groupIndex, trackIndex) {
      if (disposed) return Promise.resolve();
      return LibVlcPlayer.selectAudioTrack({ groupIndex, trackIndex });
    },
    selectSubtitleTrack(groupIndex, trackIndex) {
      if (disposed) return Promise.resolve();
      return LibVlcPlayer.selectSubtitleTrack({ groupIndex, trackIndex });
    },
    getTracksInfo() { return tracksInfo; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    removeAttribute() {},
    async destroy() {
      if (disposed) return;
      disposed = true;
      applyTransparent(false);
      for (const h of subHandles) { try { await h.remove(); } catch {} }
      subHandles = [];
      listeners.clear();
      try { await LibVlcPlayer.stop(); } catch {}
    }
  };

  const init = async () => {
    try {
      const hState = await LibVlcPlayer.addListener('vlcState', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        const wasPaused = paused;
        const prevReady = readyState;
        const isSeekGrace = Date.now() < seekPendingUntil;
        if (!isSeekGrace && Number.isFinite(ev.position)) currentTime = Math.max(0, Number(ev.position));
        if (Number.isFinite(ev.duration) && ev.duration > 0) duration = Number(ev.duration);
        if (Number.isFinite(ev.buffered)) bufferedEnd = Math.max(0, Number(ev.buffered));
        if (Number(ev.videoWidth) > 0) videoWidth = Number(ev.videoWidth);
        if (Number(ev.videoHeight) > 0) videoHeight = Number(ev.videoHeight);

        if (ev.state === 'ready') {
          readyState = 4;
          if (prevReady < 1) emit('loadedmetadata');
          if (prevReady < 4) emit('canplay');
          if (isSeekGrace && ev.playing) {
            seekPendingUntil = 0;
            emit('seeked');
          }
          if (ev.playing) {
            paused = false;
            emit('playing');
            onPlaying?.(adapter);
          } else if (!ev.playWhenReady) {
            paused = true;
            if (!wasPaused) { emit('pause'); onPause?.(); }
          }
        } else if (ev.state === 'buffering' && ev.playWhenReady && !paused) {
          emit('waiting');
        } else if (ev.state === 'ended') {
          paused = true;
          emit('ended');
          onEnded?.();
        }
        emit('timeupdate');
        onTimeUpdate?.(adapter);
      });

      const hTracks = await LibVlcPlayer.addListener('vlcTracks', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        tracksInfo = {
          audioTracks: Array.isArray(ev.audioTracks) ? ev.audioTracks : [],
          subtitleTracks: Array.isArray(ev.subtitleTracks) ? ev.subtitleTracks : [],
          video: ev.video || {},
          warnings: []
        };
        onTracks?.(tracksInfo);
      });

      const hErr = await LibVlcPlayer.addListener('vlcError', (ev) => {
        if (disposed || !ev || Number(ev.sessionId) !== sessionId) return;
        lastError = { code: 2, message: ev.message || 'LibVLC playback failed', stage: ev.stage || 'vlc_error' };
        paused = true;
        emit('error');
        onError?.(ev);
      });

      subHandles = [hState, hTracks, hErr];
      if (disposed) {
        for (const h of subHandles) { try { await h.remove(); } catch {} }
        return;
      }

      applyTransparent(true);
      await LibVlcPlayer.load({ url, startAtSec: currentTime, sessionId, aspect });
    } catch (err) {
      if (!disposed) {
        applyTransparent(false);
        onError?.({ sessionId, stage: 'vlc_error', message: String(err?.message || err || 'LibVLC failed') });
      }
    }
  };

  init();
  return adapter;
}
