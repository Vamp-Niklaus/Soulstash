import React, { useRef, useEffect, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { FALLBACK_AVATAR, FALLBACK_POSTER } from '../../../utils/constants.js';
import { ProgressiveImg } from '../ProgressiveImg.jsx';
import { BookDummyPoster } from '../BookDummyPoster.jsx';
import {
  formatRuntime, yearFrom, formatAnticipatedReleaseDate, getLanguageName, getPrimaryCountry,
  getDirectorLabel, getDirectorPeople, getValidImdbRating,
  getValidVoteAverage, getPreferredRating, creditItemKey,
  creditMatchesCollectionItem, filterCreditsByCollectionItems,
  isContentInCollection, imageUrl, normalizeStoredCollectionItem, mediaRoute
} from '../../../utils/formatters.js';
import { useLiveRatedItem } from '../../../utils/liveRatings.js';

export const ContentCard = React.forwardRef(function ContentCard({ item, status = null, onRemove, itemId, onImageError, onOpenItem, isUpcoming = false, ...props }, ref) {
  const navigate = useNavigate();
  const ratedItem = useLiveRatedItem(item, { enabled: !isUpcoming });
  const primaryPoster = item?.letterboxdPoster || item?.poster_path || item?.image || item?.coverImage;
  const fallbackPoster = item?.tmdbPoster || (item?.letterboxdPoster && item?.poster_path !== item?.letterboxdPoster ? item?.poster_path : '');
  const [posterStage, setPosterStage] = useState(0); // 0=primary, 1=fallback, 2=book dummy
  useEffect(() => {
    setPosterStage(0);
  }, [primaryPoster, fallbackPoster]);
  const isCleanUrl = (p) => Boolean(
    p && typeof p === 'string' && p.trim()
    && p !== 'null' && p !== 'undefined'
    && !p.startsWith('data:image/svg+xml')
    && p !== FALLBACK_POSTER
    && !p.includes('placeholder')
  );
  const activeCandidate = posterStage === 0
    ? (isCleanUrl(primaryPoster) ? primaryPoster : (isCleanUrl(fallbackPoster) ? fallbackPoster : ''))
    : posterStage === 1
      ? (isCleanUrl(fallbackPoster) && fallbackPoster !== primaryPoster ? fallbackPoster : '')
      : '';
  const showDummy = !activeCandidate;

  // When showing the book dummy card for a title that DOES have a URL, retry loading in the background.
  useEffect(() => {
    if (!showDummy) return undefined;
    const retryCandidates = [primaryPoster, fallbackPoster].filter(isCleanUrl);
    if (!retryCandidates.length) return undefined;
    const t = window.setTimeout(() => {
      setPosterStage(0);
    }, 4500);
    return () => window.clearTimeout(t);
  }, [showDummy, primaryPoster, fallbackPoster]);

  const title = item.title || item.name || 'Unknown';
  const rawContentType = String(item.media_type || item.type || (item.first_air_date ? 'Series' : item.title ? 'Movie' : 'Series')).toLowerCase();
  const contentType = rawContentType === 'tv' || rawContentType === 'series'
    ? 'Series'
    : rawContentType === 'movie' ? 'Movie' : item.media_type || (item.title ? 'Movie' : 'Series');

  return (
    <button
      ref={ref}
      type="button"
      {...props}
      className="card group relative"
      onClick={() => (onOpenItem ? onOpenItem(item) : navigate(mediaRoute(item)))}
      aria-label={title}
    >
      <div className="cardImageWrap relative overflow-hidden">
        {showDummy ? (
          <BookDummyPoster title={title} className="cardImg" />
        ) : (
          <ProgressiveImg
            path={activeCandidate}
            size="w342"
            lowSize="w154"
            alt={title}
            className="cardImg fadeImg"
            loading="lazy"
            decoding="async"
            onError={() => {
              if (posterStage === 0 && isCleanUrl(fallbackPoster) && fallbackPoster !== primaryPoster) {
                setPosterStage(1);
                return;
              }
              setPosterStage(2);
              onImageError?.();
            }}
          />
        )}
        {status?.watched ? (
          <span className="card-status-watched absolute right-2 top-2 z-10 inline-flex h-7 w-7 items-center justify-center rounded-full shadow-[0_8px_18px_rgba(0,0,0,0.28)]">
            <i className="fas fa-eye text-[15px]"></i>
          </span>
        ) : null}
        {!status?.watched && status?.watchlist ? (
          <span className="card-status-watchlist absolute right-2 top-2 z-10 inline-flex h-7 w-7 items-center justify-center rounded-full shadow-[0_8px_18px_rgba(0,0,0,0.28)]">
            <i className="fas fa-clock text-[15px]"></i>
          </span>
        ) : null}
        {onRemove ? (
          <div
            className="absolute top-2 right-2 remove-btn w-8 h-8 rounded-full bg-black/72 text-white hover:bg-black/90 transition-colors flex items-center justify-center focus:outline-none focus:ring-2 focus:ring-white z-20"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onRemove(itemId || item.id, title);
            }}
            aria-label={`Remove ${title}`}
            role="button"
            tabIndex={0}
          >
            <i className="fas fa-times text-[12px]"></i>
          </div>
        ) : null}
      </div>
      <div className="cardMeta">
        <div className="cardTitleWrap">
          <h3 className={`cardTitle ${title.length > 18 ? 'marquee-on-hover' : ''}`} data-title={title}>{title}</h3>
        </div>
        {isUpcoming ? (
          <div className="cardSubMeta">
            <span className="cardSubMetaItem text-amber-400 font-medium tracking-tight">
              <i className="far fa-calendar-alt mr-1 text-[11px] opacity-80" />
              {formatAnticipatedReleaseDate(item)}
            </span>
            <span className="cardSubMetaSep" aria-hidden="true">·</span>
            <span className="cardSubMetaItem">{contentType}</span>
          </div>
        ) : (
          <div className="cardSubMeta">
            <span className="cardSubMetaItem">
              <svg className="cardSubMetaStar" viewBox="0 0 24 24" width="11" height="11" aria-hidden="true">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
              </svg>
              <span className="cardSubMetaNum">{getPreferredRating(ratedItem)?.toFixed(1) || 'N/A'}</span>
            </span>
            <span className="cardSubMetaSep" aria-hidden="true">·</span>
            <span className="cardSubMetaItem cardSubMetaNum">{yearFrom(item)}</span>
            <span className="cardSubMetaSep" aria-hidden="true">·</span>
            <span className="cardSubMetaItem">{contentType}</span>
          </div>
        )}
      </div>
    </button>
  );
});

