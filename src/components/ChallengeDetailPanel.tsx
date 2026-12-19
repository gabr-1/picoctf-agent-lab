import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Download,
  FileUp,
  Globe,
  Loader2,
  Pencil,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  CHALLENGE_STATUSES,
  type AgentAnalyzeResponse,
  type ArchitectureOverviewResponse,
  type Challenge,
  type ChallengeStatus,
  type ChallengeUpdateInput,
  type ModelsCatalogueResponse,
  type PublicModelDescriptor,
  type TerminalHistoryEntry,
  type TerminalStatusResponse,
} from '@shared/types';
import {
  allowChallengeInstanceTarget,
  downloadChallengeFile,
  probeChallengeInstance,
} from '@/api/client';
import { AdaptiveLearningPanel } from '@/components/AdaptiveLearningPanel';
import { AgentActivityFeed } from '@/components/AgentActivityFeed';
import { ChallengeIntelligencePanel } from '@/components/ChallengeIntelligencePanel';
import { EvidenceWorkspacePanel } from '@/components/EvidenceWorkspacePanel';
import type { ExecutionMode } from '@/components/HeroComposer';
import { OpenCodePanel } from '@/components/OpenCodePanel';
import { OrchestrationDashboard } from '@/components/OrchestrationDashboard';
import { VerificationReportPanel } from '@/components/VerificationReportPanel';
import { WorkspaceTerminalPanel } from '@/components/WorkspaceTerminalPanel';

export type WorkspaceTabId =
  | 'intelligence'
  | 'evidence'
  | 'specialists'
  | 'learning'
  | 'verification'
  | 'opencode';

interface ChallengeDetailPanelProps {
  challenge: Challenge;
  architecture: ArchitectureOverviewResponse | null;
  modelsCatalogue?: ModelsCatalogueResponse | null;
  availableModels?: PublicModelDescriptor[];
  selectedModelDescriptor?: PublicModelDescriptor | null;
  executionMode: ExecutionMode;
  selectedModelId: string;
  analysisResult?: AgentAnalyzeResponse | null;
  analyzing?: boolean;
  analysisError?: string | null;
  initialWorkspaceTab?: WorkspaceTabId;
  initialAiViewMode?: 'orchestration' | 'single';
  initialSelectedRunId?: string | null;
  intelligenceRefreshTrigger?: number;
  onAnalyze: (
    challengeId: string,
    modelChoice?: string,
    userPrompt?: string,
    includeFiles?: boolean
  ) => Promise<void>;
  onBack: () => void;
  onEdit: (challenge: Challenge) => void;
  onUpdate: (id: string, patch: ChallengeUpdateInput) => Promise<void>;
  onChallengeUpdated?: (updated: Challenge) => void;
  onDelete: (id: string) => Promise<void>;
  onUploadFile: (challengeId: string, file: File) => Promise<void>;
  onDeleteFile: (challengeId: string, fileId: string) => Promise<void>;
}

const WORKSPACE_TABS: Array<{ id: WorkspaceTabId; label: string }> = [
  { id: 'intelligence', label: 'Intelligence & Plan' },
  { id: 'evidence', label: 'Evidence & Hypotheses' },
  { id: 'specialists', label: 'AI Specialists' },
  { id: 'learning', label: 'Learning & Hints' },
  { id: 'verification', label: 'Verification & Reports' },
  { id: 'opencode', label: 'OpenCode Assistant' },
];

