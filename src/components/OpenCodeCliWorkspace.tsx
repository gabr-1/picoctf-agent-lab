import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronRight,
  Command,
  Copy,
  FileCode2,
  Loader2,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Square,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AssistantConversation,
  AssistantMessage,
  AssistantStatusSummary,
  Challenge,
  CtfWorkspaceFileEntry,
  OpenCodeHealthStatus,
  OpenCodeProposal,
  OpenCodeSession,
} from '@shared/types';
import {
  approveOpenCodeProposal,
  createAssistantConversation,
  createOpenCodeSession,
  deleteOpenCodeSession,
  fetchAssistantStatus,
  fetchCtfWorkspaceTree,
  fetchOpenCodeWorkspace,
  rejectOpenCodeProposal,
  streamAssistantMessage,
  streamOpenCodeMessage,
  triggerCtfResourceAcquisition,
} from '@/api/client';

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

interface PaletteAction {
  id: string;
  label: string;
  detail: string;
  group: 'picoCTF' | 'Session' | 'Workspace';
}

const PICO_QUICK_ACTIONS = [
  {
    label: 'Inspect challenge files',
    prompt:
      'List and inspect all files in this picoCTF challenge workspace using your native read/glob/grep/list tools. Report file types, notable strings, encodings, or metadata.',
  },
  {
    label: 'Classify & plan solve',
    prompt:
      'Analyze this picoCTF challenge description and workspace artifacts. Identify the category, likely technique, and give a concise step-by-step solve plan.',
  },
  {
    label: 'Check encodings & hints',
    prompt:
      'Search workspace text files for base64, hex, binary, rot13, URL encoding, comments, or picoCTF flag-format clues. Verify anything you decode.',
  },
  {
    label: 'Draft solver script',
    prompt:
      'Propose a clean, self-contained Python solver script (scripts/solve.py) inside the workspace using a FILE: block for my review.',
  },
];

const CHAT_QUICK_PROMPTS = [
  'Explain this challenge category & key techniques',
  'What tools or checks should I try first?',
  'Summarize the best plan to pass to OpenCode',
  'Help me reason about this encoding or hint',
];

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
          className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[12px] text-cyan-200"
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

