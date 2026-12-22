import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Coins,
  Cpu,
  FileSearch,
  History,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
} from 'lucide-react';
import {
  SPECIALIST_ROLE_IDS,
  type ArchitectureOverviewResponse,
  type Challenge,
  type EvidenceKind,
  type ModelsCatalogueResponse,
  type OrchestrationRunStatus,
  type OrchestratorArchitectureTelemetry,
  type PublicAgentRun,
  type SpecialistRoleId,
} from '@shared/types';
import {
  cancelAgentRun,
  fetchOrchestrationArchitecture,
  getAgentRun,
  listAgentRuns,
  startAgentRun,
} from '@/api/client';

interface OrchestrationDashboardProps {
  challenges: Challenge[];
  fixedChallengeId?: string;
  modelsCatalogue: ModelsCatalogueResponse | null;
  architecture: ArchitectureOverviewResponse | null;
  defaultModelChoice?: string;
  preferredRunId?: string | null;
  onSelectChallenge?: (challengeId: string) => void;
  initialRuns?: PublicAgentRun[];
  initialTotalRunsCount?: number;
  initialSelectedRun?: PublicAgentRun | null;
  initialLoading?: boolean;
  initialError?: string | null;
  initialOrchestration?: OrchestratorArchitectureTelemetry | null;
}

const ROLE_LABELS: Record<SpecialistRoleId, string> = {
  challenge_analyst: 'Challenge Analyst',
  digital_forensics_analyst: 'Digital Forensics Analyst',
  reverse_engineering_analyst: 'Reverse Engineering Analyst',
  cryptography_analyst: 'Cryptography Analyst',
  web_challenge_analyst: 'Web Challenge Analyst',
  verification_analyst: 'Verification Analyst',
};

const ROLE_SCOPE: Record<SpecialistRoleId, string> = {
  challenge_analyst: 'Initial triage, objective framing, artifact map',
  digital_forensics_analyst: 'PCAPs, file magic bytes, carving, stego cues',
  reverse_engineering_analyst: 'Binaries, symbols, control flow, pwn surfaces',
  cryptography_analyst: 'Ciphers, encodings, RSA/AES/XOR structures',
  web_challenge_analyst: 'Cookies, JWTs, HTTP traces, web vulnerabilities',
  verification_analyst: 'Cross-checks findings, contradictions, provenance',
};

function runStatusColor(status: OrchestrationRunStatus): string {
  switch (status) {
    case 'completed':
      return 'text-emerald-400';
    case 'running':
      return 'text-cyan-300';
    case 'queued':
      return 'text-amber-300';
    case 'cancelled':
      return 'text-slate-400';
    case 'failed':
      return 'text-red-400';
  }
}

function taskStatusColor(status: string): string {
  switch (status) {
    case 'completed':
      return 'text-emerald-400';
    case 'running':
      return 'text-cyan-300';
    case 'queued':
    case 'pending':
      return 'text-amber-300';
    case 'cancelled':
      return 'text-slate-400';
    case 'failed':
    case 'timed_out':
      return 'text-red-400';
    default:
      return 'text-slate-400';
  }
}

function formatUsd(value: number | null): string {
  if (value === null) return 'Undocumented';
  if (value === 0) return '$0.0000';
  return `$${value.toFixed(6)}`;
}

