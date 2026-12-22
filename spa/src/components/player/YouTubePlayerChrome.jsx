import React, { useState } from 'react';
import { CastIcon, CastSheetModal } from './CastSheetModal.jsx';

const pad = (n) => String(n).padStart(2, '0');
function formatTime(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

const ICON_BTN =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white transition-colors hover:bg-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]';
const CHIP =
  'shrink-0 rounded-full bg-[#1f232b] px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]';
const ACTIVE_CHIP =
  'shrink-0 rounded-full bg-[#3b82f6] px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-[#60a5fa] focus:outline-none focus-visible:ring-2 focus-visible:ring-white';

/**
 * Strictly non-overlapping ONE UI chrome for YouTube playback on Web/Desktop.
 * Top-right buttons match DirectVideoControls.jsx Row 0 exactly:
 *   Subtitles (27.png), Audio (29.png), Quality 4K (18.png), Servers, Sources, Settings (17.png)
 * ZERO elements rendered in front of the YouTube iframe.
 */
export function YouTubePlayerChrome({
  title,
  videoId,
  playing,
  currentTime,
  duration,
  muted,
  qualities = [],
  currentQuality = 'auto',
  errorCode = '',
  hasAlternatives = false,
  sources = [],
  servers = [],
  onBack,
  onTogglePlay,
  onSeek,
  onToggleMute,
  onToggleCaptions,
  onSelectQuality,
  onSelectSourceUrl,
  onSelectServer,
  onNextSource,
  onNextEpisode,
  onToggleFullscreen,
  fullscreenActive = false,
  children
}) {
  const [openPanel, setOpenPanel] = useState(''); // '', 'captions', 'audio', 'quality', 'servers', 'sources', 'settings'
  const [ccOn, setCcOn] = useState(false);
  const [castOpen, setCastOpen] = useState(false);

  const pct = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
  const ytUrl = videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : '';
  const togglePanel = (name) => setOpenPanel((cur) => (cur === name ? '' : name));

  return (
    <div className="flex h-full w-full flex-col bg-black select-none">
      {/* 1. TOP BAR — fixed 48px strictly ABOVE the player */}
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-[#22262e] bg-black px-3">
        {onBack ? (
          <button type="button" onClick={onBack} className={ICON_BTN} aria-label="Back">
            ←
          </button>
        ) : null}
        <div className="min-w-0 flex-1 truncate text-sm font-semibold text-white">
          {playing ? 'Playing' : 'Paused'} | {title || 'YouTube'}
        </div>

        {/* Subtitles / CC */}
        <button
          type="button"
          onClick={() => togglePanel('captions')}
          className={ICON_BTN}
          title="Subtitles"
          aria-label="Subtitles"
          aria-expanded={openPanel === 'captions'}
        >
          <img src="/kartoons-icons/27.png" alt="subtitles" className="h-5 w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
        </button>

        {/* Audio (headphones) */}
        <button
          type="button"
          onClick={() => togglePanel('audio')}
          className={ICON_BTN}
          title="Audio"
          aria-label="Audio"
          aria-expanded={openPanel === 'audio'}
        >
          <img src="/kartoons-icons/29.png" alt="audio" className="h-5 w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
        </button>

        {/* Quality (4K) */}
        <button
          type="button"
          onClick={() => togglePanel('quality')}
          className={ICON_BTN}
          title="Quality"
          aria-label="Quality"
          aria-expanded={openPanel === 'quality'}
        >
          <img src="/kartoons-icons/18.png" alt="quality" className="h-5 w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
        </button>

        {/* Servers */}
        <button
          type="button"
          onClick={() => togglePanel('servers')}
          className={ICON_BTN}
          title="Servers"
          aria-label="Servers"
          aria-expanded={openPanel === 'servers'}
        >
          <i className="fas fa-server text-sm text-white" />
        </button>

        {/* Sources */}
        <button
          type="button"
          onClick={() => togglePanel('sources')}
          className={ICON_BTN}
          title="Sources"
          aria-label="Sources"
          aria-expanded={openPanel === 'sources'}
        >
          <i className="fas fa-layer-group text-sm text-white" />
        </button>

        {/* Cast */}
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            setCastOpen(true);
          }}
          className={ICON_BTN}
          title="Cast / Screen Mirror"
          aria-label="Cast to TV"
        >
          <CastIcon className="h-5 w-5 text-white" />
        </button>

        {/* Settings */}
        <button
          type="button"
          onClick={() => togglePanel('settings')}
          className={ICON_BTN}
          title="Settings"
          aria-label="Settings"
          aria-expanded={openPanel === 'settings'}
        >
          <img src="/kartoons-icons/17.png" alt="settings" className="h-5 w-5 object-contain" style={{ filter: 'brightness(0) invert(1)' }} />
        </button>
      </div>

      {/* 2. MIDDLE BAND — FULL WIDTH pure unobstructed YouTube iframe */}
      <div className="relative min-h-[220px] min-w-[220px] flex-1 w-full bg-black overflow-hidden">
        {children}
      </div>

      {/* 3. BOTTOM BAR — fixed 64px strictly BELOW the player */}
      <div className="flex h-16 shrink-0 flex-col justify-center border-t border-[#22262e] bg-black px-3">
        {openPanel ? (
          <div className="flex items-center gap-2 overflow-x-auto bg-[#14171d] px-2 py-2 rounded">
            <button
              type="button"
              onClick={() => setOpenPanel('')}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs text-white hover:bg-white/15"
              aria-label="Close menu"
            >
              ✕
            </button>
            {openPanel === 'captions' ? (
              <>
                <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-zinc-400">Captions</span>
                <button type="button" onClick={() => { setCcOn(false); onToggleCaptions?.(false); }} className={!ccOn ? ACTIVE_CHIP : CHIP}>
                  Off
                </button>
                <button type="button" onClick={() => { setCcOn(true); onToggleCaptions?.(true); }} className={ccOn ? ACTIVE_CHIP : CHIP}>
                  YouTube CC
                </button>
              </>
            ) : openPanel === 'audio' ? (
              <>
                <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-zinc-400">Audio</span>
                <span className={ACTIVE_CHIP}>Default (YouTube)</span>
                {servers.length > 0 ? (
                  <button type="button" onClick={() => setOpenPanel('servers')} className={CHIP}>
                    More languages in Servers →
                  </button>
                ) : null}
              </>
            ) : openPanel === 'quality' ? (
              <>
                <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-zinc-400">Quality</span>
                {qualities.length === 0 ? (
                  <span className={ACTIVE_CHIP}>Auto</span>
                ) : (
                  qualities.map((q) => (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => { onSelectQuality?.(q.id); setOpenPanel(''); }}
                      className={q.id === currentQuality ? ACTIVE_CHIP : CHIP}
                    >
                      {q.label}
                    </button>
                  ))
                )}
              </>
            ) : openPanel === 'servers' ? (
              <>
                <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-zinc-400">Servers</span>
                {servers.length === 0 ? (
                  <span className="text-xs text-zinc-400">YouTube (Current) — scanning other servers…</span>
                ) : (
                  servers.map((sv) => (
                    <button
                      key={sv.id}
                      type="button"
                      onClick={() => { if (sv.active) setOpenPanel(''); else onSelectServer?.(sv.id); }}
                      className={sv.active ? ACTIVE_CHIP : CHIP}
                    >
                      {sv.label}
                    </button>
                  ))
                )}
              </>
            ) : openPanel === 'sources' ? (
              <>
                <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-zinc-400">Sources</span>
                {sources.length === 0 ? (
                  <span className={ACTIVE_CHIP}>YouTube (Current)</span>
                ) : (
                  sources.map((s) => (
                    <button
                      key={s.url}
                      type="button"
                      onClick={() => { if (s.current) setOpenPanel(''); else onSelectSourceUrl?.(s.url); }}
                      className={s.current ? ACTIVE_CHIP : CHIP}
                    >
                      {s.label}
                    </button>
                  ))
                )}
              </>
            ) : (
              <>
                <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-zinc-400">Settings</span>
                {ytUrl ? (
                  <a href={ytUrl} target="_blank" rel="noreferrer" className={CHIP}>
                    YouTube ↗
                  </a>
                ) : null}
              </>
            )}
          </div>
        ) : errorCode ? (
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-amber-300">
              YouTube playback stopped ({errorCode}).
            </span>
            {ytUrl ? (
              <a href={ytUrl} target="_blank" rel="noreferrer" className={ACTIVE_CHIP}>
                Open in YouTube
              </a>
            ) : null}
            {hasAlternatives && onNextSource ? (
              <button type="button" onClick={onNextSource} className={CHIP}>
                Next source
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {/* ONE UI Seek Bar (#3b82f6) */}
            <div className="relative flex h-5 items-center">
              <div className="pointer-events-none relative h-1 w-full rounded bg-white/30">
                <div className="absolute inset-y-0 left-0 rounded bg-[#3b82f6]" style={{ width: `${pct}%` }}>
                  <div className="absolute right-0 top-1/2 h-3 w-3 -translate-y-1/2 translate-x-1/2 rounded-full bg-[#3b82f6]" />
                </div>
              </div>
              <input
                type="range"
                aria-label="Seek"
                min={0}
                max={duration || 1}
                step={0.1}
                value={Math.min(currentTime, duration || 1)}
                disabled={!duration}
                onChange={(e) => onSeek?.(Number(e.target.value) || 0)}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              />
            </div>

            {/* Transport row */}
            <div className="flex h-9 items-center gap-2">
              <button type="button" onClick={onTogglePlay} className={ICON_BTN} aria-label={playing ? 'Pause' : 'Play'}>
                <img
                  src={playing ? '/kartoons-icons/2.png' : '/kartoons-icons/1.png'}
                  alt={playing ? 'pause' : 'play'}
                  className="h-5 w-5 object-contain"
                  style={{ filter: 'brightness(0) invert(1)' }}
                />
              </button>
              <div className="min-w-0 flex-1 truncate font-mono text-xs text-white">
                {formatTime(currentTime)} / {formatTime(duration)}
              </div>
              <button type="button" onClick={onToggleMute} className={ICON_BTN} aria-label={muted ? 'Unmute' : 'Mute'}>
                <img
                  src={muted ? '/kartoons-icons/11.png' : '/kartoons-icons/10.png'}
                  alt={muted ? 'muted' : 'sound'}
                  className="h-5 w-5 object-contain"
                  style={{ filter: 'brightness(0) invert(1)' }}
                />
              </button>
              {onNextEpisode ? (
                <button type="button" onClick={onNextEpisode} className={CHIP}>
                  Next
                </button>
              ) : null}
              {onToggleFullscreen ? (
                <button
                  type="button"
                  onClick={onToggleFullscreen}
                  className={ICON_BTN}
                  aria-label={fullscreenActive ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                >
                  <img
                    src={fullscreenActive ? '/kartoons-icons/15.png' : '/kartoons-icons/13.png'}
                    alt="fullscreen"
                    className="h-4.5 w-4.5 object-contain"
                    style={{ filter: 'brightness(0) invert(1)' }}
                  />
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
      <CastSheetModal
        open={castOpen}
        onClose={() => setCastOpen(false)}
        title={title || 'YouTube'}
        isYouTube
        youtubeVideoId={videoId || ''}
        currentTime={currentTime}
      />
    </div>
  );
}