function getHomeGridColumns(width = window.innerWidth) {
  if (width >= 1280) return 7;
  if (width >= 1024) return 6;
  if (width >= 768) return 5;
  if (width >= 640) return 4;
  return 3;
}

function useDropdownKeyNav(dropdownRef, onClose) {
  useEffect(() => {
    const dropdown = dropdownRef.current;
    if (!dropdown) return;

    // Auto-focus first item when dropdown opens
    const firstBtn = dropdown.querySelector('button');
    if (firstBtn) firstBtn.focus();

    const handleKeyDown = (event) => {
      const buttons = Array.from(dropdown.querySelectorAll('button'));
      const currentIndex = buttons.indexOf(document.activeElement);

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        buttons[currentIndex + 1]?.focus();
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (currentIndex === 0) onClose();
        else buttons[currentIndex - 1]?.focus();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };

    dropdown.addEventListener('keydown', handleKeyDown);
    return () => dropdown.removeEventListener('keydown', handleKeyDown);
  }, [dropdownRef, onClose]);
}

function useHomeTwoRowLimit() {
  const [limit, setLimit] = useState(() => getHomeGridColumns() * 2);

  useEffect(() => {
    function handleResize() {
      setLimit(getHomeGridColumns() * 2);
    }

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  return limit;
}
