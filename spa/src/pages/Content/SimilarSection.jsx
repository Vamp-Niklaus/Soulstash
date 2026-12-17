import { useState, useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { SectionHeader } from '../../components/ui/SectionHeader.jsx';
import { ContentCard } from '../../components/ui/Cards/ContentCard.jsx';
import { getCollectionStatus } from '../../utils/formatters.js';
import { useAuthSession } from '../../hooks/index.js';
import { apiFetch, getToken } from '../../api/client.js';
import { preloadImages } from '../../utils/preload.js';

function takeUnique(results, seen, currentId) {
  const fresh = [];
  for (const item of results || []) {
    const itemId = Number(item?.id);
    if (!itemId || itemId === currentId || seen.has(itemId) || !item.poster_path) continue;
    seen.add(itemId);
    fresh.push(item);
  }
  return fresh;
}

export function SimilarSection({ collections = [], type = 'movie' }) {
  const { id } = useParams();
  const { user } = useAuthSession();
  const adminMode = user?.admin === true ? Number(user?.adminMode ?? (user?.showAdult ? 1 : 0)) : 0;

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const seenRef = useRef(new Set());
  const pageRef = useRef(0);
  const hasMoreRef = useRef(true);
  const loadingRef = useRef(false);
  const armedRef = useRef(false);
  const loadRef = useRef(async () => {});
  const observerRef = useRef(null);

  useEffect(() => {
    if (!id) return undefined;
    let cancelled = false;
    const seen = new Set();
    const currentId = Number(id);
    seenRef.current = seen;
    pageRef.current = 0;
    hasMoreRef.current = true;
    loadingRef.current = false;
    armedRef.current = false;
    setItems([]);
    setLoading(true);

    const endpointFor = (page) => (
      type === 'series'
        ? `/api/series/${id}/similar?page=${page}`
        : `/api/movies/${id}/similar?page=${page}`
    );

    loadRef.current = async (pages) => {
      if (cancelled || loadingRef.current || !hasMoreRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      const gained = [];
      let more = true;
      try {
        for (const page of pages) {
          if (cancelled || !more) break;
          const token = getToken();
          const data = await apiFetch(endpointFor(page), { headers: token ? { Authorization: `Bearer ${token}` } : {} });
          if (cancelled) return;
          const results = Array.isArray(data?.results) ? data.results : [];
          gained.push(...takeUnique(results, seen, currentId));
          const reported = data?.has_more ?? data?.hasMore;
          const total = Number(data?.total_pages) || page;
          more = reported !== false && page < total && results.length > 0;
          pageRef.current = page;
        }
      } catch (err) {
        console.warn('Failed to fetch similar content:', err);
        more = false;
      }
      if (cancelled) return;
      hasMoreRef.current = more;
      if (gained.length) {
        preloadImages(gained.map((item) => item.poster_path));
        setItems((prev) => {
          const existing = new Set(prev.map((item) => Number(item.id)));
          const extra = gained.filter((item) => !existing.has(Number(item.id)));
          return extra.length ? [...prev, ...extra] : prev;
        });
      }
      loadingRef.current = false;
      setLoading(false);
    };

    loadRef.current([1]);

    return () => {
      cancelled = true;
      observerRef.current?.disconnect();
      observerRef.current = null;
    };
  }, [id, type, adminMode]);

  function attachSentinel(node) {
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      const visible = Boolean(entries[0]?.isIntersecting);
      if (!visible) {
        armedRef.current = true;
        return;
      }
      if (!armedRef.current || loadingRef.current || !hasMoreRef.current || pageRef.current < 1) return;
      armedRef.current = false;
      const current = pageRef.current;
      loadRef.current([current + 1, current + 2]);
    }, { rootMargin: '240px 0px' });
    observer.observe(node);
    observerRef.current = observer;
  }

  const displayItems = Array.from(new Map(items.map((item) => [Number(item.id), item])).values());
  if (!id || (!displayItems.length && !loading)) return null;

  const title = type === 'movie' ? 'Similar Movies' : 'Similar Series';

  return (
    <section className="content-section mt-12">
      {displayItems.length ? <SectionHeader title={title} /> : null}

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 mt-4">
        {displayItems.map((item) => {
          const contentItem = { ...item, media_type: type };
          const status = user ? getCollectionStatus(collections, contentItem.id) : null;
          return (
            <ContentCard
              key={`similar-${type}-${contentItem.id}`}
              item={contentItem}
              status={status}
            />
          );
        })}
      </div>

      <div ref={attachSentinel} className="h-6" />
      {loading ? (
        <div className="load-more-zone">
          <div className="load-more-indicator" role="status" aria-live="polite">
            <span className="load-more-indicator__spinner" aria-hidden="true" />
            <span>Loading more</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
