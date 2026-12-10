import {
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  FileSearch,
  Layers,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type {
  AgentAnalyzeResponse,
  ArchitectureOverviewResponse,
  Challenge,
  PublicModelDescriptor,
  TerminalHistoryEntry,
  TerminalStatusResponse,
  AgentRunSummary,
  ModelUsageEventView,
} from '@shared/types';
import type { ExecutionMode } from './HeroComposer';

interface AgentActivityFeedProps {
  challenge: Challenge;
  architecture: ArchitectureOverviewResponse | null;
  availableModels?: PublicModelDescriptor[];
  selectedModelDescriptor?: PublicModelDescriptor | null;
  terminalStatus: TerminalStatusResponse | null;
  terminalHistory: TerminalHistoryEntry[];
  executionMode: ExecutionMode;
  selectedModelId: string;
  analysisResult?: AgentAnalyzeResponse | null;
  analyzing?: boolean;
  analysisError?: string | null;
  runs?: AgentRunSummary[];
  activeRunId?: string | null;
  runUsage?: ModelUsageEventView[];
  onCancelRun?: () => void;
}

type StepState = 'completed' | 'active' | 'gated';

interface ActivityStep {
  id: string;
  label: string;
  detail: string;
  timestamp: string;
  state: StepState;
  icon: 'received' | 'classify' | 'agent' | 'files' | 'tools' | 'progress' | 'verify';
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function renderIcon(kind: ActivityStep['icon']) {
  switch (kind) {
    case 'received':
      return <Layers className="h-4 w-4 text-cyan-300" />;
    case 'classify':
      return <CheckCircle2 className="h-4 w-4 text-teal-300" />;
    case 'agent':
      return <Cpu className="h-4 w-4 text-blue-300" />;
    case 'files':
      return <FileSearch className="h-4 w-4 text-cyan-300" />;
    case 'tools':
      return <Terminal className="h-4 w-4 text-teal-300" />;
    case 'progress':
      return <Clock className="h-4 w-4 text-amber-300" />;
    case 'verify':
      return <ShieldCheck className="h-4 w-4 text-emerald-300" />;
  }
}

export function AgentActivityFeed({
  challenge,
  architecture,
  availableModels,
  selectedModelDescriptor,
  terminalStatus,
  terminalHistory,
  executionMode,
  selectedModelId,
  analysisResult,
  analyzing = false,
  analysisError = null,
  runs = [],
  activeRunId,
  runUsage = [],
  onCancelRun,
}: AgentActivityFeedProps) {
  const readyTools =
    terminalStatus?.tools.filter((t) => t.availableInActiveDriver).map((t) => t.name) ?? [];
  const containerOnlyTools =
    terminalStatus?.tools.filter((t) => !t.availableInActiveDriver).map((t) => t.name) ?? [];

  const registeredModels = availableModels ?? architecture?.models ?? [];
  const matchedModel =
    selectedModelId !== 'auto'
      ? registeredModels.find((m) => m.id === selectedModelId) ?? selectedModelDescriptor ?? null
      : registeredModels.find(
          (m) => m.enabled && m.providerConfigured !== false && (m.isFree === true || m.tier === 'free')
        ) ?? null;

  let agentStepState: StepState = matchedModel ? 'active' : 'gated';
  let agentStepTimestamp = formatTime(challenge.updatedAt);
  let modelDetail = matchedModel
    ? `Target model: ${matchedModel.displayName} (${matchedModel.tier} tier · ${matchedModel.providerId}). Server-side analysis ready.`
    : `Mode: ${executionMode === 'agent' ? 'Agent Mode (Command Execution Disabled)' : 'Guided Mode'} · Policy: free-first (${registeredModels.length} catalogue model(s) discovered). Configure OPENROUTER_API_KEY on the backend to run analysis.`;

  if (analyzing) {
    agentStepState = 'active';
    agentStepTimestamp = formatTime(new Date().toISOString());
    modelDetail = `Executing server-side CTF analysis using ${
      selectedModelId === 'auto'
        ? 'auto free-first model selection'
        : matchedModel?.displayName ?? selectedModelId
    }...`;
  } else if (analysisResult) {
    agentStepState = 'completed';
    agentStepTimestamp = formatTime(analysisResult.analyzedAt);
    modelDetail = `Requested: ${analysisResult.requestedModel} → Used: ${analysisResult.modelUsed.displayName} (${analysisResult.selectedModel} · ${analysisResult.modelPricingClass} tier · ${analysisResult.modelUsed.selectionMode}${analysisResult.fallbackUsed ? ' · fallback used' : ''}). ${analysisResult.routingReason}`;
  } else if (analysisError) {
    agentStepState = 'gated';
    modelDetail = `Server-side analysis did not complete: ${analysisError}`;
  }

  const includedFilesCount =
    analysisResult?.analyzedFiles.filter((f) => f.included).length ?? 0;

  const lastCommand = terminalHistory[terminalHistory.length - 1];

  const steps: ActivityStep[] = [
    {
      id: 'received',
      label: 'Challenge received',
      detail: `Workspace ${challenge.id} active in ${
        architecture?.persistence.driver ?? 'local-json-filesystem'
      } storage.`,
      timestamp: formatTime(challenge.createdAt),
      state: 'completed',
      icon: 'received',
    },
    {
      id: 'classification',
      label: 'Challenge classification',
      detail: `${challenge.category} · ${challenge.difficulty} · ${challenge.points} pts · Expected flag: ${challenge.flagFormat}.`,
      timestamp: formatTime(challenge.updatedAt),
      state: 'completed',
      icon: 'classify',
    },
    {
      id: 'agent',
      label: 'Agent & model routing',
      detail: modelDetail,
      timestamp: agentStepTimestamp,
      state: agentStepState,
      icon: 'agent',
    },
    {
      id: 'files',
      label: 'Files being inspected',
      detail:
        challenge.files.length > 0
          ? `${challenge.files.length} workspace file(s) staged: ${challenge.files
              .map((f) => `${f.originalName} (${f.sizeBytes} B)`)
              .join(', ')}.${
              analysisResult
                ? ` ${includedFilesCount} of ${analysisResult.analyzedFiles.length} file(s) included in latest AI triage.`
                : ''
            }`
          : 'No artifacts uploaded yet. Attach challenge files below to stage them inside /workspace.',
      timestamp:
        challenge.files.length > 0
          ? formatTime(challenge.files[challenge.files.length - 1].uploadedAt)
          : formatTime(challenge.updatedAt),
      state: challenge.files.length > 0 ? 'completed' : 'active',
      icon: 'files',
    },
    {
      id: 'tools',
      label: 'Tools being considered',
      detail: terminalStatus
        ? `Driver: ${terminalStatus.driverName}. Ready: ${
            readyTools.length ? readyTools.join(', ') : 'none'
          }. Container-only: ${
            containerOnlyTools.length ? containerOnlyTools.join(', ') : 'none'
          }.`
        : 'Checking terminal sandbox tool availability...',
      timestamp: formatTime(new Date().toISOString()),
      state: terminalStatus ? 'completed' : 'active',
      icon: 'tools',
    },
    {
      id: 'progress',
      label: 'Analysis progress',
      detail:
        terminalHistory.length > 0
          ? `${terminalHistory.length} manual sandbox command(s) recorded. Last: "${lastCommand.command}" (exit ${lastCommand.exitCode}). Autonomous AI command execution remains disabled.`
          : 'Server-side AI triage active; autonomous AI terminal command execution remains disabled pending Stage 4 approval gating.',
      timestamp: lastCommand ? formatTime(lastCommand.executedAt) : formatTime(challenge.updatedAt),
      state: terminalHistory.length > 0 || Boolean(analysisResult) ? 'completed' : 'active',
      icon: 'progress',
    },
    {
      id: 'verification',
      label: 'Results & verification status',
      detail:
        challenge.status === 'solved'
          ? `Marked Solved${challenge.submittedFlag ? ` · Recorded flag: ${challenge.submittedFlag}` : ''}. Independent AI verifier activates in Stage 5.`
          : challenge.submittedFlag
            ? `Candidate flag recorded (${challenge.submittedFlag}) · Status: ${challenge.status.replace('_', ' ')}.`
            : `Status: ${challenge.status.replace('_', ' ')} · Awaiting flag or workspace verification.`,
      timestamp: formatTime(challenge.updatedAt),
      state: challenge.status === 'solved' ? 'completed' : 'gated',
      icon: 'verify',
    },
  ];

  return (
    <section className="rounded-2xl border border-white/10 bg-[#080e1c]/90 p-5 backdrop-blur-xl sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-white">
            Workspace Activity & Analysis Feed
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Live workspace state, model triage routing, artifact staging, and sandbox readiness
          </p>
        </div>

        <span className="inline-flex items-center gap-2 rounded-full border border-cyan-400/25 bg-cyan-500/10 px-3 py-1 text-xs font-medium text-cyan-200 whitespace-nowrap shrink-0">
          <Bot className="h-3.5 w-3.5 text-cyan-300" />
          <span>{executionMode === 'agent' ? 'Agent Mode · Gated' : 'Guided Workspace'}</span>
        </span>
      </div>

      <ol className="mt-4 divide-y divide-white/5">
        {steps.map((step) => (
          <li key={step.id} className="flex items-start justify-between gap-4 py-3.5">
            <div className="flex min-w-0 items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-slate-950/80">
                {renderIcon(step.icon)}
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-slate-100">{step.label}</span>
                  <span
                    className={`text-[11px] font-medium ${
                      step.state === 'completed'
                        ? 'text-emerald-400'
                        : step.state === 'active'
                          ? 'text-cyan-300'
                          : 'text-slate-400'
                    }`}
                  >
                    {step.state === 'completed'
                      ? 'Verified'
                      : step.state === 'active'
                        ? 'Active'
                        : 'Stage Gated'}
                  </span>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{step.detail}</p>
              </div>
            </div>

            <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500">
              {step.timestamp}
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-5 border-t border-white/[0.08] pt-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">Analysis run history</h3>
          {activeRunId ? <button type="button" onClick={onCancelRun} className="rounded-md border border-amber-400/30 px-2.5 py-1 text-xs text-amber-200 hover:bg-amber-400/10">Cancel run</button> : null}
        </div>
        {runs.length === 0 ? <p className="text-xs text-slate-500">No saved analysis runs yet.</p> : (
          <ol className="divide-y divide-white/5">
            {runs.slice(0, 8).map((run) => {
              const usage = runUsage.filter((event) => event.runId === run.id);
              const estimated = usage.reduce((sum, event) => sum + (event.estimatedCostUsd ?? 0), 0);
              const reported = usage.reduce((sum, event) => sum + (event.providerReportedCostUsd ?? 0), 0);
              const model = run.result?.modelUsed;
              return <li key={run.id} className="py-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium capitalize text-slate-200">{run.state} · {run.task.message}</span>
                  <time className="font-mono text-slate-500">{formatTime(run.updatedAt)}</time>
                </div>
                {(run.state === 'queued' || run.state === 'running') ? <div className="mt-2 h-1.5 overflow-hidden rounded bg-slate-800"><div className="h-full bg-cyan-400 transition-all" style={{ width: `${run.task.progress}%` }} /></div> : null}
                <div className="mt-1 text-[11px] text-slate-500">{model ? `${model.displayName} · ${model.providerId}` : `${run.attempts.length} model attempt(s)`} · created {formatTime(run.createdAt)}</div>
                {usage.length > 0 ? <div className="mt-1 text-[11px] text-slate-400">{usage.reduce((sum, event) => sum + event.totalTokens, 0).toLocaleString()} tokens · estimated ${estimated.toFixed(6)}{reported > 0 ? ` · provider reported $${reported.toFixed(6)}` : ' · no provider billed-cost report'}</div> : null}
                {run.error ? <p className="mt-1 text-xs text-rose-300">{run.error}</p> : null}
              </li>;
            })}
          </ol>
        )}
      </div>
    </section>
  );
}
