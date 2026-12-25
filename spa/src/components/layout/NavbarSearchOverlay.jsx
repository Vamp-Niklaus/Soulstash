import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { NavbarSkeleton, SearchResultSkeletonGrid } from '../ui/Skeletons/index.js';
import { HoverMarqueeTitle } from '../ui/Misc/Typography.jsx';
import { getSearchHistory, saveSearchHistoryItem, clearSearchHistory, removeSearchHistoryItem } from '../../utils/formatters.js';
import { imageUrl, yearFrom, mediaRoute } from '../../utils/formatters.js';
import { FALLBACK_AVATAR, FALLBACK_POSTER } from '../../utils/constants.js';
import { useOverlaySearchKeyboardNav } from '../../hooks/useOverlaySearchKeyboardNav.js';

export function NavbarSearchOverlay({
  open,
  onClose,
  query,
  setQuery,
  results,
  loading,
  tab,
  setTab,
  navigate,
  hasNextPage,
  isFetchingNextPage,
  fetchNextPage,
  isTvLayout = false
}) {
  const overlayInputRef = useRef(null);
  const resultsScrollerRef = useRef(null);
  const clearBtnRef = useRef(null);
  const sentinelRef = useRef(null);

  // Sentinel observer to trigger next batch on scroll
  useEffect(() => {
    const node = sentinelRef.current;
    const scroller = resultsScrollerRef.current;
    if (!node || !scroller || !hasNextPage || isFetchingNextPage || !open) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && hasNextPage && !isFetchingNextPage) {
          fetchNextPage?.();
        }
      },
      { root: scroller, rootMargin: '350px' }
    );
    observer.observe(node);

    return () => {
      observer.disconnect();
    };
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, open, results?.length]);

  const handleScroll = useCallback(() => {
    const scroller = resultsScrollerRef.current;
    if (!scroller || !hasNextPage || isFetchingNextPage) return;
    const { scrollTop, scrollHeight, clientHeight } = scroller;
    if (scrollHeight - scrollTop - clientHeight < 350) {
      fetchNextPage?.();
    }
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  useEffect(() => {
    if (!open) return undefined;
    const originalBodyOverflow = document.body.style.overflow;
    const originalHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    document.body.classList.add('search-overlay-open');
    const frame = window.requestAnimationFrame(() => { overlayInputRef.current?.focus(); });
    return () => {
      window.cancelAnimationFrame(frame);
      document.body.style.overflow = originalBodyOverflow;
      document.documentElement.style.overflow = originalHtmlOverflow;
      document.body.classList.remove('search-overlay-open');
    };
  }, [open]);

  const [historyItems, setHistoryItems] = useState(() => getSearchHistory());

  useEffect(() => {
    if (open) {
      setHistoryItems(getSearchHistory());
    }
  }, [open]);

  useEffect(() => {
    const handleSearchCleared = () => {
      setHistoryItems([]);
    };
    window.addEventListener('soulstash:search-cleared', handleSearchCleared);
    return () => window.removeEventListener('soulstash:search-cleared', handleSearchCleared);
  }, []);

  const activeResults = useMemo(() => {
    const source = query.trim().length >= 1 ? results : historyItems;
    return source.filter((item) => {
      if (!item) return false;
      if (tab === 'content') return ['Movie', 'Series', 'tv', 'movie'].includes(item.media_type) || item.source === 'kartoons' || (!item.media_type && (item.title || item.originalTitle));
      if (tab === 'cast') return item.media_type === 'Person' || item.known_for_department || item.profile_path;
      if (tab === 'users') return item.media_type === 'User' || (!item.media_type && item.username);
      if (tab === 'collections') return item.media_type === 'Collection';
      return true;
    });
  }, [historyItems, query, results, tab]);

  const openItem = useCallback((item) => {
    saveSearchHistoryItem(item);
    onClose();
    if (item.media_type === 'Person') { navigate(`/person/${item.id}`); return; }
    if (item.media_type === 'User') { navigate(`/user/${encodeURIComponent(item.username || item.title || item.name)}`); return; }
    if (item.media_type === 'Collection' && item.source === 'tmdb' && (item.tmdbId || item.id)) {
      const tmdbId = item.tmdbId || item.id;
      const rawName = item.name || item.title || 'Collection';
      const cleanName = rawName.replace(/\s+collection$/i, '').trim() || rawName;
      navigate(`/user/tmdb/collection/${encodeURIComponent(cleanName)}?id=${tmdbId}`, {
        state: { collection: item }
      });
      return;
    }
    if (item.media_type === 'Collection' && item.source === 'letterboxd') {
      if (item.collectionPath) {
        navigate(item.collectionPath, { state: { card: item.card || item } });
        return;
      }
      const rawName = item.name || item.title || 'Collection';
      const cleanName = rawName.replace(/\s+collection$/i, '').trim() || rawName;
      navigate(`/user/letterboxd/collection/${encodeURIComponent(cleanName)}`, {
        state: { collection: item }
      });
      return;
    }
    if (item.media_type === 'Collection' && item.collectionPath) { navigate(item.collectionPath); return; }
    // Pure Kartoons-only result → go to Kartoons detail page
    if (item.source === 'kartoons' && item.kartoons?.slug) {
      const type = String(item.media_type || item.type || '').toLowerCase();
      const movieQuery = ['movie', 'film'].includes(type) ? '?type=movie' : '';
      navigate(`/kartoons/${encodeURIComponent(item.kartoons.slug)}${movieQuery}`);
      return;
    }
    const kartoonsSlug = item.kartoons?.slug || item.kartoons_slug || '';
    navigate(mediaRoute(item), kartoonsSlug ? { state: { kartoonsSlug } } : undefined);
  }, [navigate, onClose]);

  const { focusedIndex, setFocusedIndex, resultButtonsRef, tabButtonsRef, TAB_VALUES } =
    useOverlaySearchKeyboardNav({ open, onClose, query, tab, setTab, activeResults, openItem, overlayInputRef, clearBtnRef });

  if (!open) return null;

  return (
    <>
      <div className="fixed inset-0 z-[100001] bg-black/85 backdrop-blur-md" onClick={onClose}></div>
      <div
        data-search-overlay="true"
        data-modal="true"
        role="dialog"
        aria-modal="true"
        className={`fixed z-[100002] overflow-hidden border border-[#252833] bg-[#0F0F0F] shadow-[0_24px_60px_rgba(0,0,0,0.85)] ${
          isTvLayout
            ? 'left-[76px] sm:left-[96px] right-3 sm:right-6 top-3 sm:top-4 bottom-3 sm:bottom-4 h-auto max-h-[calc(100dvh-24px)] rounded-2xl'
            : 'left-[5vw] right-[5vw] top-[calc(64px+env(safe-area-inset-top,0px))] h-[min(76vh,calc(100dvh-84px))] w-[90vw] rounded-b-[28px]'
        }`}
      >
        <div className="flex h-full flex-col overflow-hidden px-4 sm:px-5 md:px-6">
          <div className="sticky top-0 z-10 bg-[rgba(15,15,15,0.98)] pb-3 pt-4">
            <div className="relative">
              <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-4">
                <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-[#A0A0A0]">
                  <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
                </svg>
              </div>
              <input
                ref={overlayInputRef}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onFocus={() => setFocusedIndex(-1)}
                placeholder="Search for Movies, Shows, Anime, Cast or Users..."
                className="h-14 w-full rounded-lg border border-[#353945] bg-[#171717] pl-12 pr-12 text-[#E2E2E2] outline-none transition-all placeholder:text-[#707070] focus:border-white/20"
              />
              <button 
                ref={clearBtnRef}
                type="button" 
                onClick={() => { setQuery(''); overlayInputRef.current?.focus(); }}
                onFocus={() => setFocusedIndex(-7)}
                className={`absolute inset-y-0 right-4 my-auto h-8 w-8 flex items-center justify-center outline-none text-[#a0a0a0] hover:text-white tv-focus-icon ${focusedIndex === -7 ? 'is-focused' : ''}`} 
                aria-label="Clear search">
                <svg xmlns="http://www.w3.org/2000/svg" height="20" viewBox="0 -960 960 960" fill="currentColor">
                  <path d="m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z"/>
                </svg>
              </button>
            </div>
          </div>
          <div className="filter-scrollbar-hidden mb-6 mt-3 flex items-center gap-6 overflow-x-auto overflow-y-hidden whitespace-nowrap border-b border-[#252833] pb-[6px]" style={{ WebkitOverflowScrolling: 'touch' }}>
            {[['content','Content',-2],['cast','Cast',-3],['users','Users',-4],['collections','Collections',-5]].map(([value, label, tabIdxVal], index) => (
              <button key={value} ref={(el) => { tabButtonsRef.current[index] = el; }} type="button" tabIndex={0}
                className={`relative shrink-0 text-[13px] font-medium outline-none tv-focus-pill ${tab === value ? 'text-white' : 'text-[#A0A0A0]'} ${focusedIndex === tabIdxVal ? 'is-focused' : ''}`}
                onClick={() => setTab(value)} 
                onFocus={() => {
                  setFocusedIndex(tabIdxVal);
                  setTab(value);
                }}>
                {label}
                {tab === value ? <span className="absolute inset-x-0 -bottom-[6px] h-0.5 rounded-full bg-white"></span> : null}
              </button>
            ))}
          </div>
          <div ref={resultsScrollerRef} onScroll={handleScroll} className="flex-1 overflow-y-auto overscroll-contain pb-6">
            {loading ? (
              <SearchResultSkeletonGrid columns="grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4" count={8} />
            ) : activeResults.length ? (
              <>
                {query.trim().length === 0 && historyItems.length > 0 && (
                  <div className="flex items-center justify-between pb-3 pt-1 text-xs text-[#a0a0a0]">
                    <span className="font-semibold uppercase tracking-wider text-white/50 text-[11px] flex items-center gap-1.5">
                      <i className="fas fa-history text-[11px] text-amber-400/80"></i>
                      Recent Searches
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        clearSearchHistory();
                        setHistoryItems([]);
                        window.dispatchEvent(new CustomEvent('soulstash:search-cleared'));
                      }}
                      className="text-xs text-amber-400 hover:text-amber-300 transition-colors flex items-center gap-1.5 px-2 py-1 rounded hover:bg-white/5 font-medium"
                      title="Clear all recent searches"
                    >
                      <i className="fas fa-trash-alt text-[10px]"></i>
                      <span>Clear All</span>
                    </button>
                  </div>
                )}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
                {activeResults.map((item, index) => {
                  const title = item.title || item.name || item.username || 'Unknown';
                  const fallbackImage = item.media_type === 'User' ? FALLBACK_AVATAR : (FALLBACK_POSTER || FALLBACK_AVATAR);
                  const image = item.media_type === 'User'
                    ? (item.avatar || item.poster_path)
                    : (item.poster_path || item.posterUrl || item.image || item.kartoons?.image || item.profile_path);
                  const rawRating = Number(item.vote_average ?? item.voteAverage ?? item.rating ?? 0);
                  const ratingLabel = Number.isFinite(rawRating) && rawRating > 0 ? rawRating.toFixed(1) : '';
                  const meta = item.media_type === 'User'
                    ? (item.fullName || item.bio || 'Soulstash user')
                    : item.media_type === 'Collection'
                      ? `${item.publisher || item.username || 'Soulstash'}${typeof item.itemCount === 'number' ? ` · ${item.itemCount} ${item.itemCount === 1 ? 'title' : 'titles'}` : ''}`
                      : item.media_type === 'Person'
                      ? 'Cast'
                      : `${item.media_type === 'Series' || item.media_type === 'tv' ? 'Series' : 'Movie'}${yearFrom(item) ? ` | ${yearFrom(item)}` : ''}${ratingLabel ? ` | ★ ${ratingLabel}` : ''}`;
                  return (
                    <div
                      key={`${item.media_type}-${item.id || item.username || index}`}
                      className="relative group"
                    >
                      <button
                        ref={(el) => { resultButtonsRef.current[index] = el; }}
                        type="button" tabIndex={0}
                        onClick={() => openItem(item)}
                        onFocus={() => setFocusedIndex(index)}
                        className={`w-full flex items-center gap-3 rounded-lg p-3 text-left border outline-none bg-[#171717] border-transparent hover:bg-[#1d1d1d] tv-focus-card ${focusedIndex === index ? 'is-focused' : ''}`}>
                        <div className="h-20 w-14 shrink-0 overflow-hidden rounded-md bg-[#252833]">
                          {image ? (
                            <img src={item.media_type === 'User' ? image : imageUrl(image, 'w300_and_h450_face')} alt=""
                              className="h-full w-full object-cover"
                              onError={(event) => {
                                event.currentTarget.onerror = null;
                                if (item.media_type === 'Collection') event.currentTarget.remove();
                                else event.currentTarget.src = fallbackImage;
                              }} />
                          ) : item.media_type === 'Collection' ? null : (
                            <img src={fallbackImage} alt="" className="h-full w-full object-cover" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1 overflow-hidden">
                          <h3 className="text-sm font-semibold text-[#E2E2E2] overflow-hidden">
                            <HoverMarqueeTitle title={title} />
                          </h3>
                          <p className="mt-1 line-clamp-2 text-xs text-[#9da0a9]">{meta}</p>
                        </div>
                      </button>
                      {query.trim().length === 0 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const updated = removeSearchHistoryItem(item);
                            setHistoryItems(updated);
                          }}
                          className="absolute top-2 right-2 p-1.5 rounded-full bg-black/60 text-white/40 hover:text-white hover:bg-black/90 opacity-0 group-hover:opacity-100 transition-opacity"
                          title="Remove from history"
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                          </svg>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Sentinel observer element for infinite scroll */}
              {query.trim().length >= 1 && hasNextPage && (
                <div ref={sentinelRef} className="load-more-zone min-h-[48px] flex items-center justify-center py-4">
                  {isFetchingNextPage && (
                    <div className="load-more-indicator" role="status" aria-live="polite">
                      <span className="load-more-indicator__spinner" aria-hidden="true" />
                      <span>Loading more</span>
                    </div>
                  )}
                </div>
              )}

              {query.trim().length >= 1 && !hasNextPage && activeResults.length >= 10 && (
                <p className="mt-6 pb-4 text-center text-xs text-white/30">All titles loaded</p>
              )}
            </>
            ) : (
              <div className="flex flex-col items-center justify-center p-8 text-center">
                <div className="mb-4 rounded-full bg-[#171717] p-4">
                  <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-[#505050]">
                    <circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.3-4.3"></path>
                  </svg>
                </div>
                <p className="text-sm text-[#A0A0A0]">{query.trim().length >= 2 ? 'No results found' : 'No recent searches'}</p>
                <p className="mt-1 text-xs text-[#707070]">{query.trim().length >= 2 ? 'Try searching with different keywords' : 'Your search history will appear here'}</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
