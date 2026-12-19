import React from 'react';

const CAP_LABELS = [
  ['play', 'Play'],
  ['pause', 'Pause'],
  ['seek', 'Seek'],
  ['quality', 'Quality'],
  ['audio', 'Audio'],
  ['subtitle', 'Subs'],
  ['speed', 'Speed'],
  ['aspect', 'Aspect']
];

/**
 * Compact Kartoons-themed N-dimensional Matrix drawer inside the Beta player.
 * Shows the active provider adapter created by providerFactory.js:
 *   Provider -> Servers[] -> Capabilities / Manifests / Subtitles
 * Lets the user switch servers dynamically and jump into Unified UI when an HLS manifest is captured.
 */
export function UnifiedMatrixPanel({
  open,
  onClose,
  adapter,
  activeServerId,
  onSelectServer,
  unifiedOverrideUrl,
  onEnterUnified,
  onExitUnified,
  probeStatus = null,
  probedEntries = []
}) {
  if (!open || !adapter) return null;

  const isUnifiedActive = Boolean(unifiedOverrideUrl);

  return (
    <div
      data-player-controls="true"
      className="fixed inset-0 z-[1000005] flex items-end sm:items-center justify-center bg-black/65 backdrop-blur-sm p-3"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg max-h-[82vh] overflow-y-auto rounded-2xl border border-white/15 bg-[#0f1014]/95 p-4 text-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-bold text-white">{adapter.providerLabel}</span>
              <span className="rounded-md bg-blue-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-blue-300 border border-blue-400/30">
                {adapter.protocol || 'embed'}
              </span>
              {isUnifiedActive && (
                <span className="rounded-md bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300 border border-emerald-400/30">
                  Unified Active
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-white/55">
              {adapter.servers?.length || 0} server(s) · {adapter.capturedManifests?.length || 0} manifest(s) · {adapter.capturedAudios?.length || 0} audio · {adapter.capturedSubtitles?.length || 0} sub(s)
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white/80 hover:bg-white/20"
            aria-label="Close matrix"
          >
            <i className="fas fa-times text-xs" />
          </button>
        </div>

        {/* Takeover CTA */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!isUnifiedActive && adapter.canTakeover && (
            <button
              type="button"
              onClick={() => { onEnterUnified(adapter.takeoverUrl); onClose(); }}
              className="flex items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              <i className="fas fa-play text-[10px]" />
              <span>Open in Unified UI</span>
            </button>
          )}
          {isUnifiedActive && (
            <button
              type="button"
              onClick={() => { onExitUnified(); onClose(); }}
              className="flex items-center gap-1.5 rounded-full bg-white/15 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-white/25"
            >
              <i className="fas fa-arrow-left text-[10px]" />
              <span>Back to Embed</span>
            </button>
          )}
          {!isUnifiedActive && !adapter.canTakeover && (
            <span className="text-[11px] text-amber-300/90">
              {adapter.capturedManifests?.length
                ? 'DASH/protected stream captured (HLS takeover not ready for this server).'
                : 'Waiting for stream manifest… press play inside the embed to capture.'}
            </span>
          )}
        </div>

        {/* Servers Matrix */}
        <div className="mt-4">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45 mb-1.5">
            Servers ({adapter.servers?.length || 0})
          </div>
          {adapter.servers?.length ? (
            <div className="flex flex-wrap gap-1.5">
              {adapter.servers.map((srv) => {
                const selected = (activeServerId && srv.id === activeServerId) || (!activeServerId && adapter.activeServer?.id === srv.id);
                const hasLive = Boolean(srv.manifestUrl);
                return (
                  <button
                    key={srv.id}
                    type="button"
                    onClick={() => onSelectServer(srv.id)}
                    className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium transition ${
                      selected
                        ? 'border-blue-400 bg-blue-500/25 text-white'
                        : 'border-white/15 bg-white/5 text-white/80 hover:bg-white/10'
                    }`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${hasLive ? 'bg-emerald-400' : 'bg-white/30'}`} />
                    <span>{srv.label}</span>
                    <span className="text-[9px] uppercase text-white/50">{srv.protocol || 'hls'}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-[11px] text-white/40">No servers discovered yet for this provider.</p>
          )}
        </div>

        {/* Capabilities Matrix */}
        <div className="mt-4">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45 mb-1.5">
            Adapter Capabilities
          </div>
          <div className="flex flex-wrap gap-1.5">
            {CAP_LABELS.map(([key, label]) => {
              const supported = Boolean(adapter.capabilities?.[key]);
              return (
                <span
                  key={key}
                  className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${
                    supported
                      ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                      : 'border-white/10 bg-white/5 text-white/35 line-through'
                  }`}
                >
                  {label}
                </span>
              );
            })}
          </div>
        </div>

        {/* Background Prober Status */}
        {(probeStatus?.active || probedEntries.length > 0) && (
          <div className="mt-4">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45 mb-1.5">
              {probeStatus?.active
                ? `Probing ${probeStatus.currentLabel}… (${probeStatus.done}/${probeStatus.total})`
                : `Other Sources Found (${probedEntries.length})`}
            </div>
            {probedEntries.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {probedEntries.map((pe) => (
                  <button
                    key={`${pe.providerId}-${pe.serverId}`}
                    type="button"
                    onClick={() => { onEnterUnified(pe.proxiedUrl || pe.manifestUrl, pe.languages?.[0]?.code || 'hi'); onClose(); }}
                    className="flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-1 text-[10px] font-medium text-emerald-100 hover:bg-emerald-500/20"
                  >
                    <span>{pe.serverLabel}</span>
                    <span className="text-white/50">·</span>
                    <span className="text-emerald-300">
                      {(pe.qualities?.[0] || pe.protocol?.toUpperCase() || 'HLS')}
                      {pe.languages?.length ? ` · ${pe.languages.slice(0, 3).map((l) => (l.code || l.name).toUpperCase().slice(0, 2)).join('/')}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Captured Subtitles */}
        {adapter.capturedSubtitles?.length > 0 && (
          <div className="mt-4">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-white/45 mb-1.5">
              Captured Subtitles ({adapter.capturedSubtitles.length})
            </div>
            <div className="flex flex-col gap-1 max-h-28 overflow-y-auto">
              {adapter.capturedSubtitles.map((sub, i) => (
                <div key={`${sub.url}-${i}`} className="flex items-center justify-between rounded-lg bg-white/5 px-2.5 py-1.5 text-[11px]">
                  <span className="truncate font-medium text-white/85">{sub.label}</span>
                  <span className="ml-2 shrink-0 text-[9px] uppercase text-white/40">
                    {/\.vtt/i.test(sub.url) ? 'VTT' : /\.srt/i.test(sub.url) ? 'SRT' : 'API'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
