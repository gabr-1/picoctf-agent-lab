import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Command,
  Copy,
  Download,
  FileCode2,
  FileSearch,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type {
  Challenge,
  CtfWorkspaceFileEntry,
  OpenCodeHealthStatus,
  OpenCodeProposal,
  OpenCodeSession,
} from '@shared/types';
import {
  approveOpenCodeProposal,
  createOpenCodeSession,
  deleteOpenCodeSession,
  fetchCtfWorkspaceFile,
  fetchCtfWorkspaceTree,
  fetchOpenCodeWorkspace,
  getChallengeFileDownloadUrl,
  rejectOpenCodeProposal,
  streamOpenCodeMessage,
  triggerCtfResourceAcquisition,
} from '@/api/client';
import { ChallengeIntelligencePanel } from './ChallengeIntelligencePanel';
import { EvidenceWorkspacePanel } from './EvidenceWorkspacePanel';
import { VerificationReportPanel } from './VerificationReportPanel';
import { WorkspaceTerminalPanel } from './WorkspaceTerminalPanel';

export interface OpenCodeCliWorkspaceProps {
  challenges: Challenge[];
  selectedChallengeId: string | null;
  onSelectChallenge: (challengeId: string) => void;
  onCreateNewChallenge: () => void;
  onUploadChallengeFile: (challengeId: string, file: File) => Promise<void>;
  onOpenFullLab?: (challengeId: string) => void;
  onOpenSettings?: () => void;
  onChallengesChanged?: () => void;
}

type AgentMode = 'plan' | 'build';
type RightPanelTab = 'terminal' | 'files' | 'evidence';

const SPLIT_STORAGE_KEY = 'b345t_ctf_split_pct';
const DEFAULT_LEFT_PCT = 32;
const MIN_LEFT_PCT = 24;
const MAX_LEFT_PCT = 55;

function clampSplitPct(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_LEFT_PCT;
  return Math.min(MAX_LEFT_PCT, Math.max(MIN_LEFT_PCT, Math.round(value * 10) / 10));
}

function readStoredSplitPct(): number {
  try {
    if (typeof window === 'undefined') return DEFAULT_LEFT_PCT;
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    if (!raw) return DEFAULT_LEFT_PCT;
    return clampSplitPct(Number(raw));
  } catch {
    return DEFAULT_LEFT_PCT;
  }
}

function writeStoredSplitPct(pct: number): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(SPLIT_STORAGE_KEY, String(pct));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

interface PaletteAction {
  id: string;
  label: string;
  detail: string;
  group: 'CTF' | 'Session' | 'Workspace';
}

const CTF_QUICK_ACTIONS = [
  {
    label: 'Inspect challenge files',
    prompt:
      'List and inspect all files in this CTF challenge workspace using your native read/glob/grep/list tools. Report file types, notable strings, encodings, or metadata.',
  },
  {
    label: 'Classify & plan solve',
    prompt:
      'Analyze this CTF challenge description and workspace artifacts. Identify the category, likely technique, and give a concise step-by-step solve plan.',
  },
  {
    label: 'Check encodings & hints',
    prompt:
      'Search workspace text files for base64, hex, binary, rot13, URL encoding, comments, or flag-format clues. Verify anything you decode.',
  },
  {
    label: 'Draft solver script',
    prompt:
      'Propose a clean, self-contained Python solver script (scripts/solve.py) inside the workspace using a FILE: block for my review.',
  },
];

function formatAgentModeLabel(mode: AgentMode): string {
  return mode === 'build' ? 'Solve' : 'Analyze';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortModelName(rawModel: string | undefined): string {
  if (!rawModel) return 'OpenCode';
  const cleaned = rawModel.replace(/^openrouter\//, '');
  if (cleaned.length <= 30) return cleaned;
  return cleaned.split('/').pop() ?? cleaned.slice(0, 30);
}

function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={`${keyPrefix}-c-${idx}`}
          className="rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[11px] text-blue-200"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    lastIdx = regex.lastIndex;
    idx += 1;
  }

  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx));
  }
  return parts;
}

