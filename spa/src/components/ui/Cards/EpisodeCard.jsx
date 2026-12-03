import React from 'react';
import { FALLBACK_AVATAR } from '../../../utils/constants.js';
import { formatRuntime } from '../../../utils/formatters.js';
import { ProgressiveImg } from '../ProgressiveImg.jsx';

export function EpisodeCard({
  episode,
  onPlay,
  isWatched = false,
  isNext = false,
  isResume = false,
  onToggleWatched,
}) {
  return (
    <article
      data-episode-number={episode.episode_number}
      onClick={() => onPlay?.(episode)}
      className={`group flex flex-row items-center gap-3 sm:gap-4 rounded-xl sm:rounded-2xl p-2 sm:px-4 sm:py-3 transition-all duration-200 cursor-pointer ${
        isResume || isNext
          ? 'bg-purple-950/25 ring-1 ring-purple-500/45 hover:bg-purple-950/35'
          : 'hover:bg-white/[0.06]'
      }`}
    >
      {/* Left: Netflix Episode Number (desktop) */}
      <div className="hidden sm:flex w-7 shrink-0 items-center justify-center text-lg font-bold tabular-nums text-white/55 group-hover:text-white transition-colors">
        {episode.episode_number}
      </div>

      {/* Thumbnail 16:9 (always on the left, compact on mobile like Netflix) */}
      <div className="relative w-[124px] sm:w-[190px] md:w-[215px] shrink-0 aspect-video overflow-hidden rounded-lg sm:rounded-xl bg-[#141414]">
        <ProgressiveImg
          path={episode.still_path}
          size="w500"
          lowSize="w185"
          alt={episode.name}
          fallback={FALLBACK_AVATAR}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
        />

        {/* Subtle Play icon overlay */}
        <div className="absolute inset-0 flex items-center justify-center bg-black/25 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
          <div className="flex h-8 w-8 sm:h-11 sm:w-11 items-center justify-center rounded-full border border-white/60 bg-black/65 text-white backdrop-blur-sm transition-transform group-hover:scale-105">
            <i className="fas fa-play translate-x-[1px] text-[10px] sm:text-sm" />
          </div>
        </div>

        {/* Status pills on thumbnail */}
        {(isResume || isNext) && (
          <div className="absolute top-1.5 left-1.5 z-10 pointer-events-none">
            {isResume ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-purple-600/95 px-2 py-0.5 text-[9px] sm:text-[10px] font-semibold text-white shadow">
                <i className="fas fa-play text-[7px]" /> Resume
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-indigo-600/95 px-2 py-0.5 text-[9px] sm:text-[10px] font-semibold text-white shadow">
                <i className="fas fa-forward-step text-[7px]" /> Up Next
              </span>
            )}
          </div>
        )}
      </div>

      {/* Right: Title, Runtime, Watched toggle & Summary */}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2 sm:gap-3">
          <h4 className="text-[13px] sm:text-[15px] font-semibold text-white leading-snug line-clamp-1">
            <span className="sm:hidden mr-1 text-white/60">{episode.episode_number}.</span>
            {episode.name}
          </h4>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
            <span className="text-[11px] sm:text-[13px] font-medium text-white/60 tabular-nums">
              {episode.runtime ? formatRuntime(episode.runtime) : (episode.air_date || 'TBA')}
            </span>
            {onToggleWatched ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleWatched();
                }}
                aria-label={isWatched ? 'Mark unwatched' : 'Mark watched'}
                title={isWatched ? 'Watched' : 'Mark as watched'}
                className={`flex h-6 w-6 sm:h-7 sm:w-7 items-center justify-center rounded-full border transition-colors ${
                  isWatched
                    ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-400'
                    : 'border-white/15 bg-white/[0.04] text-white/50 hover:border-white/35 hover:text-white'
                }`}
              >
                <i className="fas fa-check text-[9px] sm:text-[10px]" />
              </button>
            ) : null}
          </div>
        </div>
        <p className="mt-1 text-[11px] sm:text-[13px] leading-snug sm:leading-relaxed text-[#a8a8a8] line-clamp-2 sm:line-clamp-3">
          {episode.overview || 'Episode overview is not available yet.'}
        </p>
      </div>
    </article>
  );
}
