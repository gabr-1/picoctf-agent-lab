import { useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  FileCode2,
  HelpCircle,
  Loader2,
  RotateCcw,
  Send,
  TerminalSquare,
  XCircle,
} from 'lucide-react';
import type {
  DualTaskProgressStage,
  GeneralTaskCategory,
  PublicDualTaskResult,
} from '@shared/types';
import { fetchTaskArtifactContent } from '@/api/client';
import { ProjectPreviewPanel } from './ProjectPreviewPanel';
import { SolveResultPanel } from './SolveResultPanel';

interface TaskResultPanelProps {
  task: PublicDualTaskResult;
  retrying?: boolean;
  clarifying?: boolean;
  iterating?: boolean;
  defaultDetailsOpen?: boolean;
  onClarify?: (taskId: string, answer: string) => void;
  onIterate?: (taskId: string, instruction: string) => void;
  onCancel?: (taskId: string) => void;
  onRetry?: (taskId: string) => void;
  onInspectWorkspace?: (workspaceId: string) => void;
  onReset?: () => void;
}

const PROGRESS_STEPS: Array<{ key: string; label: string }> = [
  { key: 'understanding', label: 'Understanding' },
  { key: 'planning', label: 'Planning' },
  { key: 'files', label: 'Files' },
  { key: 'commands', label: 'Commands' },
  { key: 'testing', label: 'Testing' },
  { key: 'improving', label: 'Improving' },
  { key: 'completed', label: 'Completed' },
];

function stageRank(stage: DualTaskProgressStage, rounds = 1): number {
  switch (stage) {
    case 'understanding_request':
      return 0;
    case 'selecting_workflow':
    case 'needs_clarification':
      return 1;
    case 'preparing_workspace':
      return 2;
    case 'agents_working':
      return rounds >= 2 ? 5 : 3;
    case 'testing_verification':
      return 4;
    case 'completed':
    case 'failed':
      return 6;
  }
}

