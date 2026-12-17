import { useState, useEffect } from 'react';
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

  useEffect(() => {
    if (!id) return undefined;
    let cancelled = false;
    const seen = new Set();
    const currentId = Number(id);
    const token = getToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    setItems([]);
    setLoading(true);

    const endpointFor = (page) => (
      type === 'series'
        ? `/api/series/${id}/similar?page=${page}`
        : `/api/movies/${id}/similar?page=${page}`
    );

    (async () => {
      let page = 1;
      let more = true;
      while (more && !cancelled && page <= 80) {
        let data = null;
        try {
          data = await apiFetch(endpointFor(page), { headers });
        } catch (err) {
          console.warn('Failed to fetch similar content:', err);
          break;
        }
        if (cancelled) return;
        const results = Array.isArray(data?.results) ? data.results : [];
        const fresh = takeUnique(results, seen, currentId);
        if (fresh.length) {
          preloadImages(fresh.map((item) => item.poster_path));
          setItems((prev) => {
            const existing = new Set(prev.map((item) => Number(item.id)));
            const extra = fresh.filter((item) => !existing.has(Number(item.id)));
            return extra.length ? [...prev, ...extra] : prev;
          });
        }
        const reported = data?.has_more ?? data?.hasMore;
        const total = Number(data?.total_pages) || page;
        const reachedEnd = reported === false || page >= total || (results.length === 0 && reported !== true);
        if (reachedEnd) more = false;
        else page += 1;
      }
      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [id, type, adminMode]);

  const displayItems = Array.from(new Map(items.map((item) => [Number(item.id), item])).values());
  if (!displayItems.length && !loading) return null;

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