function SafeMarkdown({ content, mono = false }: { content: string; mono?: boolean }) {
  const segments = content.split(/```/);
  return (
    <div
      className={`space-y-2 leading-relaxed ${
        mono ? 'font-mono text-[13px] text-slate-200' : 'text-sm text-slate-200'
      }`}
    >
      {segments.map((segment, segIdx) => {
        if (segIdx % 2 === 1) {
          const firstNewline = segment.indexOf('\n');
          const code = firstNewline >= 0 ? segment.slice(firstNewline + 1) : segment;
          return (
            <pre
              key={`code-${segIdx}`}
              className="overflow-x-auto rounded border border-white/10 bg-[#0b0d12] p-3 font-mono text-xs leading-relaxed text-slate-100"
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
            <ul key={`${keyBase}-ul`} className="list-disc space-y-1 pl-5 text-slate-200">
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
            <p key={keyBase} className="whitespace-pre-wrap">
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

function shortModelName(rawModel: string | undefined): string {
  if (!rawModel) return 'OpenCode';
  const cleaned = rawModel.replace(/^openrouter\//, '');
  if (cleaned.length <= 36) return cleaned;
  return cleaned.split('/').pop() ?? cleaned.slice(0, 36);
}

export function OpenCodeCliWorkspace({
  challenges,
  selectedChallengeId,
  onSelectChallenge,
  onCreateNewChallenge,
  onUploadChallengeFile,
  onOpenFullLab,
  onOpenSettings,
  onChallengesChanged,
}: OpenCodeCliWorkspaceProps) {
  const activeChallenge = useMemo(
    () =>
      selectedChallengeId
        ? challenges.find((c) => c.id === selectedChallengeId) ?? challenges[0] ?? null
        : challenges[0] ?? null,
    [challenges, selectedChallengeId]
  );

  // OpenCode CLI Workspace state
  const [ocStatus, setOcStatus] = useState<OpenCodeHealthStatus | null>(null);
  const [sessions, setSessions] = useState<OpenCodeSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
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

  // Companion OpenRouter Chat state
  const [chatOpen, setChatOpen] = useState(true);
  const [chatStatus, setChatStatus] = useState<AssistantStatusSummary | null>(null);
  const [chatStatusLoading, setChatStatusLoading] = useState(true);
  const [conversation, setConversation] = useState<AssistantConversation | null>(null);
  const [chatDraft, setChatDraft] = useState('');
  const [sendingChat, setSendingChat] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [includeContext, setIncludeContext] = useState(true);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [sentToCliMsgId, setSentToCliMsgId] = useState<string | null>(null);

  const cliInputRef = useRef<HTMLTextAreaElement | null>(null);
  const cliBottomRef = useRef<HTMLDivElement | null>(null);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const paletteInputRef = useRef<HTMLInputElement | null>(null);
  const tempSeqRef = useRef(0);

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

  const loadWorkspace = useCallback(async (challengeId: string, refresh = false) => {
    setLoadingWorkspace(true);
    setCliError(null);
    try {
      const [ws, tree] = await Promise.all([
        fetchOpenCodeWorkspace(challengeId, refresh),
        fetchCtfWorkspaceTree(challengeId).catch(() => [] as CtfWorkspaceFileEntry[]),
      ]);
      setOcStatus(ws.status);
      setSessions(ws.sessions);
      setActiveSessionId(ws.activeSessionId ?? ws.sessions[ws.sessions.length - 1]?.sessionId ?? null);
      setWorkspaceFiles(tree);
    } catch (err) {
      setCliError(err instanceof Error ? err.message : 'Unable to connect to OpenCode CLI.');
    } finally {
      setLoadingWorkspace(false);
    }
  }, []);

  const refreshChatStatus = useCallback(async (force = false) => {
    setChatStatusLoading(true);
    try {
      const status = await fetchAssistantStatus(force);
      setChatStatus(status);
    } catch {
      // Keep previous status visible
    } finally {
      setChatStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAssistantStatus(false)
      .then((status) => {
        if (!cancelled) setChatStatus(status);
      })
      .catch(() => {
        // Keep previous status visible
      })
      .finally(() => {
        if (!cancelled) setChatStatusLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const challengeId = activeChallenge?.id;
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
        setActiveSessionId(
          ws.activeSessionId ?? ws.sessions[ws.sessions.length - 1]?.sessionId ?? null
        );
        setWorkspaceFiles(tree);
        setCliError(null);
        setSyncNote(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setCliError(err instanceof Error ? err.message : 'Unable to connect to OpenCode CLI.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingWorkspace(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChallenge?.id]);

  useEffect(() => {
    cliBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeSession?.messages.length, streamingText, sendingCli]);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [conversation?.messages.length, sendingChat]);

  const openPalette = useCallback(() => {
    setPaletteQuery('');
    setPaletteIndex(0);
    setPaletteOpen(true);
    window.setTimeout(() => paletteInputRef.current?.focus(), 0);
  }, []);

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
        title: `CLI · ${activeChallenge.title.slice(0, 48)}`,
        agent: agentMode,
      });
      setSessions((prev) => [...prev, created]);
      setActiveSessionId(created.sessionId);
      setSyncNote('Started a new OpenCode session.');
      window.setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>('textarea[aria-label="OpenCode CLI prompt"]')?.focus();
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
            title: `CLI · ${activeChallenge.title.slice(0, 48)}`,
            agent: agentMode,
          });
          setSessions((prev) => [...prev, session!]);
          setActiveSessionId(session.sessionId);
        }

        const outcome = await streamOpenCodeMessage(
          activeChallenge.id,
          session.sessionId,
          { prompt, agent: agentMode },
          (chunk) => {
            setStreamingText((prev) => `${prev}${chunk}`);
          }
        );

        setSessions((prev) =>
          prev.map((s) => (s.sessionId === outcome.session.sessionId ? outcome.session : s))
        );
        setActiveSessionId(outcome.session.sessionId);
        setStreamingText('');
        const tree = await fetchCtfWorkspaceTree(activeChallenge.id).catch(() => null);
        if (tree) setWorkspaceFiles(tree);
      } catch (err) {
        setCliError(err instanceof Error ? err.message : 'OpenCode execution failed.');
        if (!overridePrompt) setCliDraft(prompt);
      } finally {
        setSendingCli(false);
        cliInputRef.current?.focus();
      }
    },
    [activeChallenge, activeSession, agentMode, cliDraft, sendingCli]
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
    ...PICO_QUICK_ACTIONS.map((item, idx) => ({
      id: `pico-${idx}`,
      label: item.label,
      detail: 'Send directly to OpenCode CLI',
      group: 'picoCTF' as const,
    })),
    {
      id: 'toggle-agent',
      label: `Switch agent to ${agentMode === 'plan' ? 'Build' : 'Plan'}`,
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
      id: 'toggle-chat',
      label: chatOpen ? 'Hide OpenRouter Chat' : 'Show OpenRouter Chat',
      detail: 'Companion chat panel',
      group: 'Workspace',
    },
  ];

  const runPaletteAction = useCallback(
    (actionId: string) => {
      if (actionId.startsWith('pico-')) {
        const idx = Number(actionId.slice(5));
        const item = PICO_QUICK_ACTIONS[idx];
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
        case 'toggle-chat':
          setChatOpen((v) => !v);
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

  // Global keyboard shortcuts for Shift+Tab (agents) and Ctrl+P (commands) while inside CLI workspace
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

  // OpenRouter companion chat submit
  const handleSendChat = async (overridePrompt?: string) => {
    const raw = (overridePrompt ?? chatDraft).trim();
    if (!raw || sendingChat) return;

    setChatError(null);
    if (!overridePrompt) setChatDraft('');
    setSendingChat(true);

    const controller = new AbortController();
    chatAbortRef.current = controller;

    const contextBlock =
      includeContext && activeChallenge
        ? `[Active picoCTF Challenge Context]\nTitle: ${activeChallenge.title}\nCategory: ${activeChallenge.category} | Difficulty: ${activeChallenge.difficulty}\nDescription: ${activeChallenge.description.slice(0, 800)}\nFiles: ${workspaceFiles.filter((f) => f.kind === 'file').map((f) => f.path).join(', ') || 'none'}\nFlag Format: ${activeChallenge.flagFormat || 'picoCTF{...}'}\n\n[User Question]\n${raw}`
        : raw;

    try {
      let conv = conversation;
      if (!conv) {
        conv = await createAssistantConversation(
          activeChallenge ? `picoCTF · ${activeChallenge.title}` : raw
        );
        setConversation(conv);
      }

      tempSeqRef.current += 1;
      const seq = tempSeqRef.current;
      const tempUserId = `cli_u_${seq}`;
      const tempAssistantId = `cli_a_${seq}`;
      const nowIso = new Date().toISOString();

      setConversation((prev) =>
        prev
          ? {
              ...prev,
              messages: [
                ...prev.messages,
                { id: tempUserId, role: 'user', content: raw, createdAt: nowIso, status: 'completed' },
                { id: tempAssistantId, role: 'assistant', content: '', createdAt: nowIso, status: 'streaming' },
              ],
            }
          : prev
      );

      let resolvedAssistantId = tempAssistantId;

      await streamAssistantMessage({
        conversationId: conv.id,
        content: contextBlock,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === 'meta') {
            resolvedAssistantId = event.assistantMessageId;
            setConversation((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                messages: prev.messages.map((m) => {
                  if (m.id === tempUserId) {
                    return { ...event.userMessage, content: raw };
                  }
                  if (m.id === tempAssistantId || m.id === resolvedAssistantId) {
                    return {
                      ...m,
                      id: event.assistantMessageId,
                      modelLabel: event.modelLabel,
                      status: 'streaming' as const,
                    };
                  }
                  return m;
                }),
              };
            });
          } else if (event.type === 'delta') {
            setConversation((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                messages: prev.messages.map((m) =>
                  m.id === resolvedAssistantId
                    ? { ...m, content: `${m.content}${event.text}` }
                    : m
                ),
              };
            });
          } else if (event.type === 'done') {
            setConversation((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                title: event.conversation.title,
                updatedAt: event.conversation.updatedAt,
                messages: prev.messages.map((m) =>
                  m.id === resolvedAssistantId || m.id === event.message.id ? event.message : m
                ),
              };
            });
          } else if (event.type === 'error') {
            setChatError(event.error);
            setConversation((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                messages: prev.messages.map((m) =>
                  m.id === resolvedAssistantId || m.id === tempAssistantId
                    ? event.message ?? { ...m, status: 'error', error: event.error }
                    : m
                ),
              };
            });
          }
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        setChatError(err instanceof Error ? err.message : 'Unable to reach OpenRouter Chat.');
      }
    } finally {
      chatAbortRef.current = null;
      setSendingChat(false);
    }
  };

  const handleCopyChat = async (msg: AssistantMessage) => {
    try {
      await navigator.clipboard?.writeText(msg.content);
      setCopiedMsgId(msg.id);
      window.setTimeout(() => setCopiedMsgId((cur) => (cur === msg.id ? null : cur)), 1500);
    } catch {
      setCopiedMsgId(null);
    }
  };

  const handleHandoffToCli = (msg: AssistantMessage) => {
    setCliDraft(msg.content);
    setSentToCliMsgId(msg.id);
    window.setTimeout(() => setSentToCliMsgId((cur) => (cur === msg.id ? null : cur)), 1500);
    cliInputRef.current?.focus();
  };

  const fileCount = workspaceFiles.filter((f) => f.kind === 'file').length;
  const isConnected = Boolean(ocStatus?.available);
  const displayModel = shortModelName(
    activeSession?.model || ocStatus?.openRouterModel || undefined
  );
  const messages = activeSession?.messages ?? [];

  return (
    <div className="flex h-[calc(100vh-104px)] min-h-[620px] flex-col gap-3 lg:flex-row">
      {/* PRIMARY PANE: Interactive OpenCode CLI Workspace (inspired by attached screenshot) */}
      <section
        aria-label="OpenCode CLI Workspace"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-white/10 bg-[#080a0f]"
      >
        {/* Top Bar: Terminal Icon + CLI Workspace | Disconnect & delete | Connected */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] bg-[#0d1016] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-white/15 bg-white/[0.04] text-slate-200">
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <h1 className="whitespace-nowrap font-display text-sm font-semibold text-white">
              CLI Workspace
            </h1>
            {challenges.length > 0 ? (
              <select
                value={activeChallenge?.id ?? ''}
                onChange={(e) => onSelectChallenge(e.target.value)}
                aria-label="Select picoCTF challenge"
                className="max-w-[210px] truncate rounded-md border border-white/12 bg-[#07090d] px-2 py-1 text-xs text-slate-200 focus:border-cyan-400/60 focus:outline-none"
              >
                {challenges.map((c) => (
                  <option key={c.id} value={c.id} className="bg-[#0b0e14]">
                    {c.title}
                  </option>
                ))}
              </select>
            ) : null}
            <button
              type="button"
              onClick={onCreateNewChallenge}
              title="New picoCTF challenge"
              aria-label="New picoCTF challenge"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/12 bg-white/[0.03] text-slate-300 hover:bg-white/[0.08] hover:text-white"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleDisconnectAndDelete()}
              disabled={resettingSession || !activeChallenge}
              className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border border-rose-500/45 bg-rose-950/25 px-3.5 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-950/50 disabled:opacity-45"
            >
              {resettingSession ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              <span>Disconnect &amp; delete</span>
            </button>

            <span
              className={`inline-flex h-8 items-center whitespace-nowrap rounded-full border px-3.5 text-xs font-medium ${
                loadingWorkspace
                  ? 'border-white/15 bg-white/[0.04] text-slate-300'
                  : isConnected
                    ? 'border-emerald-500/50 bg-emerald-950/35 text-emerald-300'
                    : 'border-amber-500/45 bg-amber-950/30 text-amber-200'
              }`}
            >
              {loadingWorkspace ? 'Checking' : isConnected ? 'Connected' : 'Offline'}
            </span>

            <button
              type="button"
              onClick={() => setChatOpen((v) => !v)}
              title={chatOpen ? 'Hide OpenRouter Chat' : 'Show OpenRouter Chat'}
              aria-label={chatOpen ? 'Hide OpenRouter Chat' : 'Show OpenRouter Chat'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-white/12 bg-white/[0.03] text-slate-300 hover:bg-white/[0.08] hover:text-white"
            >
              {chatOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </button>
          </div>
        </header>

        {/* Sub-bar: Workspace summary | Sync files */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#0a0c12] px-4 py-2 text-xs text-slate-400">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {activeChallenge ? (
              <>
                <span className="truncate text-slate-300">
                  Isolated picoCTF workspace
                </span>
                <span aria-hidden="true">·</span>
                <span className="truncate">{activeChallenge.category}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums text-slate-300">
                  {fileCount} {fileCount === 1 ? 'file' : 'files'}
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
              <span>No picoCTF challenge selected yet</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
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
                  className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/12 bg-white/[0.03] px-2.5 text-xs font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
                >
                  {uploadingFile ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Upload className="h-3 w-3" />
                  )}
                  <span>Upload</span>
                </button>
                {onOpenFullLab ? (
                  <button
                    type="button"
                    onClick={() => onOpenFullLab(activeChallenge.id)}
                    className="hidden h-7 items-center gap-1 whitespace-nowrap rounded-md border border-white/12 bg-white/[0.03] px-2.5 text-xs font-medium text-slate-300 hover:bg-white/[0.08] hover:text-white sm:inline-flex"
                  >
                    <span>Files &amp; Lab</span>
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                ) : null}
              </>
            ) : null}
            <button
              type="button"
              onClick={() => void handleSyncFiles()}
              disabled={syncing || !activeChallenge}
              className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/15 bg-white/[0.05] px-3 text-xs font-medium text-slate-100 transition-colors hover:bg-white/[0.1] disabled:opacity-45"
            >
              <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
              <span>Sync files</span>
            </button>
          </div>
        </div>

        {/* Inline feedback notices */}
        {cliError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-b border-rose-500/30 bg-rose-950/35 px-4 py-2 text-xs text-rose-100"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-300" />
              <span className="truncate">{cliError}</span>
            </div>
            <button
              type="button"
              onClick={() => setCliError(null)}
              aria-label="Dismiss error"
              className="text-rose-200 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : syncNote ? (
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] bg-white/[0.02] px-4 py-1.5 text-xs text-slate-300">
            <span>{syncNote}</span>
            <button
              type="button"
              onClick={() => setSyncNote(null)}
              aria-label="Dismiss notice"
              className="text-slate-400 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}

        {/* Main Terminal Canvas */}
        <div className="flex min-h-0 flex-1 flex-col bg-[#050608]">
          {!activeChallenge ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <h2 className="font-mono text-2xl font-bold tracking-[0.14em] text-white">
                EXPERT AGENT
              </h2>
              <p className="mt-2 max-w-md font-mono text-xs text-slate-400">
                Create or select a picoCTF challenge to launch an isolated OpenCode CLI session.
              </p>
              <button
                type="button"
                onClick={onCreateNewChallenge}
                className="mt-6 inline-flex items-center gap-2 rounded-md bg-cyan-400 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-300"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>New picoCTF Challenge</span>
              </button>
            </div>
          ) : messages.length === 0 && !sendingCli ? (
            /* Screenshot-faithful centered EXPERT AGENT welcome */
            <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center">
              <h2 className="font-mono text-2xl font-bold tracking-[0.16em] text-white sm:text-3xl">
                EXPERT AGENT
              </h2>
              <p className="mt-2.5 max-w-lg font-mono text-xs text-slate-400">
                picoCTF Challenge Solver · {activeChallenge.title}
              </p>

              <div className="mt-8 grid w-full max-w-xl grid-cols-1 gap-2 text-left sm:grid-cols-2">
                {PICO_QUICK_ACTIONS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => void handleSendCli(item.prompt)}
                    className="group flex items-center justify-between gap-2 rounded-md border border-white/[0.08] bg-[#101218] px-3.5 py-2.5 font-mono text-xs text-slate-300 transition-colors hover:border-indigo-400/50 hover:bg-[#151821] hover:text-white"
                  >
                    <span className="truncate">{item.label}</span>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 group-hover:text-indigo-300" />
                  </button>
                ))}
              </div>

              {!isConnected && !loadingWorkspace ? (
                <p className="mt-5 max-w-lg font-mono text-[11px] text-amber-300/90">
                  {ocStatus?.reason || 'OpenCode runtime is not currently available.'}
                </p>
              ) : null}
            </div>
          ) : (
            /* Active Interactive CLI Transcript */
            <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
              <div className="mx-auto max-w-3xl space-y-6">
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const proposals = pendingProposalsByMessage.get(msg.id) ?? [];

                  return (
                    <div key={msg.id} className="space-y-2.5">
                      {isUser ? (
                        <div className="flex items-start gap-2.5 rounded-md bg-[#111319] px-3.5 py-2.5 font-mono text-[13px] text-slate-100">
                          <span className="select-none text-indigo-400">&gt;</span>
                          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                            {msg.content}
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-3 pl-1">
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-500">
                            <span className="text-indigo-300">opencode</span>
                            {msg.model ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{shortModelName(msg.model)}</span>
                              </>
                            ) : null}
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">
                              {new Date(msg.createdAt).toLocaleTimeString()}
                            </span>
                          </div>

                          {/* Native OpenCode tool calls */}
                          {msg.toolCalls && msg.toolCalls.length > 0 ? (
                            <div className="space-y-1.5">
                              {msg.toolCalls.map((tc) => {
                                const tcKey = `${msg.id}:${tc.callId}`;
                                const expanded = expandedToolCallId === tcKey;
                                return (
                                  <div
                                    key={tcKey}
                                    className="rounded border border-white/[0.08] bg-[#0d1016] font-mono text-xs"
                                  >
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedToolCallId(expanded ? null : tcKey)
                                      }
                                      className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-white/[0.03]"
                                    >
                                      <span className="flex min-w-0 items-center gap-2 text-slate-300">
                                        <Wrench className="h-3 w-3 shrink-0 text-cyan-400" />
                                        <span className="text-cyan-200">{tc.tool}</span>
                                        {tc.title ? (
                                          <span className="truncate text-slate-400">
                                            {tc.title}
                                          </span>
                                        ) : null}
                                      </span>
                                      <span
                                        className={`shrink-0 text-[11px] ${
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
                                      <div className="space-y-1 border-t border-white/[0.06] px-3 py-2 text-[11px] text-slate-400">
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

                          <SafeMarkdown content={msg.content} mono />

                          {msg.modifiedFiles && msg.modifiedFiles.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-emerald-300">
                              <FileCode2 className="h-3.5 w-3.5" />
                              <span>Updated: {msg.modifiedFiles.join(', ')}</span>
                            </div>
                          ) : null}

                          {msg.warnings.length > 0 ? (
                            <div className="space-y-1 rounded border border-amber-500/30 bg-amber-950/25 px-3 py-2 font-mono text-[11px] text-amber-200">
                              {msg.warnings.map((w, idx) => (
                                <div key={idx}>{w}</div>
                              ))}
                            </div>
                          ) : null}

                          {/* Human-approved workspace file proposals */}
                          {proposals.map((prop) => (
                            <div
                              key={prop.proposalId}
                              className="rounded-md border border-cyan-500/30 bg-[#0b1019] p-3 font-mono text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium text-cyan-200">{prop.title}</span>
                                <span className="text-[11px] text-slate-400">{prop.status}</span>
                              </div>
                              <div className="mt-2 space-y-2">
                                {prop.changes.map((chg) => (
                                  <div key={chg.changeId} className="space-y-1">
                                    <div className="text-[11px] text-slate-300">
                                      {chg.action}: {chg.filePath}
                                    </div>
                                    <pre className="max-h-40 overflow-auto rounded bg-[#050608] p-2 text-[11px] text-slate-300">
                                      {chg.diffPreview}
                                    </pre>
                                  </div>
                                ))}
                              </div>
                              {prop.status === 'pending' ? (
                                <div className="mt-3 flex items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={busyProposalId === prop.proposalId}
                                    onClick={() => void handleProposalAction(prop, 'approve')}
                                    className="rounded bg-cyan-400 px-3 py-1 text-[11px] font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
                                  >
                                    Approve &amp; apply
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyProposalId === prop.proposalId}
                                    onClick={() => void handleProposalAction(prop, 'reject')}
                                    className="rounded border border-white/15 px-3 py-1 text-[11px] text-slate-200 hover:bg-white/[0.06] disabled:opacity-50"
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
                  <div className="space-y-2 pl-1 font-mono text-xs text-slate-300">
                    <div className="flex items-center gap-2 text-indigo-300">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>opencode running ({agentMode})...</span>
                    </div>
                    {streamingText ? (
                      <div className="whitespace-pre-wrap text-[13px] text-slate-200">
                        {streamingText}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div ref={cliBottomRef} />
              </div>
            </div>
          )}

          {/* Bottom Dock: Screenshot-faithful OpenCode CLI Prompt Box */}
          <div className="border-t border-white/[0.06] bg-[#050608] px-4 pt-3 pb-3 sm:px-6">
            <div className="mx-auto w-full max-w-3xl">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSendCli();
                }}
                className="flex overflow-hidden rounded-sm border border-white/[0.08] bg-[#16181e]"
              >
                {/* Thin vertical accent bar mimicking the screenshot prompt gutter */}
                <span
                  aria-hidden="true"
                  className={`w-[3px] shrink-0 ${
                    agentMode === 'build' ? 'bg-indigo-400' : 'bg-cyan-400'
                  }`}
                />
                <div className="flex min-w-0 flex-1 flex-col px-3.5 pt-3 pb-2.5">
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
                    aria-label="OpenCode CLI prompt"
                    placeholder='Ask anything... "Inspect cipher.txt and find the flag format"'
                    className="max-h-36 min-h-[44px] w-full resize-none bg-transparent font-mono text-[13px] leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:opacity-50"
                  />

                  <div className="mt-2 flex items-center justify-between gap-3 font-mono text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={handleToggleAgent}
                        className={`shrink-0 font-semibold transition-colors ${
                          agentMode === 'build'
                            ? 'text-indigo-400 hover:text-indigo-300'
                            : 'text-cyan-400 hover:text-cyan-300'
                        }`}
                      >
                        {agentMode === 'build' ? 'Build' : 'Plan'}
                      </button>
                      <span aria-hidden="true" className="text-slate-600">
                        ·
                      </span>
                      <span className="truncate font-semibold text-white">{displayModel}</span>
                      <span className="hidden text-slate-500 sm:inline">OpenCode</span>
                    </div>

                    <button
                      type="submit"
                      disabled={!activeChallenge || sendingCli || !cliDraft.trim()}
                      className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded bg-white/[0.08] px-2.5 text-[11px] font-medium text-slate-100 transition-colors hover:bg-indigo-500/80 hover:text-white disabled:opacity-40"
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

              {/* Subtle shortcut line matching screenshot */}
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-500">
                <span className="truncate">
                  {activeChallenge ? `~/${activeChallenge.id}` : '~'}
                </span>
                <div className="flex shrink-0 items-center gap-4">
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
          </div>
        </div>
      </section>

      {/* COMPANION PANE: OpenRouter Chat Box */}
      {chatOpen ? (
        <aside
          aria-label="OpenRouter Chat"
          className="flex h-[420px] min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-xl border border-white/10 bg-[#0b0e16] lg:h-auto lg:w-[390px] xl:w-[420px]"
        >
          <header className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <MessageSquare className="h-4 w-4 shrink-0 text-cyan-400" aria-hidden="true" />
                <h2 className="truncate font-display text-sm font-semibold text-white">
                  OpenRouter Chat
                </h2>
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">
                {chatStatusLoading
                  ? 'Checking OpenRouter...'
                  : chatStatus?.available
                    ? 'Ready · Free models'
                    : 'API key needed'}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void refreshChatStatus(true)}
                aria-label="Refresh OpenRouter status"
                className="rounded p-1.5 text-slate-400 hover:bg-white/[0.06] hover:text-white"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${chatStatusLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => {
                  chatAbortRef.current?.abort();
                  setSendingChat(false);
                  setConversation(null);
                  setChatError(null);
                }}
                aria-label="New OpenRouter chat"
                title="New chat"
                className="rounded p-1.5 text-slate-400 hover:bg-white/[0.06] hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </header>

          {/* Honest setup banner when OPENROUTER_API_KEY is missing */}
          {!chatStatusLoading && chatStatus && !chatStatus.available ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-950/25 px-3.5 py-2.5 text-[11px] text-amber-100">
              <span className="min-w-0 flex-1">{chatStatus.reason}</span>
              {onOpenSettings ? (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-400 px-2.5 py-1 font-semibold text-slate-950 hover:bg-amber-300"
                >
                  <Settings className="h-3 w-3" />
                  <span>Settings</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {/* Messages */}
          <div className="flex-1 overflow-y-auto px-3.5 py-4">
            {!conversation || conversation.messages.length === 0 ? (
              <div className="flex h-full flex-col justify-center space-y-4">
                <div className="text-center">
                  <p className="text-xs font-medium text-slate-200">
                    Brainstorm with OpenRouter
                  </p>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                    Chat about picoCTF hints, ciphers, and strategy here — then send the plan straight to OpenCode CLI.
                  </p>
                </div>
                <div className="space-y-1.5">
                  {CHAT_QUICK_PROMPTS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      disabled={sendingChat}
                      onClick={() => void handleSendChat(q)}
                      className="w-full rounded-md border border-white/[0.08] bg-white/[0.025] px-3 py-2 text-left text-xs text-slate-300 transition-colors hover:border-cyan-400/40 hover:bg-white/[0.05] hover:text-white disabled:opacity-50"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {conversation.messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const isStreaming = msg.status === 'streaming';
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                    >
                      <div
                        className={`max-w-[94%] rounded-lg px-3 py-2.5 text-xs ${
                          isUser
                            ? 'border border-cyan-400/25 bg-cyan-500/15 text-slate-50'
                            : msg.status === 'error'
                              ? 'border border-rose-500/30 bg-rose-950/30 text-rose-100'
                              : 'border border-white/[0.07] bg-white/[0.03] text-slate-200'
                        }`}
                      >
                        {isUser ? (
                          <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                        ) : msg.content ? (
                          <SafeMarkdown content={msg.content} />
                        ) : isStreaming ? (
                          <span className="inline-flex items-center gap-2 text-slate-300">
                            <Loader2 className="h-3 w-3 animate-spin text-cyan-300" />
                            Thinking...
                          </span>
                        ) : (
                          <span>{msg.error || 'No response received.'}</span>
                        )}
                      </div>

                      {!isUser && msg.content && !isStreaming ? (
                        <div className="mt-1 flex items-center gap-2 px-1 text-[11px] text-slate-500">
                          <button
                            type="button"
                            onClick={() => void handleCopyChat(msg)}
                            className="inline-flex items-center gap-1 hover:text-slate-200"
                          >
                            {copiedMsgId === msg.id ? (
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
                          <button
                            type="button"
                            onClick={() => handleHandoffToCli(msg)}
                            className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
                          >
                            {sentToCliMsgId === msg.id ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-400" />
                                <span>Loaded in CLI</span>
                              </>
                            ) : (
                              <>
                                <Terminal className="h-3 w-3" />
                                <span>Send to OpenCode</span>
                              </>
                            )}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                <div ref={chatBottomRef} />
              </div>
            )}
          </div>

          {chatError ? (
            <div className="border-t border-rose-500/25 bg-rose-950/30 px-3.5 py-2 text-[11px] text-rose-200">
              {chatError}
            </div>
          ) : null}

          {/* Chat Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendChat();
            }}
            className="border-t border-white/[0.08] bg-[#080b12] p-3"
          >
            {activeChallenge ? (
              <label className="mb-2 flex cursor-pointer items-center gap-2 text-[11px] text-slate-400">
                <input
                  type="checkbox"
                  checked={includeContext}
                  onChange={(e) => setIncludeContext(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-white/20 bg-slate-900 text-cyan-400 focus:ring-cyan-400"
                />
                <span className="truncate">Include {activeChallenge.title} context</span>
              </label>
            ) : null}
            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={chatDraft}
                onChange={(e) => setChatDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendChat();
                  }
                }}
                aria-label="Message OpenRouter Chat"
                placeholder="Ask OpenRouter about this challenge..."
                className="max-h-28 min-h-[44px] flex-1 resize-none rounded-md border border-white/12 bg-[#12151e] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/55 focus:outline-none"
              />
              {sendingChat ? (
                <button
                  type="button"
                  onClick={() => chatAbortRef.current?.abort()}
                  aria-label="Stop OpenRouter response"
                  className="inline-flex h-11 items-center justify-center rounded-md border border-white/15 bg-white/[0.06] px-3 text-xs text-slate-100 hover:bg-white/[0.1]"
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!chatDraft.trim()}
                  aria-label="Send chat message"
                  className="inline-flex h-11 items-center justify-center rounded-md bg-cyan-400 px-3 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </form>
        </aside>
      ) : null}

      {/* Ctrl+P Command Palette */}
      {paletteOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="OpenCode Commands"
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 px-4 pt-[12vh]"
          onClick={() => setPaletteOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-lg border border-white/15 bg-[#0e1118] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-white/[0.08] px-3.5 py-2.5">
              <Command className="h-4 w-4 text-slate-400" />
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
                placeholder="Type a picoCTF or session command..."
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
                      } else if (actionId.startsWith('pico-')) {
                        const item = PICO_QUICK_ACTIONS[Number(actionId.slice(5))];
                        if (item) void handleSendCli(item.prompt);
                      } else if (actionId === 'toggle-agent') {
                        handleToggleAgent();
                      } else if (actionId === 'new-session') {
                        void handleNewSession();
                      } else if (actionId === 'delete-session') {
                        void handleDisconnectAndDelete();
                      } else if (actionId === 'sync-files') {
                        void handleSyncFiles();
                      } else if (actionId === 'toggle-chat') {
                        setChatOpen((v) => !v);
                      }
                    }}
                    className={`flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs ${
                      idx === paletteIndex
                        ? 'bg-indigo-500/20 text-white'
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