function SafeMarkdown({ content }: { content: string }) {
  const segments = content.split(/```/);
  return (
    <div className="space-y-2 font-mono text-[12px] leading-relaxed text-slate-200">
      {segments.map((segment, segIdx) => {
        if (segIdx % 2 === 1) {
          const firstNewline = segment.indexOf('\n');
          const code = firstNewline >= 0 ? segment.slice(firstNewline + 1) : segment;
          return (
            <pre
              key={`code-${segIdx}`}
              className="overflow-x-auto rounded border border-white/10 bg-[#050912] p-2.5 font-mono text-[11px] leading-relaxed text-slate-100"
            >
              <code>{code.replace(/\n$/, '')}</code>
            </pre>
          );
        }

        const lines = segment.split(/\r?\n/);
        const blocks: React.ReactNode[] = [];
        let listItems: string[] = [];

        const flushList = (keyBase: string) => {
          if (listItems.length === 0) return;
          blocks.push(
            <ul key={`${keyBase}-ul`} className="list-disc space-y-1 pl-4 text-slate-200">
              {listItems.map((item, i) => (
                <li key={`${keyBase}-li-${i}`}>
                  {renderInlineMarkdown(item, `${keyBase}-li-${i}`)}
                </li>
              ))}
            </ul>
          );
          listItems = [];
        };

        lines.forEach((rawLine, lineIdx) => {
          const line = rawLine.trim();
          const keyBase = `s${segIdx}-l${lineIdx}`;
          if (!line) {
            flushList(keyBase);
            return;
          }
          if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
            listItems.push(line.replace(/^(?:[-*]|\d+\.)\s+/, ''));
            return;
          }
          flushList(keyBase);
          if (/^#{1,3}\s+/.test(line)) {
            blocks.push(
              <h4 key={keyBase} className="font-semibold text-white">
                {renderInlineMarkdown(line.replace(/^#{1,3}\s+/, ''), keyBase)}
              </h4>
            );
            return;
          }
          blocks.push(
            <p key={keyBase} className="whitespace-pre-wrap break-words">
              {renderInlineMarkdown(rawLine, keyBase)}
            </p>
          );
        });
        flushList(`s${segIdx}-end`);
        return <React.Fragment key={`seg-${segIdx}`}>{blocks}</React.Fragment>;
      })}
    </div>
  );
}

export function OpenCodeCliWorkspace(props: OpenCodeCliWorkspaceProps) {
  const {
    challenges,
    selectedChallengeId,
    onSelectChallenge,
    onCreateNewChallenge,
    onUploadChallengeFile,
    onOpenSettings,
    onChallengesChanged,
  } = props;

  const activeChallenge = useMemo(
    () =>
      selectedChallengeId
        ? challenges.find((c) => c.id === selectedChallengeId) ?? challenges[0] ?? null
        : challenges[0] ?? null,
    [challenges, selectedChallengeId]
  );

  // OpenCode CTF Agent session state
  const [ocStatus, setOcStatus] = useState<OpenCodeHealthStatus | null>(null);
  const [sessions, setSessions] = useState<OpenCodeSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [workspaceFiles, setWorkspaceFiles] = useState<CtfWorkspaceFileEntry[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [cliError, setCliError] = useState<string | null>(null);
  const [cliDraft, setCliDraft] = useState('');
  const [agentMode, setAgentMode] = useState<AgentMode>('plan');
  const [sendingCli, setSendingCli] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [resettingSession, setResettingSession] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [expandedToolCallId, setExpandedToolCallId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);

  // Right panel tabs: Terminal (default) | Files | Evidence
  const [rightTab, setRightTab] = useState<RightPanelTab>('terminal');
  const [fileFilter, setFileFilter] = useState('');
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [selectedFileData, setSelectedFileData] = useState<{
    path: string;
    content: string;
    sizeBytes: number;
    truncated: boolean;
  } | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedFile, setCopiedFile] = useState(false);

  // Resizable desktop split state (left panel defaults to ~32%)
  const [leftPanelPct, setLeftPanelPct] = useState<number>(() => readStoredSplitPct());
  const [isResizingSplit, setIsResizingSplit] = useState(false);

  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const cliInputRef = useRef<HTMLTextAreaElement | null>(null);
  const cliBottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const paletteInputRef = useRef<HTMLInputElement | null>(null);

  const updateSplitFromClientX = useCallback((clientX: number) => {
    const el = splitContainerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const nextPct = clampSplitPct(((clientX - rect.left) / rect.width) * 100);
    setLeftPanelPct(nextPct);
    writeStoredSplitPct(nextPct);
  }, []);

  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const target = e.currentTarget;
      target.setPointerCapture?.(e.pointerId);
      setIsResizingSplit(true);
      updateSplitFromClientX(e.clientX);
    },
    [updateSplitFromClientX]
  );

  const handleResizePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isResizingSplit) return;
      updateSplitFromClientX(e.clientX);
    },
    [isResizingSplit, updateSplitFromClientX]
  );

  const handleResizePointerEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isResizingSplit) return;
      e.currentTarget.releasePointerCapture?.(e.pointerId);
      setIsResizingSplit(false);
    },
    [isResizingSplit]
  );

  const handleResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      let next: number | null = null;
      if (e.key === 'ArrowLeft') next = clampSplitPct(leftPanelPct - 2);
      else if (e.key === 'ArrowRight') next = clampSplitPct(leftPanelPct + 2);
      else if (e.key === 'Home') next = MIN_LEFT_PCT;
      else if (e.key === 'End') next = MAX_LEFT_PCT;
      if (next !== null) {
        e.preventDefault();
        setLeftPanelPct(next);
        writeStoredSplitPct(next);
      }
    },
    [leftPanelPct]
  );

  const activeSession = useMemo(
    () =>
      activeSessionId
        ? sessions.find((s) => s.sessionId === activeSessionId) ?? sessions[sessions.length - 1] ?? null
        : sessions[sessions.length - 1] ?? null,
    [sessions, activeSessionId]
  );

  const pendingProposalsByMessage = useMemo(() => {
    const map = new Map<string, OpenCodeProposal[]>();
    if (!activeSession) return map;
    for (const prop of activeSession.proposals) {
      const list = map.get(prop.messageId) ?? [];
      list.push(prop);
      map.set(prop.messageId, list);
    }
    return map;
  }, [activeSession]);

  const selectActiveSession = useCallback(
    (challengeId: string, sessionId: string | null) => {
      setActiveSessionId(sessionId);
      try {
        const key = `b345t_active_oc_session:${challengeId}`;
        if (sessionId) {
          window.sessionStorage.setItem(key, sessionId);
        } else {
          window.sessionStorage.removeItem(key);
        }
      } catch {
        // Ignore sessionStorage restrictions
      }
    },
    []
  );

  const pickScopedSessionId = useCallback(
    (challengeId: string, list: OpenCodeSession[], serverActive?: string | null): string | null => {
      try {
        const saved = window.sessionStorage.getItem(`b345t_active_oc_session:${challengeId}`);
        if (saved && list.some((s) => s.sessionId === saved)) {
          return saved;
        }
      } catch {
        // Ignore sessionStorage restrictions
      }
      if (serverActive && list.some((s) => s.sessionId === serverActive)) {
        return serverActive;
      }
      return list[list.length - 1]?.sessionId ?? null;
    },
    []
  );

  const loadWorkspace = useCallback(
    async (challengeId: string, refresh = false) => {
      setLoadingWorkspace(true);
      setCliError(null);
      try {
        const [ws, tree] = await Promise.all([
          fetchOpenCodeWorkspace(challengeId, refresh),
          fetchCtfWorkspaceTree(challengeId).catch(() => [] as CtfWorkspaceFileEntry[]),
        ]);
        setOcStatus(ws.status);
        setSessions(ws.sessions);
        selectActiveSession(
          challengeId,
          pickScopedSessionId(challengeId, ws.sessions, ws.activeSessionId)
        );
        setWorkspaceFiles(tree);
      } catch (err) {
        setCliError(err instanceof Error ? err.message : 'Unable to connect to OpenCode runtime.');
      } finally {
        setLoadingWorkspace(false);
      }
    },
    [pickScopedSessionId, selectActiveSession]
  );

  useEffect(() => {
    const challengeId = activeChallenge?.id;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    if (!challengeId) return;
    let cancelled = false;
    Promise.all([
      fetchOpenCodeWorkspace(challengeId, false),
      fetchCtfWorkspaceTree(challengeId).catch(() => [] as CtfWorkspaceFileEntry[]),
    ])
      .then(([ws, tree]) => {
        if (cancelled) return;
        setOcStatus(ws.status);
        setSessions(ws.sessions);
        selectActiveSession(
          challengeId,
          pickScopedSessionId(challengeId, ws.sessions, ws.activeSessionId)
        );
        setWorkspaceFiles(tree);
        setSelectedFilePath(null);
        setSelectedFileData(null);
        setFileError(null);
        setCliError(null);
        setSyncNote(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setCliError(err instanceof Error ? err.message : 'Unable to connect to OpenCode runtime.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingWorkspace(false);
      });
    return () => {
      cancelled = true;
      streamAbortRef.current?.abort();
    };
  }, [activeChallenge?.id, pickScopedSessionId, selectActiveSession]);

  useEffect(() => {
    cliBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeSession?.messages.length, streamingText, sendingCli]);

  const openPalette = useCallback(() => {
    setPaletteQuery('');
    setPaletteIndex(0);
    setPaletteOpen(true);
    window.setTimeout(() => paletteInputRef.current?.focus(), 0);
  }, []);

  const handleOpenWorkspaceFile = useCallback(
    async (entry: CtfWorkspaceFileEntry) => {
      if (!activeChallenge || entry.kind !== 'file') return;
      setSelectedFilePath(entry.path);
      setLoadingFile(true);
      setFileError(null);
      setCopiedFile(false);
      try {
        const data = await fetchCtfWorkspaceFile(activeChallenge.id, entry.path);
        setSelectedFileData(data);
      } catch (err) {
        setSelectedFileData(null);
        setFileError(err instanceof Error ? err.message : 'Unable to read workspace file.');
      } finally {
        setLoadingFile(false);
      }
    },
    [activeChallenge]
  );

  const handleCopyFileContent = async () => {
    if (!selectedFileData?.content) return;
    try {
      await navigator.clipboard?.writeText(selectedFileData.content);
      setCopiedFile(true);
      window.setTimeout(() => setCopiedFile(false), 1500);
    } catch {
      setCopiedFile(false);
    }
  };

  const handleSyncFiles = useCallback(async () => {
    if (!activeChallenge || syncing) return;
    setSyncing(true);
    setSyncNote(null);
    setCliError(null);
    try {
      const acq = await triggerCtfResourceAcquisition(activeChallenge.id).catch(() => null);
      await loadWorkspace(activeChallenge.id, true);
      onChallengesChanged?.();
      const downloaded = acq?.resources.filter((r) => r.status === 'downloaded').length ?? 0;
      setSyncNote(
        downloaded > 0
          ? `Synced ${downloaded} downloaded file(s).`
          : 'Workspace files and OpenCode status refreshed.'
      );
    } catch (err) {
      setCliError(err instanceof Error ? err.message : 'Unable to sync workspace files.');
    } finally {
      setSyncing(false);
    }
  }, [activeChallenge, syncing, loadWorkspace, onChallengesChanged]);

  const handleNewSession = useCallback(async () => {
    if (!activeChallenge) return;
    setCliError(null);
    setSyncNote(null);
    try {
      const created = await createOpenCodeSession(activeChallenge.id, {
        title: `CTF · ${activeChallenge.title.slice(0, 48)}`,
        agent: agentMode,
      });
      setSessions((prev) => [...prev, created]);
      setActiveSessionId(created.sessionId);
      setSyncNote('Started a new OpenCode session.');
      window.setTimeout(() => {
        cliInputRef.current?.focus();
      }, 0);
    } catch (err) {
      setCliError(err instanceof Error ? err.message : 'Unable to create OpenCode session.');
    }
  }, [activeChallenge, agentMode]);

  const handleDisconnectAndDelete = useCallback(async () => {
    if (!activeChallenge || resettingSession) return;
    setResettingSession(true);
    setCliError(null);
    setSyncNote(null);
    try {
      if (activeSession) {
        await deleteOpenCodeSession(activeChallenge.id, activeSession.sessionId);
        const remaining = sessions.filter((s) => s.sessionId !== activeSession.sessionId);
        setSessions(remaining);
        setActiveSessionId(remaining[remaining.length - 1]?.sessionId ?? null);
        setSyncNote('Disconnected and deleted the session.');
      } else {
        await loadWorkspace(activeChallenge.id, true);
        setSyncNote('No active session to delete. Status refreshed.');
      }
      setStreamingText('');
    } catch (err) {
      setCliError(err instanceof Error ? err.message : 'Failed to disconnect and delete session.');
    } finally {
      setResettingSession(false);
    }
  }, [activeChallenge, activeSession, resettingSession, sessions, loadWorkspace]);

  const handleToggleAgent = useCallback(() => {
    setAgentMode((prev) => (prev === 'plan' ? 'build' : 'plan'));
  }, []);

  const handleSendCli = useCallback(
    async (overridePrompt?: string) => {
      if (!activeChallenge || sendingCli) return;
      const prompt = (overridePrompt ?? cliDraft).trim();
      if (!prompt) return;

      setCliError(null);
      setSyncNote(null);
      if (!overridePrompt) setCliDraft('');
      setSendingCli(true);
      setStreamingText('');

      try {
        let session = activeSession;
        if (!session) {
          session = await createOpenCodeSession(activeChallenge.id, {
            title: `CTF · ${activeChallenge.title.slice(0, 48)}`,
            agent: agentMode,
          });
          setSessions((prev) => [...prev, session!]);
          selectActiveSession(activeChallenge.id, session.sessionId);
        }

        streamAbortRef.current?.abort();
        const controller = new AbortController();
        streamAbortRef.current = controller;
        const clientRequestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

        const outcome = await streamOpenCodeMessage(
          activeChallenge.id,
          session.sessionId,
          { prompt, agent: agentMode, clientRequestId },
          (chunk) => {
            setStreamingText((prev) => `${prev}${chunk}`);
          },
          { signal: controller.signal }
        );

        setSessions((prev) =>
          prev.map((s) => (s.sessionId === outcome.session.sessionId ? outcome.session : s))
        );
        selectActiveSession(activeChallenge.id, outcome.session.sessionId);
        setStreamingText('');
        const tree = await fetchCtfWorkspaceTree(activeChallenge.id).catch(() => null);
        if (tree) setWorkspaceFiles(tree);
        onChallengesChanged?.();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          setSyncNote('Request cancelled.');
        } else {
          setCliError(err instanceof Error ? err.message : 'OpenCode execution failed.');
          if (!overridePrompt) setCliDraft(prompt);
        }
      } finally {
        streamAbortRef.current = null;
        setSendingCli(false);
        cliInputRef.current?.focus();
      }
    },
    [activeChallenge, activeSession, agentMode, cliDraft, sendingCli, onChallengesChanged, selectActiveSession]
  );

  const handleProposalAction = async (proposal: OpenCodeProposal, decision: 'approve' | 'reject') => {
    if (!activeChallenge) return;
    setBusyProposalId(proposal.proposalId);
    setCliError(null);
    try {
      if (decision === 'approve') {
        const res = await approveOpenCodeProposal(activeChallenge.id, proposal.proposalId);
        setSyncNote(
          res.appliedFiles.length > 0
            ? `Applied ${res.appliedFiles.join(', ')}.`
            : 'Proposal approved.'
        );
      } else {
        await rejectOpenCodeProposal(activeChallenge.id, proposal.proposalId);
        setSyncNote('Proposal rejected.');
      }
      await loadWorkspace(activeChallenge.id, false);
      onChallengesChanged?.();
    } catch (err) {
      setCliError(err instanceof Error ? err.message : 'Unable to update proposal.');
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleUploadFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !activeChallenge) return;
    setUploadingFile(true);
    setCliError(null);
    try {
      await onUploadChallengeFile(activeChallenge.id, file);
      await loadWorkspace(activeChallenge.id, false);
      setSyncNote(`Uploaded ${file.name}.`);
    } catch (err) {
      setCliError(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploadingFile(false);
      e.target.value = '';
    }
  };

  const paletteActions: PaletteAction[] = [
    ...CTF_QUICK_ACTIONS.map((item, idx) => ({
      id: `ctf-${idx}`,
      label: item.label,
      detail: 'Send directly to CTF Agent (OpenCode)',
      group: 'CTF' as const,
    })),
    {
      id: 'toggle-agent',
      label: `Switch agent to ${formatAgentModeLabel(agentMode === 'plan' ? 'build' : 'plan')}`,
      detail: 'Shift+Tab shortcut',
      group: 'Session',
    },
    {
      id: 'new-session',
      label: 'New OpenCode session',
      detail: 'Start fresh inside the active challenge folder',
      group: 'Session',
    },
    {
      id: 'delete-session',
      label: 'Disconnect & delete session',
      detail: 'Remove current session from OpenCode server',
      group: 'Session',
    },
    {
      id: 'sync-files',
      label: 'Sync challenge files',
      detail: 'Refresh disk files and OpenCode status',
      group: 'Workspace',
    },
    {
      id: 'upload-file',
      label: 'Upload challenge artifact',
      detail: 'Add file to isolated challenge folder',
      group: 'Workspace',
    },
    {
      id: 'tab-terminal',
      label: 'Show Terminal tab',
      detail: 'Switch right panel to Execution Terminal',
      group: 'Workspace',
    },
    {
      id: 'tab-files',
      label: 'Show Files tab',
      detail: 'Browse active challenge workspace files',
      group: 'Workspace',
    },
    {
      id: 'tab-evidence',
      label: 'Show Evidence tab',
      detail: 'View findings, hypotheses, and verification',
      group: 'Workspace',
    },
  ];

  const runPaletteAction = useCallback(
    (actionId: string) => {
      if (actionId.startsWith('ctf-')) {
        const idx = Number(actionId.slice(4));
        const item = CTF_QUICK_ACTIONS[idx];
        if (item) void handleSendCli(item.prompt);
        return;
      }
      switch (actionId) {
        case 'toggle-agent':
          handleToggleAgent();
          break;
        case 'new-session':
          void handleNewSession();
          break;
        case 'delete-session':
          void handleDisconnectAndDelete();
          break;
        case 'sync-files':
          void handleSyncFiles();
          break;
        case 'tab-terminal':
          setRightTab('terminal');
          break;
        case 'tab-files':
          setRightTab('files');
          break;
        case 'tab-evidence':
          setRightTab('evidence');
          break;
        default:
          break;
      }
    },
    [handleSendCli, handleToggleAgent, handleNewSession, handleDisconnectAndDelete, handleSyncFiles]
  );

  const qLower = paletteQuery.trim().toLowerCase();
  const filteredPalette = qLower
    ? paletteActions.filter(
        (a) =>
          a.label.toLowerCase().includes(qLower) ||
          a.detail.toLowerCase().includes(qLower) ||
          a.group.toLowerCase().includes(qLower)
      )
    : paletteActions;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        if (paletteOpen) {
          setPaletteOpen(false);
        } else {
          openPalette();
        }
      } else if (e.key === 'Escape' && paletteOpen) {
        e.preventDefault();
        setPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paletteOpen, openPalette]);

  const fileEntriesOnly = useMemo(
    () => workspaceFiles.filter((f) => f.kind === 'file'),
    [workspaceFiles]
  );
  const filteredEntries = useMemo(() => {
    const needle = fileFilter.trim().toLowerCase();
    if (!needle) return workspaceFiles;
    return workspaceFiles.filter((entry) => entry.path.toLowerCase().includes(needle));
  }, [workspaceFiles, fileFilter]);

  const downloadIdByName = useMemo(() => {
    const map = new Map<string, string>();
    if (!activeChallenge) return map;
    for (const f of activeChallenge.files) {
      map.set(f.originalName, f.id);
    }
    return map;
  }, [activeChallenge]);

  const runtimeRunning = Boolean(ocStatus?.available);
  const connectedProviders = ocStatus?.connectedProviders ?? [];
  const providerConfigured = ocStatus?.providerConfigured;
  const modelAvailable = ocStatus?.modelAvailable;
  const hasVerifiedResponse = Boolean(ocStatus?.lastSuccessfulModelResponseAt);
  const setupRequired =
    runtimeRunning &&
    !loadingWorkspace &&
    (ocStatus?.setupRequired === true || providerConfigured === false);
  const modelMissing =
    runtimeRunning &&
    !loadingWorkspace &&
    providerConfigured === true &&
    modelAvailable === false;
  const isModelReady =
    runtimeRunning && providerConfigured === true && modelAvailable === true;

  const displayModel = shortModelName(
    activeSession?.model || ocStatus?.configuredModel || ocStatus?.model || undefined
  );
  const messages = activeSession?.messages ?? [];

  const statusTone = loadingWorkspace
    ? 'text-slate-400'
    : !runtimeRunning
      ? 'text-amber-300'
      : setupRequired || modelMissing
        ? 'text-amber-300'
        : hasVerifiedResponse
          ? 'text-emerald-400'
          : isModelReady
            ? 'text-blue-300'
            : 'text-slate-300';

  const statusDot = loadingWorkspace
    ? 'bg-slate-400'
    : !runtimeRunning
      ? 'bg-amber-400'
      : setupRequired || modelMissing
        ? 'bg-amber-400'
        : hasVerifiedResponse
          ? 'bg-emerald-400'
          : isModelReady
            ? 'bg-blue-400'
            : 'bg-slate-400';

  const statusLabel = loadingWorkspace
    ? 'Checking'
    : !runtimeRunning
      ? 'Offline'
      : setupRequired
        ? 'Setup required'
        : modelMissing
          ? 'No model'
          : hasVerifiedResponse
            ? 'Verified'
            : isModelReady
              ? 'Model ready'
              : 'Runtime running';

  return (
    <div
      ref={splitContainerRef}
      style={{ '--ctf-left-width': `${leftPanelPct}%` } as React.CSSProperties}
      className={`flex h-[calc(100vh-100px)] min-h-[620px] w-full flex-col overflow-hidden rounded-lg border border-slate-700/55 bg-[#04070f] lg:flex-row ${
        isResizingSplit ? 'select-none' : ''
      }`}
    >
      {/* LEFT PANEL (~32%, resizable on desktop): CTF Agent (OpenCode CLI session) */}
      <section
        aria-label="CTF Agent"
        className="flex min-h-[420px] w-full min-w-0 shrink-0 flex-col border-b border-slate-700/55 bg-[#080d18] lg:h-full lg:min-h-0 lg:w-[var(--ctf-left-width)] lg:min-w-[300px] lg:max-w-[55%] lg:border-b-0"
      >
        {/* Top Bar: CTF Agent | genuine connection status | session controls */}
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-700/55 bg-[#0a1222] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-blue-500/35 bg-blue-500/10 text-blue-300">
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <h1 className="whitespace-nowrap font-display text-sm font-semibold tracking-tight text-white">
              CTF Agent
            </h1>
            <span className="text-slate-600" aria-hidden="true">
              ·
            </span>
            <span
              className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[11px] font-medium ${statusTone}`}
              title={
                ocStatus?.reason ||
                (runtimeRunning ? 'OpenCode runtime status' : 'OpenCode runtime offline')
              }
            >
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${statusDot}`} />
              {statusLabel}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {onOpenSettings ? (
              <button
                type="button"
                onClick={onOpenSettings}
                title="Settings"
                aria-label="Open settings"
                className="inline-flex h-7 w-7 items-center justify-center rounded border border-white/10 bg-white/[0.03] text-slate-300 transition-colors hover:border-blue-400/40 hover:bg-blue-500/10 hover:text-white"
              >
                <Settings className="h-3.5 w-3.5" />
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void handleNewSession()}
              disabled={!activeChallenge}
              title="New session"
              aria-label="New session"
              className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded border border-white/10 bg-white/[0.03] px-2 text-[11px] font-medium text-slate-200 transition-colors hover:border-blue-400/40 hover:bg-blue-500/10 hover:text-white disabled:opacity-45"
            >
              <Plus className="h-3 w-3" />
              <span>Session</span>
            </button>
            <button
              type="button"
              onClick={() => void handleDisconnectAndDelete()}
              disabled={resettingSession || !activeChallenge}
              title="Disconnect & delete session"
              className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded border border-rose-500/40 bg-rose-950/25 px-2 text-[11px] font-medium text-rose-200 transition-colors hover:bg-rose-950/55 disabled:opacity-45"
            >
              {resettingSession ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              <span>Disconnect &amp; delete</span>
            </button>
          </div>
        </header>

        {/* Challenge Selector + Workspace Controls */}
        <div className="space-y-2 border-b border-white/[0.07] bg-[#070c16] px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-1.5">
            {challenges.length > 0 ? (
              <select
                value={activeChallenge?.id ?? ''}
                onChange={(e) => onSelectChallenge(e.target.value)}
                aria-label="Select CTF challenge"
                className="min-w-0 flex-1 truncate rounded border border-white/12 bg-[#050912] px-2 py-1 font-mono text-[11px] text-slate-100 focus:border-blue-500 focus:outline-none"
              >
                {challenges.map((c) => (
                  <option key={c.id} value={c.id} className="bg-[#080d18]">
                    {c.title}
                  </option>
                ))}
              </select>
            ) : (
              <span className="flex-1 text-[11px] text-slate-500">No challenge selected</span>
            )}
            <button
              type="button"
              onClick={onCreateNewChallenge}
              title="New CTF challenge"
              aria-label="New CTF challenge"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-white/12 bg-white/[0.03] text-slate-300 transition-colors hover:border-blue-400/40 hover:bg-blue-500/10 hover:text-white"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {sessions.length > 1 ? (
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="ctf-session-select"
                className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-slate-500"
              >
                Session
              </label>
              <select
                id="ctf-session-select"
                value={activeSession?.sessionId ?? ''}
                onChange={(e) => {
                  if (activeChallenge) {
                    selectActiveSession(activeChallenge.id, e.target.value || null);
                  } else {
                    setActiveSessionId(e.target.value || null);
                  }
                }}
                className="min-w-0 flex-1 truncate rounded border border-slate-700/60 bg-[#050912] px-2 py-1 font-mono text-[11px] text-slate-200 focus:border-blue-500 focus:outline-none"
              >
                {sessions.map((s, idx) => (
                  <option key={s.sessionId} value={s.sessionId} className="bg-[#080d18]">
                    {s.title || `Session ${idx + 1}`}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {activeChallenge ? (
                <>
                  <span className="truncate text-slate-300">{activeChallenge.category}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums text-slate-300">
                    {fileEntriesOnly.length} {fileEntriesOnly.length === 1 ? 'file' : 'files'}
                  </span>
                  {activeChallenge.flagFormat ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-slate-400">{activeChallenge.flagFormat}</span>
                    </>
                  ) : null}
                  {ocStatus?.version ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-slate-500">v{ocStatus.version}</span>
                    </>
                  ) : null}
                </>
              ) : (
                <span>B345T 44 isolated challenge workspace</span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeChallenge ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="hidden"
                    onChange={(e) => void handleUploadFileChange(e)}
                  />
                  <button
                    type="button"
                    disabled={uploadingFile}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-white/12 bg-white/[0.03] px-2 text-[11px] font-medium text-slate-200 transition-colors hover:border-blue-400/40 hover:bg-blue-500/10 disabled:opacity-50"
                  >
                    {uploadingFile ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Upload className="h-3 w-3" />
                    )}
                    <span>Upload</span>
                  </button>
                </>
              ) : null}
              <button
                type="button"
                onClick={() => void handleSyncFiles()}
                disabled={syncing || !activeChallenge}
                className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded border border-white/15 bg-white/[0.04] px-2 text-[11px] font-medium text-slate-100 transition-colors hover:border-blue-400/40 hover:bg-blue-500/10 disabled:opacity-45"
              >
                <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
                <span>Sync files</span>
              </button>
            </div>
          </div>
        </div>

        {/* Honest 7-state runtime readiness strip */}
        {ocStatus ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-white/[0.06] bg-[#060a13] px-3.5 py-1.5 font-mono text-[10px] text-slate-400">
            <span className={ocStatus.available ? 'text-emerald-300' : 'text-amber-300'}>
              Process: {ocStatus.available ? 'up' : 'down'}
            </span>
            <span className={ocStatus.apiCompatible ? 'text-emerald-300' : 'text-slate-500'}>
              API: {ocStatus.apiCompatible ? 'ok' : 'n/a'}
            </span>
            <span className={ocStatus.authConfigured ? 'text-sky-300' : 'text-amber-300'}>
              Auth: {ocStatus.authConfigured ? 'ok' : 'missing'}
            </span>
            <span className={ocStatus.providerConfigured ? 'text-emerald-300' : 'text-amber-300'}>
              Provider: {ocStatus.providerConfigured ? 'connected' : 'setup req'}
            </span>
            <span className={ocStatus.modelAvailable ? 'text-emerald-300' : 'text-amber-300'}>
              Model: {ocStatus.modelAvailable ? 'catalog ok' : 'missing'}
            </span>
            <span className={sendingCli || (ocStatus.inFlightRequests ?? 0) > 0 ? 'text-cyan-300' : 'text-slate-500'}>
              Req: {sendingCli || (ocStatus.inFlightRequests ?? 0) > 0 ? 'running' : 'idle'}
            </span>
            <span className={ocStatus.lastSuccessfulModelResponseAt ? 'text-emerald-300' : 'text-amber-300'}>
              Verified: {ocStatus.lastSuccessfulModelResponseAt ? 'yes' : 'no'}
            </span>
          </div>
        ) : null}

        {ocStatus?.lastModelError && !ocStatus.lastSuccessfulModelResponseAt ? (
          <div className="flex items-start gap-2 border-b border-amber-500/25 bg-amber-950/25 px-3.5 py-1.5 text-[11px] text-amber-200">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
            <span className="break-words font-mono text-[10px]">
              Unverified model response: {ocStatus.lastModelError}
            </span>
          </div>
        ) : null}

        {/* Inline feedback notices */}
        {cliError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-950/35 px-3.5 py-2 text-[11px] text-rose-100"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-300" />
              <span className="break-words">{cliError}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {activeChallenge ? (
                <button
                  type="button"
                  onClick={() => void loadWorkspace(activeChallenge.id, true)}
                  className="rounded border border-rose-400/35 bg-rose-900/35 px-1.5 py-0.5 text-[10px] font-medium text-rose-100 hover:bg-rose-900/60"
                >
                  Reconnect
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setCliError(null)}
                aria-label="Dismiss error"
                className="text-rose-200 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ) : syncNote ? (
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] bg-blue-950/20 px-3.5 py-1.5 text-[11px] text-blue-100">
            <span className="truncate">{syncNote}</span>
            <button
              type="button"
              onClick={() => setSyncNote(null)}
              aria-label="Dismiss notice"
              className="shrink-0 text-slate-400 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        {/* Session Transcript (independently scrollable) */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-[#060a14] px-3.5 py-4">
          {!activeChallenge ? (
            <div className="flex h-full flex-col items-center justify-center px-3 text-center">
              <h2 className="font-mono text-xl font-bold tracking-[0.14em] text-white">
                CTF Agent
              </h2>
              <p className="mt-2 max-w-xs font-mono text-[11px] leading-relaxed text-slate-400">
                Create or select a challenge to start an isolated OpenCode session and execution terminal.
              </p>
              <button
                type="button"
                onClick={onCreateNewChallenge}
                className="mt-5 inline-flex items-center gap-1.5 rounded border border-blue-400/50 bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-500"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>New Challenge</span>
              </button>
            </div>
          ) : messages.length === 0 && !sendingCli ? (
            <div className="flex h-full flex-col items-center justify-center px-2 py-4 text-center">
              <h2 className="font-mono text-2xl font-bold tracking-[0.14em] text-white">
                CTF Agent
              </h2>
              <p className="mt-1.5 max-w-xs font-mono text-[11px] text-slate-400">
                B345T 44 · {activeChallenge.title}
              </p>

              <div className="mt-6 w-full space-y-1.5 text-left">
                {CTF_QUICK_ACTIONS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => void handleSendCli(item.prompt)}
                    className="group flex w-full items-center justify-between gap-2 rounded border border-white/[0.08] bg-[#0a1222] px-3 py-2 font-mono text-[11px] text-slate-300 transition-colors hover:border-blue-500/55 hover:bg-[#0e1930] hover:text-white"
                  >
                    <span className="truncate">{item.label}</span>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 group-hover:text-blue-400" />
                  </button>
                ))}
              </div>

              {!runtimeRunning && !loadingWorkspace ? (
                <p className="mt-4 max-w-xs font-mono text-[11px] text-amber-300/90">
                  {ocStatus?.reason || 'OpenCode runtime is not currently available.'}
                </p>
              ) : setupRequired ? (
                <div className="mt-4 max-w-sm rounded border border-amber-500/30 bg-amber-950/25 px-3 py-2.5 text-left font-mono text-[11px] leading-relaxed text-amber-200">
                  <p className="font-semibold text-amber-100">
                    OpenCode{ocStatus?.version ? ` v${ocStatus.version}` : ''} runtime is running — native provider setup required.
                  </p>
                  <p className="mt-1 text-amber-200/90">
                    Configure a provider and model directly in OpenCode&apos;s native config (
                    <span className="text-amber-100">opencode.jsonc</span>) or via{' '}
                    <span className="text-amber-100">opencode auth login</span>.
                  </p>
                  <p className="mt-1 text-slate-300">
                    The B345T 44 Assistant&apos;s OpenRouter API key is separate and is not used by the CTF Agent.
                  </p>
                </div>
              ) : modelMissing ? (
                <p className="mt-4 max-w-sm font-mono text-[11px] leading-relaxed text-amber-300/90">
                  OpenCode{ocStatus?.version ? ` v${ocStatus.version}` : ''} is connected to native provider(s) (
                  {connectedProviders.join(', ')}), but no usable model is available. Set a valid model in OpenCode&apos;s native config.
                </p>
              ) : isModelReady && !hasVerifiedResponse ? (
                <p className="mt-4 max-w-sm font-mono text-[11px] leading-relaxed text-slate-400">
                  Native provider(s): {connectedProviders.join(', ')} · model available (no model response verified yet).
                </p>
              ) : null}
            </div>
          ) : (
            <div className="space-y-4">
              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                const proposals = pendingProposalsByMessage.get(msg.id) ?? [];

                return (
                  <div key={msg.id} className="space-y-2">
                    {isUser ? (
                      <div className="flex items-start gap-2 rounded border border-blue-500/20 bg-[#0d1628] px-3 py-2 font-mono text-[12px] text-slate-100">
                        <span className="select-none text-blue-400">&gt;</span>
                        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                          {msg.content}
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-2.5 pl-0.5">
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-500">
                          <span className="font-semibold text-blue-300">ctf-agent</span>
                          {msg.model ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="truncate">{shortModelName(msg.model)}</span>
                            </>
                          ) : null}
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {new Date(msg.createdAt).toLocaleTimeString()}
                          </span>
                        </div>

                        {/* Native OpenCode tool calls */}
                        {msg.toolCalls && msg.toolCalls.length > 0 ? (
                          <div className="space-y-1">
                            {msg.toolCalls.map((tc) => {
                              const tcKey = `${msg.id}:${tc.callId}`;
                              const expanded = expandedToolCallId === tcKey;
                              return (
                                <div
                                  key={tcKey}
                                  className="rounded border border-white/[0.08] bg-[#0a1120] font-mono text-[11px]"
                                >
                                  <button
                                    type="button"
                                    onClick={() => setExpandedToolCallId(expanded ? null : tcKey)}
                                    className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-white/[0.03]"
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5 text-slate-300">
                                      <Wrench className="h-3 w-3 shrink-0 text-blue-400" />
                                      <span className="text-blue-200">{tc.tool}</span>
                                      {tc.title ? (
                                        <span className="truncate text-slate-400">{tc.title}</span>
                                      ) : null}
                                    </span>
                                    <span
                                      className={`shrink-0 text-[10px] ${
                                        tc.status === 'error'
                                          ? 'text-rose-300'
                                          : tc.status === 'completed'
                                            ? 'text-emerald-400'
                                            : 'text-amber-300'
                                      }`}
                                    >
                                      {tc.status}
                                    </span>
                                  </button>
                                  {expanded && (tc.inputSummary || tc.outputSummary) ? (
                                    <div className="space-y-1 border-t border-white/[0.06] px-2.5 py-2 text-[10px] text-slate-400">
                                      {tc.inputSummary ? (
                                        <div className="whitespace-pre-wrap break-all">
                                          in: {tc.inputSummary}
                                        </div>
                                      ) : null}
                                      {tc.outputSummary ? (
                                        <div className="whitespace-pre-wrap break-all text-slate-300">
                                          out: {tc.outputSummary}
                                        </div>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        ) : null}

                        <SafeMarkdown content={msg.content} />

                        {msg.modifiedFiles && msg.modifiedFiles.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-emerald-300">
                            <FileCode2 className="h-3 w-3 shrink-0" />
                            <span>Updated: {msg.modifiedFiles.join(', ')}</span>
                          </div>
                        ) : null}

                        {msg.warnings.length > 0 ? (
                          <div className="space-y-1 rounded border border-amber-500/30 bg-amber-950/25 px-2.5 py-2 font-mono text-[11px] text-amber-200">
                            {msg.warnings.map((w, idx) => (
                              <div key={idx}>{w}</div>
                            ))}
                          </div>
                        ) : null}

                        {proposals.map((prop) => (
                          <div
                            key={prop.proposalId}
                            className="rounded border border-blue-500/35 bg-[#0a1324] p-2.5 font-mono text-[11px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-blue-200">{prop.title}</span>
                              <span className="text-[10px] text-slate-400">{prop.status}</span>
                            </div>
                            <div className="mt-2 space-y-2">
                              {prop.changes.map((chg) => (
                                <div key={chg.changeId} className="space-y-1">
                                  <div className="text-[10px] text-slate-300">
                                    {chg.action}: {chg.filePath}
                                  </div>
                                  <pre className="max-h-36 overflow-auto rounded bg-[#050912] p-2 text-[10px] text-slate-300">
                                    {chg.diffPreview}
                                  </pre>
                                </div>
                              ))}
                            </div>
                            {prop.status === 'pending' ? (
                              <div className="mt-2.5 flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={busyProposalId === prop.proposalId}
                                  onClick={() => void handleProposalAction(prop, 'approve')}
                                  className="rounded bg-blue-500 px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-blue-400 disabled:opacity-50"
                                >
                                  Approve &amp; apply
                                </button>
                                <button
                                  type="button"
                                  disabled={busyProposalId === prop.proposalId}
                                  onClick={() => void handleProposalAction(prop, 'reject')}
                                  className="rounded border border-white/15 px-2.5 py-1 text-[10px] text-slate-200 hover:bg-white/[0.06] disabled:opacity-50"
                                >
                                  Reject
                                </button>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}

              {sendingCli ? (
                <div className="space-y-2 pl-0.5 font-mono text-[11px] text-slate-300">
                  <div className="flex items-center gap-2 text-blue-300">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>opencode running ({formatAgentModeLabel(agentMode)})...</span>
                  </div>
                  {streamingText ? (
                    <div className="whitespace-pre-wrap break-words text-[12px] text-slate-200">
                      {streamingText}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div ref={cliBottomRef} />
            </div>
          )}
        </div>

        {/* Bottom Dock: Challenge Prompt Composer (screenshot-inspired blue gutter) */}
        <div className="border-t border-white/[0.08] bg-[#080d18] px-3 pt-2.5 pb-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendCli();
            }}
            className="flex overflow-hidden rounded-sm border border-white/[0.1] bg-[#0f172a]"
          >
            <span
              aria-hidden="true"
              className={`w-[3px] shrink-0 ${
                agentMode === 'build' ? 'bg-blue-400' : 'bg-blue-600'
              }`}
            />
            <div className="flex min-w-0 flex-1 flex-col px-3 pt-2.5 pb-2">
              <textarea
                ref={cliInputRef}
                rows={2}
                value={cliDraft}
                disabled={!activeChallenge}
                onChange={(e) => setCliDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Tab' && e.shiftKey) {
                    e.preventDefault();
                    handleToggleAgent();
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendCli();
                  }
                }}
                aria-label="CTF Agent prompt"
                placeholder='Ask CTF Agent... "Inspect cipher.txt and identify the encoding"'
                className="max-h-32 min-h-[44px] w-full resize-none bg-transparent font-mono text-[12px] leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:opacity-50"
              />

              <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[11px]">
                <div className="flex min-w-0 items-center gap-2">
                  <div
                    role="group"
                    aria-label="CTF Agent mode"
                    className="inline-flex shrink-0 overflow-hidden rounded border border-slate-700/70 bg-[#070c16]"
                  >
                    <button
                      type="button"
                      aria-pressed={agentMode === 'plan'}
                      onClick={() => setAgentMode('plan')}
                      className={`px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                        agentMode === 'plan'
                          ? 'bg-blue-600/30 text-blue-200'
                          : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200'
                      }`}
                    >
                      Analyze
                    </button>
                    <button
                      type="button"
                      aria-pressed={agentMode === 'build'}
                      onClick={() => setAgentMode('build')}
                      className={`border-l border-slate-700/70 px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                        agentMode === 'build'
                          ? 'bg-blue-500/35 text-white'
                          : 'text-slate-400 hover:bg-white/[0.04] hover:text-slate-200'
                      }`}
                    >
                      Solve
                    </button>
                  </div>
                  <span aria-hidden="true" className="text-slate-600">
                    ·
                  </span>
                  <span className="truncate font-semibold text-white">{displayModel}</span>
                  <span className="hidden text-slate-500 xl:inline">OpenCode</span>
                </div>

                <button
                  type="submit"
                  disabled={!activeChallenge || sendingCli || !cliDraft.trim()}
                  className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded bg-blue-600 px-2.5 text-[11px] font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-40"
                >
                  {sendingCli ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Send className="h-3 w-3" />
                  )}
                  <span>Run</span>
                </button>
              </div>
            </div>
          </form>

          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
            <span className="truncate">
              {activeChallenge ? `~/${activeChallenge.id}` : '~'}
            </span>
            <div className="flex shrink-0 items-center gap-3">
              <button
                type="button"
                onClick={handleToggleAgent}
                className="hover:text-slate-200"
              >
                <span className="font-semibold text-slate-300">shift+tab</span> agents
              </button>
              <button
                type="button"
                onClick={openPalette}
                className="inline-flex items-center gap-1 hover:text-slate-200"
              >
                <span className="font-semibold text-slate-300">ctrl+p</span> commands
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Resizable Desktop Split Divider */}
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize CTF Agent and execution panels"
        aria-valuemin={MIN_LEFT_PCT}
        aria-valuemax={MAX_LEFT_PCT}
        aria-valuenow={Math.round(leftPanelPct)}
        title="Drag to resize panels (double-click to reset)"
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={handleResizePointerEnd}
        onPointerCancel={handleResizePointerEnd}
        onKeyDown={handleResizeKeyDown}
        onDoubleClick={() => {
          setLeftPanelPct(DEFAULT_LEFT_PCT);
          writeStoredSplitPct(DEFAULT_LEFT_PCT);
        }}
        className={`group hidden w-1.5 shrink-0 cursor-col-resize items-center justify-center border-x border-slate-700/50 bg-[#060a14] transition-colors hover:bg-blue-500/20 focus-visible:bg-blue-500/30 focus-visible:outline-none lg:flex ${
          isResizingSplit ? 'bg-blue-500/30' : ''
        }`}
      >
        <span
          aria-hidden="true"
          className={`h-8 w-[2px] rounded-full transition-colors ${
            isResizingSplit ? 'bg-blue-400' : 'bg-slate-600/70 group-hover:bg-blue-400'
          }`}
        />
      </div>

      {/* RIGHT PANEL (~68%, resizable on desktop): Execution Terminal | Files | Evidence */}
      <section
        aria-label="CTF Execution Workspace"
        className="flex min-h-[460px] min-w-0 flex-1 flex-col overflow-hidden bg-[#04070f] lg:h-full lg:min-h-0"
      >
        {/* Tab Bar */}
        <div
          role="tablist"
          aria-label="Workspace panels"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-700/55 bg-[#0a1222] px-3"
        >
          <div className="flex items-center gap-1">
            {(
              [
                { id: 'terminal', label: 'Terminal', icon: Terminal },
                { id: 'files', label: `Files (${fileEntriesOnly.length})`, icon: Folder },
                { id: 'evidence', label: 'Evidence', icon: ShieldCheck },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = rightTab === tab.id;
              return (
                <button
                  key={tab.id}
                  role="tab"
                  type="button"
                  aria-selected={active}
                  onClick={() => setRightTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 font-mono text-xs font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'border-blue-500 text-white'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${active ? 'text-blue-400' : 'text-slate-500'}`}
                    aria-hidden="true"
                  />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          {activeChallenge ? (
            <div className="hidden min-w-0 items-center gap-2 font-mono text-[11px] text-slate-400 sm:flex">
              <span className="truncate text-slate-300">{activeChallenge.title}</span>
              {activeChallenge.status === 'solved' ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-400">Solved</span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Tab Bodies */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {!activeChallenge ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <Terminal className="mb-3 h-7 w-7 text-slate-600" />
              <p className="font-mono text-xs text-slate-400">
                Select or create a challenge to attach an isolated execution terminal, inspect workspace files, and review evidence.
              </p>
            </div>
          ) : (
            <>
              {/* Terminal Tab (kept mounted so the live WebSocket session stays connected) */}
              <div
                role="tabpanel"
                aria-label="Terminal"
                className={rightTab === 'terminal' ? 'flex h-full min-h-0 flex-col' : 'hidden'}
              >
                <WorkspaceTerminalPanel
                  key={activeChallenge.id}
                  challengeId={activeChallenge.id}
                  embedded
                  visible={rightTab === 'terminal'}
                />
              </div>

              {/* Files Tab (real active challenge workspace files) */}
              {rightTab === 'files' ? (
                <div
                  role="tabpanel"
                  aria-label="Files"
                  className="flex h-full min-h-0 flex-col md:flex-row"
                >
                  <div className="flex max-h-60 w-full shrink-0 flex-col border-b border-white/[0.08] bg-[#070c16] md:max-h-none md:w-72 md:border-r md:border-b-0">
                    <div className="flex items-center gap-1.5 border-b border-white/[0.07] p-2.5">
                      <div className="relative min-w-0 flex-1">
                        <Search className="pointer-events-none absolute top-2 left-2.5 h-3 w-3 text-slate-500" />
                        <input
                          type="search"
                          value={fileFilter}
                          onChange={(e) => setFileFilter(e.target.value)}
                          placeholder="Filter files..."
                          aria-label="Filter challenge files"
                          className="w-full rounded border border-white/10 bg-[#050912] py-1.5 pr-2 pl-7 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSyncFiles()}
                        disabled={syncing}
                        title="Refresh workspace files"
                        aria-label="Refresh workspace files"
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-white/10 bg-white/[0.03] text-slate-300 hover:border-blue-400/40 hover:text-white disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                      </button>
                    </div>

                    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                      {filteredEntries.length === 0 ? (
                        <div className="px-3 py-6 text-center font-mono text-[11px] text-slate-500">
                          {fileFilter.trim()
                            ? 'No files match that filter.'
                            : 'No files in this challenge workspace yet.'}
                        </div>
                      ) : (
                        <ul className="space-y-0.5 font-mono text-[11px]">
                          {filteredEntries.map((entry) => {
                            const isFolder = entry.kind === 'folder';
                            const isSelected = selectedFilePath === entry.path;
                            const parts = entry.path.split('/');
                            const depth = Math.max(0, parts.length - 1);
                            const name = parts[parts.length - 1] ?? entry.path;
                            const downloadFileId = !isFolder ? downloadIdByName.get(name) : undefined;
                            return (
                              <li key={entry.path} className="group flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isFolder}
                                  onClick={() => void handleOpenWorkspaceFile(entry)}
                                  style={{ paddingLeft: `${depth * 12 + 8}px` }}
                                  className={`flex min-w-0 flex-1 items-center gap-1.5 rounded py-1.5 pr-2 text-left transition-colors ${
                                    isFolder
                                      ? 'cursor-default text-slate-400'
                                      : isSelected
                                        ? 'bg-blue-500/20 text-white'
                                        : 'text-slate-300 hover:bg-white/[0.05] hover:text-white'
                                  }`}
                                >
                                  {isFolder ? (
                                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-blue-400/80" />
                                  ) : (
                                    <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                                  )}
                                  <span className="min-w-0 flex-1 truncate">{name}</span>
                                  {!isFolder ? (
                                    <span className="shrink-0 tabular-nums text-[10px] text-slate-500">
                                      {formatBytes(entry.sizeBytes)}
                                    </span>
                                  ) : null}
                                </button>
                                {downloadFileId ? (
                                  <a
                                    href={getChallengeFileDownloadUrl(
                                      activeChallenge.id,
                                      downloadFileId
                                    )}
                                    title={`Download ${name}`}
                                    aria-label={`Download ${name}`}
                                    className="rounded p-1 text-slate-500 opacity-0 transition-opacity hover:text-blue-300 group-hover:opacity-100"
                                  >
                                    <Download className="h-3 w-3" />
                                  </a>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </div>

                  {/* Read-only file content viewer */}
                  <div className="flex min-h-0 flex-1 flex-col bg-[#050912]">
                    {selectedFilePath ? (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#080e1a] px-4 py-2 font-mono text-[11px]">
                          <div className="flex min-w-0 items-center gap-2 text-slate-200">
                            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                            <span className="truncate">{selectedFilePath}</span>
                            {selectedFileData ? (
                              <>
                                <span aria-hidden="true" className="text-slate-600">
                                  ·
                                </span>
                                <span className="shrink-0 tabular-nums text-slate-400">
                                  {formatBytes(selectedFileData.sizeBytes)}
                                </span>
                                {selectedFileData.truncated ? (
                                  <span className="shrink-0 text-amber-300">truncated</span>
                                ) : null}
                              </>
                            ) : null}
                          </div>
                          {selectedFileData ? (
                            <button
                              type="button"
                              onClick={() => void handleCopyFileContent()}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-white/12 bg-white/[0.03] px-2 py-1 text-[10px] text-slate-200 hover:border-blue-400/40 hover:text-white"
                            >
                              {copiedFile ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-400" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          ) : null}
                        </div>

                        <div className="min-h-0 flex-1 overflow-auto p-4">
                          {loadingFile ? (
                            <div className="flex items-center gap-2 font-mono text-xs text-slate-400">
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
                              <span>Reading file...</span>
                            </div>
                          ) : fileError ? (
                            <div className="rounded border border-rose-500/30 bg-rose-950/30 px-3.5 py-2.5 font-mono text-xs text-rose-200">
                              {fileError}
                            </div>
                          ) : (
                            <pre className="whitespace-pre font-mono text-xs leading-relaxed text-slate-200">
                              <code>{selectedFileData?.content ?? ''}</code>
                            </pre>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                        <FileSearch className="mb-2.5 h-6 w-6 text-slate-600" />
                        <p className="font-mono text-xs text-slate-400">
                          Select a file from the active challenge workspace to inspect its contents.
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Evidence Tab (reuses EvidenceWorkspacePanel + VerificationReportPanel) */}
              {rightTab === 'evidence' ? (
                <div
                  role="tabpanel"
                  aria-label="Evidence"
                  className="h-full space-y-5 overflow-y-auto bg-[#050912] p-4"
                >
                  <EvidenceWorkspacePanel
                    key={`evidence-${activeChallenge.id}`}
                    challenge={activeChallenge}
                  />
                  <ChallengeIntelligencePanel
                    key={`intel-${activeChallenge.id}`}
                    challenge={activeChallenge}
                  />
                  <VerificationReportPanel
                    key={`verification-${activeChallenge.id}`}
                    challenge={activeChallenge}
                  />
                </div>
              ) : null}
            </>
          )}
        </div>
      </section>

      {/* Ctrl+P Command Palette */}
      {paletteOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="CTF Agent Commands"
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/75 px-4 pt-[12vh]"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-lg border border-blue-900/50 bg-[#0a1120] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-white/[0.08] px-3.5 py-2.5">
              <Command className="h-4 w-4 text-blue-400" />
              <input
                ref={paletteInputRef}
                type="text"
                value={paletteQuery}
                onChange={(e) => {
                  setPaletteQuery(e.target.value);
                  setPaletteIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setPaletteIndex((i) => Math.min(filteredPalette.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setPaletteIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter' && filteredPalette[paletteIndex]) {
                    e.preventDefault();
                    const action = filteredPalette[paletteIndex];
                    setPaletteOpen(false);
                    if (action.id === 'upload-file') {
                      fileInputRef.current?.click();
                    } else {
                      runPaletteAction(action.id);
                    }
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setPaletteOpen(false);
                  }
                }}
                placeholder="Type a CTF Agent, session, or panel command..."
                className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setPaletteOpen(false)}
                aria-label="Close commands"
                className="text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="max-h-80 overflow-y-auto py-1.5">
              {filteredPalette.length === 0 ? (
                <p className="px-4 py-6 text-center font-mono text-xs text-slate-500">
                  No matching commands.
                </p>
              ) : (
                filteredPalette.map((action, idx) => (
                  <button
                    key={action.id}
                    type="button"
                    data-action-id={action.id}
                    onClick={(e) => {
                      const actionId = e.currentTarget.dataset.actionId;
                      setPaletteOpen(false);
                      if (!actionId) return;
                      if (actionId === 'upload-file') {
                        fileInputRef.current?.click();
                      } else {
                        runPaletteAction(actionId);
                      }
                    }}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs ${
                      idx === paletteIndex
                        ? 'bg-blue-500/20 text-white'
                        : 'text-slate-300 hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium">{action.label}</div>
                      <div className="truncate text-[11px] text-slate-500">{action.detail}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-slate-500">
                      {action.group}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
