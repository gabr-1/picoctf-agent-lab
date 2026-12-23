import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Globe,
  Loader2,
  RefreshCw,
  Shield,
  Sparkles,
  TerminalSquare,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  Challenge,
  ChallengeStatus,
  CtfAcquisitionSummary,
  CtfWorkspaceFileEntry,
  PublicDualTaskResult,
} from '@shared/types';
import {
  fetchCtfAcquisition,
  fetchCtfWorkspaceFile,
  fetchCtfWorkspaceTree,
  fetchDualTask,
  fetchDualTasks,
  getChallengeFileDownloadUrl,
  probeChallengeInstance,
  triggerCtfResourceAcquisition,
} from '@/api/client';
import { ChallengeIntelligencePanel } from './ChallengeIntelligencePanel';
import { EvidenceWorkspacePanel } from './EvidenceWorkspacePanel';
import { VerificationReportPanel } from './VerificationReportPanel';
import { WorkspaceTerminalPanel } from './WorkspaceTerminalPanel';

export interface ChallengeLabViewProps {
  challengeId: string | null;
  challenges: Challenge[];
  selectedModelId?: string;
  handedOffTask?: PublicDualTaskResult | null;
  onTaskUpdated?: (task: PublicDualTaskResult) => void;
  onCancelTask?: (taskId: string) => void;
  onRetryTask?: (taskId: string) => void;
  onSelectChallenge: (challengeId: string) => void;
  onCreateNewChallenge: () => void;
  onUploadFile: (challengeId: string, file: File) => Promise<void>;
  onDeleteFile: (challengeId: string, fileId: string) => Promise<void>;
  onChallengeUpdated: (challenge: Challenge) => void;
  onBackToChallenges?: () => void;
}

type LabTab =
  | 'overview'
  | 'files'
  | 'terminal'
  | 'evidence'
  | 'intelligence'
  | 'verification';

const STATUS_META: Record<ChallengeStatus, { label: string; cls: string }> = {
  unsolved: { label: 'Unsolved', cls: 'text-slate-400' },
  in_progress: { label: 'In Progress', cls: 'text-amber-300' },
  solved: { label: 'Solved', cls: 'text-emerald-400' },
};

const ACQ_STATUS_META: Record<
  CtfAcquisitionSummary['status'],
  { label: string; cls: string }
