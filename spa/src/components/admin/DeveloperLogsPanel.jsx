import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import { toast } from '../../utils/toast.js';

export function DeveloperLogsPanel() {
  const queryClient = useQueryClient();
  const [providerFilter, setProviderFilter] = useState('');
  const [selectedId, setSelectedId] = useState(null);

  const { data, isPending, refetch, isFetching } = useQuery({
    queryKey: ['adminDeveloperLogs', providerFilter],
    queryFn: () => {
      const qs = new URLSearchParams({ limit: '60' });
      if (providerFilter.trim()) qs.set('provider', providerFilter.trim());
      return apiFetch(`/api/admin/developer-logs?${qs.toString()}`);
    }
  });

  const { data: detailData, isPending: detailPending } = useQuery({
    queryKey: ['adminDeveloperLogDetail', selectedId],
    queryFn: () => apiFetch(`/api/admin/developer-logs/${selectedId}`),
    enabled: Boolean(selectedId)
  });

  const deleteMutation = useMutation({
    mutationFn: (id) => apiFetch(`/api/admin/developer-logs/${id}`, { method: 'DELETE' }),
    onSuccess: (_res, id) => {
      if (selectedId === id) setSelectedId(null);
      queryClient.invalidateQueries({ queryKey: ['adminDeveloperLogs'] });
      toast('Deleted log entry');
    },
    onError: (err) => toast(err?.message || 'Failed to delete log', 'error')
  });

  const logs = Array.isArray(data?.logs) ? data.logs : [];

  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <input
          type="text"
          value={providerFilter}
          onChange={(e) => setProviderFilter(e.target.value)}
          placeholder="Filter by provider (e.g. hdplay4u, vidbolt, youtube)..."
          className="w-full sm:w-[340px] rounded-2xl border border-white/10 bg-white/[0.04] px-4 py-2.5 text-sm text-white"
        />
        <button
          type="button"
          onClick={() => refetch()}
          className="rounded-2xl border border-white/10 bg-white/[0.06] px-4 py-2.5 text-sm font-medium text-white hover:bg-white/[0.12]"
        >
          {isFetching ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {isPending ? (
        <div className="app-loading">Loading developer logs…</div>
      ) : !logs.length ? (
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-6 text-sm text-white/60">
          No error logs found{providerFilter ? ` for "${providerFilter}"` : ''}.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2 max-h-[68vh] overflow-y-auto pr-1">
            {logs.map((log) => {
              const id = log._id || log.id;
              const isSelected = selectedId === id;
              const epTag = log.season ? ` S${String(log.season).padStart(2, '0')}E${String(log.episode || 0).padStart(2, '0')}` : '';
              return (
                <div
                  key={id}
                  className={`rounded-2xl border p-4 cursor-pointer transition-colors ${
                    isSelected ? 'border-[#8f44f0] bg-white/[0.08]' : 'border-white/10 bg-white/[0.03] hover:bg-white/[0.06]'
                  }`}
                  onClick={() => setSelectedId(id)}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        {log.provider || 'unknown'}
                        {log.mediaTitle ? ` · ${log.mediaTitle}${epTag}` : ''}
                      </p>
                      <p className="mt-1 text-xs text-red-300/90 break-words">{log.reason || 'No reason'}</p>
                      <p className="mt-1.5 text-[11px] text-white/50">
                        {log.appVersion || 'unknown ver'} · {log.platform || 'unknown'} ·{' '}
                        {log.createdAt ? new Date(log.createdAt).toLocaleString() : ''}
                        {log.adminUsername ? ` · ${log.adminUsername}` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteMutation.mutate(id);
                      }}
                      className="shrink-0 rounded-lg border border-red-400/30 bg-red-500/10 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/20"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="rounded-2xl border border-white/10 bg-black/40 p-4 max-h-[68vh] overflow-auto">
            {!selectedId ? (
              <p className="text-sm text-white/50">Select a log entry to inspect full details.</p>
            ) : detailPending ? (
              <p className="text-sm text-white/60">Loading details…</p>
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-white/80">
                {JSON.stringify(detailData, null, 2)}
              </pre>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
