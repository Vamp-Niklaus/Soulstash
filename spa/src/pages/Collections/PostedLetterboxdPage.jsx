import React, { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { getCuratedCards } from '../../api/letterboxd/service.js';
import { LETTERBOXD_LIVE } from '../../api/letterboxd/env.js';
import { fetchLetterboxdHtml, letterboxdSession } from '../../api/letterboxd/native.js';
import { GridSkeleton } from '../../components/ui/Skeletons/index.js';

function LetterboxdListCard({ card, onOpen }) {
  const posters = (card.previewImages || []).slice(0, 5);
  return (
    <button type="button" onClick={() => onOpen(card)} className="rounded-2xl border border-white/10 bg-white/[0.03] p-3 text-left hover:border-[#00e054]/60">
      <div className="mb-3 grid grid-cols-5 gap-1">
        {posters.length ? posters.map((src) => (
          <img key={src} src={src} alt="" className="aspect-[2/3] w-full rounded-md object-cover" />
        )) : (
          <div className="col-span-5 aspect-[5/2] rounded-md bg-white/5" />
        )}
      </div>
      <div className="truncate text-sm font-semibold text-white">{card.name}</div>
      <div className="mt-1 text-xs text-white/55">{card.owner} · {card.movieCount || card.expectedCount || 0} films</div>
    </button>
  );
}

export function PostedLetterboxdPage() {
  const navigate = useNavigate();
  const query = useInfiniteQuery({
    queryKey: ['letterboxd-cards', LETTERBOXD_LIVE],
    queryFn: ({ pageParam = 1 }) => getCuratedCards({ page: pageParam, limit: 24 }),
    enabled: LETTERBOXD_LIVE,
    initialPageParam: 1,
    getNextPageParam: (last) => (last?.hasMore ? last.page + 1 : undefined)
  });

  useEffect(() => {
    document.title = 'Letterboxd Lists | Soulstash';
    if (!LETTERBOXD_LIVE) return undefined;
    const session = letterboxdSession();
    if (session.lastOkAt && Date.now() - session.lastOkAt < 30 * 60_000) return undefined;
    fetchLetterboxdHtml('https://letterboxd.com/', { mode: 'any', hydrate: false, revealChallenge: false, priority: 'background' }).catch(() => {});
    return undefined;
  }, []);

  const cards = (query.data?.pages || []).flatMap((page) => page.cards || []);
  return (
    <section className="content-section space-y-4">
      <h1 className="text-2xl font-semibold text-white">Letterboxd lists</h1>
      {query.isPending ? <GridSkeleton count={8} /> : null}
      {query.isError ? <p className="text-sm text-white/70">Letterboxd lists are unavailable right now.</p> : null}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        {cards.map((card) => (
          <LetterboxdListCard
            key={card.slug}
            card={card}
            onOpen={(item) => navigate(`/letterboxd/${encodeURIComponent(item.owner)}/${encodeURIComponent(item.listSlug)}`, { state: { card: item } })}
          />
        ))}
      </div>
      {query.hasNextPage ? (
        <button type="button" className="rounded-full bg-white/10 px-4 py-2 text-sm text-white" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      ) : null}
    </section>
  );
}