function formatCategoryLabel(category: GeneralTaskCategory | undefined, mode: PublicDualTaskResult['mode']): string {
  switch (category) {
    case 'NEW_PROJECT':
      return 'New Project';
    case 'MODIFY_PROJECT':
      return 'Modify Project';
    case 'DEBUG_PROJECT':
      return 'Debug Project';
    case 'EXPLAIN_CODE':
      return 'Explain Code';
    case 'AUTOMATE_TASK':
      return 'Automation';
    case 'DATA_ANALYSIS':
      return 'Data Analysis';
    case 'SECURITY_CTF':
      return 'Security / CTF';
    case 'OTHER':
      return 'General Task';
    default:
      return mode === 'SOLVE' ? 'Security / CTF' : mode === 'BUILD' ? 'Project' : 'Analyzing';
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function TaskResultPanel({
  task,
  retrying = false,
  clarifying = false,
  iterating = false,
  defaultDetailsOpen = false,
  onClarify,
  onIterate,
  onCancel,
  onRetry,
  onInspectWorkspace,
  onReset,
}: TaskResultPanelProps) {
  const [detailsOverride, setDetailsOverride] = useState<boolean | null>(null);
  const detailsOpen = detailsOverride ?? defaultDetailsOpen;
  const [clarifyDraft, setClarifyDraft] = useState('');
  const [followUpDraft, setFollowUpDraft] = useState('');
  const [openArtifactPath, setOpenArtifactPath] = useState<string | null>(null);
  const [artifactContent, setArtifactContent] = useState<string | null>(null);
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);

  const isRunning = task.status === 'running';
  const isClarifying = task.status === 'needs_clarification';
  const decision = task.analystDecision;
  const build = task.buildResult;
  const td = task.technicalDetails;
  const activeRank = stageRank(task.stage, build?.collaborationRounds ?? 1);
  const categoryLabel = formatCategoryLabel(task.taskCategory ?? decision?.taskCategory, task.mode);
  const hasWebPreviewCandidate =
    task.mode === 'BUILD' &&
    Boolean(
      task.preview ||
        build?.artifacts.some((a) =>
          /(?:^|\/)(?:index\.html|server\.(?:mjs|js)|app\.mjs)$/.test(a.path)
        )
    );

  const handleOpenArtifact = async (filePath: string) => {
    if (openArtifactPath === filePath) {
      setOpenArtifactPath(null);
      setArtifactContent(null);
      return;
    }
    setOpenArtifactPath(filePath);
    setArtifactContent(null);
    setArtifactError(null);
    setArtifactLoading(true);
    try {
      const artifact = await fetchTaskArtifactContent(task.taskId, filePath);
      setArtifactContent(artifact.content);
    } catch (err) {
      setArtifactError(err instanceof Error ? err.message : 'Unable to read project file.');
    } finally {
      setArtifactLoading(false);
    }
  };

  const handleCopySummary = async () => {
    const text = build?.projectSummary ?? task.summary;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedSummary(true);
      setTimeout(() => setCopiedSummary(false), 1800);
    } catch {
      setCopiedSummary(false);
    }
  };

  const handleClarifySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = clarifyDraft.trim();
    if (!clean || !onClarify) return;
    onClarify(task.taskId, clean);
    setClarifyDraft('');
  };

  const handleFollowUpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = followUpDraft.trim();
    if (!clean || !onIterate) return;
    onIterate(task.taskId, clean);
    setFollowUpDraft('');
  };

  return (
    <section
      aria-live="polite"
      className="mx-auto mt-6 w-full max-w-5xl rounded-2xl border border-white/10 bg-[#080e1c]/95 p-5 text-left sm:p-6"
    >
      {/* Header — quiet unboxed metadata */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
        <div className="min-w-0">
          <h2 className="truncate font-display text-lg font-semibold text-slate-50">
            {task.title}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="font-medium text-cyan-300">{categoryLabel}</span>
            {decision ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{decision.detectedDomain}</span>
              </>
            ) : null}
            {task.iterationNumber && task.iterationNumber > 1 ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">Iteration {task.iterationNumber}</span>
              </>
            ) : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
            <span className={isRunning ? 'text-cyan-300' : task.status === 'failed' ? 'text-red-300' : 'text-emerald-300'}>
              Task: {isRunning ? 'Running' : isClarifying ? 'Waiting for input' : task.status === 'failed' ? 'Blocked' : 'Complete'}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              OpenCode:{' '}
              {td?.openCode.available ? 'Active' : td?.openCode.enabled ? 'Unavailable' : 'Standby'}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              AI Request:{' '}
              {isRunning
                ? 'In progress'
                : td?.openRouter.status === 'completed'
                  ? 'Succeeded'
                  : td?.openRouter.status === 'unconfigured'
                    ? 'Key needed'
                    : td?.openRouter.status === 'failed'
                      ? 'Failed'
                      : 'Ready'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isRunning && onCancel ? (
            <button
              type="button"
              onClick={() => onCancel(task.taskId)}
              className="inline-flex h-9 items-center rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 hover:bg-white/[0.08] whitespace-nowrap shrink-0"
            >
              Stop
            </button>
          ) : null}
          {!isRunning && !isClarifying && onRetry ? (
            <button
              type="button"
              disabled={retrying}
              onClick={() => onRetry(task.taskId)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RotateCcw className={`h-3.5 w-3.5 ${retrying ? 'animate-spin' : ''}`} />
              <span>Retry</span>
            </button>
          ) : null}
          {!isRunning && onReset ? (
            <button
              type="button"
              onClick={onReset}
              className="inline-flex h-9 items-center rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 hover:bg-white/[0.08] whitespace-nowrap shrink-0"
            >
              New Task
            </button>
          ) : null}
        </div>
      </div>

      {/* Clean 7-Step Automatic Progress Sequence */}
      <ol
        className="mt-4 grid grid-cols-2 gap-1.5 text-[11px] sm:grid-cols-7"
        aria-label="Workflow progress"
      >
        {PROGRESS_STEPS.map((step, idx) => {
          const isComplete =
            !isRunning && !isClarifying && task.status === 'completed'
              ? true
              : idx < activeRank;
          const isActive = (isRunning || isClarifying) && idx === activeRank;
          const isFailed = task.status === 'failed' && idx === activeRank;
          return (
            <li
              key={step.key}
              className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 ${
                isFailed
                  ? 'border-red-500/35 bg-red-950/30 text-red-200'
                  : isActive
                    ? 'border-cyan-400/40 bg-cyan-950/30 text-cyan-100'
                    : isComplete
                      ? 'border-emerald-500/25 bg-emerald-950/20 text-emerald-200'
                      : 'border-white/[0.06] bg-white/[0.015] text-slate-500'
              }`}
            >
              {isFailed ? (
                <XCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
              ) : isActive ? (
                isClarifying ? (
                  <HelpCircle className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                ) : (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-300" />
                )
              ) : isComplete ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              ) : (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-600" />
              )}
              <span className="truncate">{step.label}</span>
            </li>
          );
        })}
      </ol>

      {/* Needs Clarification Prompt */}
      {isClarifying && task.clarificationQuestion ? (
        <div className="mt-4 rounded-xl border border-amber-400/35 bg-amber-950/25 p-4">
          <div className="flex items-start gap-2.5 text-sm text-amber-100">
            <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
            <div>
              <p className="font-semibold">One quick clarification needed</p>
              <p className="mt-1 text-xs leading-relaxed text-amber-200/90">
                {task.clarificationQuestion}
              </p>
            </div>
          </div>
          {onClarify && task.clarificationCandidates && task.clarificationCandidates.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {task.clarificationCandidates.map((cand) => (
                <button
                  key={cand.workspaceId}
                  type="button"
                  disabled={clarifying}
                  onClick={() => onClarify(task.taskId, cand.workspaceId)}
                  className="inline-flex items-center gap-2 rounded-lg border border-amber-400/40 bg-slate-950/80 px-3 py-1.5 text-left text-xs text-amber-100 transition-colors hover:border-amber-300 hover:bg-amber-500/15 disabled:opacity-50"
                >
                  <span className="font-medium">{cand.title}</span>
                  <span className="font-mono text-[10px] text-amber-300/80">{cand.workspaceId}</span>
                </button>
              ))}
            </div>
          ) : null}
          {onClarify ? (
            <form onSubmit={handleClarifySubmit} className="mt-3 flex flex-wrap gap-2">
              <input
                type="text"
                value={clarifyDraft}
                onChange={(e) => setClarifyDraft(e.target.value)}
                placeholder="Share a bit more detail so B345T 44 can get started..."
                aria-label="Clarification answer"
                className="min-w-[220px] flex-1 rounded-lg border border-amber-400/30 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-300 focus:outline-none"
              />
              <button
                type="submit"
                disabled={clarifying || !clarifyDraft.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{clarifying ? 'Sending...' : 'Continue'}</span>
              </button>
            </form>
          ) : null}
        </div>
      ) : null}

      {/* Main Project Workspace Result */}
      {task.mode === 'BUILD' && build ? (
        <div
          className={`mt-5 grid grid-cols-1 gap-5 ${
            hasWebPreviewCandidate ? 'lg:grid-cols-12' : ''
          }`}
        >
          <div className={hasWebPreviewCandidate ? 'space-y-4 lg:col-span-6' : 'space-y-4'}>
            <div className="rounded-xl border border-white/[0.08] bg-slate-950/45 p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    {build.buildStatus === 'verified_passing' ? (
                      <>
                        <Check className="h-4 w-4 text-emerald-400" />
                        <span className="text-emerald-200">Build &amp; tests verified passing</span>
                      </>
                    ) : build.buildStatus === 'build_failed' ? (
                      <>
                        <AlertCircle className="h-4 w-4 text-red-400" />
                        <span className="text-red-200">Verification reported failures</span>
                      </>
                    ) : build.buildStatus === 'files_generated_untested' ? (
                      <>
                        <AlertCircle className="h-4 w-4 text-amber-300" />
                        <span className="text-amber-200">Project files generated (unverified)</span>
                      </>
                    ) : (
                      <>
                        <XCircle className="h-4 w-4 text-slate-400" />
                        <span className="text-slate-200">Blocked (provider unavailable)</span>
                      </>
                    )}
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-slate-200">
                    {build.projectSummary}
                  </p>
                  <p className="mt-2 text-xs text-slate-400 tabular-nums">
                    {build.techStack.join(' · ')} · {build.collaborationRounds} round
                    {build.collaborationRounds === 1 ? '' : 's'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopySummary()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-white/12 bg-white/[0.04] px-2.5 text-xs text-slate-200 hover:bg-white/[0.08] shrink-0"
                >
                  {copiedSummary ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>{copiedSummary ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              {build.unresolvedIssues.length > 0 ? (
                <ul className="mt-3 list-disc space-y-1 pl-4 text-xs text-slate-300">
                  {build.unresolvedIssues.map((issue, idx) => (
                    <li key={idx}>{issue}</li>
                  ))}
                </ul>
              ) : null}
            </div>

            {/* Project Files */}
            {build.artifacts.length > 0 ? (
              <div className="rounded-xl border border-white/[0.08] bg-slate-950/45 p-4">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <FileCode2 className="h-3.5 w-3.5 text-cyan-300" />
                  <span>Project Files ({build.artifacts.length})</span>
                </h3>
                <ul className="mt-2 divide-y divide-white/[0.05]">
                  {build.artifacts.map((art) => (
                    <li key={art.path} className="py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <button
                          type="button"
                          onClick={() => void handleOpenArtifact(art.path)}
                          className="font-mono text-cyan-300 hover:text-cyan-200 hover:underline"
                        >
                          {art.path}
                        </button>
                        <span className="text-[11px] tabular-nums text-slate-500">
                          {art.action} via {art.appliedBy} · {formatBytes(art.sizeBytes)}
                        </span>
                      </div>
                      {openArtifactPath === art.path ? (
                        <div className="mt-2 rounded-lg border border-white/10 bg-[#050811] p-3">
                          {artifactLoading ? (
                            <p className="text-xs text-slate-400">Loading file...</p>
                          ) : artifactError ? (
                            <p className="text-xs text-red-300">{artifactError}</p>
                          ) : (
                            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-200">
                              {artifactContent}
                            </pre>
                          )}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          {hasWebPreviewCandidate ? (
            <div className="lg:col-span-6">
              <ProjectPreviewPanel
                workspaceId={task.workspaceId}
                initialPreview={task.preview}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Optional Security / CTF Result View */}
      {task.mode === 'SOLVE' && task.solveResult ? (
        <div className="mt-4">
          <SolveResultPanel
            solveRun={task.solveResult}
            defaultDetailsOpen={false}
            onInspectWorkspace={onInspectWorkspace}
          />
        </div>
      ) : null}

      {/* Conversational Follow-up Iteration Bar (stays on SAME project workspace!) */}
      {task.mode === 'BUILD' && !isRunning && !isClarifying && onIterate ? (
        <form
          onSubmit={handleFollowUpSubmit}
          className="mt-5 flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-4"
        >
          <input
            type="text"
            value={followUpDraft}
            onChange={(e) => setFollowUpDraft(e.target.value)}
            placeholder="Request changes to this project (e.g. Make the sidebar smaller, add dark mode, fix preview error)..."
            aria-label="Follow-up project instruction"
            className="min-w-[240px] flex-1 rounded-lg border border-white/12 bg-slate-950/80 px-3.5 py-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
          />
          <button
            type="submit"
            disabled={iterating || !followUpDraft.trim()}
            className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-cyan-400 px-4 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-300 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {iterating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{iterating ? 'Updating...' : 'Update Project'}</span>
          </button>
        </form>
      ) : null}

      {/* Collapsible Background Terminal Logs & Collaboration Details */}
      <div className="mt-4 border-t border-white/[0.07] pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setDetailsOverride(!detailsOpen)}
            aria-expanded={detailsOpen}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 hover:text-white"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${detailsOpen ? 'rotate-180' : ''}`}
            />
            <span>
              {detailsOpen ? 'Hide terminal & technical details' : 'Show terminal & technical details'}
            </span>
          </button>
          {onInspectWorkspace ? (
            <button
              type="button"
              onClick={() => onInspectWorkspace(task.workspaceId)}
              className="text-xs font-medium text-cyan-300 hover:text-cyan-200"
            >
              Open workspace diagnostics
            </button>
          ) : null}
        </div>

        {detailsOpen ? (
          <div className="mt-3 space-y-3 text-xs">
            {decision?.executionPlan.length ? (
              <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3">
                <p className="font-semibold text-slate-200">Analyst Execution Plan</p>
                <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-slate-400">
                  {decision.executionPlan.map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ol>
              </div>
            ) : null}

            {task.specialists && task.specialists.length > 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3">
                <p className="font-semibold text-slate-200">
                  Autonomous Specialist Pipeline ({task.specialists.length} Roles)
                </p>
                <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {task.specialists.map((spec) => (
                    <div
                      key={spec.role}
                      className="rounded border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-medium text-slate-200">{spec.displayName}</span>
                        <span
                          className={`font-mono uppercase ${
                            spec.status === 'completed'
                              ? 'text-emerald-300'
                              : spec.status === 'running'
                                ? 'text-cyan-300'
                                : spec.status === 'failed'
                                  ? 'text-red-300'
                                  : 'text-slate-400'
                          }`}
                        >
                          {spec.status}
                        </span>
                      </div>
                      {spec.outputSummary ? (
                        <p className="mt-0.5 text-[11px] text-slate-400">{spec.outputSummary}</p>
                      ) : null}
                      {spec.error ? (
                        <p className="mt-0.5 text-[11px] text-red-300">{spec.error}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {task.collaborationLog.length > 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3">
                <p className="font-semibold text-slate-200">Collaboration Exchange Log</p>
                <div className="mt-2 space-y-2">
                  {task.collaborationLog.map((ex, i) => (
                    <div
                      key={i}
                      className="rounded border border-white/[0.06] bg-white/[0.02] px-2.5 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium text-slate-300">
                        <span className="uppercase text-cyan-300">{ex.actor}</span>
                        <span>· {ex.phase}</span>
                        <span className="tabular-nums text-slate-500">· round {ex.round}</span>
                      </div>
                      <p className="mt-1 text-slate-400">{ex.summary}</p>
                      {ex.errorsDetected.length > 0 ? (
                        <p className="mt-1 text-red-300">{ex.errorsDetected.join(' | ')}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {build?.commandsExecuted.length ? (
              <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3">
                <p className="flex items-center gap-1.5 font-semibold text-slate-200">
                  <TerminalSquare className="h-3.5 w-3.5 text-cyan-300" />
                  <span>Workspace Terminal Commands</span>
                </p>
                <div className="mt-2 space-y-2">
                  {build.commandsExecuted.map((cmd, idx) => (
                    <div key={idx} className="rounded border border-white/[0.06] bg-[#050811] p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                        <span className="text-slate-200">{cmd.command}</span>
                        <span
                          className={
                            cmd.status === 'passed'
                              ? 'text-emerald-300'
                              : cmd.status === 'failed'
                                ? 'text-red-300'
                                : 'text-amber-300'
                          }
                        >
                          {cmd.status} (exit {cmd.exitCode} · {cmd.durationMs}ms)
                        </span>
                      </div>
                      <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-slate-400">
                        {cmd.outputPreview}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {td ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3">
                  <p className="font-semibold text-slate-200">OpenRouter</p>
                  <p className="mt-1 font-mono text-[11px] text-slate-500">
                    Workspace: {task.workspaceId}
                  </p>
                  <p className="mt-1 tabular-nums text-slate-400">
                    Status: {td.openRouter.status} · Calls: {td.openRouter.totalCalls}/{td.openRouter.maxCallsBudget}
                  </p>
                  <p className="mt-0.5 text-slate-400">
                    Models: {td.openRouter.modelsUsed.join(', ') || 'none'}
                  </p>
                  <p className="mt-0.5 text-slate-400">
                    Free-Only: {td.openRouter.freeOnlyDefault ? 'Enabled' : 'Disabled'} · Ceiling:{' '}
                    {td.openRouter.usdCeiling !== null ? `$${td.openRouter.usdCeiling.toFixed(2)}` : 'Default'}
                  </p>
                  {td.openRouter.error ? (
                    <p className="mt-1 text-red-300">{td.openRouter.error}</p>
                  ) : null}
                </div>
                <div className="rounded-lg border border-white/[0.08] bg-slate-950/60 p-3">
                  <p className="font-semibold text-slate-200">OpenCode</p>
                  <p className="mt-1 text-slate-400">
                    Enabled: {td.openCode.enabled ? 'Yes' : 'No'} · Available:{' '}
                    {td.openCode.available ? 'Yes' : 'No'} ({td.openCode.mode})
                  </p>
                  <p className="mt-0.5 tabular-nums text-slate-400">
                    Proposals: {td.openCode.proposedFilesCount} · Applied: {td.openCode.appliedFilesCount}
                  </p>
                  <p className="mt-0.5 text-slate-400">{td.openCode.statusReason}</p>
                  {td.openCode.error ? (
                    <p className="mt-1 text-red-300">{td.openCode.error}</p>
                  ) : null}
                </div>
              </div>
            ) : null}

            {task.warnings.length > 0 ? (
              <div className="rounded-lg border border-amber-500/25 bg-amber-950/20 p-3 text-amber-200">
                <p className="font-semibold">Warnings</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {task.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
