import { useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  Loader2,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { PublicSolveResult, SolveProgressStage } from '@shared/types';

interface SolveResultPanelProps {
  solveRun: PublicSolveResult;
  retrying?: boolean;
  defaultDetailsOpen?: boolean;
  onCopyFlag?: (flag: string) => void;
  onCancel?: (solveId: string) => void;
  onRetry?: (solveId: string) => void;
  onInspectWorkspace?: (challengeId: string) => void;
  onReset?: () => void;
}

interface StageStep {
  key: 'analyzing_challenge' | 'specialists_working' | 'verifying_solution' | 'final';
  label: string;
}

const PROGRESS_STEPS: StageStep[] = [
  { key: 'analyzing_challenge', label: 'Analysing challenge' },
  { key: 'specialists_working', label: 'Workspace & agents' },
  { key: 'verifying_solution', label: 'Verifying solution' },
  { key: 'final', label: 'Result' },
];

function stageRank(stage: SolveProgressStage): number {
  switch (stage) {
    case 'analyzing_challenge':
      return 0;
    case 'specialists_working':
      return 1;
    case 'verifying_solution':
      return 2;
    case 'flag_found':
    case 'not_verified':
    case 'failed':
      return 3;
  }
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return 'Unreported';
  }
  return `$${value.toFixed(4)}`;
}

function formatDriverLabel(driver: string, connected: boolean): string {
  if (driver === 'remote-sandbox') {
    return connected ? 'Remote execution (connected)' : 'Remote execution (disconnected)';
  }
  if (driver === 'preview-sandbox') {
    return 'Preview sandbox (local)';
  }
  if (driver === 'cloud-shell-process') {
    return 'Cloud Shell process sandbox';
  }
  if (driver === 'linux-process') {
    return 'Linux process sandbox';
  }
  if (driver === 'container-docker') {
    return 'Container sandbox (Docker)';
  }
  return driver;
}

