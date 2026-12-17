import React from 'react';

export function SectionHeader({ title, subtitle, large = false, aside = null }) {
  const isLargeTitle = title === 'Trending Now' || title === 'Popular' || large;
  const titleClassName = isLargeTitle
    ? 'section-title !mb-0 inline-block !ml-2 sm:!ml-3 !pl-1 !text-2xl sm:!text-3xl !font-black overflow-visible'
    : 'section-title !mb-0';
  return (
    <div className="mb-4 flex items-center justify-between gap-4">
      <div className="min-w-0">
        <h2 className={titleClassName}>
          {title}
        </h2>
        {subtitle ? <p className="mt-1 text-sm text-[var(--cinema-muted)]">{subtitle}</p> : null}
      </div>
      {aside}
    </div>
  );
}
