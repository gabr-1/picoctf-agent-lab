import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  MessageSquare,
  PanelLeft,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AssistantConversation,
  AssistantConversationSummary,
  AssistantMessage,
  AssistantStatusSummary,
  PublicDualTaskResult,
} from '@shared/types';
import {
  createAssistantConversation,
  deleteAssistantConversation,
  fetchAssistantConversation,
  fetchAssistantConversations,
  fetchAssistantStatus,
  fetchDualTask,
  streamAssistantMessage,
} from '@/api/client';

const SUGGESTED_QUESTIONS = [
  'Which tool should I use to build a website?',
  'Which model is currently handling my task?',
  'What is OpenCode responsible for?',
  'How do I modify my existing project?',
  'Why is my preview unavailable?',
  'Which model is suitable for conversational assistance?',
];

export interface AssistantViewProps {
  conversationId?: string | null;
  handedOffTask?: PublicDualTaskResult | null;
  onSelectConversationId?: (id: string | null) => void;
  onOpenSettings?: () => void;
  onOpenBuilder?: () => void;
  initialStatus?: AssistantStatusSummary | null;
  initialConversations?: AssistantConversationSummary[];
  initialConversation?: AssistantConversation | null;
}

function renderInlineFormatted(text: string, keyPrefix: string): React.ReactNode[] {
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
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-slate-50">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={`${keyPrefix}-c-${idx}`}
          className="rounded bg-slate-900/90 px-1.5 py-0.5 font-mono text-[12px] text-cyan-200"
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

/**
 * Pure React safe renderer for simple markdown (code fences, lists, headings, bold, inline code).
 * Never injects raw HTML.
 */
function FormattedMessageBody({ content }: { content: string }) {
  const segments = content.split(/```/);
  return (
    <div className="space-y-2.5 text-sm leading-relaxed text-slate-100">
      {segments.map((segment, segIdx) => {
        if (segIdx % 2 === 1) {
          const firstNewline = segment.indexOf('\n');
          const code = firstNewline >= 0 ? segment.slice(firstNewline + 1) : segment;
          return (
            <pre
              key={`code-${segIdx}`}
              className="overflow-x-auto rounded-lg border border-white/10 bg-[#04070f] p-3 font-mono text-xs leading-relaxed text-slate-200"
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
                  {renderInlineFormatted(item, `${keyBase}-li-${i}`)}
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
            const headingText = line.replace(/^#{1,3}\s+/, '');
            blocks.push(
              <h4 key={keyBase} className="font-display text-sm font-semibold text-slate-50">
                {renderInlineFormatted(headingText, keyBase)}
              </h4>
            );
            return;
          }
          blocks.push(<p key={keyBase}>{renderInlineFormatted(line, keyBase)}</p>);
        });
        flushList(`s${segIdx}-end`);
        return <React.Fragment key={`seg-${segIdx}`}>{blocks}</React.Fragment>;
      })}
    </div>
  );
}

export function AssistantView({
  conversationId = null,
  handedOffTask = null,
  onSelectConversationId,
  onOpenSettings,
  onOpenBuilder,
  initialStatus = null,
  initialConversations,
  initialConversation = null,
}: AssistantViewProps) {
  const [status, setStatus] = useState<AssistantStatusSummary | null>(initialStatus);
  const [statusLoading, setStatusLoading] = useState(!initialStatus);
  const [conversations, setConversations] = useState<AssistantConversationSummary[]>(
    initialConversations ?? []
  );
  const [activeConversation, setActiveConversation] = useState<AssistantConversation | null>(
    initialConversation
  );
  const [loadingConversations, setLoadingConversations] = useState(!initialConversations);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastFailedPrompt, setLastFailedPrompt] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const tempSeqRef = useRef(0);

  const refreshStatus = useCallback(async (force = false) => {
    setStatusLoading(true);
    try {
      const next = await fetchAssistantStatus(force);
      setStatus(next);
    } catch {
      // Keep prior status visible if transient refresh fails
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialStatus && initialConversations) {
      return;
    }
    let cancelled = false;
    if (!initialStatus) {
      fetchAssistantStatus(false)
        .then((s) => {
          if (!cancelled) setStatus(s);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setStatusLoading(false);
        });
    }
    if (!initialConversations) {
      fetchAssistantConversations()
        .then(async (list) => {
          if (cancelled) return;
          setConversations(list);
          const targetId = conversationId ?? list[0]?.id ?? null;
          if (targetId) {
            const loaded = await fetchAssistantConversation(targetId).catch(() => null);
            if (!cancelled && loaded) setActiveConversation(loaded);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoadingConversations(false);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [initialStatus, initialConversations, conversationId]);

  useEffect(() => {
    if (!conversationId || activeConversation?.id === conversationId) return;
    let cancelled = false;
    void fetchAssistantConversation(conversationId)
      .then((loaded) => {
        if (!cancelled && loaded) {
          setActiveConversation(loaded);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [conversationId, activeConversation?.id]);

  // Poll handed-off Assistant task while running so reply appears automatically inside Assistant
  const [polledTask, setPolledTask] = useState<PublicDualTaskResult | null>(null);
  const assistantTask = useMemo(
    () =>
      polledTask && (!handedOffTask || polledTask.taskId === handedOffTask.taskId)
        ? polledTask
        : handedOffTask,
    [polledTask, handedOffTask]
  );
  const displayChatError =
    chatError ??
    (assistantTask?.mode === 'ASSISTANT' && assistantTask.status === 'failed'
      ? assistantTask.summary || assistantTask.warnings?.[0] || 'Assistant request failed.'
      : null);

  const pollingTaskId =
    assistantTask?.mode === 'ASSISTANT' && assistantTask.status === 'running'
      ? assistantTask.taskId
      : null;

  useEffect(() => {
    if (!pollingTaskId) {
      return;
    }
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchDualTask(pollingTaskId)
        .then(async (latest) => {
          if (cancelled) return;
          setPolledTask(latest);
          if (latest.status !== 'running') {
            const convId = latest.assistantConversationId ?? conversationId;
            if (convId) {
              const loaded = await fetchAssistantConversation(convId).catch(() => null);
              if (!cancelled && loaded) setActiveConversation(loaded);
            }
            const list = await fetchAssistantConversations().catch(() => null);
            if (!cancelled && list) setConversations(list);
            if (latest.status === 'failed') {
              setChatError(latest.summary || latest.warnings?.[0] || 'Assistant model request failed.');
            }
          }
        })
        .catch(() => {});
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pollingTaskId, conversationId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeConversation?.messages.length, sending, assistantTask?.status]);

  const handleSelectConversation = async (id: string) => {
    setChatError(null);
    setSidebarOpen(false);
    try {
      const loaded = await fetchAssistantConversation(id);
      setActiveConversation(loaded);
      onSelectConversationId?.(id);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Unable to open conversation.');
    }
  };

  const handleNewConversation = () => {
    abortRef.current?.abort();
    setSending(false);
    setActiveConversation(null);
    onSelectConversationId?.(null);
    setChatError(null);
    setLastFailedPrompt(null);
    setDraft('');
    setSidebarOpen(false);
  };

  const handleDeleteConversation = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await deleteAssistantConversation(id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeConversation?.id === id) {
        setActiveConversation(null);
        onSelectConversationId?.(null);
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'Unable to delete conversation.');
    }
  };

  const handleStopStreaming = () => {
    abortRef.current?.abort();
  };

  const handleCopyMessage = async (msg: AssistantMessage) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(msg.content);
      }
      setCopiedId(msg.id);
      setTimeout(() => setCopiedId((cur) => (cur === msg.id ? null : cur)), 1800);
    } catch {
      setCopiedId(null);
    }
  };

  const submitPrompt = async (promptText: string) => {
    const clean = promptText.trim();
    if (!clean || sending) return;

    setChatError(null);
    setLastFailedPrompt(null);
    setDraft('');
    setSending(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let conv = activeConversation;
      if (!conv) {
        conv = await createAssistantConversation(clean);
        setActiveConversation(conv);
        onSelectConversationId?.(conv.id);
        setConversations((prev) => [
          {
            id: conv!.id,
            title: conv!.title,
            messageCount: 0,
            lastMessagePreview: clean.slice(0, 110),
            createdAt: conv!.createdAt,
            updatedAt: conv!.updatedAt,
          },
          ...prev.filter((item) => item.id !== conv!.id),
        ]);
      }

      tempSeqRef.current += 1;
      const seq = tempSeqRef.current;
      const tempUserId = `temp_user_${seq}`;
      const tempAssistantId = `temp_assistant_${seq}`;
      const nowIso = new Date().toISOString();

      setActiveConversation((prev) =>
        prev
          ? {
              ...prev,
              messages: [
                ...prev.messages,
                { id: tempUserId, role: 'user', content: clean, createdAt: nowIso, status: 'completed' },
                { id: tempAssistantId, role: 'assistant', content: '', createdAt: nowIso, status: 'streaming' },
              ],
            }
          : prev
      );

      let resolvedAssistantId = tempAssistantId;

      await streamAssistantMessage({
        conversationId: conv.id,
        content: clean,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === 'meta') {
            resolvedAssistantId = event.assistantMessageId;
            setActiveConversation((prev) => {
              if (!prev) return prev;
              const updated = prev.messages.map((m) => {
                if (m.id === tempUserId) return event.userMessage;
                if (m.id === tempAssistantId || m.id === resolvedAssistantId) {
                  return {
                    ...m,
                    id: event.assistantMessageId,
                    modelLabel: event.modelLabel,
                    fallbackUsed: event.fallbackUsed,
                    status: 'streaming' as const,
                  };
                }
                return m;
              });
              return { ...prev, messages: updated };
            });
          } else if (event.type === 'delta') {
            setActiveConversation((prev) => {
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
            setActiveConversation((prev) => {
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
            setConversations((prev) => [
              event.conversation,
              ...prev.filter((c) => c.id !== event.conversation.id),
            ]);
          } else if (event.type === 'error') {
            setChatError(event.error);
            setLastFailedPrompt(clean);
            setActiveConversation((prev) => {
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
        const msg = err instanceof Error ? err.message : 'Unable to reach B345T 44 Assistant.';
        setChatError(msg);
        setLastFailedPrompt(clean);
        setActiveConversation((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            messages: prev.messages.filter((m) => !(m.status === 'streaming' && m.content === '')),
          };
        });
      }
    } finally {
      abortRef.current = null;
      setSending(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitPrompt(draft);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitPrompt(draft);
    }
  };

  const messages = activeConversation?.messages ?? [];

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] px-3.5 py-3">
        <span className="text-xs font-semibold text-slate-200">Conversations</span>
        <button
          type="button"
          onClick={() => setSidebarOpen(false)}
          aria-label="Close conversation list"
          className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-white lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={handleNewConversation}
          className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-3 text-xs font-medium text-slate-100 transition-colors hover:bg-white/[0.08]"
        >
          <Plus className="h-3.5 w-3.5 text-cyan-300" />
          <span>New Conversation</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {loadingConversations ? (
          <div className="space-y-2 px-2 py-2">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="h-11 animate-pulse rounded-lg bg-white/[0.03]" />
            ))}
          </div>
        ) : conversations.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-slate-500">
            Your assistant chats will be saved here separately from project builds.
          </p>
        ) : (
          <ul className="space-y-1">
            {conversations.map((conv) => {
              const active = activeConversation?.id === conv.id;
              return (
                <li key={conv.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => void handleSelectConversation(conv.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleSelectConversation(conv.id);
                      }
                    }}
                    className={`group flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      active
                        ? 'bg-cyan-500/12 text-slate-50'
                        : 'text-slate-300 hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium">{conv.title}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 tabular-nums">
                        <span>{conv.messageCount} msgs</span>
                        <span aria-hidden="true">·</span>
                        <span>{new Date(conv.updatedAt).toLocaleDateString()}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => void handleDeleteConversation(conv.id, e)}
                      aria-label={`Delete conversation ${conv.title}`}
                      className="rounded p-1 text-slate-500 opacity-70 transition-colors hover:bg-red-950/50 hover:text-red-300 hover:opacity-100"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );

  return (
    <section
      aria-label="B345T 44 Assistant"
      className="mx-auto flex h-[calc(100vh-11rem)] min-h-[540px] max-w-6xl overflow-hidden rounded-2xl border border-white/10 bg-[#080e1c]/95"
    >
      {/* Desktop Conversation Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-white/[0.07] bg-[#060b16]/80 lg:block">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Drawer Overlay */}
      {sidebarOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="w-72 border-r border-white/10 bg-[#060b16] shadow-2xl">
            {renderSidebarContent()}
          </div>
          <button
            type="button"
            aria-label="Dismiss conversations drawer"
            onClick={() => setSidebarOpen(false)}
            className="flex-1 bg-black/55"
          />
        </div>
      ) : null}

      {/* Main Chat Pane */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open conversations list"
              className="rounded-lg border border-white/10 bg-white/[0.03] p-1.5 text-slate-300 hover:bg-white/[0.08] lg:hidden"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate font-display text-sm font-semibold text-slate-50 sm:text-base">
                B345T 44 Assistant
              </h1>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                {statusLoading ? (
                  <span>Checking assistant availability...</span>
                ) : status?.available ? (
                  <span className="text-emerald-300">Ready</span>
                ) : (
                  <span className="text-amber-300">
                    {status?.openRouterConfigured
                      ? 'Assistant model temporarily unavailable'
                      : 'OpenRouter API key needed'}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void refreshStatus(true)}
              disabled={statusLoading}
              aria-label="Refresh assistant status"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-2.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.08] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${statusLoading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={handleNewConversation}
              aria-label="Start new conversation"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 text-xs font-medium text-slate-100 transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5 text-cyan-300" />
              <span>New Chat</span>
            </button>
          </div>
        </header>

        {/* Honest Setup Banner when OpenRouter is not configured */}
        {!statusLoading && status && !status.available ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/25 bg-amber-950/25 px-4 py-3 text-xs text-amber-100 sm:px-5">
            <div className="flex min-w-0 items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <span className="leading-relaxed">{status.reason}</span>
            </div>
            {onOpenSettings ? (
              <button
                type="button"
                onClick={onOpenSettings}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-amber-400 px-3 text-xs font-semibold text-slate-950 hover:bg-amber-300 whitespace-nowrap shrink-0"
              >
                <Settings className="h-3.5 w-3.5" />
                <span>Open Settings</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Messages Scroll Viewport */}
        <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          {assistantTask?.mode === 'ASSISTANT' &&
          assistantTask.status === 'running' &&
          (!assistantTask.assistantConversationId ||
            !activeConversation ||
            activeConversation.id === assistantTask.assistantConversationId) ? (
            <div
              role="status"
              className="mx-auto mb-4 flex max-w-3xl items-center gap-2.5 rounded-xl border border-cyan-500/30 bg-cyan-950/25 px-4 py-3 text-xs text-cyan-100"
            >
              <Loader2 className="h-4 w-4 animate-spin text-cyan-300" />
              <span>
                Preparing answer for: &ldquo;{assistantTask.requestText.slice(0, 140)}&rdquo;
              </span>
            </div>
          ) : null}

          {messages.length === 0 ? (
            <div className="mx-auto flex max-w-2xl flex-col items-center py-6 text-center sm:py-10">
              <MessageSquare className="h-7 w-7 text-cyan-300/85" />
              <h2 className="mt-3 text-balance font-display text-xl font-semibold text-slate-50 sm:text-2xl">
                How can I help you use B345T 44?
              </h2>
              <p className="mt-2 max-w-lg text-sm leading-relaxed text-slate-400">
                Ask about building projects, checking previews, understanding errors, what
                OpenCode handles, or which model is currently selected. To build or edit code,
                use the{' '}
                {onOpenBuilder ? (
                  <button
                    type="button"
                    onClick={onOpenBuilder}
                    className="font-medium text-cyan-300 underline-offset-2 hover:underline"
                  >
                    AI Builder on Home
                  </button>
                ) : (
                  <span className="font-medium text-slate-200">AI Builder on Home</span>
                )}
                .
              </p>

              <div className="mt-6 grid w-full grid-cols-1 gap-2 text-left sm:grid-cols-2">
                {SUGGESTED_QUESTIONS.map((question) => (
                  <button
                    key={question}
                    type="button"
                    onClick={() => void submitPrompt(question)}
                    disabled={sending}
                    className="rounded-xl border border-white/[0.08] bg-white/[0.025] px-3.5 py-2.5 text-left text-xs leading-relaxed text-slate-200 transition-colors hover:border-cyan-400/35 hover:bg-white/[0.05] disabled:opacity-50"
                  >
                    {question}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-5">
              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                const isStreaming = msg.status === 'streaming';
                const isError = msg.status === 'error';

                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[88%] rounded-2xl px-4 py-3 ${
                        isUser
                          ? 'bg-cyan-500/18 text-slate-50 border border-cyan-400/25'
                          : isError
                            ? 'bg-red-950/35 text-red-100 border border-red-500/30'
                            : 'bg-white/[0.035] text-slate-100 border border-white/[0.07]'
                      }`}
                    >
                      {isUser ? (
                        <p className="whitespace-pre-wrap text-sm leading-relaxed">{msg.content}</p>
                      ) : msg.content ? (
                        <FormattedMessageBody content={msg.content} />
                      ) : isStreaming ? (
                        <div className="inline-flex items-center gap-2 text-xs text-slate-300">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-300" />
                          <span>Thinking...</span>
                        </div>
                      ) : (
                        <p className="text-xs text-red-200">
                          {msg.error || 'No response received.'}
                        </p>
                      )}
                      {isError && msg.error && msg.content ? (
                        <p className="mt-2 border-t border-red-500/20 pt-2 text-xs text-red-200">
                          {msg.error}
                        </p>
                      ) : null}
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-2 px-1 text-[11px] text-slate-500">
                      <span>{isUser ? 'You' : 'B345T 44 Assistant'}</span>
                      {!isUser && msg.content && !isStreaming ? (
                        <button
                          type="button"
                          onClick={() => void handleCopyMessage(msg)}
                          className="ml-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-white/5 hover:text-slate-100"
                        >
                          {copiedId === msg.id ? (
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
                  </div>
                );
              })}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        {/* Inline Error + Retry Bar */}
        {displayChatError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-red-500/25 bg-red-950/30 px-4 py-2.5 text-xs text-red-200 sm:px-6">
            <span className="min-w-0 truncate">{displayChatError}</span>
            {lastFailedPrompt ? (
              <button
                type="button"
                onClick={() => void submitPrompt(lastFailedPrompt)}
                disabled={sending}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-red-400/35 bg-red-950/60 px-2.5 text-xs font-medium text-red-100 hover:bg-red-900/60 whitespace-nowrap shrink-0"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Retry</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Composer */}
        <form
          onSubmit={handleSubmit}
          className="border-t border-white/[0.07] bg-[#060b16]/85 p-3 sm:p-4"
        >
          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <textarea
              rows={2}
              maxLength={4000}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              aria-label="Message B345T 44 Assistant"
              placeholder="Ask about B345T 44 features, your projects, previews, errors, or active models..."
              className="max-h-36 min-h-[48px] flex-1 resize-none rounded-xl border border-white/12 bg-slate-950/85 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/55 focus:outline-none"
            />
            {sending ? (
              <button
                type="button"
                onClick={handleStopStreaming}
                aria-label="Stop response"
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-4 text-xs font-medium text-slate-100 transition-colors hover:bg-white/[0.12] whitespace-nowrap shrink-0"
              >
                <Square className="h-3.5 w-3.5" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!draft.trim()}
                aria-label="Send message"
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-cyan-400 px-4 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Send</span>
              </button>
            )}
          </div>
          <p className="mx-auto mt-2 max-w-3xl text-center text-[11px] text-slate-500">
            Assistant answers questions and explains live status — it does not edit files or run commands directly.
          </p>
        </form>
      </div>
    </section>
  );
}
