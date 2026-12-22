import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  FileCode2,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  Challenge,
  OpenCodeProposal,
  OpenCodeSession,
  OpenCodeWorkspaceResponse,
} from '@shared/types';
import {
  approveOpenCodeProposal,
  createOpenCodeSession,
  fetchOpenCodeWorkspace,
  rejectOpenCodeProposal,
  streamOpenCodeMessage,
} from '@/api/client';

interface OpenCodePanelProps {
  challenge: Challenge;
  initialData?: OpenCodeWorkspaceResponse | null;
  initialLoading?: boolean;
  initialError?: string | null;
}

const MODE_BADGE_CLASSES: Record<string, string> = {
  'http-server': 'text-emerald-400',
  cli: 'text-emerald-400',
  unavailable: 'text-amber-300',
  disabled: 'text-slate-400',
};

const PROPOSAL_STATUS_STYLE: Record<OpenCodeProposal['status'], string> = {
  pending: 'border-amber-400/30 bg-amber-950/30 text-amber-200',
  approved: 'border-emerald-400/30 bg-emerald-950/30 text-emerald-200',
  rejected: 'border-white/10 bg-slate-900/60 text-slate-400',
};

export function OpenCodePanel({
  challenge,
  initialData = null,
  initialLoading,
  initialError = null,
}: OpenCodePanelProps) {
  const [workspace, setWorkspace] = useState<OpenCodeWorkspaceResponse | null>(initialData);
  const [loading, setLoading] = useState<boolean>(
    initialLoading !== undefined ? initialLoading : initialData === null
  );
  const [error, setError] = useState<string | null>(initialError);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    initialData?.activeSessionId ?? initialData?.sessions[0]?.sessionId ?? null
  );

  const [creatingSession, setCreatingSession] = useState(false);
  const [sending, setSending] = useState(false);
  const [promptInput, setPromptInput] = useState('');
  const [streamingReply, setStreamingReply] = useState('');
  const [decidingProposalId, setDecidingProposalId] = useState<string | null>(null);
  const [decisionNotice, setDecisionNotice] = useState<string | null>(null);

  const loadWorkspace = useCallback(
    async (refreshProbe = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchOpenCodeWorkspace(challenge.id, refreshProbe);
        setWorkspace(res);
        setSelectedSessionId((curr) => {
          if (curr && res.sessions.some((s) => s.sessionId === curr)) {
            return curr;
          }
          return res.activeSessionId ?? res.sessions[0]?.sessionId ?? null;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load OpenCode workspace.');
      } finally {
        setLoading(false);
      }
    },
    [challenge.id]
  );

  useEffect(() => {
    if (initialData !== null || initialLoading !== undefined) {
      return;
    }
    let active = true;
    fetchOpenCodeWorkspace(challenge.id, false)
      .then((res) => {
        if (!active) return;
        setWorkspace(res);
        setSelectedSessionId(res.activeSessionId ?? res.sessions[0]?.sessionId ?? null);
        setError(null);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : 'Unable to load OpenCode workspace.');
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [challenge.id, initialData, initialLoading]);

  const activeSession: OpenCodeSession | null =
    workspace?.sessions.find((s) => s.sessionId === selectedSessionId) ??
    workspace?.sessions[0] ??
    null;

  const handleCreateSession = async (): Promise<OpenCodeSession | null> => {
    setCreatingSession(true);
    setError(null);
    try {
      const session = await createOpenCodeSession(challenge.id, {
        title: `OpenCode · ${challenge.title.slice(0, 48)}`,
      });
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              sessions: [...prev.sessions, session],
              activeSessionId: session.sessionId,
            }
          : prev
      );
      setSelectedSessionId(session.sessionId);
      return session;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create OpenCode session.');
      return null;
    } finally {
      setCreatingSession(false);
    }
  };

  const handleSendPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = promptInput.trim();
    if (!clean || sending) return;

    setSending(true);
    setError(null);
    setDecisionNotice(null);
    setStreamingReply('');

    try {
      let session = activeSession;
      if (!session) {
        session = await handleCreateSession();
        if (!session) return;
      }

      const outcome = await streamOpenCodeMessage(
        challenge.id,
        session.sessionId,
        { prompt: clean },
        (chunk) => setStreamingReply((prev) => prev + chunk)
      );

      setPromptInput('');
      setStreamingReply('');
      setWorkspace((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          activeSessionId: outcome.session.sessionId,
          sessions: prev.sessions.map((s) =>
            s.sessionId === outcome.session.sessionId ? outcome.session : s
          ),
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OpenCode request failed.');
    } finally {
      setSending(false);
      setStreamingReply('');
    }
  };

  const handleApproveProposal = async (proposalId: string) => {
    setDecidingProposalId(proposalId);
    setError(null);
    setDecisionNotice(null);
    try {
      const outcome = await approveOpenCodeProposal(challenge.id, proposalId);
      setWorkspace((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          sessions: prev.sessions.map((s) => ({
            ...s,
            proposals: s.proposals.map((p) =>
              p.proposalId === proposalId ? outcome.proposal : p
            ),
          })),
        };
      });
      setDecisionNotice(
        `Applied ${outcome.appliedFiles.length} file(s) inside /workspace: ${outcome.appliedFiles.join(', ')}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to approve patch proposal.');
    } finally {
      setDecidingProposalId(null);
    }
  };

  const handleRejectProposal = async (proposalId: string) => {
    setDecidingProposalId(proposalId);
    setError(null);
    setDecisionNotice(null);
    try {
      const outcome = await rejectOpenCodeProposal(challenge.id, proposalId);
      setWorkspace((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          sessions: prev.sessions.map((s) => ({
            ...s,
            proposals: s.proposals.map((p) =>
              p.proposalId === proposalId ? outcome.proposal : p
            ),
          })),
        };
      });
      setDecisionNotice('Proposal rejected. No workspace files were modified.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reject patch proposal.');
    } finally {
      setDecidingProposalId(null);
    }
  };

  if (loading && !workspace) {
    return (
      <section className="rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
        <div className="flex items-center gap-2 text-sm text-slate-300">
          <Loader2 className="h-4 w-4 animate-spin text-cyan-300" />
          <span>Probing optional OpenCode workspace assistant...</span>
        </div>
      </section>
    );
  }

  const status = workspace?.status;
  const sessions = workspace?.sessions ?? [];
  const proposals = activeSession?.proposals ?? [];

  return (
    <section className="space-y-5 rounded-xl border border-white/10 bg-[#0b1120]/85 p-6 backdrop-blur-md">
      {/* Header & Health Status */}
      <div className="flex flex-col gap-3 border-b border-white/10 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Code2 className="h-4 w-4 text-cyan-300" />
            <h2 className="font-display text-base font-semibold text-white">
              OpenCode Internal Workspace Runtime
            </h2>
            {status ? (
              <span
                className={`font-mono text-xs font-medium ${
                  MODE_BADGE_CLASSES[status.mode] ?? 'text-slate-400'
                }`}
              >
                {status.available ? `Connected (${status.mode})` : status.mode}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Automatically managed by B345T 44 and strictly confined to <code className="text-cyan-300">/workspace</code>. Process secrets are excluded and manual diff proposals require explicit approval here before writing.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadWorkspace(true)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-cyan-300 ${loading ? 'animate-spin' : ''}`} />
            Probe OpenCode
          </button>
          <button
            type="button"
            onClick={() => void handleCreateSession()}
            disabled={creatingSession}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:brightness-110 disabled:opacity-60 whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            New Session
          </button>
        </div>
      </div>

      {/* Security & Non-Blocking Availability Notice */}
      {status ? (
        <div
          className={`flex flex-col gap-2 rounded-xl border px-4 py-3 text-xs ${
            status.available
              ? 'border-emerald-400/25 bg-emerald-950/20 text-emerald-100'
              : 'border-amber-400/25 bg-amber-950/20 text-amber-100'
          }`}
        >
          <div className="flex items-start gap-2">
            {status.available ? (
              <ShieldCheck className="mt-0.5 h-4 w-4 text-emerald-300 shrink-0" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-300 shrink-0" />
            )}
            <div className="space-y-1">
              <p className="font-medium">{status.reason}</p>
              <p className="font-mono text-[11px] opacity-80">
                Auto-apply patches: disabled · Autonomous shell execution: disabled · Secrets excluded: enforced
                {status.serverUrl ? ` · Server: ${status.serverUrl}` : ''}
                {status.version ? ` · v${status.version}` : ''}
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-red-500/30 bg-red-950/35 px-4 py-2.5 text-xs text-red-200">
          {error}
        </div>
      ) : null}

      {decisionNotice ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/35 px-4 py-2.5 text-xs text-emerald-200">
          {decisionNotice}
        </div>
      ) : null}

      {/* Session Tabs */}
      {sessions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {sessions.map((s) => (
            <button
              key={s.sessionId}
              type="button"
              onClick={() => setSelectedSessionId(s.sessionId)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                activeSession?.sessionId === s.sessionId
                  ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200'
                  : 'border-white/10 bg-slate-950/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              {s.title} ({s.messages.length})
            </button>
          ))}
        </div>
      ) : null}

      {/* Conversation & Diff Approval Split */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Conversation Thread + Prompt Box */}
        <div className="flex flex-col rounded-xl border border-white/10 bg-slate-950/60 p-4">
          <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2 text-xs">
            <span className="font-semibold text-white">Workspace Assistance Thread</span>
            <span className="font-mono text-[11px] text-slate-400">
              {activeSession ? activeSession.workspaceScope : `/workspace (${challenge.id})`}
            </span>
          </div>

          <div className="max-h-96 flex-1 space-y-3 overflow-y-auto pr-1">
            {!activeSession || activeSession.messages.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/10 p-5 text-center text-xs text-slate-400">
                Ask OpenCode to inspect workspace scripts/artifacts or draft a helper decoder script (proposed as a reviewable diff below).
              </div>
            ) : (
              activeSession.messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`rounded-lg border p-3 text-xs ${
                    msg.role === 'user'
                      ? 'border-cyan-400/20 bg-cyan-950/20 text-cyan-100'
                      : 'border-white/10 bg-[#0b1120] text-slate-200'
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span className="font-semibold uppercase tracking-wider">
                      {msg.role === 'user' ? 'Operator' : 'OpenCode'}
                      {msg.model ? ` · ${msg.model}` : ''}
                    </span>
                    <span className="font-mono tabular-nums">
                      {new Date(msg.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <pre className="whitespace-pre-wrap break-words font-sans leading-relaxed">
                    {msg.content}
                  </pre>
                  {msg.warnings.length > 0 ? (
                    <div className="mt-2 rounded border border-amber-400/25 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-200">
                      {msg.warnings.join(' · ')}
                    </div>
                  ) : null}
                </div>
              ))
            )}

            {streamingReply ? (
              <div className="rounded-lg border border-cyan-400/30 bg-[#0b1120] p-3 text-xs text-slate-200">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-cyan-300">
                  OpenCode (streaming)
                </div>
                <pre className="whitespace-pre-wrap break-words font-sans leading-relaxed">
                  {streamingReply}
                </pre>
              </div>
            ) : null}
          </div>

          <form onSubmit={handleSendPrompt} className="mt-3 space-y-2 border-t border-white/10 pt-3">
            <textarea
              rows={3}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              disabled={sending}
              maxLength={8000}
              placeholder="Ask OpenCode to analyze challenge source or propose a Python helper inside /workspace..."
              aria-label="OpenCode workspace prompt"
              className="w-full rounded-lg border border-white/10 bg-[#0b1120] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/60 focus:outline-none disabled:opacity-60"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-slate-500">
                Context bounded to workspace files (secrets redacted).
              </span>
              <button
                type="submit"
                disabled={sending || !promptInput.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400 to-blue-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:brightness-110 disabled:opacity-50 whitespace-nowrap"
              >
                {sending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Sending...
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" />
                    Send to OpenCode
                  </>
                )}
              </button>
            </div>
          </form>
        </div>

        {/* Proposed Diffs & Explicit Approval Queue */}
        <div className="flex flex-col rounded-xl border border-white/10 bg-slate-950/60 p-4">
          <div className="mb-3 flex items-center justify-between border-b border-white/10 pb-2 text-xs">
            <div className="flex items-center gap-1.5">
              <FileCode2 className="h-4 w-4 text-teal-300" />
              <span className="font-semibold text-white">Proposed File Changes</span>
            </div>
            <span className="text-[11px] text-slate-400">
              {proposals.filter((p) => p.status === 'pending').length} pending approval
            </span>
          </div>

          <div className="max-h-[470px] space-y-3 overflow-y-auto pr-1">
            {proposals.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/10 p-5 text-center text-xs text-slate-400">
                No file diffs proposed yet. When OpenCode suggests a script or patch (`FILE: path`), it is staged here for your review before anything touches `/workspace`.
              </div>
            ) : (
              proposals.map((prop) => (
                <div
                  key={prop.proposalId}
                  className="space-y-2.5 rounded-lg border border-white/10 bg-[#0b1120] p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-white">{prop.title}</span>
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[11px] capitalize ${
                        PROPOSAL_STATUS_STYLE[prop.status]
                      }`}
                    >
                      {prop.status}
                    </span>
                  </div>

                  {prop.changes.map((chg) => (
                    <div
                      key={chg.changeId}
                      className="overflow-hidden rounded border border-white/10 bg-slate-950"
                    >
                      <div className="flex items-center justify-between border-b border-white/10 px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
                        <span>
                          [{chg.action}] /workspace/{chg.filePath}
                        </span>
                        <span className="text-slate-500">{chg.sizeBytes} B</span>
                      </div>
                      <pre className="max-h-48 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-slate-300">
                        {chg.diffPreview}
                      </pre>
                    </div>
                  ))}

                  {prop.status === 'pending' ? (
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        disabled={decidingProposalId === prop.proposalId}
                        onClick={() => void handleRejectProposal(prop.proposalId)}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5 text-red-300" />
                        Reject
                      </button>
                      <button
                        type="button"
                        disabled={decidingProposalId === prop.proposalId}
                        onClick={() => void handleApproveProposal(prop.proposalId)}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:brightness-110 disabled:opacity-50"
                      >
                        {decidingProposalId === prop.proposalId ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        )}
                        Approve &amp; Apply to /workspace
                      </button>
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-400">
                      Decision recorded {prop.decidedAt ? new Date(prop.decidedAt).toLocaleString() : ''}
                      {prop.decisionNote ? ` · ${prop.decisionNote}` : ''}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