> = {
  idle: { label: 'Ready', cls: 'text-slate-400' },
  acquiring: { label: 'Acquiring', cls: 'text-amber-300' },
  completed: { label: 'Acquired', cls: 'text-emerald-400' },
  partial: { label: 'Partial', cls: 'text-amber-300' },
  failed: { label: 'Failed', cls: 'text-red-300' },
  no_resources: { label: 'No External Files', cls: 'text-slate-400' },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ChallengeLabView({
  challengeId,
  challenges,
  selectedModelId = 'auto',
  handedOffTask = null,
  onTaskUpdated,
  onCancelTask,
  onRetryTask,
  onSelectChallenge,
  onCreateNewChallenge,
  onUploadFile,
  onDeleteFile,
  onChallengeUpdated,
  onBackToChallenges,
}: ChallengeLabViewProps) {
  const [activeTab, setActiveTab] = useState<LabTab>('overview');
  const [acquisition, setAcquisition] = useState<CtfAcquisitionSummary | null>(null);
  const [acquiring, setAcquiring] = useState(false);
  const [entries, setEntries] = useState<CtfWorkspaceFileEntry[]>([]);
  const [loadedLabTask, setLoadedLabTask] = useState<PublicDualTaskResult | null>(handedOffTask);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{
    path: string;
    content: string;
    sizeBytes: number;
    truncated: boolean;
  } | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeMessage, setProbeMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [intelRefreshNonce, setIntelRefreshNonce] = useState(0);
  const [policyRefreshNonce, setPolicyRefreshNonce] = useState(0);
  const [confirmDeleteFileId, setConfirmDeleteFileId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handedOffTaskRef = useRef(handedOffTask);
  useEffect(() => {
    handedOffTaskRef.current = handedOffTask;
  }, [handedOffTask]);

  const challenge = useMemo(
    () => challenges.find((c) => c.id === challengeId) ?? challenges[0] ?? null,
    [challenges, challengeId]
  );

  const labTask = useMemo(() => {
    if (
      handedOffTask &&
      handedOffTask.workspaceId === challenge?.id &&
      (!loadedLabTask ||
        loadedLabTask.workspaceId !== challenge?.id ||
        handedOffTask.taskId !== loadedLabTask.taskId ||
        handedOffTask.updatedAt >= loadedLabTask.updatedAt)
    ) {
      return handedOffTask;
    }
    return loadedLabTask;
  }, [handedOffTask, loadedLabTask, challenge?.id]);

  const loadLabData = useCallback(async (id: string) => {
    setErrorBanner(null);
    setLoadingFiles(true);
    try {
      const [acq, tree, workspaceTasks] = await Promise.all([
        fetchCtfAcquisition(id).catch(() => null),
        fetchCtfWorkspaceTree(id).catch(() => []),
        fetchDualTasks(10, id).catch(() => [] as PublicDualTaskResult[]),
      ]);
      setAcquisition(acq);
      setEntries(tree);
      const currentHandedOff = handedOffTaskRef.current;
      const preferredTask =
        currentHandedOff && currentHandedOff.workspaceId === id
          ? currentHandedOff
          : (workspaceTasks[0] ?? null);
      setLoadedLabTask(preferredTask);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to load Challenge Lab state.');
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  useEffect(() => {
    const id = challenge?.id;
    if (!id) return;
    const timer = window.setTimeout(() => {
      setSelectedFile(null);
      setProbeMessage(null);
      setStatusNotice(null);
      void loadLabData(id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [challenge?.id, loadLabData]);

  // Poll running Challenge Lab task until completion/failure and keep resources/specialists live
  const labTaskId = labTask?.taskId;
  const labTaskStatus = labTask?.status;
  useEffect(() => {
    if (!labTaskId || labTaskStatus !== 'running' || !challenge?.id) return;
    let cancelled = false;
    const interval = window.setInterval(() => {
      void fetchDualTask(labTaskId)
        .then((latest) => {
          if (cancelled) return;
          setLoadedLabTask(latest);
          onTaskUpdated?.(latest);
          if (latest.acquisitionSummary) {
            setAcquisition(latest.acquisitionSummary);
          }
          if (latest.status !== 'running') {
            void loadLabData(challenge.id);
            setIntelRefreshNonce((n) => n + 1);
          }
        })
        .catch(() => {});
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [labTaskId, labTaskStatus, challenge?.id, loadLabData, onTaskUpdated]);

  const handleReacquire = async () => {
    if (!challenge) return;
    setAcquiring(true);
    setErrorBanner(null);
    setStatusNotice(null);
    try {
      const summary = await triggerCtfResourceAcquisition(challenge.id);
      setAcquisition(summary);
      const tree = await fetchCtfWorkspaceTree(challenge.id).catch(() => []);
      setEntries(tree);
      const downloadedCount = summary.resources.filter((r) => r.status === 'downloaded').length;
      const failedCount = summary.resources.filter((r) => r.status === 'failed').length;
      setStatusNotice(
        downloadedCount > 0
          ? `Acquired ${downloadedCount} resource(s)${failedCount > 0 ? ` (${failedCount} failed)` : ''}.`
          : failedCount > 0
            ? `Acquisition finished with ${failedCount} failure(s). See breakdown below.`
            : 'Link scan complete. No downloadable artifacts found.'
      );
      setIntelRefreshNonce((n) => n + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Resource acquisition failed.');
    } finally {
      setAcquiring(false);
    }
  };

  const handleOpenFilePreview = async (entry: CtfWorkspaceFileEntry) => {
    if (!challenge || entry.kind !== 'file') return;
    setLoadingPreview(true);
    setErrorBanner(null);
    try {
      const data = await fetchCtfWorkspaceFile(challenge.id, entry.path);
      setSelectedFile(data);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to preview file.');
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !challenge) return;
    setUploading(true);
    setErrorBanner(null);
    try {
      await onUploadFile(challenge.id, file);
      setStatusNotice(`Uploaded ${file.name} into isolated challenge workspace.`);
      await loadLabData(challenge.id);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleDeleteAttachment = async (fileId: string, name: string) => {
    if (!challenge) return;
    setConfirmDeleteFileId(null);
    setErrorBanner(null);
    try {
      await onDeleteFile(challenge.id, fileId);
      setStatusNotice(`Removed attachment ${name}.`);
      setSelectedFile(null);
      await loadLabData(challenge.id);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to remove attachment.');
    }
  };

  const handleProbeInstance = async () => {
    if (!challenge) return;
    setProbing(true);
    setProbeMessage(null);
    setErrorBanner(null);
    try {
      const res = await probeChallengeInstance(challenge.id);
      if (res.challenge) {
        onChallengeUpdated(res.challenge);
      }
      setProbeMessage(res.probe?.message || (res.probe?.reachable ? 'Live instance reachable via CTF gateway.' : 'Instance probe completed.'));
      setPolicyRefreshNonce((n) => n + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Controlled gateway probe failed.');
    } finally {
      setProbing(false);
    }
  };

  if (!challenge) {
    return (
      <section className="mx-auto flex min-h-[480px] max-w-4xl flex-col items-center justify-center rounded-2xl border border-amber-500/20 bg-[#090d16] p-8 text-center">
        <Shield className="mb-3 h-10 w-10 text-amber-400" />
        <h1 className="font-display text-2xl font-semibold text-slate-50">
          B345T 44 CTF Challenge Lab
        </h1>
        <p className="mt-2 max-w-md text-sm text-slate-400">
          Dedicated educational cybersecurity workspace. Every challenge runs in its own isolated directory with controlled resource acquisition, evidence tracking, and a dedicated terminal.
        </p>
        <button
          type="button"
          onClick={onCreateNewChallenge}
          className="mt-6 inline-flex h-10 items-center gap-2 rounded-lg bg-amber-400 px-5 text-sm font-semibold text-slate-950 transition-colors hover:bg-amber-300"
        >
          <span>Create CTF Challenge</span>
        </button>
      </section>
    );
  }

  const statusMeta = STATUS_META[challenge.status];
  const acqMeta = acquisition ? ACQ_STATUS_META[acquisition.status] : ACQ_STATUS_META.idle;
  const instance = challenge.instance;

  const tabs: Array<{ id: LabTab; label: string }> = [
    { id: 'overview', label: 'Overview & Resources' },
    { id: 'files', label: `Files (${entries.filter((e) => e.kind === 'file').length})` },
    { id: 'terminal', label: 'Terminal' },
    { id: 'evidence', label: 'Evidence' },
    { id: 'intelligence', label: 'Intelligence' },
    { id: 'verification', label: 'Verification & Report' },
  ];

  return (
    <div className="space-y-5">
      {/* Lab Header */}
      <header className="rounded-2xl border border-amber-500/25 bg-[#0a0f1a]/95 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              {onBackToChallenges ? (
                <button
                  type="button"
                  onClick={onBackToChallenges}
                  className="inline-flex items-center gap-1 text-slate-400 hover:text-amber-300"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Challenges</span>
                </button>
              ) : null}
              <span className="font-mono text-[11px] font-semibold tracking-wider text-amber-400 uppercase">
                CTF Challenge Lab
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-300">{challenge.category}</span>
              <span className="text-slate-600">·</span>
              <span className="capitalize text-slate-400">{challenge.difficulty}</span>
              <span className="text-slate-600">·</span>
              <span className="font-mono tabular-nums text-slate-400">{challenge.points} pts</span>
              <span className="text-slate-600">·</span>
              <span className={`font-medium ${statusMeta.cls}`}>{statusMeta.label}</span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <h1 className="font-display text-xl font-semibold tracking-tight text-slate-50 sm:text-2xl">
                {challenge.title}
              </h1>
              {challenges.length > 1 ? (
                <select
                  value={challenge.id}
                  onChange={(e) => onSelectChallenge(e.target.value)}
                  aria-label="Switch active CTF challenge"
                  className="rounded-lg border border-amber-500/25 bg-slate-950/90 px-2.5 py-1.5 text-xs text-slate-200 focus:border-amber-400 focus:outline-none"
                >
                  {challenges.map((c) => (
                    <option key={c.id} value={c.id} className="bg-slate-950">
                      {c.title} ({c.category})
                    </option>
                  ))}
                </select>
              ) : null}
            </div>

            <p className="font-mono text-[11px] text-slate-500">
              Isolated root: workspaces/challenges/{challenge.id}/
              <span className="mx-2 text-slate-700">·</span>
              Controlled CTF gateway: {instance?.host ? `${instance.protocol}://${instance.host}:${instance.port}` : 'Offline until target set'}
              <span className="mx-2 text-slate-700">·</span>
              Acquisition: <span className={acqMeta.cls}>{acqMeta.label}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              onChange={(e) => void handleUploadChange(e)}
              className="sr-only"
              id="ctf-lab-file-upload"
            />
            <label
              htmlFor="ctf-lab-file-upload"
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.08] whitespace-nowrap"
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-300" /> : <Upload className="h-3.5 w-3.5 text-amber-300" />}
              <span>Upload Artifact</span>
            </label>
            <button
              type="button"
              onClick={() => void handleReacquire()}
              disabled={acquiring}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/20 disabled:opacity-50 whitespace-nowrap"
            >
              {acquiring ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              <span>Acquire Resources</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('intelligence');
                setIntelRefreshNonce((n) => n + 1);
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-amber-400 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-300 whitespace-nowrap"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>Run Analysis</span>
            </button>
          </div>
        </div>

        {/* Underline Navigation */}
        <nav className="mt-4 flex items-center gap-5 overflow-x-auto border-t border-white/[0.07] pt-3" aria-label="Challenge Lab sections">
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`border-b-2 pb-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-amber-400 text-amber-200'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>
      </header>

      {errorBanner ? (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-red-500/35 bg-red-950/35 px-4 py-2.5 text-xs text-red-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorBanner}</span>
        </div>
      ) : null}

      {statusNotice ? (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-950/30 px-4 py-2.5 text-xs text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{statusNotice}</span>
          </div>
          <button type="button" onClick={() => setStatusNotice(null)} className="text-[11px] text-emerald-300 hover:underline">
            Dismiss
          </button>
        </div>
      ) : null}

      {/* Tab Content */}
      {activeTab === 'overview' ? (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          <div className="space-y-5 lg:col-span-2">
            {labTask ? (
              <section
                role={labTask.status === 'failed' ? 'alert' : 'status'}
                className={`rounded-2xl border p-5 ${
                  labTask.status === 'failed'
                    ? 'border-red-500/35 bg-red-950/25'
                    : labTask.solveResult?.verified
                      ? 'border-emerald-500/35 bg-emerald-950/20'
                      : 'border-amber-500/25 bg-[#0a101f]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {labTask.status === 'running' ? (
                      <Loader2 className="h-4 w-4 animate-spin text-amber-300" />
                    ) : labTask.status === 'failed' ? (
                      <AlertTriangle className="h-4 w-4 text-red-300" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                    )}
                    <h2 className="text-sm font-semibold text-slate-100">
                      {labTask.status === 'running'
                        ? `Specialists Working (${labTask.stage.replace(/_/g, ' ')})`
                        : labTask.status === 'failed'
                          ? 'Challenge Execution Failed'
                          : labTask.solveResult?.verified
                            ? 'Verified Solution Found'
                            : 'Investigation Summary'}
                    </h2>
                  </div>
                  <div className="flex items-center gap-2">
                    {labTask.status === 'running' && onCancelTask ? (
                      <button
                        type="button"
                        onClick={() => onCancelTask(labTask.taskId)}
                        className="rounded-lg border border-red-400/35 px-2.5 py-1 text-xs text-red-200 hover:bg-red-500/20"
                      >
                        Cancel
                      </button>
                    ) : null}
                    {labTask.status === 'failed' && onRetryTask ? (
                      <button
                        type="button"
                        onClick={() => onRetryTask(labTask.taskId)}
                        className="rounded-lg bg-amber-400 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-300"
                      >
                        Retry Analysis
                      </button>
                    ) : null}
                  </div>
                </div>

                <p className="mt-2 text-xs leading-relaxed text-slate-300">{labTask.summary}</p>

                {labTask.solveResult?.verified && labTask.solveResult.verifiedFlag ? (
                  <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-950/35 px-3 py-2 font-mono text-xs text-emerald-200 select-all">
                    Flag: {labTask.solveResult.verifiedFlag}
                  </div>
                ) : null}

                {labTask.solveResult && labTask.solveResult.selectedSpecialists.length > 0 ? (
                  <div className="mt-3 text-[11px] text-slate-400">
                    Specialists: {labTask.solveResult.selectedSpecialists.join(', ')}
                  </div>
                ) : null}

                {labTask.specialists && labTask.specialists.some((s) => s.status !== 'idle') ? (
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {labTask.specialists
                      .filter((s) => s.status !== 'idle' && s.status !== 'skipped')
                      .slice(0, 6)
                      .map((spec) => (
                        <div
                          key={spec.role}
                          className="rounded-lg border border-white/[0.06] bg-slate-950/60 px-3 py-2 text-[11px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-slate-200">{spec.displayName}</span>
                            <span
                              className={
                                spec.status === 'completed'
                                  ? 'text-emerald-400'
                                  : spec.status === 'failed'
                                    ? 'text-red-300'
                                    : spec.status === 'running'
                                      ? 'text-amber-300'
                                      : 'text-slate-400'
                              }
                            >
                              {spec.status}
                            </span>
                          </div>
                          {spec.outputSummary ? (
                            <p className="mt-1 truncate text-slate-400">{spec.outputSummary}</p>
                          ) : null}
                        </div>
                      ))}
                  </div>
                ) : null}

                {labTask.warnings && labTask.warnings.length > 0 ? (
                  <div className="mt-3 rounded-lg border border-amber-500/25 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-200">
                    {labTask.warnings[0]}
                  </div>
                ) : null}
              </section>
            ) : null}

            <section className="rounded-2xl border border-white/[0.08] bg-[#080e1c]/90 p-5">
              <h2 className="text-sm font-semibold text-slate-100">Challenge Description</h2>
              <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-slate-300">
                {challenge.description || 'No description provided.'}
              </p>
              {challenge.notes ? (
                <div className="mt-4 border-t border-white/[0.07] pt-3">
                  <div className="text-xs font-medium text-slate-400">Workspace Notes</div>
                  <p className="mt-1 whitespace-pre-wrap text-xs text-slate-300">{challenge.notes}</p>
                </div>
              ) : null}
            </section>

            {/* Automatic Resource Acquisition Breakdown */}
            <section className="rounded-2xl border border-white/[0.08] bg-[#080e1c]/90 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-100">
                    Automatic Resource Acquisition
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Detects download links, official resource pages, and live instances — stored only inside this challenge workspace with SHA-256 verification.
                  </p>
                </div>
                <span className={`text-xs font-medium ${acqMeta.cls}`}>{acqMeta.label}</span>
              </div>

              {acquisition && acquisition.warnings.length > 0 ? (
                <div className="mt-3 rounded-lg border border-amber-500/25 bg-amber-950/25 px-3 py-2 text-xs text-amber-200">
                  {acquisition.warnings.join(' · ')}
                </div>
              ) : null}

              {acquisition && acquisition.resources.length > 0 ? (
                <div className="mt-4 overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-white/[0.07] text-slate-400">
                        <th className="py-2 pr-3 font-medium">Resource</th>
                        <th className="px-3 py-2 font-medium">Status</th>
                        <th className="px-3 py-2 font-medium text-right">Size</th>
                        <th className="py-2 pl-3 font-medium">SHA-256 / Error</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05]">
                      {acquisition.resources.map((res, idx) => (
                        <tr key={`${res.url}-${idx}`}>
                          <td className="max-w-[240px] truncate py-2.5 pr-3 font-mono text-slate-200">
                            {res.fileName || res.url}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <span
                              className={
                                res.status === 'downloaded'
                                  ? 'text-emerald-400'
                                  : res.status === 'failed'
                                    ? 'text-red-300'
                                    : 'text-amber-300'
                              }
                            >
                              {res.status}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                            {typeof res.sizeBytes === 'number' ? formatBytes(res.sizeBytes) : '—'}
                          </td>
                          <td className="max-w-[260px] truncate py-2.5 pl-3 font-mono text-[11px] text-slate-400">
                            {res.sha256 ? res.sha256.slice(0, 16) + '...' : res.error || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-4 text-xs text-slate-500">
                  No external files acquired yet. Click Acquire Resources to scan description and reference links.
                </p>
              )}

              {acquisition && (acquisition.detectedResourcePages.length > 0 || acquisition.detectedInstanceLinks.length > 0) ? (
                <div className="mt-4 grid grid-cols-1 gap-3 border-t border-white/[0.07] pt-3 sm:grid-cols-2">
                  <div>
                    <div className="text-[11px] font-medium text-slate-400">Detected Resource Pages</div>
                    <ul className="mt-1 space-y-1">
                      {acquisition.detectedResourcePages.length === 0 ? (
                        <li className="text-xs text-slate-500">None detected</li>
                      ) : (
                        acquisition.detectedResourcePages.map((url) => (
                          <li key={url} className="truncate font-mono text-[11px] text-amber-300/90">
                            <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline">
                              <span className="truncate">{url}</span>
                              <ExternalLink className="h-3 w-3 shrink-0" />
                            </a>
                          </li>
                        ))
                      )}
                    </ul>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium text-slate-400">Detected Live Instance Links</div>
                    <ul className="mt-1 space-y-1">
                      {acquisition.detectedInstanceLinks.length === 0 ? (
                        <li className="text-xs text-slate-500">None detected</li>
                      ) : (
                        acquisition.detectedInstanceLinks.map((url) => (
                          <li key={url} className="truncate font-mono text-[11px] text-emerald-300/90">
                            {url}
                          </li>
                        ))
                      )}
                    </ul>
                  </div>
                </div>
              ) : null}
            </section>
          </div>

          {/* Right column: Controlled CTF Network Gateway & Attachments */}
          <div className="space-y-5">
            <section className="rounded-2xl border border-emerald-500/20 bg-[#080e1c]/90 p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
                <Globe className="h-4 w-4" />
                <span>Controlled CTF Gateway</span>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                Isolated strictly to CTF Challenge Lab workspaces. The AI Studio Builder cannot access this gateway.
              </p>

              {instance && instance.host ? (
                <div className="mt-3 space-y-2 rounded-lg border border-white/[0.08] bg-slate-950/70 p-3 text-xs">
                  <div className="font-mono text-slate-200 break-all">
                    {instance.connectionCommand || `${instance.protocol}://${instance.host}:${instance.port}`}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Protocol: {instance.protocol.toUpperCase()} · Status: {instance.status}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleProbeInstance()}
                    disabled={probing}
                    className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50"
                  >
                    {probing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Globe className="h-3.5 w-3.5" />}
                    <span>Probe Live Instance</span>
                  </button>
                  {probeMessage ? (
                    <p className="text-[11px] text-emerald-300">{probeMessage}</p>
                  ) : null}
                </div>
              ) : (
                <p className="mt-3 text-xs text-slate-500">
                  No live instance endpoint detected for this challenge yet.
                </p>
              )}
            </section>

            <section className="rounded-2xl border border-white/[0.08] bg-[#080e1c]/90 p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-100">
                  Attachments ({challenge.files.length})
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('files')}
                  className="text-xs font-medium text-amber-300 hover:text-amber-200"
                >
                  Open explorer
                </button>
              </div>
              {challenge.files.length === 0 ? (
                <p className="mt-3 text-xs text-slate-500">
                  No attachments uploaded yet.
                </p>
              ) : (
                <ul className="mt-3 divide-y divide-white/[0.05]">
                  {challenge.files.slice(0, 6).map((f) => (
                    <li key={f.id} className="flex items-center justify-between gap-2 py-2 text-xs">
                      <span className="truncate font-mono text-slate-200">{f.originalName}</span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-500 whitespace-nowrap">
                        {formatBytes(f.sizeBytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      ) : null}

      {activeTab === 'files' ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#080e1c]/90 lg:col-span-5">
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-slate-200">
                <FolderOpen className="h-4 w-4 text-amber-400" />
                <span>Challenge Files</span>
              </div>
              <button
                type="button"
                onClick={() => void loadLabData(challenge.id)}
                className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-amber-300"
                title="Refresh files"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingFiles ? 'animate-spin' : ''}`} />
              </button>
            </div>
            {loadingFiles && entries.length === 0 ? (
              <div className="flex items-center justify-center gap-2 p-8 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                <span>Reading isolated workspace...</span>
              </div>
            ) : entries.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No files in workspaces/challenges/{challenge.id}/ yet.
              </div>
            ) : (
              <ul className="max-h-[520px] divide-y divide-white/[0.05] overflow-y-auto">
                {entries.map((entry) => (
                  <li
                    key={entry.path}
                    className={`flex items-center justify-between gap-2 px-4 py-2.5 text-xs ${
                      selectedFile?.path === entry.path ? 'bg-amber-500/10' : 'hover:bg-white/[0.025]'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={entry.kind !== 'file'}
                      onClick={() => void handleOpenFilePreview(entry)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      {entry.kind === 'folder' ? (
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                      ) : (
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-mono text-slate-200">{entry.name}</div>
                        <div className="text-[11px] text-slate-500">
                          {entry.kind === 'file' ? formatBytes(entry.sizeBytes) : 'folder'}
                          {entry.sha256 ? ` · ${entry.sha256.slice(0, 10)}` : ''}
                        </div>
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      {entry.fileId ? (
                        confirmDeleteFileId === entry.fileId ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleDeleteAttachment(entry.fileId!, entry.name)}
                              className="rounded bg-red-600/80 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-red-500"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteFileId(null)}
                              className="rounded bg-slate-700/80 px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-600"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <a
                              href={getChallengeFileDownloadUrl(challenge.id, entry.fileId)}
                              title="Download"
                              className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-amber-300"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </a>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteFileId(entry.fileId!)}
                              title="Delete"
                              className="rounded p-1 text-slate-400 hover:bg-red-950/50 hover:text-red-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#060a14] lg:col-span-7">
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3 text-xs">
              <span className="font-mono text-slate-200">
                {selectedFile ? selectedFile.path : 'Select a file to preview'}
              </span>
              {selectedFile ? (
                <span className="font-mono tabular-nums text-slate-500">
                  {formatBytes(selectedFile.sizeBytes)}
                  {selectedFile.truncated ? ' (truncated)' : ''}
                </span>
              ) : null}
            </div>
            {loadingPreview ? (
              <div className="flex items-center justify-center gap-2 p-10 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                <span>Loading preview...</span>
              </div>
            ) : selectedFile ? (
              <pre className="max-h-[520px] overflow-auto p-4 font-mono text-xs leading-relaxed text-slate-200">
                {selectedFile.content}
              </pre>
            ) : (
              <div className="flex min-h-[260px] flex-col items-center justify-center p-8 text-center text-xs text-slate-500">
                <FileCode2 className="mb-2 h-6 w-6 text-slate-600" />
                <span>Click any file on the left for a safe text or hex preview.</span>
              </div>
            )}
          </section>
        </div>
      ) : null}

      {activeTab === 'terminal' ? (
        <section className="space-y-3">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <TerminalSquare className="h-4 w-4 text-amber-400" />
            <span>
              Dedicated CTF terminal confined to <span className="font-mono text-slate-300">workspaces/challenges/{challenge.id}/</span>
            </span>
          </div>
          <WorkspaceTerminalPanel
            key={challenge.id}
            challengeId={challenge.id}
            policyRefreshTrigger={policyRefreshNonce}
          />
        </section>
      ) : null}

      {activeTab === 'evidence' ? (
        <EvidenceWorkspacePanel key={challenge.id} challenge={challenge} />
      ) : null}

      {activeTab === 'intelligence' ? (
        <ChallengeIntelligencePanel
          key={challenge.id}
          challenge={challenge}
          selectedModelId={selectedModelId}
          refreshTrigger={intelRefreshNonce}
        />
      ) : null}

      {activeTab === 'verification' ? (
        <VerificationReportPanel
          key={challenge.id}
          challenge={challenge}
          selectedModelId={selectedModelId}
        />
      ) : null}
    </div>
  );
}
