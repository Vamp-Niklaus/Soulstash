/**
 * DetailHero.jsx
 *
 * The hero section of a movie/series detail page.
 * Renders: backdrop image, poster, metadata stats, and action buttons.
 *
 * Props:
 *   content         — the full movie/series object from the API
 *   type            — 'movie' | 'series'
 *   title           — pre-computed display title string
 *   meta            — pre-computed array of metadata strings (year, runtime, rating…)
 *   status          — { watched, watchlist, customSaved } booleans
 *   pendingAction   — name of the collection currently being toggled (or null)
 *   directorStat    — JSX element rendered for director/creator stat
 *   countryLabel    — e.g. "United States"
 *   languageName    — e.g. "English"
 *   ageRatingLabel  — e.g. "PG-13"
 *   onToggleWatched    — () => void
 *   onToggleWatchlist  — () => void
 *   onOpenSaveModal    — () => void
 *   onPlay             — () => void  (play button click)
 *   selectedSeason     — currently selected season number (series only)
 *   seasonDetails      — season detail object with episodes[] (series only)
 */

import { useState, useEffect, useMemo, useRef } from 'react';
import { FALLBACK_AVATAR, FALLBACK_POSTER } from '../../utils/constants.js';
import { imageUrl } from '../../utils/formatters.js';
import { ProgressiveImg } from '../../components/ui/ProgressiveImg.jsx';
import { ActionButton } from '../../components/ui/ActionButton.jsx';
import { ShareButton } from '../../components/ui/ShareButton.jsx';
import { DetailStat } from '../../components/ui/Cards/DetailStat.jsx';
import { useArtworkAtmosphere } from '../../hooks/useArtworkAtmosphere.js';
import { usePlainBackground } from '../../hooks/usePlainBackground.js';
import { ZoomablePosterModal } from '../../components/ui/Modals/ZoomablePosterModal.jsx';

