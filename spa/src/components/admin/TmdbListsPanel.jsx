import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';

export function TmdbListsPanel() {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState('');

  const { data, isPending, refetch } = useQuery({
    queryKey: ['adminTmdbCollections'],
    queryFn: () => apiFetch('/api/admin/tmdb-collections/status'),
    refetchInterval: (query) => (running || query.state.data?.importing ? 4000 : false)
  });

  useEffect(() => {
    if (!running) return undefined;
    let stop = false;
    const step = async () => {
      while (!stop) {
        try {
          const result = await apiFetch('/api/admin/tmdb-collections/mark', { method: 'POST' });
          await refetch();
          const name = result?.last ? `${result.last} · score ${Number(result.score || 0).toFixed(1)}${result.adult ? ' · adult' : ''}` : 'Looking for the next collection';
          setNote(`${name}. ${result?.remaining ?? 0} left.`);
          if (!result?.processed) break;
        } catch (error) {
          setNote(error.message || 'Marking stopped');
          break;
        }
      }
      if (!stop) setRunning(false);
    };
    step();
    return () => {
      stop = true;
    };
  }, [running, refetch]);

  const stats = [
    ['Imported', data?.total || 0],
    ['Marked', data?.marked || 0],
    ['Waiting', data?.unmarked || 0],
    ['Adult', data?.adult || 0],
    ['Shown', data?.visible || 0]
  ];

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-sm font-medium text-white">TMDB collection lists</p>
          <p className="mt-1 text-sm text-[#9f9f9f]">
            Yesterday&apos;s export is saved on the health check. This walk marks each new collection and then continues from the ones still unmarked.
          </p>
          <p className="mt-2 text-sm text-[#b7b7b7]">
            Last file: {data?.exportDate || (data?.importing ? 'fetching yesterday’s file…' : 'not fetched yet')}
          </p>
          {data?.lastError ? <p className="mt-2 text-sm text-red-300">{data.lastError}</p> : null}
        </div>
        <button
          type="button"
          className="inline-flex items-center justify-center rounded-2xl border border-white/10 bg-white/[0.06] px-4 py-3 text-sm font-medium text-white hover:bg-white/[0.12]"
          onClick={() => {
            setNote(running ? 'Stopping after the current collection' : '');
            setRunning((value) => !value);
          }}
        >
          {running ? 'Stop' : 'Start marking'}
        </button>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-5">
        {stats.map(([label, value]) => (
          <div key={label} className="rounded-2xl border border-white/10 bg-black/20 px-4 py-3">
            <p className="text-xs text-[#9f9f9f]">{label}</p>
            <p className="mt-1 text-2xl font-semibold text-white">{isPending ? '…' : value}</p>
          </div>
        ))}
      </div>
      {note && <p className="mt-4 text-sm text-[#d0d0d0]">{note}</p>}
    </section>
  );
}