export function SolveResultPanel({
  solveRun,
  retrying = false,
  defaultDetailsOpen = false,
  onCopyFlag,
  onCancel,
  onRetry,
  onInspectWorkspace,
  onReset,
}: SolveResultPanelProps) {
  const [copied, setCopied] = useState(false);
  const [detailsOverride, setDetailsOverride] = useState<boolean | null>(null);
  const detailsOpen = detailsOverride ?? defaultDetailsOpen;

  const isRunning = solveRun.status === 'running';
  const isVerifiedFlag =
    solveRun.verified &&
    solveRun.outcome === 'flag_found' &&
    typeof solveRun.verifiedFlag === 'string' &&
    solveRun.verifiedFlag.length > 0;
  const activeRank = stageRank(solveRun.stage);
  const tech = solveRun.technicalDetails;

  const handleCopy = async () => {
    if (!solveRun.verifiedFlag) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(solveRun.verifiedFlag);
      }
      setCopied(true);
      onCopyFlag?.(solveRun.verifiedFlag);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section
      aria-live="polite"
      className="mx-auto mt-6 w-full max-w-3xl rounded-2xl border border-white/10 bg-[#080e1c]/95 p-5 text-left sm:p-6"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-4">
        <div className="min-w-0">
          <h2 className="truncate font-display text-base font-semibold text-slate-100">
            {solveRun.challengeTitle}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>{solveRun.detectedCategory}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {solveRun.selectedSpecialists.length} specialist
              {solveRun.selectedSpecialists.length === 1 ? '' : 's'}
            </span>
            {solveRun.openCodeUsed ? (
              <>
                <span aria-hidden="true">·</span>
                <span>OpenCode assisted</span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isRunning && onCancel ? (
            <button
              type="button"
              onClick={() => onCancel(solveRun.solveId)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
            >
              Stop
            </button>
          ) : null}
          {!isRunning && !isVerifiedFlag && onRetry ? (
            <button
              type="button"
              disabled={retrying}
              onClick={() => onRetry(solveRun.solveId)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-cyan-400 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-300 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {retrying ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" />
              )}
              <span>{retrying ? 'Retrying...' : 'Retry'}</span>
            </button>
          ) : null}
          {!isRunning && onReset ? (
            <button
              type="button"
              onClick={onReset}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
            >
              New Solve
            </button>
          ) : null}
        </div>
      </div>

      {/* Minimal 4-stage progress strip */}
      <ol
        aria-label="Solve progress"
        className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4"
      >
        {PROGRESS_STEPS.map((step, index) => {
          const isFinalStep = step.key === 'final';
          const finalLabel = isFinalStep
            ? isVerifiedFlag
              ? 'Flag found'
              : solveRun.stage === 'not_verified'
                ? 'Not verified'
                : solveRun.stage === 'failed'
                  ? 'Stopped'
                  : 'Result'
            : step.label;

          const done = isFinalStep
            ? !isRunning
            : index < activeRank || (!isRunning && index <= activeRank);
          const active = isRunning && index === activeRank;

          return (
            <li
              key={step.key}
              className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-xs ${
                active
                  ? 'border-cyan-400/45 bg-cyan-950/35 text-cyan-100'
                  : done
                    ? isFinalStep && !isVerifiedFlag
                      ? 'border-amber-500/35 bg-amber-950/25 text-amber-100'
                      : 'border-emerald-500/30 bg-emerald-950/25 text-emerald-100'
                    : 'border-white/[0.06] bg-white/[0.02] text-slate-500'
              }`}
            >
              {active ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-300" />
              ) : done ? (
                isFinalStep && !isVerifiedFlag ? (
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                ) : (
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                )
              ) : (
                <span className="h-3.5 w-3.5 shrink-0 text-center font-mono text-[11px] tabular-nums text-slate-500">
                  {index + 1}
                </span>
              )}
              <span className="truncate font-medium">{finalLabel}</span>
            </li>
          );
        })}
      </ol>

      {/* Primary Outcome */}
      {isRunning ? (
        <div className="mt-5 rounded-xl border border-white/[0.07] bg-slate-950/60 p-4 text-sm text-slate-300">
          {solveRun.verificationSummary}
        </div>
      ) : isVerifiedFlag && solveRun.verifiedFlag ? (
        <div className="mt-5 rounded-xl border border-emerald-500/35 bg-emerald-950/25 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-2 text-sm font-semibold text-emerald-300">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              <span>Verified Flag</span>
            </div>
            <span className="text-xs text-emerald-200/80">
              Independently verified against workspace evidence
            </span>
          </div>

          <div className="mt-3 flex flex-col gap-3 rounded-lg border border-emerald-400/25 bg-[#050912] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <code
              data-testid="verified-flag-value"
              className="break-all font-mono text-base font-medium text-emerald-100 select-all sm:text-lg"
            >
              {solveRun.verifiedFlag}
            </code>

            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 whitespace-nowrap shrink-0"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  <span>Copied Flag</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>Copy Flag</span>
                </>
              )}
            </button>
          </div>

          {solveRun.shortExplanation ? (
            <p className="mt-3 text-sm leading-relaxed text-slate-200">
              {solveRun.shortExplanation}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="mt-5 rounded-xl border border-amber-500/35 bg-amber-950/20 p-5">
          <div className="inline-flex items-center gap-2 text-sm font-semibold text-amber-200">
            <XCircle className="h-4 w-4 shrink-0 text-amber-300" />
            <span>
              {solveRun.status === 'cancelled'
                ? 'Solve Cancelled'
                : solveRun.outcome === 'failed'
                  ? 'Solve Stopped'
                  : 'No Verified Flag Found'}
            </span>
          </div>

          <p className="mt-2 text-sm leading-relaxed text-slate-200">
            {solveRun.shortExplanation ||
              'No candidate flag could be independently verified from the available workspace evidence. Unverified guesses are never reported as verified.'}
          </p>

          {solveRun.unresolvedReasons.length > 1 ? (
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-slate-300">
              {solveRun.unresolvedReasons.slice(1, 5).map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="tabular-nums">
              {solveRun.evidenceSummary.fileCount} file{solveRun.evidenceSummary.fileCount === 1 ? '' : 's'} preserved
            </span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {solveRun.evidenceSummary.evidenceCount} evidence item{solveRun.evidenceSummary.evidenceCount === 1 ? '' : 's'} retained
            </span>
          </div>
        </div>
      )}

      {/* Collapsible Technical Details */}
      {!isRunning ? (
        <div className="mt-4 border-t border-white/[0.07] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => setDetailsOverride(!detailsOpen)}
              aria-expanded={detailsOpen}
              className="inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-xs font-medium text-slate-300 transition-colors hover:text-white whitespace-nowrap shrink-0"
            >
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ${
                  detailsOpen ? 'rotate-180' : ''
                }`}
              />
              <span>{detailsOpen ? 'Hide technical details' : 'Show technical details'}</span>
            </button>

            {onInspectWorkspace ? (
              <button
                type="button"
                onClick={() => onInspectWorkspace(solveRun.challengeId)}
                className="inline-flex items-center rounded-md px-1 py-1 text-xs font-medium text-cyan-300 transition-colors hover:text-cyan-200 whitespace-nowrap shrink-0"
              >
                Open workspace diagnostics
              </button>
            ) : null}
          </div>

          {detailsOpen ? (
            <div className="mt-3 space-y-4 rounded-xl border border-white/[0.07] bg-slate-950/60 p-4 text-xs text-slate-300">
              <div>
                <div className="font-semibold text-slate-200">Verification Summary</div>
                <p className="mt-1 text-slate-400">{solveRun.verificationSummary}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-slate-400">
                  <span className="tabular-nums">
                    Inspected: {solveRun.evidenceSummary.inspectedArtifacts.length}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    Evidence: {solveRun.evidenceSummary.evidenceCount}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    Contradictions: {solveRun.evidenceSummary.contradictionCount}
                  </span>
                  {tech ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        Iterations: {tech.iterationsCompleted}
                      </span>
                    </>
                  ) : null}
                </div>
              </div>

              {tech ? (
                <div className="grid grid-cols-1 gap-3 border-t border-white/[0.06] pt-3 sm:grid-cols-3">
                  {/* Workspace & Terminal */}
                  <div>
                    <div className="font-semibold text-slate-200">Workspace &amp; Terminal</div>
                    <dl className="mt-1.5 space-y-1 text-slate-400">
                      <div className="flex justify-between gap-2">
                        <dt>Workspace</dt>
                        <dd className="font-mono text-slate-200">
                          {tech.workspace.ready ? 'Ready' : 'Missing'}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Driver</dt>
                        <dd className="text-right text-slate-200">
                          {formatDriverLabel(
                            tech.workspace.terminalDriver,
                            tech.workspace.terminalConnected
                          )}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Network</dt>
                        <dd className="text-slate-200">{tech.workspace.networkMode}</dd>
                      </div>
                    </dl>
                  </div>

                  {/* OpenRouter */}
                  <div>
                    <div className="font-semibold text-slate-200">OpenRouter</div>
                    <dl className="mt-1.5 space-y-1 text-slate-400">
                      <div className="flex justify-between gap-2">
                        <dt>Status</dt>
                        <dd className="capitalize text-slate-200">{tech.openRouter.status}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Calls</dt>
                        <dd className="font-mono tabular-nums text-slate-200">
                          {tech.openRouter.totalCalls}/{tech.openRouter.maxCallsBudget}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Tokens</dt>
                        <dd className="font-mono tabular-nums text-slate-200">
                          {tech.openRouter.actualTotalTokens}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Cost / Ceiling</dt>
                        <dd className="font-mono tabular-nums text-slate-200">
                          {formatUsd(
                            tech.openRouter.providerReportedCostUsd ??
                              tech.openRouter.estimatedCostUsd
                          )}{' '}
                          / {tech.openRouter.usdCeiling === null ? 'None' : `$${tech.openRouter.usdCeiling.toFixed(2)}`}
                        </dd>
                      </div>
                    </dl>
                    {tech.openRouter.modelsUsed.length > 0 ? (
                      <div className="mt-1.5 break-all font-mono text-[11px] text-slate-500">
                        {tech.openRouter.modelsUsed.join(', ')}
                      </div>
                    ) : null}
                    {tech.openRouter.error ? (
                      <p className="mt-1 text-[11px] text-amber-300">{tech.openRouter.error}</p>
                    ) : null}
                  </div>

                  {/* OpenCode */}
                  <div>
                    <div className="font-semibold text-slate-200">OpenCode</div>
                    <dl className="mt-1.5 space-y-1 text-slate-400">
                      <div className="flex justify-between gap-2">
                        <dt>State</dt>
                        <dd className="text-slate-200">
                          {tech.openCode.enabled
                            ? tech.openCode.available
                              ? 'Connected'
                              : 'Unavailable'
                            : 'Disabled'}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Proposals</dt>
                        <dd className="font-mono tabular-nums text-slate-200">
                          {tech.openCode.proposedFilesCount}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt>Leads saved</dt>
                        <dd className="font-mono tabular-nums text-slate-200">
                          {tech.openCode.findingsRecordedCount}
                        </dd>
                      </div>
                    </dl>
                    <p className="mt-1 text-[11px] text-slate-500">{tech.openCode.statusReason}</p>
                    {tech.openCode.error ? (
                      <p className="mt-1 text-[11px] text-amber-300">{tech.openCode.error}</p>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="border-t border-white/[0.06] pt-3">
                  <div className="font-semibold text-slate-200">OpenCode Status</div>
                  <p className="mt-1 text-slate-400">{solveRun.openCodeStatusReason}</p>
                </div>
              )}

              {tech && tech.specialists.length > 0 ? (
                <div className="border-t border-white/[0.06] pt-3">
                  <div className="font-semibold text-slate-200">Specialist Activity</div>
                  <div className="mt-2 divide-y divide-white/[0.06] rounded-lg border border-white/[0.06] bg-[#060b16]">
                    {tech.specialists.map((spec) => (
                      <div
                        key={spec.role}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <span className="font-medium text-slate-200">{spec.displayName}</span>
                          {spec.selectedModel ? (
                            <span className="ml-2 font-mono text-[11px] text-slate-500">
                              {spec.selectedModel}
                            </span>
                          ) : null}
                          {spec.error ? (
                            <div className="mt-0.5 text-[11px] text-amber-300">{spec.error}</div>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-slate-400 tabular-nums shrink-0">
                          <span className="capitalize">{spec.status}</span>
                          <span aria-hidden="true">·</span>
                          <span>{spec.findingsCount} finding{spec.findingsCount === 1 ? '' : 's'}</span>
                          {spec.durationMs !== undefined ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono">{(spec.durationMs / 1000).toFixed(1)}s</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {tech && tech.executionErrors.length > 0 ? (
                <div className="border-t border-white/[0.06] pt-3">
                  <div className="font-semibold text-amber-200">Execution Errors</div>
                  <ul className="mt-1 list-disc space-y-1 pl-4 text-slate-400">
                    {tech.executionErrors.map((err) => (
                      <li key={err}>{err}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {solveRun.instanceDetection && solveRun.instanceDetection.status !== 'NO_INSTANCE' ? (
                <div className="border-t border-white/[0.06] pt-3">
                  <div className="font-semibold text-slate-200">Remote Instance Detection</div>
                  <p className="mt-1 text-slate-400">{solveRun.instanceDetection.reason}</p>
                </div>
              ) : null}

              {solveRun.rejectedCandidates.length > 0 ? (
                <div className="border-t border-white/[0.06] pt-3">
                  <div className="font-semibold text-amber-200">
                    Rejected Unverified Candidates
                  </div>
                  <ul className="mt-1 space-y-1 text-slate-400">
                    {solveRun.rejectedCandidates.map((item) => (
                      <li key={item.flag}>
                        <span className="font-mono text-slate-300">{item.flag}</span> —{' '}
                        {item.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
