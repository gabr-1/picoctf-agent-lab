import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Square,
  XCircle,
} from 'lucide-react';
import type {
  IntegrationBadgeState,
  IntegrationStatusDashboard,
} from '@shared/types';
import {
  fetchIntegrationStatus,
  restartInternalOpenCode,
  rotateInternalOpenCodeCredentials,
  startInternalOpenCode,
  stopInternalOpenCode,
} from '@/api/client';

interface IntegrationStatusCardProps {
  initialStatus?: IntegrationStatusDashboard | null;
}

const BADGE_META: Record<IntegrationBadgeState, { label: string; textClass: string }> = {
  installed: { label: 'Installed', textClass: 'text-cyan-200' },
  configured: { label: 'Configured', textClass: 'text-sky-300' },
  running: { label: 'Running', textClass: 'text-cyan-300' },
  connected: { label: 'Connected', textClass: 'text-emerald-300' },
  tested_successfully: { label: 'Tested successfully', textClass: 'text-emerald-300' },
  unavailable: { label: 'Unavailable', textClass: 'text-amber-300' },
};

function StatusLabel({ state }: { state: IntegrationBadgeState }) {
  const meta = BADGE_META[state] ?? BADGE_META.unavailable;
  return <span className={`text-xs font-medium ${meta.textClass}`}>{meta.label}</span>;
}

