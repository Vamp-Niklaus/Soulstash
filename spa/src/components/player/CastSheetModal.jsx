import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import {
  castDisconnect,
  castPause,
  castPlay,
  castSeek,
  castSetMuted,
  castSetSubtitle,
  castSetVolume,
  connectAndCast,
  discoverCastDevices,
  extractCastStreamParams,
  isNativeCastPlatform,
  openExternalUrl,
  openSystemCastSettings,
  triggerWebCast,
  useCastDevices,
  useCastState
} from './castService.js';
import { toast } from '../../utils/toast.js';

const pad = (n) => String(n).padStart(2, '0');
function fmtTime(sec) {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

export function CastIcon({ className = 'h-5 w-5', active = false }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 16.1A5 5 0 0 1 5.9 20" />
      <path d="M2 12.05A9 9 0 0 1 9.95 20" />
      <path d="M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6" />
      {active ? <circle cx="3" cy="19" r="2.2" fill="currentColor" stroke="none" /> : <line x1="2" y1="20" x2="2.01" y2="20" />}
    </svg>
  );
}

export function CastSheetModal({
  open,
  onClose,
  videoEl,
  streamUrl = '',
  title = '',
  subtitle = '',
  poster = '',
  currentTime = 0,
  subtitles = [],
  isYouTube = false,
  youtubeVideoId = '',
  onPauseLocal,
  onResumeLocalAt
}) {
  const castState = useCastState();
  const devices = useCastDevices();
  const isNative = isNativeCastPlatform();
  const [scanning, setScanning] = useState(false);
  const [connectingId, setConnectingId] = useState('');
  const [activeSubIdx, setActiveSubIdx] = useState(-1);
  const [scrubPos, setScrubPos] = useState(null);
  const [portalTarget, setPortalTarget] = useState(() => (
    typeof document !== 'undefined'
      ? (document.fullscreenElement || document.webkitFullscreenElement || document.body)
      : null
  ));
  const dialogRef = useRef(null);
  const prevFocusRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const syncPortal = () => {
      setPortalTarget(document.fullscreenElement || document.webkitFullscreenElement || document.body);
    };
    syncPortal();
    document.addEventListener('fullscreenchange', syncPortal);
    document.addEventListener('webkitfullscreenchange', syncPortal);
    return () => {
      document.removeEventListener('fullscreenchange', syncPortal);
      document.removeEventListener('webkitfullscreenchange', syncPortal);
    };
  }, [open]);

  const runScan = async () => {
    if (!isNative) return;
    setScanning(true);
    try {
      await discoverCastDevices();
    } catch (err) {
      toast(err?.message || 'Could not scan for TVs', 'error');
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    if (!open) return undefined;
    prevFocusRef.current = document.activeElement;
    const focusTimer = window.setTimeout(() => {
      const firstBtn = dialogRef.current?.querySelector('button:not(:disabled)');
      firstBtn?.focus?.({ preventScroll: true });
    }, 30);
    if (isNative && !castState.connected) {
      runScan();
    }
    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'GoBack') {
        e.preventDefault();
        e.stopPropagation();
        onClose?.();
      }
    };
    const onNativeBack = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      onClose?.();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('soulstash:native-back', onNativeBack, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('soulstash:native-back', onNativeBack, true);
      const prev = prevFocusRef.current;
      if (prev && typeof prev.focus === 'function' && prev.isConnected) {
        window.requestAnimationFrame(() => prev.focus({ preventScroll: true }));
      }
    };
  }, [open, isNative, castState.connected]);

  if (!open || !portalTarget) return null;

  const streamInfo = extractCastStreamParams(streamUrl);
  const streamFormatLabel = isYouTube
    ? 'YouTube'
    : streamInfo.mimeType === 'application/x-mpegURL' || /\.m3u8?(\?|$)/i.test(streamInfo.url)
      ? 'HLS'
      : /\.m3v(\?|$)/i.test(streamInfo.url)
        ? 'M3V'
        : streamInfo.mimeType === 'video/mp4' || /\.mp4(\?|$)/i.test(streamInfo.url)
          ? 'MP4'
          : streamInfo.mimeType === 'video/webm'
            ? 'WEBM'
            : streamInfo.mimeType === 'video/x-matroska'
              ? 'MKV'
              : '';

  const handleSelectDevice = async (dev) => {
    if (isYouTube) {
      toast('YouTube cannot be cast directly — use Screen Mirror below', 'info');
      return;
    }
    if (!streamUrl) {
      toast('Start playing a stream first', 'info');
      return;
    }
    setConnectingId(dev.id);
    try {
      onPauseLocal?.();
      await connectAndCast({
        deviceId: dev.id,
        protocol: dev.protocol,
        url: streamUrl,
        title,
        subtitle,
        poster,
        position: currentTime,
        subtitles
      });
      toast(`Casting to ${dev.name}`);
      onClose?.();
    } catch (err) {
      toast(err?.message || 'Cast failed', 'error');
    } finally {
      setConnectingId('');
    }
  };

  const handleDisconnect = async () => {
    try {
      const res = await castDisconnect();
      const resumeAt = Number(res?.lastPosition ?? castState.position ?? 0);
      onResumeLocalAt?.(resumeAt);
      toast('Disconnected from TV');
    } catch (err) {
      toast(err?.message || 'Could not disconnect', 'error');
    }
  };

  const handleWebCast = async () => {
    if (isYouTube && youtubeVideoId) {
      window.open(`https://www.youtube.com/watch?v=${encodeURIComponent(youtubeVideoId)}`, '_blank', 'noopener,noreferrer');
      return;
    }
    onPauseLocal?.();
    const res = await triggerWebCast({ videoEl, url: streamUrl, title, poster, position: currentTime });
    if (res?.ok) {
      toast('Cast connected');
      onClose?.();
    } else if (!res?.cancelled) {
      toast(res?.error || 'Could not start cast', 'error');
    }
  };

  const handleSystemCast = async () => {
    try {
      await openSystemCastSettings();
    } catch (err) {
      toast(err?.message || 'Could not open Cast settings', 'error');
    }
  };

  const shownPos = scrubPos !== null ? scrubPos : (Number(castState.position) || 0);
  const dur = Number(castState.duration) || 0;
  const isPlaying = castState.state === 'playing';
  const isBuffering = castState.state === 'buffering' || castState.state === 'connecting';

  return ReactDOM.createPortal(
    <div
      data-cast-modal="true"
      className="fixed inset-0 z-[2147483647] flex items-end justify-center bg-black/75 p-3 sm:items-center sm:p-6"
      style={{ backdropFilter: 'blur(6px)' }}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); onClose?.(); }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Cast to TV"
        className="w-full max-w-md overflow-hidden rounded-2xl border border-white/12 bg-[#14151a] text-white shadow-2xl"
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <CastIcon className={`h-5 w-5 shrink-0 ${castState.connected ? 'text-[#3b82f6]' : 'text-white/85'}`} active={castState.connected} />
            <h2 className="truncate text-sm font-semibold">
              {castState.connected ? `Casting to ${castState.deviceName}` : 'Cast to TV'}
            </h2>
            {streamFormatLabel ? (
              <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white/75">
                {streamFormatLabel}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close cast menu"
            className="flex h-8 w-8 items-center justify-center rounded-full text-white/65 hover:bg-white/10 hover:text-white"
          >
            <i className="fas fa-times text-xs" />
          </button>
        </div>

        {castState.connected ? (
          <div className="space-y-4 p-4">
            <div className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3">
              {poster ? (
                <img src={poster} alt="" className="h-14 w-10 shrink-0 rounded-md object-cover bg-white/5" />
              ) : null}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-white">{castState.title || title || 'Playing on TV'}</div>
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-white/60">
                  <span className="rounded bg-[#3b82f6]/20 px-1.5 py-0.5 text-[10px] font-medium uppercase text-[#93c5fd]">
                    {castState.protocol === 'dlna' ? 'DLNA' : 'Chromecast'}
                  </span>
                  <span>{isBuffering ? 'Buffering…' : isPlaying ? 'Playing' : castState.state === 'paused' ? 'Paused' : castState.state}</span>
                </div>
              </div>
            </div>

            {castState.error ? (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {castState.error}
              </div>
            ) : null}

            <div className="space-y-1.5">
              <input
                type="range"
                min={0}
                max={dur > 0 ? dur : Math.max(shownPos, 1)}
                value={Math.min(shownPos, dur > 0 ? dur : Math.max(shownPos, 1))}
                onChange={(e) => setScrubPos(Number(e.target.value))}
                onMouseUp={() => {
                  if (scrubPos !== null) castSeek(scrubPos);
                  setScrubPos(null);
                }}
                onTouchEnd={() => {
                  if (scrubPos !== null) castSeek(scrubPos);
                  setScrubPos(null);
                }}
                className="w-full accent-[#3b82f6]"
              />
              <div className="flex justify-between text-[11px] font-mono text-white/55">
                <span>{fmtTime(shownPos)}</span>
                <span>{dur > 0 ? fmtTime(dur) : '--:--'}</span>
              </div>
            </div>

            <div className="flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => castSeek(Math.max(0, shownPos - 10))}
                className="flex h-10 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] px-4 text-xs font-medium hover:bg-white/15"
              >
                -10s
              </button>
              <button
                type="button"
                onClick={() => (isPlaying ? castPause() : castPlay())}
                className="flex h-12 w-12 items-center justify-center rounded-full bg-[#3b82f6] text-white shadow-lg hover:bg-[#60a5fa]"
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                <i className={`fas ${isPlaying ? 'fa-pause' : 'fa-play'} text-sm`} />
              </button>
              <button
                type="button"
                onClick={() => castSeek(dur > 0 ? Math.min(dur, shownPos + 10) : shownPos + 10)}
                className="flex h-10 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] px-4 text-xs font-medium hover:bg-white/15"
              >
                +10s
              </button>
            </div>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => castSetMuted(!castState.muted)}
                aria-label={castState.muted ? 'Unmute TV' : 'Mute TV'}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-white/80 hover:bg-white/15"
              >
                <i className={`fas ${castState.muted ? 'fa-volume-mute' : 'fa-volume-up'} text-xs`} />
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={castState.muted ? 0 : (Number(castState.volume) ?? 1)}
                onChange={(e) => castSetVolume(Number(e.target.value))}
                className="flex-1 accent-white"
              />
            </div>

            {castState.protocol === 'chromecast' && Array.isArray(subtitles) && subtitles.length > 0 ? (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-white/50">TV Subtitles</div>
                <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                  <button
                    type="button"
                    onClick={() => { setActiveSubIdx(-1); castSetSubtitle(-1); }}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium ${activeSubIdx === -1 ? 'bg-[#3b82f6] text-white' : 'bg-white/10 text-white/75'}`}
                  >
                    Off
                  </button>
                  {subtitles.slice(0, 12).map((sub, idx) => (
                    <button
                      key={`${sub.url}-${idx}`}
                      type="button"
                      onClick={() => { setActiveSubIdx(idx); castSetSubtitle(idx); }}
                      className={`rounded-full px-2.5 py-1 text-[11px] font-medium ${activeSubIdx === idx ? 'bg-[#3b82f6] text-white' : 'bg-white/10 text-white/75'}`}
                    >
                      {sub.label || `Sub ${idx + 1}`}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <button
              type="button"
              onClick={handleDisconnect}
              className="w-full rounded-xl border border-red-500/35 bg-red-500/15 py-2.5 text-xs font-semibold text-red-200 hover:bg-red-500/25"
            >
              Disconnect & Continue on Phone
            </button>
          </div>
        ) : (
          <div className="space-y-3 p-4">
            {isYouTube ? (
              <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100">
                <p>YouTube casts best from the official YouTube app, or mirror your screen below.</p>
                {youtubeVideoId ? (
                  <button
                    type="button"
                    onClick={() => openExternalUrl(`https://www.youtube.com/watch?v=${encodeURIComponent(youtubeVideoId)}`)}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-red-600 py-2 text-xs font-semibold text-white hover:bg-red-500"
                  >
                    <i className="fab fa-youtube text-sm" />
                    <span>Open in YouTube App to Cast</span>
                  </button>
                ) : null}
              </div>
            ) : null}
            {castState.error && !castState.connected ? (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {castState.error}
              </div>
            ) : null}

            {isNative ? (
              <>
                {!castState.isWifi ? (
                  <div className="rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-white/70">
                    Connect to Wi-Fi on the same network as your TV to discover Chromecast & DLNA devices.
                  </div>
                ) : null}

                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-white/50">
                    Nearby TVs {scanning ? '(Scanning…)' : ''}
                  </span>
                  <button
                    type="button"
                    onClick={runScan}
                    disabled={scanning}
                    className="text-xs font-medium text-[#93c5fd] hover:text-white disabled:opacity-40"
                  >
                    {scanning ? 'Scanning...' : 'Refresh'}
                  </button>
                </div>

                <div className="max-h-56 space-y-1.5 overflow-y-auto">
                  {devices.length ? devices.map((dev) => (
                    <button
                      key={dev.id}
                      type="button"
                      disabled={Boolean(connectingId)}
                      onClick={() => handleSelectDevice(dev)}
                      className="flex w-full items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2.5 text-left transition-colors hover:border-[#3b82f6]/60 hover:bg-white/[0.08] disabled:opacity-50"
                    >
                      <CastIcon className="h-5 w-5 shrink-0 text-[#93c5fd]" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-white">{dev.name}</div>
                        <div className="truncate text-[11px] text-white/50">{dev.subtitle}</div>
                      </div>
                      <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium uppercase text-white/70">
                        {connectingId === dev.id ? 'Connecting' : (dev.protocol === 'dlna' ? 'DLNA' : 'Cast')}
                      </span>
                    </button>
                  )) : (
                    <div className="rounded-xl border border-dashed border-white/10 px-3 py-5 text-center text-xs text-white/55">
                      {scanning ? 'Searching for Chromecast, Google TV, and DLNA TVs…' : 'No Chromecast or DLNA TVs found yet.'}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleSystemCast}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/[0.07] py-2.5 text-xs font-semibold text-white hover:bg-white/[0.13]"
                >
                  <i className="fas fa-tv text-xs text-white/80" />
                  <span>Screen Mirror (System Cast / Miracast)</span>
                </button>
              </>
            ) : (
              <div className="space-y-2.5">
                <p className="text-xs text-white/65">
                  Cast directly from Chrome, Edge, or Safari (AirPlay) to a TV on the same Wi-Fi.
                </p>
                <button
                  type="button"
                  onClick={handleWebCast}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#3b82f6] py-2.5 text-xs font-semibold text-white hover:bg-[#60a5fa]"
                >
                  <CastIcon className="h-4 w-4" />
                  <span>{isYouTube ? 'Open on YouTube' : 'Choose Cast Device'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>,
    portalTarget
  );
}