const STATUS_LABELS: Record<ChallengeStatus, string> = {
  unsolved: 'Unsolved',
  in_progress: 'In Progress',
  solved: 'Solved',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function ChallengeDetailPanel({
  challenge,
  architecture,
  modelsCatalogue = null,
  availableModels,
  selectedModelDescriptor,
  executionMode,
  selectedModelId,
  analysisResult = null,
  analyzing = false,
  analysisError = null,
  initialWorkspaceTab,
  initialAiViewMode,
  initialSelectedRunId = null,
  intelligenceRefreshTrigger = 0,
  onAnalyze,
  onBack,
  onEdit,
  onUpdate,
  onChallengeUpdated,
  onDelete,
  onUploadFile,
  onDeleteFile,
}: ChallengeDetailPanelProps) {
  const [notesDraft, setNotesDraft] = useState(challenge.notes);
  const [flagDraft, setFlagDraft] = useState(challenge.submittedFlag);
  const [savingNotes, setSavingNotes] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [probingInstance, setProbingInstance] = useState(false);
  const [togglingInstancePolicy, setTogglingInstancePolicy] = useState(false);
  const [instanceFeedback, setInstanceFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [policyRefreshNonce, setPolicyRefreshNonce] = useState(0);
  const [terminalStatus, setTerminalStatus] = useState<TerminalStatusResponse | null>(null);
  const [terminalHistory, setTerminalHistory] = useState<TerminalHistoryEntry[]>([]);

  const [analysisModelChoice, setAnalysisModelChoice] = useState<string>(selectedModelId || 'auto');
  const [analysisFocusPrompt, setAnalysisFocusPrompt] = useState<string>('');
  const [includeFiles, setIncludeFiles] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>(
    initialWorkspaceTab ?? (analyzing || analysisResult ? 'specialists' : 'intelligence')
  );
  const [planProgress, setPlanProgress] = useState<{ completed: number; total: number } | null>(
    null
  );
  const [aiViewMode, setAiViewMode] = useState<'orchestration' | 'single'>(
    initialAiViewMode ?? (analyzing || analysisResult ? 'single' : 'orchestration')
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectableModels = useMemo(() => {
    const base = availableModels ?? architecture?.models ?? [];
    const enabled = base.filter((m) => m.enabled);
    if (
      analysisModelChoice !== 'auto' &&
      !enabled.some((m) => m.id === analysisModelChoice) &&
      selectedModelDescriptor &&
      selectedModelDescriptor.id === analysisModelChoice
    ) {
      return [selectedModelDescriptor, ...enabled];
    }
    return enabled;
  }, [availableModels, architecture?.models, analysisModelChoice, selectedModelDescriptor]);

  const handleMetadataSync = useCallback(
    (status: TerminalStatusResponse | null, history: TerminalHistoryEntry[]) => {
      setTerminalStatus(status);
      setTerminalHistory(history);
    },
    []
  );

  const handlePlanUpdated = useCallback((completed: number, total: number) => {
    setPlanProgress((prev) =>
      prev && prev.completed === completed && prev.total === total
        ? prev
        : { completed, total }
    );
  }, []);

  const handleStatusChange = async (status: ChallengeStatus) => {
    setLocalError(null);
    try {
      await onUpdate(challenge.id, { status });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to update status.');
    }
  };

  const handleSaveNotesAndFlag = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingNotes(true);
    setLocalError(null);
    try {
      await onUpdate(challenge.id, {
        notes: notesDraft,
        submittedFlag: flagDraft,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to save workspace notes.');
    } finally {
      setSavingNotes(false);
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (!selected) return;
    setUploading(true);
    setLocalError(null);
    try {
      await onUploadFile(challenge.id, selected);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    setLocalError(null);
    try {
      await onDeleteFile(challenge.id, fileId);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to delete file.');
    }
  };

  const handleDownloadFile = async (fileId: string, originalName: string) => {
    setLocalError(null);
    try {
      await downloadChallengeFile(challenge.id, fileId, originalName);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to download file.');
    }
  };

  const handleDeleteChallenge = async () => {
    setLocalError(null);
    try {
      await onDelete(challenge.id);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to delete challenge.');
    }
  };

  const triggerAnalysis = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    await onAnalyze(
      challenge.id,
      analysisModelChoice,
      analysisFocusPrompt.trim() || undefined,
      includeFiles
    );
  };

  const handleProbeInstance = async () => {
    setProbingInstance(true);
    setInstanceFeedback(null);
    try {
      const res = await probeChallengeInstance(challenge.id);
      onChallengeUpdated?.(res.challenge);
      setPolicyRefreshNonce((n) => n + 1);
      setInstanceFeedback({
        kind: res.probe.reachable ? 'ok' : 'err',
        text: res.probe.message,
      });
    } catch (err) {
      setInstanceFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to probe challenge instance.',
      });
    } finally {
      setProbingInstance(false);
    }
  };

  const handleToggleInstancePolicy = async (approved: boolean) => {
    setTogglingInstancePolicy(true);
    setInstanceFeedback(null);
    try {
      const res = await allowChallengeInstanceTarget(challenge.id, approved);
      onChallengeUpdated?.(res.challenge);
      setPolicyRefreshNonce((n) => n + 1);
      setInstanceFeedback({
        kind: 'ok',
        text: approved
          ? 'Competition endpoint explicitly allowlisted for this workspace terminal.'
          : 'Removed competition endpoint from workspace terminal allowlist.',
      });
    } catch (err) {
      setInstanceFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to update network policy opt-in.',
      });
    } finally {
      setTogglingInstancePolicy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3.5 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
        >
          <ArrowLeft className="h-4 w-4 text-cyan-300" />
          Back to Workspace Hub
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onEdit(challenge)}
            className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3.5 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
          >
            <Pencil className="h-4 w-4" />
            Edit Details
          </button>

          {!confirmDelete ? (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-950/30 px-3.5 py-2 text-sm font-medium text-red-300 transition-colors hover:bg-red-950/50 whitespace-nowrap shrink-0"
            >
              <Trash2 className="h-4 w-4" />
              Delete
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleDeleteChallenge}
                className="rounded-lg bg-red-600 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 whitespace-nowrap shrink-0"
              >
                Confirm Delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded-lg border border-white/10 bg-white/5 px-3.5 py-2 text-sm font-medium text-slate-300 hover:bg-white/10 whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {localError ? (
        <div className="rounded-lg border border-red-500/30 bg-red-950/40 px-4 py-3 text-sm text-red-200">
          {localError}
        </div>
      ) : null}

      {/* Challenge Overview Header Card */}
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <div className="space-y-2">
            <h1 className="font-display text-2xl font-semibold text-white">{challenge.title}</h1>
            <div className="flex flex-wrap items-center gap-2 text-sm text-slate-400">
              <span className="text-cyan-300">{challenge.category}</span>
              <span aria-hidden="true">·</span>
              <span className="capitalize">{challenge.difficulty}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{challenge.points} pts</span>
              <span aria-hidden="true">·</span>
              <span>{challenge.source}</span>
              {planProgress && planProgress.total > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-xs tabular-nums text-teal-300">
                    {planProgress.completed}/{planProgress.total} plan steps
                  </span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <span className="font-mono text-xs text-slate-500">{challenge.id}</span>
            </div>
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-slate-950/70 p-1">
            {CHALLENGE_STATUSES.map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => handleStatusChange(st)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  challenge.status === st
                    ? 'bg-cyan-500/20 text-cyan-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {STATUS_LABELS[st]}
              </button>
            ))}
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-slate-300">{challenge.description}</p>

        {challenge.instance ? (
          <div className="mt-5 rounded-xl border border-white/10 bg-slate-950/60 p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Globe className="h-4 w-4 text-cyan-300" />
                <span className="font-semibold text-white">Competition Challenge Instance</span>
                <span className="rounded border border-white/10 bg-slate-900 px-2 py-0.5 font-mono text-cyan-200">
                  {challenge.instance.protocol}://{challenge.instance.host}:{challenge.instance.port}
                </span>
                <span
                  className={`rounded border px-2 py-0.5 font-mono text-[11px] uppercase ${
                    challenge.instance.status === 'running'
                      ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                      : challenge.instance.status === 'unreachable' ||
                          challenge.instance.status === 'expired' ||
                          challenge.instance.status === 'stopped'
                        ? 'border-red-400/35 bg-red-500/15 text-red-200'
                        : 'border-slate-500/35 bg-slate-500/15 text-slate-300'
                  }`}
                >
                  {challenge.instance.status}
                </span>
                <span className="text-slate-400">
                  {challenge.instance.active ? 'Active' : 'Stopped / Inactive'}
                </span>
                {challenge.instanceDetection?.credentialsRequired ? (
                  <span
                    title={challenge.instanceDetection.credentialsHint ?? undefined}
                    className="rounded border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-200"
                  >
                    Credentials Required
                  </span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleProbeInstance()}
                  disabled={probingInstance}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 font-medium text-slate-200 hover:border-cyan-400/40 disabled:opacity-50"
                >
                  <Activity className={`h-3.5 w-3.5 text-cyan-300 ${probingInstance ? 'animate-pulse' : ''}`} />
                  <span>{probingInstance ? 'Probing...' : 'Probe Connectivity'}</span>
                </button>

                {challenge.instance.active &&
                challenge.instance.status !== 'stopped' &&
                challenge.instance.status !== 'expired' ? (
                  <button
                    type="button"
                    onClick={() =>
                      void handleToggleInstancePolicy(!challenge.instance?.allowedInNetworkPolicy)
                    }
                    disabled={togglingInstancePolicy}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-medium transition-colors disabled:opacity-50 ${
                      challenge.instance.allowedInNetworkPolicy
                        ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                        : 'border-amber-400/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                    }`}
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>
                      {challenge.instance.allowedInNetworkPolicy
                        ? 'Allowed in Terminal Policy (Revoke)'
                        : 'Confirm & Allow in Terminal Policy'}
                    </span>
                  </button>
                ) : (
                  <span className="rounded-lg border border-red-400/30 bg-red-950/30 px-2.5 py-1.5 text-red-200">
                    Network Access Revoked (Stopped/Expired)
                  </span>
                )}
              </div>
            </div>

            {!challenge.instance.allowedInNetworkPolicy &&
            challenge.instance.active &&
            challenge.instance.status !== 'stopped' &&
            challenge.instance.status !== 'expired' ? (
              <div className="mt-2.5 rounded-lg border border-amber-400/30 bg-amber-950/25 px-3 py-2 text-amber-100">
                Network egress stays blocked until you confirm activation. Confirming adds{' '}
                <code className="font-mono text-amber-200">
                  {challenge.instance.protocol === 'udp' ? 'udp' : 'tcp'}://{challenge.instance.host}:
                  {challenge.instance.port}
                </code>{' '}
                to this workspace&apos;s terminal allowlist and revokes automatically if the instance stops or expires.
              </div>
            ) : null}

            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-400">
              {challenge.instance.connectionCommand ? (
                <span>
                  Command:{' '}
                  <code className="font-mono text-slate-200">
                    {challenge.instance.connectionCommand}
                  </code>
                </span>
              ) : null}
              {challenge.instance.expiresAt ? (
                <span>Expires: {challenge.instance.expiresAt}</span>
              ) : null}
              {challenge.instance.lastProbedAt ? (
                <span>
                  Last probe: {new Date(challenge.instance.lastProbedAt).toLocaleTimeString()}
                  {challenge.instance.probeLatencyMs !== null &&
                  challenge.instance.probeLatencyMs !== undefined
                    ? ` (${challenge.instance.probeLatencyMs}ms)`
                    : ''}
                </span>
              ) : null}
            </div>

            {challenge.instanceDetection?.sourceExcerpt ? (
              <p className="mt-2 rounded-md border border-white/10 bg-slate-900/70 px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
                Source: {challenge.instanceDetection.sourceExcerpt}
              </p>
            ) : null}

            {instanceFeedback ? (
              <p
                className={`mt-2 ${
                  instanceFeedback.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'
                }`}
              >
                {instanceFeedback.text}
              </p>
            ) : challenge.instance.probeMessage ? (
              <p className="mt-2 text-slate-400">{challenge.instance.probeMessage}</p>
            ) : null}
          </div>
        ) : challenge.instanceDetection?.status === 'INSTANCE_UNCONFIRMED' ? (
          <div className="mt-5 rounded-xl border border-amber-400/30 bg-amber-950/25 p-4 text-xs text-amber-100">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-amber-200">
                <AlertTriangle className="h-4 w-4 text-amber-300" />
                <span>Remote Instance Unconfirmed (INSTANCE_UNCONFIRMED)</span>
                {challenge.instanceDetection.credentialsRequired ? (
                  <span className="rounded border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-100">
                    Credentials Mentioned
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => onEdit(challenge)}
                className="rounded-lg border border-amber-300/35 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/25"
              >
                Add Endpoint Details
              </button>
            </div>
            <p className="mt-1.5 text-amber-100/90">
              {challenge.instanceDetection.reason}
            </p>
            {challenge.instanceDetection.missingInformation.length > 0 ? (
              <ul className="mt-2 list-disc space-y-1 pl-4 text-amber-200/90">
                {challenge.instanceDetection.missingInformation.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            ) : null}
            {challenge.instanceDetection.sourceExcerpt ? (
              <p className="mt-2 rounded-md border border-amber-400/20 bg-slate-950/60 px-2.5 py-1.5 font-mono text-[11px] text-amber-100/85">
                Detected Clue: {challenge.instanceDetection.sourceExcerpt}
              </p>
            ) : null}
          </div>
        ) : null}

        {challenge.instanceDetection &&
        (challenge.instanceDetection.downloadableFiles.length > 0 ||
          challenge.instanceDetection.referenceLinks.length > 0) ? (
          <div className="mt-4 rounded-xl border border-white/10 bg-slate-950/50 px-4 py-3 text-xs text-slate-300">
            <div className="flex flex-wrap gap-x-6 gap-y-2">
              {challenge.instanceDetection.downloadableFiles.length > 0 ? (
                <div>
                  <span className="font-medium text-slate-200">Referenced Downloadable Files: </span>
                  <span className="font-mono text-cyan-200">
                    {challenge.instanceDetection.downloadableFiles.join(', ')}
                  </span>
                </div>
              ) : null}
              {challenge.instanceDetection.referenceLinks.filter(isSafeHttpUrl).length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-200">Reference Links:</span>
                  {challenge.instanceDetection.referenceLinks
                    .filter(isSafeHttpUrl)
                    .map((link) => (
                      <a
                        key={link}
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline decoration-cyan-400/50 underline-offset-2 hover:text-cyan-200"
                      >
                        {link}
                      </a>
                    ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {/* Stage 5 Unified Intelligent CTF Workspace Tabs */}
      <nav
        aria-label="Challenge workspace sections"
        className="flex flex-wrap items-center gap-1.5 rounded-xl border border-white/10 bg-[#0b1120]/85 p-1.5"
      >
        {WORKSPACE_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            aria-current={activeTab === tab.id ? 'page' : undefined}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab.id
                ? 'bg-cyan-500/20 text-cyan-200'
                : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {activeTab === 'intelligence' ? (
        <ChallengeIntelligencePanel
          challenge={challenge}
          selectedModelId={analysisModelChoice}
          refreshTrigger={intelligenceRefreshTrigger}
          onPlanUpdated={handlePlanUpdated}
        />
      ) : activeTab === 'evidence' ? (
        <EvidenceWorkspacePanel challenge={challenge} />
      ) : activeTab === 'learning' ? (
        <AdaptiveLearningPanel
          challenge={challenge}
          selectedModelId={analysisModelChoice}
        />
      ) : activeTab === 'verification' ? (
        <VerificationReportPanel
          challenge={challenge}
          selectedModelId={analysisModelChoice}
        />
      ) : activeTab === 'opencode' ? (
        <OpenCodePanel challenge={challenge} />
      ) : (
        <>
          {/* AI Investigation Mode Switcher */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0b1120]/85 px-4 py-3">
            <div>
              <p className="text-xs font-semibold text-white">AI Investigation Workspace</p>
              <p className="text-[11px] text-slate-400">
                Switch between Multi-Agent Specialist Orchestration (Stage 4) and Single-Shot Analysis (Stage 3B).
              </p>
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-slate-950/70 p-1">
              <button
                type="button"
                onClick={() => setAiViewMode('orchestration')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  aiViewMode === 'orchestration'
                    ? 'bg-cyan-500/20 text-cyan-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Multi-Agent Orchestration
              </button>
              <button
                type="button"
                onClick={() => setAiViewMode('single')}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  aiViewMode === 'single'
                    ? 'bg-cyan-500/20 text-cyan-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Single-Shot Analysis
              </button>
            </div>
          </div>

          {aiViewMode === 'orchestration' ? (
            <OrchestrationDashboard
              challenges={[challenge]}
              fixedChallengeId={challenge.id}
              modelsCatalogue={modelsCatalogue}
              architecture={architecture}
              defaultModelChoice={selectedModelId}
              preferredRunId={initialSelectedRunId}
            />
          ) : (
        <>
          {/* Stage 3B: Server-Side AI Challenge Analysis */}
          <section className="rounded-2xl border border-cyan-400/20 bg-[#080e1c]/90 p-5 backdrop-blur-xl sm:p-6">
        <div className="flex flex-col gap-4 border-b border-white/[0.08] pb-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-cyan-300" />
              <h2 className="font-display text-base font-semibold text-white">
                AI Challenge Analysis
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Server-side free-first CTF guidance using authorized challenge metadata and bounded workspace file previews.
            </p>
          </div>

          <form
            onSubmit={(e) => void triggerAnalysis(e)}
            className="flex flex-wrap items-center gap-2"
          >
            <select
              value={analysisModelChoice}
              onChange={(e) => setAnalysisModelChoice(e.target.value)}
              disabled={analyzing}
              aria-label="Select AI analysis model"
              className="max-w-[260px] rounded-lg border border-white/10 bg-slate-950/80 px-3 py-1.5 text-xs text-slate-200 focus:border-cyan-400/60 focus:outline-none disabled:opacity-60"
            >
              <option value="auto" className="bg-slate-900">
                Auto (Free-First Policy)
              </option>
              {selectableModels.map((model) => (
                <option key={`${model.providerId}:${model.id}`} value={model.id} className="bg-slate-900">
                  {model.displayName} [{model.isFree ? 'free' : model.tier}]
                </option>
              ))}
            </select>

            <label className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-slate-950/60 px-2.5 py-1.5 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={includeFiles}
                onChange={(e) => setIncludeFiles(e.target.checked)}
                disabled={analyzing}
                className="accent-cyan-400"
              />
              <span>Include files</span>
            </label>

            <button
              type="submit"
              disabled={analyzing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {analyzing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Analyzing...
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" />
                  {analysisResult ? 'Re-run Analysis' : 'Analyze Challenge'}
                </>
              )}
            </button>
          </form>
        </div>

        <div className="mt-4">
          <input
            type="text"
            value={analysisFocusPrompt}
            onChange={(e) => setAnalysisFocusPrompt(e.target.value)}
            disabled={analyzing}
            maxLength={2000}
            placeholder="Optional focus question (e.g., inspect binary header or explain cipher structure)..."
            aria-label="Optional analysis focus question"
            className="w-full rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none disabled:opacity-60"
          />
        </div>

        {analyzing ? (
          <div className="mt-5 flex items-center gap-3 rounded-xl border border-cyan-400/20 bg-cyan-950/20 px-4 py-5 text-sm text-cyan-100">
            <Loader2 className="h-4 w-4 animate-spin text-cyan-300 shrink-0" />
            <div>
              <p className="font-medium">Running server-side challenge analysis...</p>
              <p className="mt-0.5 text-xs text-cyan-200/75">
                Validating model policy, staging bounded workspace artifacts, and waiting for OpenRouter completion.
              </p>
            </div>
          </div>
        ) : analysisError ? (
          <div className="mt-5 rounded-xl border border-red-500/30 bg-red-950/35 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <ShieldAlert className="mt-0.5 h-4 w-4 text-red-300 shrink-0" />
                <div>
                  <p className="text-sm font-medium text-red-200">AI analysis could not be completed</p>
                  <p className="mt-1 text-xs leading-relaxed text-red-200/85">{analysisError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void triggerAnalysis()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-400/30 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-100 transition-colors hover:bg-red-500/25 whitespace-nowrap shrink-0"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry
              </button>
            </div>
          </div>
        ) : analysisResult ? (
          <div className="mt-5 space-y-5">
            {/* Execution Metadata & Routing Decision Summary */}
            <div className="rounded-xl border border-white/10 bg-slate-950/70 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 pb-3">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-300">
                  <span className="font-medium text-cyan-300">
                    {analysisResult.modelUsed.displayName}
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="font-mono text-slate-400">{analysisResult.selectedModel}</span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="capitalize">
                    {analysisResult.modelPricingClass} tier ·{' '}
                    {analysisResult.modelUsed.selectionMode === 'auto'
                      ? 'Automatic selection'
                      : 'Explicit selection'}
                  </span>
                  {analysisResult.usage?.totalTokens !== undefined ? (
                    <>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="font-mono tabular-nums text-slate-400">
                        {analysisResult.usage.totalTokens} actual tokens
                      </span>
                    </>
                  ) : null}
                </div>
                <span className="font-mono tabular-nums text-slate-500">
                  {new Date(analysisResult.analyzedAt).toLocaleTimeString()}
                </span>
              </div>

              <dl className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-[11px] text-slate-500">Requested Model</dt>
                  <dd className="mt-0.5 truncate font-mono text-slate-200">
                    {analysisResult.requestedModel}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Actual Model Used</dt>
                  <dd className="mt-0.5 truncate font-mono text-cyan-300">
                    {analysisResult.selectedModel}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Task Category & Fallback</dt>
                  <dd className="mt-0.5 capitalize text-slate-200">
                    {analysisResult.taskCategory.replace(/_/g, ' ')} ·{' '}
                    <span
                      className={
                        analysisResult.fallbackUsed ? 'text-amber-300' : 'text-emerald-300'
                      }
                    >
                      {analysisResult.fallbackUsed ? 'Fallback used' : 'Primary succeeded'}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-slate-500">Context Estimate (Heuristic)</dt>
                  <dd className="mt-0.5 font-mono tabular-nums text-slate-300">
                    ~{analysisResult.contextEstimate.estimatedInputTokens} in +{' '}
                    {analysisResult.contextEstimate.reservedOutputTokens} out
                  </dd>
                </div>
              </dl>

              <p className="mt-3 border-t border-white/5 pt-2.5 leading-relaxed text-slate-300">
                <span className="font-medium text-slate-200">Routing decision: </span>
                {analysisResult.routingReason}
              </p>

              {analysisResult.attempts.length > 1 ? (
                <div className="mt-2.5 border-t border-white/5 pt-2.5">
                  <p className="text-[11px] font-medium text-slate-400">
                    Execution Attempts ({analysisResult.attempts.length})
                  </p>
                  <ul className="mt-1 space-y-1 font-mono text-[11px] text-slate-400">
                    {analysisResult.attempts.map((attempt) => (
                      <li key={`${attempt.attemptNumber}-${attempt.modelId}`}>
                        #{attempt.attemptNumber} {attempt.modelId} ({attempt.tier}) —{' '}
                        <span
                          className={
                            attempt.status === 'succeeded' ? 'text-emerald-300' : 'text-amber-300'
                          }
                        >
                          {attempt.status}
                        </span>{' '}
                        ({attempt.durationMs} ms)
                        {attempt.errorSummary ? ` · ${attempt.errorSummary}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>

            {analysisResult.warnings.length > 0 ? (
              <div className="rounded-lg border border-amber-400/25 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-200">
                {analysisResult.warnings.join(' · ')}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-300">
                  Challenge Understanding
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-200">
                  {analysisResult.analysis.challengeUnderstanding}
                </p>
                <div className="mt-3 border-t border-white/5 pt-2.5 text-xs text-slate-400">
                  <span className="font-medium text-slate-300">Likely Category / Class: </span>
                  {analysisResult.analysis.possibleCategoryOrVulnerability}
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-teal-300">
                  Confidence & Uncertainty
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-200">
                  {analysisResult.analysis.confidenceAndUncertainty}
                </p>
                {analysisResult.analyzedFiles.length > 0 ? (
                  <div className="mt-3 border-t border-white/5 pt-2.5">
                    <p className="text-xs font-medium text-slate-300">Analyzed Workspace Files</p>
                    <ul className="mt-1 space-y-1 text-xs text-slate-400">
                      {analysisResult.analyzedFiles.map((file) => (
                        <li key={file.id} className="truncate font-mono">
                          {file.included ? '[included]' : '[skipped]'} {file.name} — {file.note}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-emerald-400/20 bg-emerald-950/15 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
                  Confirmed Observations (From Evidence)
                </h3>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-slate-200">
                  {analysisResult.analysis.relevantObservations.map((obs, idx) => (
                    <li key={idx}>{obs}</li>
                  ))}
                </ul>
              </div>

              <div className="rounded-xl border border-amber-400/20 bg-amber-950/15 p-4">
                <div className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-300" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                    Hypotheses (Unconfirmed Leads)
                  </h3>
                </div>
                {analysisResult.analysis.hypotheses.length > 0 ? (
                  <ul className="mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-slate-200">
                    {analysisResult.analysis.hypotheses.map((hyp, idx) => (
                      <li key={idx}>{hyp}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 text-xs text-slate-400">No unconfirmed hypotheses listed.</p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-300">
                  Investigation Strategy
                </h3>
                <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-slate-200">
                  {analysisResult.analysis.investigationStrategy.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ol>
              </div>

              <div className="rounded-xl border border-white/10 bg-slate-950/60 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-blue-300">
                  Recommended Safe Next Steps
                </h3>
                <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-slate-200">
                  {analysisResult.analysis.recommendedNextSteps.map((step, idx) => (
                    <li key={idx}>{step}</li>
                  ))}
                </ol>
              </div>
            </div>

            {analysisResult.analysis.evidenceReferences.length > 0 ? (
              <div className="rounded-xl border border-white/10 bg-slate-950/60 px-4 py-3 text-xs text-slate-400">
                <span className="font-medium text-slate-300">Evidence References: </span>
                <span className="font-mono">
                  {analysisResult.analysis.evidenceReferences.join(' · ')}
                </span>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="mt-4 rounded-xl border border-dashed border-white/10 bg-slate-950/40 px-4 py-5 text-center">
            <p className="text-xs font-medium text-slate-300">
              No AI analysis run yet for this workspace.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Select a model above (free-first by default) and click Analyze Challenge to inspect the challenge description and authorized files.
            </p>
          </div>
        )}
      </section>

      {/* Live Agent Activity Feed */}
      <AgentActivityFeed
        challenge={challenge}
        architecture={architecture}
        availableModels={availableModels}
        selectedModelDescriptor={selectedModelDescriptor}
        terminalStatus={terminalStatus}
        terminalHistory={terminalHistory}
        executionMode={executionMode}
        selectedModelId={selectedModelId}
        analysisResult={analysisResult}
        analyzing={analyzing}
        analysisError={analysisError}
      />
        </>
      )}
        </>
      )}

      {/* Files & Notes Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <div className="flex items-center justify-between gap-4 border-b border-white/10 pb-4">
            <div>
              <h2 className="font-display text-base font-semibold text-white">Challenge Files</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Isolated per-challenge workspace artifacts (max 25 MB per file)
              </p>
            </div>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileSelected}
                className="hidden"
                id="challenge-file-upload"
              />
              <label
                htmlFor="challenge-file-upload"
                className={`inline-flex cursor-pointer items-center gap-2 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition-all hover:brightness-110 whitespace-nowrap shrink-0 ${
                  uploading ? 'pointer-events-none opacity-60' : ''
                }`}
              >
                <FileUp className="h-4 w-4" />
                {uploading ? 'Uploading...' : 'Upload File'}
              </label>
            </div>
          </div>

          {challenge.files.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm text-slate-300">No challenge files uploaded yet.</p>
              <p className="mt-1 text-xs text-slate-500">
                Upload binaries, packet captures, ciphertext, or source bundles into this challenge workspace.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/5">
              {challenge.files.map((file) => (
                <div key={file.id} className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-sm font-medium text-slate-100">
                      {file.originalName}
                    </p>
                    <p className="mt-0.5 font-mono text-xs tabular-nums text-slate-400">
                      {formatBytes(file.sizeBytes)} · sha256:{file.sha256.slice(0, 12)}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleDownloadFile(file.id, file.originalName)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteFile(file.id)}
                      className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-400 transition-colors hover:border-red-500/40 hover:text-red-300"
                      aria-label={`Delete ${file.originalName}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
          <h2 className="border-b border-white/10 pb-4 font-display text-base font-semibold text-white">
            Workspace Notes & Flag Tracking
          </h2>

          <form onSubmit={handleSaveNotesAndFlag} className="mt-4 space-y-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Recorded Flag ({challenge.flagFormat})
              </label>
              <input
                type="text"
                maxLength={500}
                value={flagDraft}
                onChange={(e) => setFlagDraft(e.target.value)}
                placeholder={challenge.flagFormat}
                className="w-full rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 font-mono text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Investigation Notes
              </label>
              <textarea
                rows={6}
                maxLength={10000}
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                placeholder="Document observations, decoding steps, or hypotheses..."
                className="w-full rounded-lg border border-white/10 bg-slate-950/70 px-3 py-2 text-sm text-slate-100 focus:border-cyan-400/60 focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-4 pt-1">
              <span className="text-xs text-slate-400">
                AI triage is active above; autonomous terminal command execution remains disabled.
              </span>
              <button
                type="submit"
                disabled={savingNotes}
                className="rounded-lg bg-white/10 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-white/15 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                {savingNotes ? 'Saving...' : 'Save Workspace'}
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* Integrated Educational Linux Terminal */}
      <WorkspaceTerminalPanel
        key={challenge.id}
        challengeId={challenge.id}
        policyRefreshTrigger={policyRefreshNonce}
        onMetadataSync={handleMetadataSync}
      />
    </div>
  );
}
