import React from 'react';

export function EpisodeRowSkeleton({ count = 5 }) {
  return (
    <div className="flex flex-col divide-y divide-white/[0.06] animate-pulse">
      {Array.from({ length: count }).map((_, index) => (
        <div
          key={index}
          className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 p-3 sm:px-4 sm:py-3.5"
        >
          <div className="hidden sm:block h-5 w-5 rounded bg-white/[0.08] shrink-0" />
          <div className="w-full sm:w-[190px] md:w-[215px] shrink-0 aspect-video rounded-xl bg-white/[0.06]" />
          <div className="flex-1 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div className="h-4 w-48 rounded bg-white/[0.08]" />
              <div className="h-3.5 w-14 rounded bg-white/[0.06]" />
            </div>
            <div className="h-3 w-full rounded bg-white/[0.05]" />
            <div className="h-3 w-4/5 rounded bg-white/[0.05]" />
          </div>
        </div>
      ))}
    </div>
  );
}
