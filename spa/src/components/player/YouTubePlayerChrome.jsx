import React, { useState } from 'react';

const pad = (n) => String(n).padStart(2, '0');
function formatTime(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

const PILL =
  'rounded-full bg-[#1a1d24] px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]';
const ACCENT_PILL =
  'rounded-full bg-[#3b82f6] px-3.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-[#60a5fa] focus:outline-none focus-visible:ring-2 focus-visible:ring-white';

/**
 * Strictly non-overlapping ONE UI top & bottom chrome for YouTube playback on Web.
 * ZERO elements are rendered in front of the YouTube iframe.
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
  onBack,
  onTogglePlay,
  onSeek,
  onToggleMute,
  onSelectQuality,
  onNextSource,
  onNextEpisode,
  onToggleFullscreen,
  fullscreenActive = false,
  children
}) {
  const [qualityOpen, setQualityOpen] = useState(false);
  const pct = duration > 0 ? Math.max(0, Math.min(100, (currentTime / duration) * 100)) : 0;
  const curQLabel = qualities.find((q) => q.id === currentQuality)?.label || 'Auto';
  const ytUrl = videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : '';

  return (
    <div className="flex h-full w-full flex-col bg-black select-none">
      {/* 1. TOP BAR — strictly ABOVE the player */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[#272a32] bg-[#090a0c] px-3 py-2">
        {onBack ? (
          <button type="button" onClick={onBack} className={PILL} aria-label="Back">
            ←
          </button>
        ) : null}
        <div className="min-w-0 flex-1 truncate text-sm font-semibold text-white">
          {playing ? 'Playing' : 'Paused'} | {title || 'YouTube'}
        </div>
        {qualities.length > 0 ? (
          <button
            type="button"
            onClick={() => setQualityOpen((v) => !v)}
            className={PILL}
            aria-expanded={qualityOpen}
          >
            {curQLabel}
          </button>
        ) : null}
        {ytUrl ? (
          <a href={ytUrl} target="_blank" rel="noreferrer" className={PILL}>
            YouTube ↗
          </a>
        ) : null}
      </div>

      {/* 2. MIDDLE BAND — PURE unobstructed YouTube iframe */}
      <div className="relative min-h-0 flex-1 w-full bg-black overflow-hidden">
        {children}
      </div>

      {/* 3. BOTTOM BAR — strictly BELOW the player */}
      <div className="flex shrink-0 flex-col gap-1.5 border-t border-[#272a32] bg-[#090a0c] px-3 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+10px)]">
        {qualityOpen && qualities.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 pb-1">
            {qualities.map((q) => (
              <button
                key={q.id}
                type="button"
                onClick={() => {
                  onSelectQuality?.(q.id);
                  setQualityOpen(false);
                }}
                className={q.id === currentQuality ? ACCENT_PILL : PILL}
              >
                {q.label}
              </button>
            ))}
          </div>
        ) : null}

        {errorCode ? (
          <div className="flex flex-wrap items-center gap-2 pb-1">
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-amber-300">
              YouTube playback stopped ({errorCode}).
            </span>
            {ytUrl ? (
              <a href={ytUrl} target="_blank" rel="noreferrer" className={ACCENT_PILL}>
                Open in YouTube
              </a>
            ) : null}
            {hasAlternatives && onNextSource ? (
              <button type="button" onClick={onNextSource} className={PILL}>
                Try next source
              </button>
            ) : null}
          </div>
        ) : null}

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
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onSeek?.(Math.max(0, currentTime - 10))}
            className={PILL}
            aria-label="Rewind 10 seconds"
          >
            -10s
          </button>
          <button
            type="button"
            onClick={onTogglePlay}
            className={ACCENT_PILL}
            aria-label={playing ? 'Pause' : 'Play'}
          >
            {playing ? 'Pause' : 'Play'}
          </button>
          <button
            type="button"
            onClick={() => onSeek?.(duration > 0 ? Math.min(duration, currentTime + 10) : currentTime + 10)}
            className={PILL}
            aria-label="Forward 10 seconds"
          >
            +10s
          </button>
          <div className="min-w-0 flex-1 truncate font-mono text-xs text-white pl-1">
            {formatTime(currentTime)} / {formatTime(duration)}
          </div>
          <button type="button" onClick={onToggleMute} className={PILL} aria-label={muted ? 'Unmute' : 'Mute'}>
            {muted ? 'Muted' : 'Sound'}
          </button>
          {hasAlternatives && onNextSource ? (
            <button type="button" onClick={onNextSource} className={PILL}>
              Next source
            </button>
          ) : null}
          {onNextEpisode ? (
            <button type="button" onClick={onNextEpisode} className={ACCENT_PILL}>
              Next
            </button>
          ) : null}
          {onToggleFullscreen ? (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className={PILL}
              aria-label={fullscreenActive ? 'Exit Fullscreen' : 'Enter Fullscreen'}
            >
              {fullscreenActive ? 'Exit' : 'Full'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