export function DetailHero({
  content,
  type,
  title,
  meta,
  status,
  pendingAction,
  directorStat,
  countryLabel,
  languageName,
  ageRatingLabel,
  onToggleWatched,
  onToggleWatchlist,
  onOpenSaveModal,
  onPlay,
  playLabel = 'Watch Now',
  isPlayerOpen,
  isUnreleased = false,
}) {
  const [viewerOpen, setViewerOpen] = useState(false);
  
  // Posters logic (combines posters from API with primary poster_path)
  const posters = useMemo(() => {
    const list = Array.isArray(content?.images?.posters) ? [...content.images.posters] : [];
    if (content?.poster_path && !list.some((p) => (p?.file_path || p) === content.poster_path)) {
      list.unshift({ file_path: content.poster_path });
    }
    return list;
  }, [content?.images?.posters, content?.poster_path]);

  const hasPosters = posters.length > 0;
  const [modalImageIndex, setModalImageIndex] = useState(0);

  // Backdrops logic (combines backdrops from API with primary backdrop_path)
  const backdrops = useMemo(() => {
    const list = Array.isArray(content?.images?.backdrops) ? [...content.images.backdrops] : [];
    if (content?.backdrop_path && !list.some((b) => (b?.file_path || b) === content.backdrop_path)) {
      list.unshift({ file_path: content.backdrop_path });
    }
    return list.slice(0, 15);
  }, [content?.images?.backdrops, content?.backdrop_path]);

  // Combined vertical posters and landscape backdrops for full gallery viewer
  const viewerImages = useMemo(() => {
    const all = [...posters, ...backdrops];
    if (all.length > 0) return all;
    if (content?.poster_path) return [content.poster_path];
    if (content?.backdrop_path) return [content.backdrop_path];
    return [FALLBACK_AVATAR];
  }, [posters, backdrops, content?.poster_path, content?.backdrop_path]);

  // Instantly preload the full-resolution first image so tapping the poster displays instantly with zero wait
  useEffect(() => {
    const firstImg = viewerImages[0]?.file_path || viewerImages[0];
    if (firstImg) {
      const fullUrl = imageUrl(firstImg, 'original');
      const img = new Image();
      if ('fetchPriority' in img) img.fetchPriority = 'high';
      img.src = fullUrl;
    }
  }, [viewerImages]);

  const hasBackdrops = backdrops.length > 0;
  const [currentBackdropIndex, setCurrentBackdropIndex] = useState(0);
  const loadedSetRef = useRef(new Set([0]));

  const [isDesktop, setIsDesktop] = useState(() => {
    if (typeof window === 'undefined') return true;
    return window.innerWidth >= 768;
  });

  useEffect(() => {
    const handleResize = () => {
      setIsDesktop(window.innerWidth >= 768);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Compute primary landscape and portrait paths for high-priority loading and responsive background
  const [plainBackground] = usePlainBackground();
  const landscapePath = content?.backdrop_path || backdrops?.[0]?.file_path;
  const posterPath = content?.poster_path || posters?.[0]?.file_path;

  // The settings switch only turns off the page-wide tint. The backdrop itself keeps rotating.
  const bgPath = plainBackground ? '' : (isDesktop ? (landscapePath || posterPath) : (posterPath || landscapePath));

  const backgroundUrl = bgPath ? imageUrl(bgPath, isDesktop ? 'w1280' : 'w780') : '';
  const sampleUrl = bgPath ? `${imageUrl(bgPath, 'w92')}?tint=1` : '';

  useArtworkAtmosphere(backgroundUrl, sampleUrl);

  // Top priority preload for landscape poster / backdrop first to eliminate black screen
  useEffect(() => {
    if (landscapePath) {
      const fastLandscapeUrl = imageUrl(landscapePath, 'w1280');
      const img = new Image();
      if ('fetchPriority' in img) img.fetchPriority = 'high';
      img.src = fastLandscapeUrl;
    }
  }, [landscapePath]);

  // Preload backdrops so they never appear half-loaded (priority 'w1280', then 'original')
  useEffect(() => {
    loadedSetRef.current = new Set([0]);
    setCurrentBackdropIndex(0);
    if (backdrops.length <= 1) return;

    backdrops.forEach((backdrop, idx) => {
      const fastUrl = imageUrl(backdrop.file_path, 'w1280');
      const img = new Image();
      img.src = fastUrl;
      img.onload = () => {
        loadedSetRef.current.add(idx);
      };
      img.onerror = () => {
        const fallback = imageUrl(backdrop.file_path, 'original');
        const img2 = new Image();
        img2.src = fallback;
        img2.onload = () => loadedSetRef.current.add(idx);
      };
    });
  }, [backdrops]);

  // Smooth rotation every 5s across available landscape backdrops
  useEffect(() => {
    if (backdrops.length <= 1 || isPlayerOpen) return;

    const interval = setInterval(() => {
      setCurrentBackdropIndex((prev) => (prev + 1) % backdrops.length);
    }, 5000);

    return () => clearInterval(interval);
  }, [backdrops.length, isPlayerOpen]);

  // Portrait poster remains stable as the primary image without rotation
  const currentPosterPath = content?.poster_path || posters[0]?.file_path || null;

  const fallbackBackdropUrl = landscapePath
    ? imageUrl(landscapePath, 'w1280')
    : currentPosterPath
    ? imageUrl(currentPosterPath, 'w780')
    : FALLBACK_AVATAR;

  return (
    <section className="detail-hero-bleed relative w-full overflow-hidden rounded-2xl bg-transparent sm:max-w-full sm:rounded-[28px] sm:border sm:border-white/10">
      {/* ── Backdrop image + play button. Inline playback fills this card. ── */}
      <div id="detail-hero-player-host" className="detail-hero-backdrop detail-backdrop-artwork relative aspect-[1.6/1] sm:aspect-[2.1/1] lg:aspect-[2.68/1] w-full overflow-hidden rounded-2xl bg-black sm:rounded-[28px]">
        {hasBackdrops ? (
          backdrops.map((backdrop, index) => {
            const isCurrent = index === currentBackdropIndex;
            return (
              <ProgressiveImg
                key={backdrop.file_path || index}
                path={backdrop.file_path}
                size="w1280"
                lowSize="w300"
                alt={`${title} backdrop ${index + 1}`}
                loading={index === 0 ? 'eager' : 'lazy'}
                decoding={index === 0 ? 'sync' : 'async'}
                className={`absolute inset-0 h-full w-full object-cover object-[center_22%] transition-opacity duration-[1200ms] ease-in-out will-change-[opacity] ${
                  isCurrent ? 'opacity-100 z-[2]' : 'opacity-0 z-[1] pointer-events-none'
                }`}
                onLoad={() => loadedSetRef.current.add(index)}
                onError={(e) => {
                  const src = e.currentTarget.src;
                  if (src.includes('/w1280/')) {
                    e.currentTarget.src = src.replace('/w1280/', '/original/');
                  } else if (src.includes('/original/')) {
                    e.currentTarget.src = src.replace('/original/', '/w780/');
                  }
                }}
              />
            );
          })
        ) : fallbackBackdropUrl ? (
          <img
            src={fallbackBackdropUrl}
            alt={title}
            fetchPriority="high"
            decoding="sync"
            className={`absolute inset-0 h-full w-full object-cover ${
              landscapePath
                ? 'object-[center_22%]'
                : 'scale-125 object-[center_28%] blur-[0.5px] sm:blur-none transition-transform duration-700'
            }`}
            onError={(e) => {
              const src = e.currentTarget.src;
              if (src.includes('/w1280/')) {
                e.currentTarget.src = src.replace('/w1280/', '/original/');
              } else if (src.includes('/original/')) {
                e.currentTarget.src = src.replace('/original/', '/w780/');
              } else if (currentPosterPath && !src.includes(currentPosterPath)) {
                e.currentTarget.src = imageUrl(currentPosterPath, 'w780');
                e.currentTarget.className = "absolute inset-0 h-full w-full object-cover scale-125 object-[center_28%]";
              } else {
                e.currentTarget.src = FALLBACK_AVATAR;
                e.currentTarget.className = "absolute inset-0 h-full w-full object-cover scale-150 object-[center_35%]";
              }
            }}
          />
        ) : (
          <div className="absolute inset-0 h-full w-full bg-neutral-900" />
        )}

        <div className="detail-backdrop-fade absolute inset-x-0 bottom-0 h-[38%] sm:h-[44%] z-10" aria-hidden="true" />
      </div>

      {/* ── Poster + metadata (below backdrop) ── */}
      <div className="relative z-10 px-4 pb-6 sm:px-6 sm:pb-8 lg:px-8 lg:pb-10 xl:px-12">

        {/* Mobile / tablet layout (hidden on xl+) */}
        <MobileLayout
          content={content}
          posterPath={currentPosterPath}
          title={title}
          type={type}
          meta={meta}
          status={status}
          pendingAction={pendingAction}
          directorStat={directorStat}
          countryLabel={countryLabel}
          languageName={languageName}
          ageRatingLabel={ageRatingLabel}
          onToggleWatched={onToggleWatched}
          onToggleWatchlist={onToggleWatchlist}
          onOpenSaveModal={onOpenSaveModal}
          onPlay={onPlay}
          playLabel={playLabel}
          isUnreleased={isUnreleased}
          onPosterClick={isPlayerOpen ? undefined : () => {
            setModalImageIndex(0);
            setViewerOpen(true);
          }}
          isPlayerOpen={isPlayerOpen}
        />

        {/* Desktop layout (xl+) */}
        <DesktopLayout
          content={content}
          posterPath={currentPosterPath}
          title={title}
          type={type}
          meta={meta}
          status={status}
          pendingAction={pendingAction}
          directorStat={directorStat}
          countryLabel={countryLabel}
          languageName={languageName}
          ageRatingLabel={ageRatingLabel}
          onToggleWatched={onToggleWatched}
          onToggleWatchlist={onToggleWatchlist}
          onOpenSaveModal={onOpenSaveModal}
          onPlay={onPlay}
          playLabel={playLabel}
          isUnreleased={isUnreleased}
          onPosterClick={isPlayerOpen ? undefined : () => {
            setModalImageIndex(0);
            setViewerOpen(true);
          }}
          isPlayerOpen={isPlayerOpen}
        />
      </div>

      <ZoomablePosterModal
        open={viewerOpen}
        onClose={() => setViewerOpen(false)}
        images={viewerImages}
        currentIndex={modalImageIndex}
        onIndexChange={setModalImageIndex}
        alt={title}
        fallbackImage={FALLBACK_AVATAR}
      />
    </section>
  );
}

/**
 * Last stat tile: seasons for a series, the age certificate for a movie, and the
 * release status when the movie has no certificate (so "Released" is never shown as a rating).
 */
function lastStat(content, type, ageRatingLabel) {
  if (type === 'series') {
    return { label: 'Seasons', value: String(content.number_of_seasons || 'N/A') };
  }
  const rating = String(ageRatingLabel || '').trim();
  if (rating && rating !== 'N/A') return { label: 'Age Rating', value: rating };
  return { label: 'Status', value: content.status || 'N/A' };
}

// ---------------------------------------------------------------------------
// Mobile / tablet layout
// ---------------------------------------------------------------------------

function MobileLayout({
  content, posterPath, title, type, meta, status, pendingAction,
  directorStat, countryLabel, languageName, ageRatingLabel,
  onToggleWatched, onToggleWatchlist, onOpenSaveModal, onPlay, playLabel, isUnreleased, onPosterClick, isPlayerOpen,
}) {
  return (
    <div className="detail-hero-mobile-meta -mt-16 sm:-mt-20 lg:-mt-24 xl:hidden">
      <div className="flex items-start gap-3.5 sm:gap-4">
        {/* Poster */}
        <div className="detail-hero-portrait w-[110px] sm:w-[140px] flex-shrink-0 space-y-2">
          <button 
            type="button"
            onClick={onPosterClick}
            disabled={isPlayerOpen}
            className={`aspect-[2/3] w-full overflow-hidden rounded-xl shadow-2xl ring-1 ring-white/10 hover:ring-white/30 transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#64FFDA] block ${isPlayerOpen ? 'pointer-events-none opacity-60' : ''}`}
          >
            <img
              src={posterPath ? imageUrl(posterPath, 'w500') : FALLBACK_AVATAR}
              alt={title}
              className="w-full h-full object-cover transition-opacity duration-500"
              onError={(e) => { e.currentTarget.src = FALLBACK_AVATAR; }}
            />
          </button>
          <DetailStat label="Language" value={languageName} />
        </div>

        {/* Title + stats */}
        <div className="min-w-0 flex-1 self-end">
          <div className="text-[13px] text-[#ABABAB] overflow-x-auto whitespace-nowrap no-scrollbar">
            {meta.join(' | ')}
          </div>
          <div className="mt-1 flex items-start gap-2">
            <h1 className="text-[20px] leading-[28px] sm:text-[24px] sm:leading-[30px] font-semibold text-white">
              {title}
            </h1>
            <ShareButton className="mt-0.5" />
          </div>
          <div className="mt-3 grid grid-rows-[auto_1fr] gap-2">
            <div className="grid grid-cols-2 gap-2">
              <DetailStat label="Country" value={countryLabel} />
              <DetailStat {...lastStat(content, type, ageRatingLabel)} />
            </div>
            <div className="self-end">{directorStat}</div>
          </div>
        </div>
      </div>

      {/* Action buttons */}
      <div className="mt-4 flex flex-col gap-2">
        <div className="flex gap-2">
          <div className="w-1/2">
            <ActionButton
              active={status.watched}
              label={status.watched ? 'Watched' : 'Mark as Watched'}
              onClick={onToggleWatched}
              icon="fas fa-eye"
              activeIcon="fas fa-check"
              loading={pendingAction === 'Watched'}
              tone="watched"
            />
          </div>
          <div className="w-1/2">
            <ActionButton
              active={status.watchlist}
              label={status.watchlist ? 'In Watchlist' : 'Add to Watchlist'}
              onClick={onToggleWatchlist}
              icon="fas fa-clock"
              activeIcon="fas fa-check"
              loading={pendingAction === 'Watchlist'}
              tone="watchlist"
            />
          </div>
        </div>
        <div className="flex gap-2">
          <div className="w-1/2">
            <PlayActionButton
              label={playLabel}
              title={title}
              isUnreleased={isUnreleased}
              isPlayerOpen={isPlayerOpen}
              onClick={onPlay}
            />
          </div>
          <div className="w-1/2">
            <SaveButton status={status} pendingAction={pendingAction} onClick={onOpenSaveModal} compact />
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Desktop layout (xl+)
// ---------------------------------------------------------------------------

function DesktopLayout({
  content, posterPath, title, type, meta, status, pendingAction,
  directorStat, countryLabel, languageName, ageRatingLabel,
  onToggleWatched, onToggleWatchlist, onOpenSaveModal, onPlay, playLabel, isUnreleased, onPosterClick, isPlayerOpen,
}) {
  return (
    <div className="hidden xl:block">
      <div className="-mt-[13rem] flex w-full flex-row items-end gap-8">
        {/* Poster */}
        <button 
          type="button"
          onClick={onPosterClick}
          disabled={isPlayerOpen}
          className={`w-[200px] aspect-[2/3] overflow-hidden rounded-2xl shadow-2xl flex-shrink-0 ring-1 ring-white/10 hover:ring-white/30 transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[#64FFDA] block ${isPlayerOpen ? 'pointer-events-none opacity-60' : ''}`}
        >
          <img
            src={posterPath ? imageUrl(posterPath, 'w500') : FALLBACK_AVATAR}
            alt={title}
            className="w-full h-full object-cover transition-opacity duration-500"
            onError={(e) => { e.currentTarget.src = FALLBACK_AVATAR; }}
          />
        </button>

        {/* Title + stats */}
        <div className="min-w-0 flex-1">
          <div className="text-sm text-[#ABABAB] overflow-x-auto whitespace-nowrap no-scrollbar">
            {meta.join(' | ')}
          </div>
          <div className="mt-1 flex items-center gap-2">
            <h1 className="text-[28px] leading-[36px] font-semibold text-white">{title}</h1>
            <ShareButton />
          </div>
          <div className="mt-6 grid grid-cols-4 gap-5">
            {directorStat}
            <DetailStat label="Country" value={countryLabel} />
            <DetailStat label="Language" value={languageName} />
            <DetailStat {...lastStat(content, type, ageRatingLabel)} />
          </div>
        </div>

        {/* Action buttons */}
        <div className="xl:w-[376px] xl:flex xl:flex-col xl:gap-2.5 xl:self-end">
          <div className="flex h-[40px] gap-2.5">
            <div className="w-1/2">
              <ActionButton
                active={status.watched}
                label={status.watched ? 'Watched' : 'Mark as Watched'}
                onClick={onToggleWatched}
                icon="fas fa-eye"
                activeIcon="fas fa-check"
                loading={pendingAction === 'Watched'}
                tone="watched"
              />
            </div>
            <div className="w-1/2">
              <ActionButton
                active={status.watchlist}
                label={status.watchlist ? 'In Watchlist' : 'Add to Watchlist'}
                onClick={onToggleWatchlist}
                icon="fas fa-clock"
                activeIcon="fas fa-check"
                loading={pendingAction === 'Watchlist'}
                tone="watchlist"
              />
            </div>
          </div>
          <div className="flex h-[40px] gap-2.5">
            <div className="w-1/2">
              <PlayActionButton
                label={playLabel}
                title={title}
                isUnreleased={isUnreleased}
                isPlayerOpen={isPlayerOpen}
                onClick={onPlay}
              />
            </div>
            <div className="w-1/2">
              <SaveButton status={status} pendingAction={pendingAction} onClick={onOpenSaveModal} compact />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared Watch / Resume & Save-to-collection buttons
// ---------------------------------------------------------------------------

function PlayActionButton({ label = 'Watch Now', title = '', isUnreleased = false, isPlayerOpen = false, onClick }) {
  return (
    <button
      type="button"
      data-play-btn="true"
      disabled={isPlayerOpen}
      aria-label={isUnreleased ? `Watch Trailer for ${title}` : `${label} ${title}`}
      onClick={isPlayerOpen ? undefined : onClick}
      className={`flex h-[40px] w-full items-center justify-center gap-2 whitespace-nowrap rounded-full border border-[#5b9bd5]/35 bg-[#1f4e79] px-3.5 sm:px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-[#276094] active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64FFDA] ${isPlayerOpen ? 'pointer-events-none opacity-60' : ''}`}
    >
      <i className="fas fa-play text-[11px]" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </button>
  );
}

function SaveButton({ status, pendingAction, onClick, compact = false }) {
  const isCustomPending = pendingAction && !['Watched', 'Watchlist'].includes(pendingAction);
  return (
    <button
      type="button"
      disabled={!!pendingAction}
      className={`flex h-[40px] w-full items-center justify-center whitespace-nowrap rounded-full bg-white/10 ${compact ? 'px-3 sm:px-4 text-sm' : 'px-6'} text-white font-medium hover:bg-white/20 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64FFDA] ${pendingAction ? 'opacity-70 cursor-wait' : ''}`}
      onClick={onClick}
    >
      {isCustomPending ? (
        <i className="fas fa-spinner fa-spin mr-1.5 text-[13px]" />
      ) : (
        <i className={`${status.customSaved ? 'fas' : 'far'} fa-bookmark mr-1.5 text-[13px]`} />
      )}
      <span className="truncate">
        {isCustomPending
          ? 'Updating...'
          : status.customSaved
          ? (compact ? 'In Collection' : 'Added to Collection')
          : 'Add to Collection'}
      </span>
    </button>
  );
}
