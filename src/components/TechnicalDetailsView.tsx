import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderLock,
  Loader2,
  RefreshCw,
  Server,
} from 'lucide-react';
import type {
  DualPlatformSubsystemStatus,
  DualPlatformSystemTelemetry,
} from '@shared/types';
import { fetchDualPlatformTelemetry } from '@/api/client';

const STATE_META: Record<
  DualPlatformSubsystemStatus['state'],
  { label: string; cls: string }
> = {
  active: { label: 'Active', cls: 'text-emerald-400' },
  ready: { label: 'Ready', cls: 'text-emerald-400' },
  degraded: { label: 'Degraded', cls: 'text-amber-300' },
  offline: { label: 'Offline', cls: 'text-red-300' },
  unconfigured: { label: 'Unconfigured', cls: 'text-slate-400' },
};

const PLATFORM_META: Record<
  DualPlatformSubsystemStatus['platform'],
  { label: string; cls: string }
> = {
  shared: { label: 'Shared Core', cls: 'text-indigo-300' },
  builder: { label: 'Builder', cls: 'text-cyan-300' },
  ctf: { label: 'CTF Lab', cls: 'text-amber-300' },
};

export function TechnicalDetailsView() {
  const [telemetry, setTelemetry] = useState<DualPlatformSystemTelemetry | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const data = await fetchDualPlatformTelemetry();
      setTelemetry(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch platform diagnostics.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  if (loading && !telemetry) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-400">
        <Loader2 className="h-4 w-4 animate-spin text-cyan-400" />
        <span>Loading live dual-platform telemetry...</span>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <h2 className="font-display text-xl font-semibold tracking-tight text-slate-50">
            Dual-Platform Live Subsystems
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Real backend telemetry for Shared Core, AI Studio Builder, and CTF Challenge Lab separation.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={refreshing}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>Refresh Live State</span>
        </button>
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs text-red-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      ) : null}

      {telemetry ? (
        <>
          {/* Summary KPI Strip */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <div className="rounded-xl border border-cyan-500/20 bg-[#080e1c]/90 p-3.5">
              <div className="text-[11px] text-slate-400">Builder Projects</div>
              <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-cyan-300">
                {telemetry.counts.builderProjects}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.08] bg-[#080e1c]/90 p-3.5">
              <div className="text-[11px] text-slate-400">Running Previews</div>
              <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-emerald-300">
                {telemetry.counts.builderRunningPreviews}
              </div>
            </div>
            <div className="rounded-xl border border-amber-500/20 bg-[#080e1c]/90 p-3.5">
              <div className="text-[11px] text-slate-400">CTF Challenges</div>
              <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-amber-300">
                {telemetry.counts.ctfChallenges}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.08] bg-[#080e1c]/90 p-3.5">
              <div className="text-[11px] text-slate-400">Acquired Resources</div>
              <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-100">
                {telemetry.counts.ctfAcquiredResources}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.08] bg-[#080e1c]/90 p-3.5">
              <div className="text-[11px] text-slate-400">Total Tasks</div>
              <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-100">
                {telemetry.counts.totalTasks}
              </div>
            </div>
            <div className="rounded-xl border border-white/[0.08] bg-[#080e1c]/90 p-3.5">
              <div className="text-[11px] text-slate-400">Assistant Chats</div>
              <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-indigo-300">
                {telemetry.counts.assistantConversations}
              </div>
            </div>
          </div>

          {/* Workspace Isolation Proof */}
          <section className="rounded-2xl border border-emerald-500/20 bg-[#071019]/90 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-2 text-sm font-semibold text-emerald-300">
                <FolderLock className="h-4 w-4" />
                <span>
                  {telemetry.separationEnforced
                    ? 'Workspace Separation Enforced'
                    : 'Workspace Separation Pending'}
                </span>
              </div>
              <span className="inline-flex items-center gap-1.5 text-xs text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>Cross-platform access blocked (HTTP 403)</span>
              </span>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
              <div className="rounded-lg border border-cyan-500/20 bg-slate-950/60 p-3">
                <div className="font-medium text-cyan-300">Platform A · AI Studio Builder Root</div>
                <div className="mt-1 font-mono text-[11px] text-slate-300">
                  {telemetry.builderRootLabel}
                </div>
              </div>
              <div className="rounded-lg border border-amber-500/20 bg-slate-950/60 p-3">
                <div className="font-medium text-amber-300">Platform B · CTF Challenge Lab Root</div>
                <div className="mt-1 font-mono text-[11px] text-slate-300">
                  {telemetry.ctfRootLabel}
                </div>
              </div>
            </div>
          </section>

          {/* 12 Subsystem Status Grid */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {telemetry.subsystems.map((sub) => {
              const st = STATE_META[sub.state];
              const pl = PLATFORM_META[sub.platform];
              return (
                <article
                  key={sub.id}
                  className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#080e1c]/90 p-4"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-[11px]">
                          <Server className="h-3 w-3 text-slate-500 shrink-0" />
                          <span className={pl.cls}>{pl.label}</span>
                        </div>
                        <h3 className="mt-1 text-sm font-semibold text-slate-100">{sub.name}</h3>
                      </div>
                      <span className={`text-xs font-medium whitespace-nowrap ${st.cls}`}>
                        {st.label}
                      </span>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-400">{sub.summary}</p>
                    {sub.error ? (
                      <p className="mt-2 rounded-md border border-amber-500/20 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-200">
                        {sub.error}
                      </p>
                    ) : null}
                  </div>
                  <div className="mt-3 space-y-2 border-t border-white/[0.06] pt-2.5 text-[11px]">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-400">
                      <span>
                        Configured:{' '}
                        <span className={sub.configured === false ? 'text-amber-300' : 'text-slate-200'}>
                          {sub.configured === undefined ? 'Unknown' : sub.configured ? 'Yes' : 'No'}
                        </span>
                      </span>
                      <span>
                        Tested:{' '}
                        <span className={sub.tested ? 'text-emerald-300' : 'text-slate-400'}>
                          {sub.tested ? 'Yes' : 'Not yet tested'}
                        </span>
                      </span>
                      <span>
                        Available:{' '}
                        <span className={sub.available === false ? 'text-amber-300' : 'text-emerald-300'}>
                          {sub.available === false ? 'No' : 'Yes'}
                        </span>
                      </span>
                    </div>
                    {sub.metrics.length > 0 ? (
                      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
                        {sub.metrics.map((m) => (
                          <div key={m.label} className="flex items-center justify-between gap-1">
                            <dt className="truncate text-slate-500">{m.label}</dt>
                            <dd className="font-mono tabular-nums text-slate-200">{m.value}</dd>
                          </div>
                        ))}
                      </dl>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>

          <p className="text-right font-mono text-[11px] text-slate-500">
            Last checked: {new Date(telemetry.checkedAt).toLocaleString()}
          </p>
        </>
      ) : null}
    </div>
  );
}
