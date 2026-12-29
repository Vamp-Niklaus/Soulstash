import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import {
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

/**
 * Device-picker modal used ONLY before connecting.
 * Once connected, all TV remote controls, errors, seek, subtitles, audio, quality,
 * brightness, volume, and Stop live inside the full-screen DirectVideoControls UI.
 */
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
  onPauseLocal
}) {
  const castState = useCastState();
  const devices = useCastDevices();
  const isNative = isNativeCastPlatform();
  const [scanning, setScanning] = useState(false);
  const [connectingId, setConnectingId] = useState('');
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

  // Never show the picker once connected — the full-screen player UI takes over.
  useEffect(() => {
    if (open && castState.connected) {
      onClose?.();
    }
  }, [open, castState.connected, onClose]);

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
    if (!open || castState.connected) return undefined;
    prevFocusRef.current = document.activeElement;
    const focusTimer = window.setTimeout(() => {
      const firstBtn = dialogRef.current?.querySelector('button:not(:disabled)');
      firstBtn?.focus?.({ preventScroll: true });
    }, 30);
    if (isNative) {
      runScan();
    }
    const onKey = (e) => {
      const k = e.key;
      if (k === 'Escape' || k === 'Backspace' || k === 'GoBack' || k === 'BrowserBack') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        onClose?.();
        return;
      }
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusables = Array.from(dialog.querySelectorAll('button:not(:disabled), [tabindex="0"]'))
        .filter((el) => el.getClientRects().length > 0);
      if (k === 'Tab' || k === 'ArrowDown' || k === 'ArrowUp' || k === 'ArrowLeft' || k === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        if (!focusables.length) return;
        const curIdx = focusables.indexOf(document.activeElement);
        const dir = (k === 'ArrowUp' || k === 'ArrowLeft' || (k === 'Tab' && e.shiftKey)) ? -1 : 1;
        const nextIdx = curIdx < 0 ? 0 : (curIdx + dir + focusables.length) % focusables.length;
        focusables[nextIdx].focus({ preventScroll: true });
        return;
      }
      if (k === 'Enter' || k === ' ') {
        // Keep activation strictly inside the modal (if focus escaped, pull it back instead of activating background)
        if (!dialog.contains(document.activeElement) && focusables[0]) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          focusables[0].focus({ preventScroll: true });
        } else {
          e.stopPropagation();
          e.stopImmediatePropagation?.();
        }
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

  if (!open || castState.connected || !portalTarget) return null;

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
      toast('YouTube cannot be cast directly — use Screen Mirror or YouTube App below', 'info');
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
        className="w-full max-w-md overflow-hidden rounded-2xl border border-white/15 bg-[#121214] text-white shadow-2xl"
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <CastIcon className="h-5 w-5 shrink-0 text-white" />
            <h2 className="truncate text-sm font-semibold">Cast to TV</h2>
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
            className="flex h-8 w-8 items-center justify-center rounded-full text-white/65 hover:bg-white/10 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]"
          >
            <i className="fas fa-times text-xs" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          {isYouTube ? (
            <div className="space-y-2 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-2.5 text-xs text-white/85">
              <p>YouTube casts best from the official YouTube app, or mirror your screen below.</p>
              {youtubeVideoId ? (
                <button
                  type="button"
                  onClick={() => openExternalUrl(`https://www.youtube.com/watch?v=${encodeURIComponent(youtubeVideoId)}`)}
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-white py-2 text-xs font-semibold text-black hover:bg-white/90"
                >
                  <i className="fab fa-youtube text-sm" />
                  <span>Open in YouTube App to Cast</span>
                </button>
              ) : null}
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
                <span className="text-[11px] font-semibold uppercase tracking-wider text-white/55">
                  Nearby TVs {scanning ? '(Scanning…)' : ''}
                </span>
                <button
                  type="button"
                  onClick={runScan}
                  disabled={scanning}
                  className="rounded px-1.5 py-0.5 text-xs font-medium text-white/85 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] disabled:opacity-40"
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
                    className="flex w-full items-center gap-3 rounded-xl border border-white/12 bg-white/[0.04] px-3 py-2.5 text-left transition-colors hover:border-white/35 hover:bg-white/[0.1] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6] disabled:opacity-50"
                  >
                    <CastIcon className="h-5 w-5 shrink-0 text-white" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-white">{dev.name}</div>
                      <div className="truncate text-[11px] text-white/50">{dev.subtitle}</div>
                    </div>
                    <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-medium uppercase text-white/75">
                      {connectingId === dev.id ? 'Connecting' : (dev.protocol === 'dlna' ? 'DLNA' : 'Cast')}
                    </span>
                  </button>
                )) : (
                  <div className="rounded-xl border border-dashed border-white/12 px-3 py-5 text-center text-xs text-white/55">
                    {scanning ? 'Searching for Chromecast, Google TV, and DLNA TVs…' : 'No Chromecast or DLNA TVs found yet.'}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={handleSystemCast}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/[0.08] py-2.5 text-xs font-semibold text-white hover:bg-white/[0.14] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]"
              >
                <i className="fas fa-tv text-xs text-white" />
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
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-white py-2.5 text-xs font-semibold text-black hover:bg-white/90"
              >
                <CastIcon className="h-4 w-4" />
                <span>{isYouTube ? 'Open on YouTube' : 'Choose Cast Device'}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    portalTarget
  );
}