export function IntegrationStatusCard({ initialStatus = null }: IntegrationStatusCardProps) {
  const [status, setStatus] = useState<IntegrationStatusDashboard | null>(initialStatus);
  const [loading, setLoading] = useState(!initialStatus);
  const [refreshing, setRefreshing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (forceRefresh: boolean) => {
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const next = await fetchIntegrationStatus(forceRefresh);
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch integration status.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (initialStatus) {
      return;
    }
    let cancelled = false;
    fetchIntegrationStatus(false)
      .then((next) => {
        if (!cancelled) {
          setStatus(next);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to fetch integration status.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialStatus]);

  const handleStart = async () => {
    setStarting(true);
    setError(null);
    setMessage(null);
    try {
      const res = await startInternalOpenCode();
      setMessage(
        res.ok
          ? `Internal OpenCode runtime started (${res.runtime.binaryVersion ?? res.runtime.state}).`
          : res.runtime.reason
      );
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start OpenCode runtime.');
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setStopping(true);
    setError(null);
    setMessage(null);
    try {
      const res = await stopInternalOpenCode();
      setMessage(
        res.ok ? 'Internal OpenCode runtime stopped cleanly.' : res.runtime.reason
      );
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to stop OpenCode runtime.');
    } finally {
      setStopping(false);
    }
  };

  const handleRestart = async () => {
    setRestarting(true);
    setError(null);
    setMessage(null);
    try {
      const res = await restartInternalOpenCode();
      setMessage(
        res.ok
          ? `Internal OpenCode runtime restarted cleanly (${res.runtime.binaryVersion ?? 'ready'}).`
          : res.runtime.reason
      );
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to restart OpenCode runtime.');
    } finally {
      setRestarting(false);
    }
  };

  const handleRotate = async () => {
    setRotating(true);
    setError(null);
    setMessage(null);
    try {
      const res = await rotateInternalOpenCodeCredentials();
      setMessage(res.message);
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to rotate internal credentials.');
    } finally {
      setRotating(false);
    }
  };

  const apiChecks = status
    ? [
        { label: '/global/health (JSON)', ok: status.openCode.apiProbes.globalHealth },
        { label: '/session', ok: status.openCode.apiProbes.session },
        { label: '/config', ok: status.openCode.apiProbes.config },
        { label: '/provider', ok: status.openCode.apiProbes.provider },
        { label: 'Unauth rejected (401)', ok: status.openCode.apiProbes.unauthenticatedRejected },
      ]
    : [];

  return (
    <section
      id="settings-integrations"
      className="scroll-mt-20 rounded-xl border border-white/10 bg-[#0b1120]/90 p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3.5">
        <div className="flex items-center gap-2">
          <Server className="h-4 w-4 text-cyan-300" />
          <h2 className="font-display text-base font-semibold text-white">
            Internal Runtime &amp; Integration Status
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={refreshing || loading}
            onClick={() => void load(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            disabled={starting || stopping || restarting || Boolean(status?.openCode.running)}
            onClick={() => void handleStart()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/10 disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            <span>{starting ? 'Starting...' : 'Start'}</span>
          </button>
          <button
            type="button"
            disabled={stopping || starting || restarting || !status?.openCode.running}
            onClick={() => void handleStop()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/10 disabled:opacity-50"
          >
            <Square className="h-3.5 w-3.5" />
            <span>{stopping ? 'Stopping...' : 'Stop'}</span>
          </button>
          <button
            type="button"
            disabled={restarting || starting || stopping}
            onClick={() => void handleRestart()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
          >
            <RotateCcw className={`h-3.5 w-3.5 ${restarting ? 'animate-spin' : ''}`} />
            <span>{restarting ? 'Restarting...' : 'Restart'}</span>
          </button>
          <button
            type="button"
            disabled={rotating}
            onClick={() => void handleRotate()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
          >
            <KeyRound className="h-3.5 w-3.5 text-cyan-300" />
            <span>{rotating ? 'Rotating...' : 'Rotate Credentials'}</span>
          </button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-500/35 bg-red-950/35 px-3.5 py-2.5 text-xs text-red-200"
        >
          {error}
        </div>
      ) : null}

      {message ? (
        <div
          role="status"
          className="mt-4 rounded-lg border border-emerald-500/35 bg-emerald-950/30 px-3.5 py-2.5 text-xs text-emerald-100"
        >
          {message}
        </div>
      ) : null}

      {loading && !status ? (
        <p className="mt-4 text-xs text-slate-400">Probing internal runtime and host capabilities...</p>
      ) : status ? (
        <div className="mt-4 space-y-5">
          {/* Core services table */}
          <div className="overflow-x-auto rounded-lg border border-white/[0.08]">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.08] bg-slate-950/60 text-slate-400">
                  <th className="px-4 py-2.5 font-medium">Component</th>
                  <th className="px-4 py-2.5 font-medium">State</th>
                  <th className="px-4 py-2.5 font-medium">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                <tr>
                  <td className="px-4 py-2.5 font-medium text-slate-100 whitespace-nowrap">
                    CTF Agent (OpenCode CLI &amp; Server)
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    <StatusLabel state={status.openCode.badge} />
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">
                    <div>{status.openCode.reason}</div>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-400 tabular-nums">
                      <span>Process: {status.openCode.running ? 'Running' : status.openCode.state ?? 'Stopped'}</span>
                      <span>API: {status.openCode.connected ? 'Available' : 'Unavailable'}</span>
                      <span>Auth: {status.openCode.configured ? 'Configured' : 'Missing'}</span>
                      <span>
                        Provider: {status.openCode.providerConfigured ? 'Connected' : 'Setup required'}
                      </span>
                      <span>
                        Model: {status.openCode.modelAvailable ? 'Available' : 'Unavailable'}
                        {status.openCode.configuredModel ? ` (${status.openCode.configuredModel})` : ''}
                      </span>
                      <span>In flight: {status.openCode.inFlightRequests ?? 0}</span>
                      <span>
                        Verified response:{' '}
                        {status.openCode.lastSuccessfulModelResponseAt
                          ? new Date(status.openCode.lastSuccessfulModelResponseAt).toLocaleString()
                          : 'None yet'}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
                      <span>Version: {status.openCode.version ?? 'not detected'}</span>
                      <span>Managed: {status.openCode.managedInternally ? 'Internal' : 'External'}</span>
                      <span>Restarts: {status.openCode.restartCount}</span>
                      {status.openCode.lastSessionActivityAt ? (
                        <span>
                          Last session activity:{' '}
                          {new Date(status.openCode.lastSessionActivityAt).toLocaleString()}
                        </span>
                      ) : null}
                      {status.openCode.nativeConfigPath ? (
                        <span className="font-mono">Config: {status.openCode.nativeConfigPath}</span>
                      ) : null}
                    </div>
                    {status.openCode.lastModelError ? (
                      <p className="mt-1 font-mono text-[11px] text-amber-300">
                        Last model error: {status.openCode.lastModelError}
                      </p>
                    ) : null}
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 font-medium text-slate-100 whitespace-nowrap">
                    B345T 44 Assistant (OpenRouter API)
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    <StatusLabel state={status.openRouter.badge} />
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">
                    <div>{status.openRouter.reason}</div>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
                      <span>Scope: Assistant only (separate from OpenCode)</span>
                      <span>Model: {status.openRouter.selectedModel}</span>
                      <span>Pricing: {status.openRouter.selectedModelPricingStatus}</span>
                      <span>
                        Free-Only: {status.openRouter.freeOnlyDefault ? 'On ($0.00 ceiling)' : 'Off'}
                      </span>
                      <span>Max calls: {status.openRouter.maxModelCallsPerRun}</span>
                    </div>
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 font-medium text-slate-100 whitespace-nowrap">
                    Workspace Storage
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    <StatusLabel state={status.workspaceStorage.badge} />
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">
                    {status.workspaceStorage.detail} (<span className="tabular-nums">{status.workspaceStorage.workspaceCount}</span> workspace(s), driver: {status.workspaceStorage.driver})
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 font-medium text-slate-100 whitespace-nowrap">
                    Sandbox Terminal
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    <StatusLabel state={status.terminal.badge} />
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">{status.terminal.detail}</td>
                </tr>
                <tr>
                  <td className="px-4 py-2.5 font-medium text-slate-100 whitespace-nowrap">
                    Live Project Preview
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    <StatusLabel state={status.preview.badge} />
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">{status.preview.detail}</td>
                </tr>
              </tbody>
            </table>
          </div>

          {/* Real API Probe & Hosting Capability Summary */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3.5 text-xs">
              <div className="mb-2 flex items-center gap-1.5 font-medium text-slate-200">
                <ShieldCheck className="h-3.5 w-3.5 text-cyan-300" />
                <span>OpenCode API Compatibility Checks</span>
              </div>
              <ul className="space-y-1.5">
                {apiChecks.map((chk) => (
                  <li key={chk.label} className="flex items-center justify-between gap-2 text-slate-300">
                    <span className="font-mono text-[11px]">{chk.label}</span>
                    {chk.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-slate-500" />
                    )}
                  </li>
                ))}
                <li className="flex items-center justify-between gap-2 text-slate-300">
                  <span className="font-mono text-[11px]">/api/info</span>
                  <span className="text-[11px] text-slate-400">
                    {status.openCode.apiProbes.apiInfo === 'html_spa'
                      ? 'SPA HTML fallback'
                      : status.openCode.apiProbes.apiInfo}
                  </span>
                </li>
              </ul>
            </div>

            <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3.5 text-xs">
              <div className="mb-2 font-medium text-slate-200">
                Deployment Compatibility ({status.hosting.platform}/{status.hosting.arch} · {status.hosting.nodeVersion})
              </div>
              <ul className="space-y-1 text-[11px] text-slate-300">
                <li>Child processes: {status.hosting.childProcesses.supported ? 'Supported' : 'Missing'}</li>
                <li>Native OpenCode binary: {status.hosting.nativeBinaryExecution.supported ? 'Supported' : 'Missing'}</li>
                <li>Writable storage: {status.hosting.persistentStorage.supported ? 'Supported' : 'Missing'}</li>
                <li>Background runtime: {status.hosting.backgroundProcesses.supported ? 'Supported' : 'Missing'}</li>
                <li>Preview proxy ports: {status.hosting.previewProxy.supported ? 'Supported' : 'Missing'}</li>
                <li>Restart recovery: {status.hosting.restartRecovery.supported ? 'Supported' : 'Missing'}</li>
              </ul>
              {status.hosting.recommendedAlternative ? (
                <p className="mt-2 text-[11px] text-amber-200">
                  {status.hosting.recommendedAlternative}
                </p>
              ) : null}
            </div>
          </div>

          <p className="text-[11px] text-slate-500 tabular-nums">
            Last health check: {new Date(status.openCode.lastHealthCheckAt ?? status.checkedAt).toLocaleString()}
            {status.openCode.credentialRotatedAt
              ? ` · Credentials rotated: ${new Date(status.openCode.credentialRotatedAt).toLocaleString()}`
              : ''}
          </p>
        </div>
      ) : null}
    </section>
  );
}