export function OrchestrationDashboard({
  challenges,
  fixedChallengeId,
  modelsCatalogue,
  architecture,
  defaultModelChoice = 'auto',
  preferredRunId = null,
  onSelectChallenge,
  initialRuns,
  initialTotalRunsCount,
  initialSelectedRun,
  initialLoading,
  initialError = null,
  initialOrchestration,
}: OrchestrationDashboardProps) {
  const [targetChallengeId, setTargetChallengeId] = useState<string>(
    fixedChallengeId || challenges[0]?.id || ''
  );
  const [modelChoice] = useState<string>(defaultModelChoice || 'auto');
  const [focusPrompt, setFocusPrompt] = useState<string>('');
  const [includeFiles, setIncludeFiles] = useState<boolean>(true);
  const [allowDuplicate, setAllowDuplicate] = useState<boolean>(false);

  const [orchestration, setOrchestration] = useState<OrchestratorArchitectureTelemetry | null>(
    initialOrchestration ?? null
  );
  const [loadingOrchestration, setLoadingOrchestration] = useState<boolean>(
    !fixedChallengeId && initialOrchestration === undefined && initialRuns === undefined
  );
  const [orchestrationError, setOrchestrationError] = useState<string | null>(null);

  const [runs, setRuns] = useState<PublicAgentRun[]>(initialRuns ?? []);
  const [totalRunsCount, setTotalRunsCount] = useState<number>(
    initialTotalRunsCount ?? initialRuns?.length ?? 0
  );
  const [historyOffset, setHistoryOffset] = useState<number>(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    preferredRunId ?? initialSelectedRun?.runId ?? initialRuns?.[0]?.runId ?? null
  );
  const [activeRunDetail, setActiveRunDetail] = useState<PublicAgentRun | null>(
    initialSelectedRun ?? initialRuns?.[0] ?? null
  );

  const [loadingRuns, setLoadingRuns] = useState<boolean>(
    initialLoading !== undefined ? initialLoading : initialRuns === undefined
  );
  const [startingRun, setStartingRun] = useState<boolean>(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(initialError);
  const [evidenceFilter, setEvidenceFilter] = useState<'all' | EvidenceKind>('all');

  const selectedRunIdRef = useRef<string | null>(selectedRunId);
  useEffect(() => {
    selectedRunIdRef.current = selectedRunId;
  }, [selectedRunId]);

  const effectiveChallengeId =
    fixedChallengeId ||
    (targetChallengeId && challenges.some((c) => c.id === targetChallengeId)
      ? targetChallengeId
      : challenges[0]?.id || '');
  const historyPageSize = 8;

  const catalogueProviders = modelsCatalogue?.providers;
  const architectureProviders = architecture?.providers;
  const providerSummaries = useMemo(() => {
    if (catalogueProviders && catalogueProviders.length > 0) {
      return catalogueProviders.map((p) => ({
        id: p.id,
        name: p.name,
        configured: p.configured,
        modelsCount: p.modelsCount,
        stale: p.stale,
      }));
    }
    return (architectureProviders ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      configured: p.configured,
      modelsCount: p.modelsCount,
      stale: false,
    }));
  }, [catalogueProviders, architectureProviders]);

  const loadRunsPage = useCallback(
    async (offsetValue: number, preferRunId?: string | null) => {
      try {
        const res = await listAgentRuns({
          ...(fixedChallengeId ? { challengeId: fixedChallengeId } : {}),
          limit: historyPageSize,
          offset: offsetValue,
        });
        setRuns(res.runs);
        setTotalRunsCount(res.filteredCount);
        setErrorMessage(null);

        const currentSelected = selectedRunIdRef.current;
        const nextSelectedId =
          (preferRunId && res.runs.some((r) => r.runId === preferRunId) ? preferRunId : null) ??
          (currentSelected && res.runs.some((r) => r.runId === currentSelected)
            ? currentSelected
            : res.runs[0]?.runId ?? null);

        if (nextSelectedId) {
          setSelectedRunId(nextSelectedId);
          const matched = res.runs.find((r) => r.runId === nextSelectedId) ?? null;
          if (matched) {
            setActiveRunDetail(matched);
          }
        } else {
          setActiveRunDetail(null);
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to load orchestration runs.');
      } finally {
        setLoadingRuns(false);
      }
    },
    [fixedChallengeId]
  );

  const loadOrchestration = useCallback(async (refresh = false) => {
    setLoadingOrchestration(true);
    try {
      const data = await fetchOrchestrationArchitecture(refresh);
      setOrchestration(data);
      setOrchestrationError(null);
    } catch (err) {
      setOrchestrationError(
        err instanceof Error ? err.message : 'Unable to load autonomous orchestration status.'
      );
    } finally {
      setLoadingOrchestration(false);
    }
  }, []);

  useEffect(() => {
    if (fixedChallengeId || initialOrchestration !== undefined || initialRuns !== undefined) {
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      if (!active) return;
      void loadOrchestration(false);
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [fixedChallengeId, initialOrchestration, initialRuns, loadOrchestration]);

  useEffect(() => {
    if (
      fixedChallengeId ||
      initialOrchestration !== undefined ||
      orchestration?.orchestratorState !== 'active'
    ) {
      return;
    }
    let active = true;
    const interval = setInterval(() => {
      void fetchOrchestrationArchitecture(false)
        .then((next) => {
          if (active) setOrchestration(next);
        })
        .catch(() => {});
    }, 1500);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [fixedChallengeId, initialOrchestration, orchestration?.orchestratorState]);

  // Initial load via timer callback (react-hooks lint clean)
  useEffect(() => {
    if (initialRuns !== undefined) {
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      if (!active) return;
      void loadRunsPage(historyOffset, preferredRunId);
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [historyOffset, loadRunsPage, preferredRunId, initialRuns]);

  // Poll active queued/running investigation every 1.2s until terminal state
  const currentRunIsActive =
    activeRunDetail !== null &&
    (activeRunDetail.status === 'queued' || activeRunDetail.status === 'running');
  const activeRunId = activeRunDetail?.runId ?? null;

  useEffect(() => {
    if (!currentRunIsActive || !activeRunId) {
      return;
    }
    let active = true;

    const interval = setInterval(() => {
      void getAgentRun(activeRunId)
        .then((latest) => {
          if (!active) return;
          setActiveRunDetail(latest);
          setRuns((prev) => prev.map((r) => (r.runId === latest.runId ? latest : r)));
        })
        .catch(() => {});
    }, 1200);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [currentRunIsActive, activeRunId]);

  const handleStartRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveChallengeId) {
      setErrorMessage('Select or create a challenge workspace first.');
      return;
    }

    setStartingRun(true);
    setErrorMessage(null);
    try {
      const created = await startAgentRun({
        challengeId: effectiveChallengeId,
        modelChoice: modelChoice || 'auto',
        userPrompt: focusPrompt.trim() || undefined,
        includeFiles,
        allowDuplicate,
      });
      setHistoryOffset(0);
      setSelectedRunId(created.runId);
      setActiveRunDetail(created);
      setRuns((prev) => [created, ...prev.filter((r) => r.runId !== created.runId)].slice(0, historyPageSize));
      setTotalRunsCount((c) => c + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to start investigation run.');
    } finally {
      setStartingRun(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    setCancellingRunId(runId);
    setErrorMessage(null);
    try {
      const cancelled = await cancelAgentRun(runId);
      setActiveRunDetail(cancelled);
      setRuns((prev) => prev.map((r) => (r.runId === cancelled.runId ? cancelled : r)));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to cancel active run.');
    } finally {
      setCancellingRunId(null);
    }
  };

  const handleSelectRun = async (runId: string) => {
    setSelectedRunId(runId);
    const cached = runs.find((r) => r.runId === runId) ?? null;
    if (cached) {
      setActiveRunDetail(cached);
    }
    try {
      const fresh = await getAgentRun(runId);
      setActiveRunDetail(fresh);
      setRuns((prev) => prev.map((r) => (r.runId === fresh.runId ? fresh : r)));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to fetch run details.');
    }
  };

  const filteredEvidence = useMemo(() => {
    if (!activeRunDetail) return [];
    if (evidenceFilter === 'all') return activeRunDetail.evidence;
    return activeRunDetail.evidence.filter((ev) => ev.kind === evidenceFilter);
  }, [activeRunDetail, evidenceFilter]);

  const completedTasksCount = useMemo(() => {
    if (!activeRunDetail) return 0;
    return activeRunDetail.tasks.filter((t) => t.status === 'completed').length;
  }, [activeRunDetail]);

  const activeSpecialists = orchestration?.activeRun?.specialists ?? orchestration?.idleRoster ?? [];
  const showAutonomousPanel = !fixedChallengeId && (orchestration !== null || loadingOrchestration || orchestrationError !== null);
  const showLegacyTriageExpanded = Boolean(fixedChallengeId || initialRuns !== undefined || activeRunDetail);

  return (
    <div className="space-y-6">
      {showAutonomousPanel ? (
        <section
          aria-label="Autonomous Multi-Agent Orchestration Architecture"
          className="rounded-xl border border-cyan-400/20 bg-[#080e1c]/90 p-5 backdrop-blur-md space-y-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
            <div>
              <div className="flex items-center gap-2">
                <Bot className="h-4 w-4 text-cyan-300" />
                <h2 className="font-display text-base font-semibold text-white">
                  Autonomous Multi-Agent Orchestration
                </h2>
              </div>
              <p className="mt-1 text-xs text-slate-400">
                Fully autonomous collaboration across Analyst, Planner, Architect, Engineers, Internal OpenCode Runtime, QA, Security, and Verification — no manual engagement required.
              </p>
            </div>

            <div className="flex items-center gap-2">
              {orchestration ? (
                <span
                  className={`rounded-md border px-2.5 py-1 font-mono text-xs font-semibold uppercase ${
                    orchestration.orchestratorState === 'active'
                      ? 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200'
                      : orchestration.orchestratorState === 'degraded'
                        ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                        : 'border-emerald-400/35 bg-emerald-500/10 text-emerald-300'
                  }`}
                >
                  {orchestration.orchestratorState}
                </span>
              ) : null}
              <button
                type="button"
                disabled={loadingOrchestration}
                onClick={() => void loadOrchestration(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingOrchestration ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          {orchestrationError ? (
            <div className="rounded-lg border border-red-500/30 bg-red-950/35 px-3.5 py-2.5 text-xs text-red-200">
              {orchestrationError}
            </div>
          ) : null}

          {orchestration ? (
            <>
              <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div className="rounded-lg border border-white/10 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">Orchestrator Mode</div>
                  <div className="mt-1 font-medium text-emerald-300">
                    Autonomous · Zero Manual Steps
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">Active / Total Tasks</div>
                  <div className="mt-1 font-mono tabular-nums font-medium text-white">
                    {orchestration.activeTasksCount} active / {orchestration.totalTasksCount} total
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">Internal OpenCode Runtime</div>
                  <div
                    className={`mt-1 font-mono font-medium ${
                      orchestration.openCodeRuntime.state === 'running' ||
                      orchestration.openCodeRuntime.state === 'external'
                        ? 'text-emerald-300'
                        : 'text-amber-300'
                    }`}
                  >
                    {orchestration.openCodeRuntime.state}
                    {orchestration.openCodeRuntime.version
                      ? ` v${orchestration.openCodeRuntime.version}`
                      : ''}
                  </div>
                </div>
                <div className="rounded-lg border border-white/10 bg-slate-950/70 p-3">
                  <div className="text-[11px] text-slate-400">OpenRouter Catalogue</div>
                  <div
                    className={`mt-1 font-mono font-medium ${
                      orchestration.openRouter.configured ? 'text-cyan-300' : 'text-amber-300'
                    }`}
                  >
                    {orchestration.openRouter.configured
                      ? `Configured (${orchestration.openRouter.modelsCount} models)`
                      : 'Not configured'}
                  </div>
                </div>
              </div>

              {orchestration.activeRun ? (
                <div className="rounded-lg border border-white/10 bg-slate-950/65 p-4 text-xs space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5">
                    <div>
                      <span className="font-mono text-cyan-300">{orchestration.activeRun.mode}</span>
                      <span className="mx-2 text-slate-600">·</span>
                      <span className="font-semibold text-white">{orchestration.activeRun.title}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
                      <span className="text-slate-400">
                        Stage: <strong className="text-slate-200">{orchestration.activeRun.stage}</strong>
                      </span>
                      <span className="text-slate-400">
                        Status: <strong className="text-cyan-300">{orchestration.activeRun.status}</strong>
                      </span>
                      {orchestration.activeRun.buildStatus ? (
                        <span
                          className={
                            orchestration.activeRun.verificationPassed
                              ? 'text-emerald-300'
                              : 'text-amber-300'
                          }
                        >
                          Verify: {orchestration.activeRun.buildStatus}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11px] text-slate-400 tabular-nums">
                    <span>
                      Models: {orchestration.activeRun.modelsUsed.join(', ') || 'None yet'}
                    </span>
                    <span>Calls: {orchestration.activeRun.totalModelCalls}</span>
                    <span>Tokens: {orchestration.activeRun.actualTotalTokens.toLocaleString()}</span>
                    <span>Cost: {formatUsd(orchestration.activeRun.estimatedCostUsd)}</span>
                    <span>OpenCode: {orchestration.activeRun.openCodeStatusReason}</span>
                  </div>

                  {orchestration.activeRun.unresolvedIssues.length > 0 ? (
                    <div className="rounded-md border border-amber-500/30 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
                      {orchestration.activeRun.unresolvedIssues.join(' | ')}
                    </div>
                  ) : null}

                  {orchestration.activeRun.collaborationLog.length > 0 ? (
                    <div className="max-h-40 space-y-1 overflow-y-auto border-t border-white/5 pt-2">
                      {orchestration.activeRun.collaborationLog.slice(-6).map((ex, i) => (
                        <div key={`${ex.actor}-${ex.round}-${i}`} className="text-[11px] text-slate-300">
                          <span className="font-mono text-cyan-300">
                            [R{ex.round} {ex.actor}/{ex.phase}]
                          </span>{' '}
                          <span>{ex.summary}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="rounded-lg border border-white/10 bg-slate-950/50 px-4 py-3 text-xs text-slate-400">
                  Orchestrator is standing by cleanly (0 active tasks). Submit any prompt from Home to watch autonomous specialists coordinate in real time.
                </div>
              )}

              <div>
                <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Specialist Coordination Roster ({activeSpecialists.length} Roles)
                </h3>
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
                  {activeSpecialists.map((spec) => (
                    <div
                      key={spec.role}
                      className="rounded-lg border border-white/10 bg-slate-950/70 p-3 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-semibold text-slate-100">{spec.displayName}</div>
                          <div className="font-mono text-[10px] uppercase text-slate-500">
                            {spec.category}
                            {spec.dependencies.length > 0
                              ? ` · deps: ${spec.dependencies.join(', ')}`
                              : ' · entry point'}
                          </div>
                        </div>
                        <span
                          className={`font-mono text-[11px] font-semibold uppercase ${taskStatusColor(spec.status)}`}
                        >
                          {spec.status}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[11px] text-slate-400">
                        {spec.outputSummary ?? spec.responsibility}
                      </p>
                      {spec.modelUsed ? (
                        <div className="mt-1 font-mono text-[10px] text-cyan-300/90">
                          Model: {spec.modelUsed}
                        </div>
                      ) : null}
                      {spec.artifacts && spec.artifacts.length > 0 ? (
                        <div className="mt-1 truncate font-mono text-[10px] text-slate-400">
                          Artifacts: {spec.artifacts.slice(0, 4).join(', ')}
                          {spec.artifacts.length > 4 ? ` (+${spec.artifacts.length - 4})` : ''}
                        </div>
                      ) : null}
                      {spec.error ? (
                        <div className="mt-1 text-[11px] text-red-300">{spec.error}</div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <p className="text-xs text-slate-400">Loading autonomous orchestrator telemetry...</p>
          )}
        </section>
      ) : null}

      <details
        open={showLegacyTriageExpanded}
        className="rounded-xl border border-white/10 bg-[#080e1c]/60 p-4"
      >
        <summary className="cursor-pointer select-none text-xs font-semibold uppercase tracking-wider text-slate-300 hover:text-white">
          Optional CTF Workspace Triage (Advanced)
        </summary>
        <div className="mt-4 space-y-6">
      {/* 1. Agent Coordinator Panel */}
      <section className="rounded-xl border border-cyan-400/20 bg-[#080e1c]/90 p-5 backdrop-blur-md">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                Agent Coordinator &amp; Multi-Agent Orchestration
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Persistent specialist triage with bounded concurrency (2 calls/step, 8 call budget), free-first routing, and autonomous execution locked off.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-slate-400">
            <span>
              Execution Policy:{' '}
              <strong className="text-emerald-400">
                {architecture?.sandboxPolicy.commandExecutionEnabled ? 'Enabled' : 'Disabled (Human-Only)'}
              </strong>
            </span>
            <span aria-hidden="true" className="text-slate-600">|</span>
            <span>
              Providers Configured:{' '}
              <strong className="text-slate-200 tabular-nums">
                {providerSummaries.filter((p) => p.configured).length}
              </strong>
            </span>
          </div>
        </div>

        <form onSubmit={(e) => void handleStartRun(e)} className="mt-4 space-y-3">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
            {!fixedChallengeId ? (
              <div className="md:col-span-4">
                <label className="mb-1 block text-[11px] font-medium text-slate-400">
                  Target Challenge Workspace
                </label>
                <select
                  value={effectiveChallengeId}
                  onChange={(e) => setTargetChallengeId(e.target.value)}
                  disabled={startingRun || challenges.length === 0}
                  className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-xs text-slate-200 focus:border-cyan-400/60 focus:outline-none"
                >
                  {challenges.length === 0 ? (
                    <option value="">No challenges available</option>
                  ) : (
                    challenges.map((ch) => (
                      <option key={ch.id} value={ch.id} className="bg-slate-900">
                        {ch.title} ({ch.category})
                      </option>
                    ))
                  )}
                </select>
              </div>
            ) : null}

            <div className={fixedChallengeId ? 'md:col-span-5' : 'md:col-span-4'}>
              <span className="mb-1 block text-[11px] font-medium text-slate-400">
                Model Selection
              </span>
              <div className="rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-xs text-slate-300">
                Automatic free-first routing (managed in Settings)
              </div>
            </div>

            <div className={fixedChallengeId ? 'md:col-span-7' : 'md:col-span-4'}>
              <label className="mb-1 block text-[11px] font-medium text-slate-400">
                Investigation Objective (Optional)
              </label>
              <input
                type="text"
                value={focusPrompt}
                onChange={(e) => setFocusPrompt(e.target.value)}
                maxLength={2000}
                placeholder="e.g., Audit cookie session payloads and check artifact hashes..."
                className="w-full rounded-lg border border-white/10 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeFiles}
                  onChange={(e) => setIncludeFiles(e.target.checked)}
                  className="accent-cyan-400"
                />
                <span>Include bounded workspace files</span>
              </label>

              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={allowDuplicate}
                  onChange={(e) => setAllowDuplicate(e.target.checked)}
                  className="accent-cyan-400"
                />
                <span>Allow concurrent run on same challenge</span>
              </label>
            </div>

            <div className="flex items-center gap-2">
              {currentRunIsActive && activeRunDetail ? (
                <button
                  type="button"
                  onClick={() => void handleCancelRun(activeRunDetail.runId)}
                  disabled={cancellingRunId === activeRunDetail.runId}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/40 px-3.5 py-2 text-xs font-medium text-red-200 transition-colors hover:bg-red-950/70 disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <Square className="h-3.5 w-3.5" />
                  {cancellingRunId === activeRunDetail.runId ? 'Cancelling...' : 'Cancel Active Run'}
                </button>
              ) : null}

              <button
                type="submit"
                disabled={startingRun || !effectiveChallengeId}
                className="inline-flex items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                {startingRun ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Starting Investigation...
                  </>
                ) : (
                  <>
                    <Play className="h-3.5 w-3.5" />
                    Start Multi-Agent Run
                  </>
                )}
              </button>
            </div>
          </div>
        </form>

        {errorMessage ? (
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-red-500/35 bg-red-950/35 px-3.5 py-2.5 text-xs text-red-200">
            <ShieldAlert className="mt-0.5 h-4 w-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}
      </section>

      {/* Empty State if no runs exist yet */}
      {!loadingRuns && !activeRunDetail ? (
        <section className="rounded-xl border border-dashed border-white/10 bg-[#0b1120]/70 px-6 py-10 text-center">
          <Bot className="mx-auto h-6 w-6 text-cyan-300/80" />
          <p className="mt-3 text-sm font-medium text-slate-200">
            No multi-agent investigation runs recorded yet
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Launch a coordinated run above to dispatch relevant CTF specialists, verify workspace evidence, and track token/cost usage.
          </p>
        </section>
      ) : null}

      {activeRunDetail ? (
        <>
          {/* 3, 7, 8: Run Progress Tracker, Token Usage Monitor, Cost Monitor */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* 3. Run Progress Tracker */}
            <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
              <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-cyan-300" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                    Run Progress Tracker
                  </h3>
                </div>
                <span className={`font-mono text-xs font-semibold uppercase ${runStatusColor(activeRunDetail.status)}`}>
                  {activeRunDetail.status}
                </span>
              </div>

              <dl className="mt-3 grid grid-cols-2 gap-y-2.5 gap-x-3 text-xs">
                <div>
                  <dt className="text-[11px] text-slate-500">Run ID</dt>
                  <dd className="font-mono text-slate-200 truncate">{activeRunDetail.runId}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Active Phase</dt>
                  <dd className="font-mono capitalize text-cyan-300">
                    {activeRunDetail.phase.replace(/_/g, ' ')}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Specialists Done</dt>
                  <dd className="font-mono tabular-nums text-slate-200">
                    {completedTasksCount} / {activeRunDetail.tasks.length}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Model Call Budget</dt>
                  <dd className="font-mono tabular-nums text-slate-200">
                    {activeRunDetail.usageSummary.totalCalls} / {activeRunDetail.usageSummary.maxCallsBudget}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Task Category</dt>
                  <dd className="capitalize text-slate-300">
                    {activeRunDetail.taskCategory.replace(/_/g, ' ')}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Sandbox Driver</dt>
                  <dd className="font-mono text-slate-300">
                    {activeRunDetail.sandboxInventory.activeDriver} ({activeRunDetail.sandboxInventory.networkMode})
                  </dd>
                </div>
              </dl>

              {activeRunDetail.error ? (
                <div className="mt-3 rounded-md border border-red-500/30 bg-red-950/30 px-2.5 py-2 text-xs text-red-200">
                  {activeRunDetail.error}
                </div>
              ) : null}
            </section>

            {/* 7. Token Usage Monitor */}
            <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
              <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                <div className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 text-teal-300" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                    Token Usage Monitor
                  </h3>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  Actual vs Heuristic
                </span>
              </div>

              <dl className="mt-3 grid grid-cols-2 gap-y-2.5 gap-x-3 text-xs">
                <div>
                  <dt className="text-[11px] text-slate-500">Actual Prompt Tokens</dt>
                  <dd className="font-mono text-sm font-semibold tabular-nums text-white">
                    {activeRunDetail.usageSummary.actualPromptTokens.toLocaleString()}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Actual Completion Tokens</dt>
                  <dd className="font-mono text-sm font-semibold tabular-nums text-white">
                    {activeRunDetail.usageSummary.actualCompletionTokens.toLocaleString()}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Total Actual Tokens</dt>
                  <dd className="font-mono text-sm font-semibold tabular-nums text-cyan-300">
                    {activeRunDetail.usageSummary.actualTotalTokens.toLocaleString()}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Est. Input (Heuristic)</dt>
                  <dd className="font-mono text-sm tabular-nums text-slate-300">
                    ~{activeRunDetail.usageSummary.estimatedPromptTokensTotal.toLocaleString()}
                  </dd>
                </div>
              </dl>

              <p className="mt-3 border-t border-white/5 pt-2 text-[11px] text-slate-500">
                Actual token counts come strictly from provider usage payloads; prompt estimates use conservative ~3 chars/token planning bounds.
              </p>
            </section>

            {/* 8. Cost Monitor */}
            <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-4">
              <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                <div className="flex items-center gap-2">
                  <Coins className="h-4 w-4 text-amber-300" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                    Cost Monitor
                  </h3>
                </div>
                <span className="font-mono text-[11px] text-emerald-400">
                  {activeRunDetail.usageSummary.freeOnlyDefault ? 'Free-Only Default' : 'Paid Enabled'}
                </span>
              </div>

              <dl className="mt-3 grid grid-cols-2 gap-y-2.5 gap-x-3 text-xs">
                <div>
                  <dt className="text-[11px] text-slate-500">Provider-Reported Cost</dt>
                  <dd className="font-mono text-sm font-semibold tabular-nums text-white">
                    {formatUsd(activeRunDetail.usageSummary.providerReportedCostUsd)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Estimated Cost (Rates)</dt>
                  <dd className="font-mono text-sm font-semibold tabular-nums text-cyan-300">
                    {formatUsd(activeRunDetail.usageSummary.estimatedCostUsd)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">USD Spending Ceiling</dt>
                  <dd className="font-mono tabular-nums text-slate-300">
                    {activeRunDetail.usageSummary.usdCeiling !== null
                      ? `$${activeRunDetail.usageSummary.usdCeiling.toFixed(4)}`
                      : 'None (Free Policy)'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Undocumented Pricing Calls</dt>
                  <dd className="font-mono tabular-nums text-slate-300">
                    {activeRunDetail.usageSummary.undocumentedPricingCalls}
                  </dd>
                </div>
              </dl>

              <p className="mt-3 border-t border-white/5 pt-2 text-[11px] text-slate-500">
                Provider-reported charges and catalogue rate estimates are tracked separately; missing pricing rates are never fabricated.
              </p>
            </section>
          </div>

          {/* 2. Specialist Agent Grid */}
          <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
              <div>
                <h3 className="font-display text-sm font-semibold text-white">
                  Specialist Agent Grid
                </h3>
                <p className="text-xs text-slate-400">
                  Only challenge-relevant specialists execute; irrelevant roles remain skipped with explicit rationale.
                </p>
              </div>
              <span className="font-mono text-xs tabular-nums text-slate-400">
                Max {activeRunDetail.limits.maxConcurrentModelCallsPerRun} concurrent calls/run
              </span>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {SPECIALIST_ROLE_IDS.map((roleId) => {
                const task = activeRunDetail.tasks.find((t) => t.role === roleId);
                const skipped = activeRunDetail.skippedSpecialists.find((s) => s.role === roleId);

                return (
                  <div
                    key={roleId}
                    className={`rounded-lg border p-3.5 text-xs ${
                      task
                        ? 'border-white/10 bg-slate-950/70'
                        : 'border-white/5 bg-slate-950/35 opacity-80'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-semibold text-slate-100">{ROLE_LABELS[roleId]}</p>
                        <p className="mt-0.5 text-[11px] text-slate-400">{ROLE_SCOPE[roleId]}</p>
                      </div>
                      <span
                        className={`font-mono text-[11px] font-semibold uppercase shrink-0 ${
                          task ? taskStatusColor(task.status) : 'text-slate-500'
                        }`}
                      >
                        {task ? task.status : 'skipped'}
                      </span>
                    </div>

                    {task ? (
                      <div className="mt-3 space-y-1.5 border-t border-white/5 pt-2.5 text-[11px] text-slate-300">
                        <p className="text-slate-400">{task.selectionReason}</p>
                        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-slate-300">
                          <span className="truncate text-cyan-300">
                            {task.selectedModel ?? task.requestedModel}
                          </span>
                          <span className="tabular-nums text-slate-400">
                            {task.durationMs !== undefined ? `${task.durationMs} ms` : 'pending'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between font-mono text-slate-400">
                          <span>Findings: {task.findingsCount}</span>
                          <span>
                            Tokens: {task.totalTokens !== undefined ? task.totalTokens : 'n/a'}
                          </span>
                        </div>
                        {task.summary ? (
                          <p className="pt-1 text-slate-200 leading-relaxed">{task.summary}</p>
                        ) : null}
                        {task.error ? (
                          <p className="pt-1 text-red-300">{task.error}</p>
                        ) : null}
                      </div>
                    ) : (
                      <p className="mt-3 border-t border-white/5 pt-2 text-[11px] text-slate-500">
                        {skipped?.reason ?? 'Not selected for this challenge.'}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* 4 & 6: Live Activity Feed + Model and Provider Monitor */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* 4. Live Activity Feed */}
            <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-5">
              <div className="flex items-center justify-between border-b border-white/10 pb-3">
                <div className="flex items-center gap-2">
                  <Activity className="h-4 w-4 text-cyan-300" />
                  <h3 className="font-display text-sm font-semibold text-white">
                    Live Investigation Activity Feed
                  </h3>
                </div>
                <span className="font-mono text-xs tabular-nums text-slate-400">
                  {activeRunDetail.events.length} events
                </span>
              </div>

              <div className="mt-3 max-h-80 space-y-2 overflow-y-auto pr-1">
                {activeRunDetail.events.map((evt) => (
                  <div
                    key={evt.id}
                    className="flex items-start gap-3 border-b border-white/5 pb-2 text-xs last:border-b-0"
                  >
                    <span className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-500 shrink-0">
                      {new Date(evt.timestamp).toLocaleTimeString()}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className="text-cyan-300">{evt.type}</span>
                        {evt.specialistRole ? (
                          <span className="text-slate-400">[{ROLE_LABELS[evt.specialistRole]}]</span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-slate-200 leading-relaxed">{evt.message}</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* 6. Model and Provider Monitor */}
            <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-5">
              <div className="flex items-center justify-between border-b border-white/10 pb-3">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-teal-300" />
                  <h3 className="font-display text-sm font-semibold text-white">
                    Model &amp; Provider Routing Monitor
                  </h3>
                </div>
                <span className="font-mono text-xs tabular-nums text-slate-400">
                  {activeRunDetail.usageSummary.modelsUsed.length} model(s) used
                </span>
              </div>

              <div className="mt-3 max-h-80 space-y-3 overflow-y-auto pr-1 text-xs">
                {providerSummaries.map((prov) => (
                  <div
                    key={prov.id}
                    className="flex items-center justify-between rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2"
                  >
                    <div>
                      <p className="font-medium text-slate-200">{prov.name}</p>
                      <p className="font-mono text-[11px] text-slate-400">
                        {prov.modelsCount} cached model(s) · {prov.stale ? 'stale' : 'fresh'}
                      </p>
                    </div>
                    <span
                      className={`font-mono text-[11px] font-semibold ${
                        prov.configured ? 'text-emerald-400' : 'text-amber-300'
                      }`}
                    >
                      {prov.configured ? 'Configured' : 'Key Missing'}
                    </span>
                  </div>
                ))}

                {activeRunDetail.tasks
                  .filter((t) => t.attempts.length > 0 || t.routingReason)
                  .map((task) => (
                    <div
                      key={task.taskId}
                      className="rounded-lg border border-white/10 bg-slate-950/50 p-3"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-200">{task.displayName}</span>
                        <span
                          className={`font-mono text-[11px] ${
                            task.fallbackUsed ? 'text-amber-300' : 'text-emerald-400'
                          }`}
                        >
                          {task.fallbackUsed ? 'Fallback triggered' : 'Primary attempt'}
                        </span>
                      </div>
                      {task.routingReason ? (
                        <p className="mt-1 text-[11px] text-slate-400">{task.routingReason}</p>
                      ) : null}
                      {task.attempts.length > 0 ? (
                        <ul className="mt-1.5 space-y-0.5 font-mono text-[11px] text-slate-400">
                          {task.attempts.map((a) => (
                            <li key={`${task.taskId}-${a.attemptNumber}`}>
                              #{a.attemptNumber} {a.modelId} ({a.tier}) — {a.status} ({a.durationMs} ms)
                              {a.errorSummary ? ` · ${a.errorSummary}` : ''}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ))}
              </div>
            </section>
          </div>

          {/* 5. Evidence Explorer */}
          <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <FileSearch className="h-4 w-4 text-cyan-300" />
                <h3 className="font-display text-sm font-semibold text-white">
                  Shared Evidence &amp; Provenance Explorer ({filteredEvidence.length})
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-white/10 bg-slate-950/70 p-1">
                {(['all', 'verification', 'observation', 'hypothesis', 'unresolved_question'] as const).map(
                  (kind) => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => setEvidenceFilter(kind)}
                      className={`rounded-md px-2.5 py-1 text-[11px] font-medium capitalize transition-colors whitespace-nowrap shrink-0 ${
                        evidenceFilter === kind
                          ? 'bg-cyan-500/20 text-cyan-200'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {kind.replace(/_/g, ' ')}
                    </button>
                  )
                )}
              </div>
            </div>

            {filteredEvidence.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-400">
                No evidence items match the active filter for this run.
              </p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-white/10 text-[11px] text-slate-400">
                      <th className="py-2 pr-3">Kind</th>
                      <th className="py-2 pr-3">Specialist</th>
                      <th className="py-2 pr-3">Claim &amp; Confidence Basis</th>
                      <th className="py-2 pr-3">Provenance</th>
                      <th className="py-2">Confidence / Flags</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {filteredEvidence.map((item) => (
                      <tr key={item.id} className="align-top">
                        <td className="py-2.5 pr-3 font-mono capitalize text-cyan-300 whitespace-nowrap">
                          {item.kind.replace(/_/g, ' ')}
                        </td>
                        <td className="py-2.5 pr-3 text-slate-300 whitespace-nowrap">
                          {ROLE_LABELS[item.specialistRole]}
                        </td>
                        <td className="py-2.5 pr-3">
                          <p className="text-slate-100 leading-relaxed">{item.claim}</p>
                          <p className="mt-1 text-[11px] text-slate-400">{item.confidenceBasis}</p>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-400">
                          {item.sources.length === 0 ? (
                            <span className="text-amber-300">No verified source</span>
                          ) : (
                            <ul className="space-y-0.5">
                              {item.sources.map((src, i) => (
                                <li key={`${item.id}-src-${i}`}>
                                  {src.sourceType}: {src.label}
                                  {src.sha256Prefix ? ` (sha256:${src.sha256Prefix.slice(0, 8)})` : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                        <td className="py-2.5 font-mono text-[11px] whitespace-nowrap">
                          <span className="uppercase text-slate-200">{item.confidence}</span>
                          {item.verifiedByTaskIds.length > 0 ? (
                            <div className="text-emerald-400">Verified</div>
                          ) : null}
                          {item.duplicateOfId ? (
                            <div className="text-slate-400">Dup of {item.duplicateOfId}</div>
                          ) : null}
                          {item.contradictsIds.length > 0 ? (
                            <div className="text-red-400">Contradicted</div>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* 10. Final Investigation Report */}
          <section className="rounded-xl border border-emerald-400/20 bg-[#080e1c]/90 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <h3 className="font-display text-sm font-semibold text-white">
                  Final Consolidated Investigation Report
                </h3>
              </div>
              {activeRunDetail.report ? (
                <span className="font-mono text-xs uppercase text-cyan-300">
                  Overall Confidence: {activeRunDetail.report.confidenceAssessment.overallLevel}
                </span>
              ) : null}
            </div>

            {!activeRunDetail.report ? (
              <p className="py-6 text-center text-xs text-slate-400">
                {currentRunIsActive
                  ? 'Investigation is in progress; consolidated report will appear once specialist phases complete.'
                  : 'No consolidated report available for this run.'}
              </p>
            ) : (
              <div className="mt-4 space-y-5 text-xs">
                <div className="rounded-lg border border-white/10 bg-slate-950/70 p-4">
                  <p className="text-sm leading-relaxed text-slate-100">
                    {activeRunDetail.report.executiveSummary}
                  </p>
                  <p className="mt-2 text-slate-400">
                    <strong className="text-slate-300">Confidence Basis: </strong>
                    {activeRunDetail.report.confidenceAssessment.basis}
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* Verified Findings */}
                  <div className="rounded-lg border border-emerald-400/25 bg-emerald-950/15 p-4">
                    <h4 className="font-semibold uppercase tracking-wider text-emerald-300">
                      Verified Findings ({activeRunDetail.report.verifiedFindings.length})
                    </h4>
                    {activeRunDetail.report.verifiedFindings.length === 0 ? (
                      <p className="mt-2 text-slate-400">No independently verified findings recorded.</p>
                    ) : (
                      <ul className="mt-2 list-disc space-y-1.5 pl-4 text-slate-200">
                        {activeRunDetail.report.verifiedFindings.map((f) => (
                          <li key={f.id}>
                            <span>{f.claim}</span>
                            <span className="ml-1.5 font-mono text-[11px] text-emerald-300">
                              [{ROLE_LABELS[f.specialistRole]}]
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* Supported Hypotheses */}
                  <div className="rounded-lg border border-cyan-400/20 bg-cyan-950/15 p-4">
                    <h4 className="font-semibold uppercase tracking-wider text-cyan-300">
                      Supported Hypotheses ({activeRunDetail.report.supportedHypotheses.length})
                    </h4>
                    {activeRunDetail.report.supportedHypotheses.length === 0 ? (
                      <p className="mt-2 text-slate-400">No supported hypotheses recorded.</p>
                    ) : (
                      <ul className="mt-2 list-disc space-y-1.5 pl-4 text-slate-200">
                        {activeRunDetail.report.supportedHypotheses.map((f) => (
                          <li key={f.id}>
                            <span>{f.claim}</span>
                            <span className="ml-1.5 font-mono text-[11px] text-cyan-300">
                              [{f.confidence}]
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* Unverified Hypotheses */}
                  <div className="rounded-lg border border-amber-400/20 bg-amber-950/15 p-4">
                    <h4 className="font-semibold uppercase tracking-wider text-amber-300">
                      Unverified Hypotheses ({activeRunDetail.report.unverifiedHypotheses.length})
                    </h4>
                    {activeRunDetail.report.unverifiedHypotheses.length === 0 ? (
                      <p className="mt-2 text-slate-400">No unverified speculative leads.</p>
                    ) : (
                      <ul className="mt-2 list-disc space-y-1.5 pl-4 text-slate-200">
                        {activeRunDetail.report.unverifiedHypotheses.map((f) => (
                          <li key={f.id}>{f.claim}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* Contradictory Evidence */}
                  <div className="rounded-lg border border-red-400/25 bg-red-950/15 p-4">
                    <div className="flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 text-red-400" />
                      <h4 className="font-semibold uppercase tracking-wider text-red-300">
                        Contradictory Evidence ({activeRunDetail.report.contradictoryEvidence.length})
                      </h4>
                    </div>
                    {activeRunDetail.report.contradictoryEvidence.length === 0 ? (
                      <p className="mt-2 text-slate-400">No conflicting specialist claims detected.</p>
                    ) : (
                      <ul className="mt-2 space-y-2 text-slate-200">
                        {activeRunDetail.report.contradictoryEvidence.map((ctr) => (
                          <li key={ctr.id} className="rounded border border-red-400/20 bg-slate-950/50 p-2">
                            <p className="font-medium text-red-200">{ctr.summary}</p>
                            <p className="mt-0.5 font-mono text-[11px] text-slate-400">
                              Items: {ctr.itemAId} vs {ctr.itemBId} · Preserved unresolved
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>

                {/* Unresolved Questions & Manual Command Recommendations */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div className="rounded-lg border border-white/10 bg-slate-950/60 p-4">
                    <h4 className="font-semibold uppercase tracking-wider text-slate-200">
                      Unresolved Questions ({activeRunDetail.report.unresolvedQuestions.length})
                    </h4>
                    {activeRunDetail.report.unresolvedQuestions.length === 0 ? (
                      <p className="mt-2 text-slate-400">No open gaps reported.</p>
                    ) : (
                      <ul className="mt-2 list-disc space-y-1.5 pl-4 text-slate-300">
                        {activeRunDetail.report.unresolvedQuestions.map((q, idx) => (
                          <li key={idx}>{q}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="rounded-lg border border-white/10 bg-slate-950/60 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5 text-cyan-300" />
                        <h4 className="font-semibold uppercase tracking-wider text-slate-200">
                          Recommended Manual Commands
                        </h4>
                      </div>
                      <span className="font-mono text-[11px] text-amber-300">
                        Auto-execution disabled
                      </span>
                    </div>
                    {activeRunDetail.report.commandRecommendations.length === 0 ? (
                      <p className="mt-2 text-slate-400">No manual terminal commands proposed.</p>
                    ) : (
                      <ul className="mt-2 space-y-2">
                        {activeRunDetail.report.commandRecommendations.map((cmd) => (
                          <li
                            key={cmd.id}
                            className="rounded border border-white/10 bg-slate-950/80 p-2.5"
                          >
                            <code className="block font-mono text-cyan-300">$ {cmd.command}</code>
                            <p className="mt-1 text-[11px] text-slate-400">
                              {cmd.rationale} ({ROLE_LABELS[cmd.specialistRole]})
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>
        </>
      ) : null}

      {/* 9. Investigation History */}
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-cyan-300" />
            <h3 className="font-display text-sm font-semibold text-white">
              Persisted Investigation History ({totalRunsCount})
            </h3>
          </div>

          <button
            type="button"
            onClick={() => void loadRunsPage(historyOffset)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/10"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>

        {loadingRuns ? (
          <div className="py-6 text-center text-xs text-slate-400">Loading run history...</div>
        ) : runs.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500">
            No persisted investigation runs found.
          </div>
        ) : (
          <>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-white/10 text-[11px] text-slate-400">
                    <th className="py-2 pr-3">Run ID</th>
                    <th className="py-2 pr-3">Challenge</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3 text-right">Calls</th>
                    <th className="py-2 pr-3 text-right">Actual Tokens</th>
                    <th className="py-2 text-right">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {runs.map((run) => {
                    const isSelected = activeRunDetail?.runId === run.runId;
                    return (
                      <tr
                        key={run.runId}
                        onClick={() => void handleSelectRun(run.runId)}
                        className={`cursor-pointer transition-colors hover:bg-white/[0.04] ${
                          isSelected ? 'bg-cyan-500/10' : ''
                        }`}
                      >
                        <td className="py-2.5 pr-3 font-mono text-cyan-300 whitespace-nowrap">
                          {run.runId}
                        </td>
                        <td className="py-2.5 pr-3 text-slate-200">
                          <div className="flex items-center gap-2">
                            <span>{run.challengeTitle}</span>
                            {onSelectChallenge ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectChallenge(run.challengeId);
                                }}
                                className="text-[11px] text-cyan-300 underline hover:text-cyan-200"
                              >
                                Workspace
                              </button>
                            ) : null}
                          </div>
                        </td>
                        <td className={`py-2.5 pr-3 font-mono uppercase whitespace-nowrap ${runStatusColor(run.status)}`}>
                          {run.status}
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-300">
                          {run.usageSummary.totalCalls}/{run.usageSummary.maxCallsBudget}
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-300">
                          {run.usageSummary.actualTotalTokens.toLocaleString()}
                        </td>
                        <td className="py-2.5 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                          {new Date(run.createdAt).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {totalRunsCount > historyPageSize ? (
              <div className="mt-3 flex items-center justify-between border-t border-white/5 pt-3 text-xs text-slate-400">
                <span className="font-mono tabular-nums">
                  Showing {historyOffset + 1}–{Math.min(historyOffset + historyPageSize, totalRunsCount)} of {totalRunsCount}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={historyOffset === 0}
                    onClick={() => setHistoryOffset((o) => Math.max(0, o - historyPageSize))}
                    className="rounded border border-white/10 px-2.5 py-1 hover:bg-white/5 disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={historyOffset + historyPageSize >= totalRunsCount}
                    onClick={() => setHistoryOffset((o) => o + historyPageSize)}
                    className="rounded border border-white/10 px-2.5 py-1 hover:bg-white/5 disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>
        </div>
      </details>
    </div>
  );
}
