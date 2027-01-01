import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Copy,
  History,
  Maximize2,
  Minimize2,
  RefreshCw,
  TerminalSquare,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  ExecutionIsolationStatus,
  TerminalHistoryEntry,
  TerminalStatusResponse,
} from '@shared/types';
import {
  createTerminalWsTicket,
  fetchTerminalChallengePolicy,
  fetchTerminalHistory,
  fetchTerminalStatus,
  getApiAuthToken,
  setApiAuthToken,
  subscribeAuthState,
  type TerminalChallengePolicyResponse,
} from '@/api/client';

interface WorkspaceTerminalPanelProps {
  challengeId: string;
  policyRefreshTrigger?: number;
  embedded?: boolean;
  visible?: boolean;
  onMetadataSync?: (
    status: TerminalStatusResponse | null,
    history: TerminalHistoryEntry[]
  ) => void;
}

type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'error';

type ServerWsMessage =
  | {
      type: 'ready';
      sessionId: string;
      challengeId: string;
      virtualCwd: string;
      driver: string;
      driverName: string;
      executesHostCommands: boolean;
      historyCommands: string[];
      isolation?: ExecutionIsolationStatus;
    }
  | { type: 'output'; stream: 'stdout' | 'stderr' | 'system'; data: string }
  | { type: 'prompt'; virtualCwd: string; exitCode: number; timedOut?: boolean }
  | { type: 'cancelled' }
  | { type: 'clear' }
  | { type: 'error'; message: string }
  | { type: 'pong' };

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  connecting: 'Connecting',
  connected: 'Connected',
  disconnected: 'Disconnected',
  error: 'Connection Error',
};

const CONNECTION_CLASSES: Record<ConnectionState, string> = {
  connecting: 'text-amber-400',
  connected: 'text-emerald-400',
  disconnected: 'text-slate-400',
  error: 'text-red-400',
};

function formatPrompt(cwd: string): string {
  return `\x1b[1;36mb345t\x1b[0m:\x1b[1;34m${cwd}\x1b[0m$ `;
}

function normalizeTerminalText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

export function WorkspaceTerminalPanel({
  challengeId,
  policyRefreshTrigger = 0,
  embedded = false,
  visible = true,
  onMetadataSync,
}: WorkspaceTerminalPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const lineBufferRef = useRef('');
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1);
  const busyRef = useRef(false);
  const cwdRef = useRef('/workspace');

  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [virtualCwd, setVirtualCwd] = useState('/workspace');
  const [driverLabel, setDriverLabel] = useState('Initializing sandbox...');
  const [executesHost, setExecutesHost] = useState(false);
  const [commandBusy, setCommandBusy] = useState(false);
  const [lastExitCode, setLastExitCode] = useState<number | null>(null);
  const [lastTimedOut, setLastTimedOut] = useState(false);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [activeSubPanel, setActiveSubPanel] = useState<'none' | 'tools' | 'history'>('none');
  const [terminalStatus, setTerminalStatus] = useState<TerminalStatusResponse | null>(null);
  const [challengePolicy, setChallengePolicy] = useState<TerminalChallengePolicyResponse | null>(null);
  const [readyIsolation, setReadyIsolation] = useState<ExecutionIsolationStatus | null>(null);
  const [historyEntries, setHistoryEntries] = useState<TerminalHistoryEntry[]>([]);
  const [reconnectToken, setReconnectToken] = useState(0);
  const [authPromptNeeded, setAuthPromptNeeded] = useState(false);
  const [authTokenDraft, setAuthTokenDraft] = useState('');
  const [activeAuthToken, setActiveAuthToken] = useState(() => getApiAuthToken());

  useEffect(() => {
    return subscribeAuthState(({ authRequired, hasToken }) => {
      if (hasToken) {
        setActiveAuthToken(getApiAuthToken());
        setAuthPromptNeeded(false);
      } else if (authRequired) {
        setAuthPromptNeeded(true);
      }
    });
  }, []);

  const onMetadataSyncRef = useRef(onMetadataSync);
  useEffect(() => {
    onMetadataSyncRef.current = onMetadataSync;
  }, [onMetadataSync]);

  // Refit xterm when returning from another tab while keeping the WebSocket session alive
  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => {
      const fitAddon = fitAddonRef.current;
      const term = terminalRef.current;
      if (fitAddon && term) {
        try {
          fitAddon.fit();
          const activeWs = wsRef.current;
          if (activeWs && activeWs.readyState === WebSocket.OPEN) {
            activeWs.send(
              JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows })
            );
          }
        } catch {
          // Ignore resize before mount
        }
      }
    }, 40);
    return () => window.clearTimeout(timer);
  }, [visible]);

  const refreshMetadata = useCallback(async () => {
    try {
      const token = activeAuthToken || undefined;
      const [status, history, policy] = await Promise.all([
        fetchTerminalStatus(token),
        fetchTerminalHistory(challengeId, token),
        fetchTerminalChallengePolicy(challengeId, token).catch(() => null),
      ]);
      setAuthPromptNeeded(false);
      setTerminalStatus(status);
      setHistoryEntries(history);
      if (policy) {
        setChallengePolicy(policy);
      }
      onMetadataSyncRef.current?.(status, history);
    } catch (err) {
      if (err instanceof Error && /unauthorized/i.test(err.message)) {
        setAuthPromptNeeded(true);
        setConnectionState('error');
      }
    }
  }, [challengeId, activeAuthToken]);

  useEffect(() => {
    let active = true;
    const token = activeAuthToken || undefined;
    Promise.all([
      fetchTerminalStatus(token),
      fetchTerminalHistory(challengeId, token),
      fetchTerminalChallengePolicy(challengeId, token).catch(() => null),
    ])
      .then(([status, history, policy]) => {
        if (active) {
          setAuthPromptNeeded(false);
          setTerminalStatus(status);
          setHistoryEntries(history);
          if (policy) {
            setChallengePolicy(policy);
          }
          onMetadataSyncRef.current?.(status, history);
        }
      })
      .catch((err) => {
        if (active && err instanceof Error && /unauthorized/i.test(err.message)) {
          setAuthPromptNeeded(true);
          setConnectionState('error');
        }
      });
    return () => {
      active = false;
    };
  }, [challengeId, activeAuthToken, policyRefreshTrigger]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || authPromptNeeded) return;

    let cancelled = false;
    let term: Terminal | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let dataDispose: { dispose: () => void } | null = null;

    const initTerminal = async () => {
      void import('@xterm/xterm/css/xterm.css');
      const [{ Terminal: XTerm }, { FitAddon: XTermFitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ]);
      if (cancelled) return;

      term = new XTerm({
        cursorBlink: true,
        scrollback: 2000,
        fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 13,
        lineHeight: 1.35,
        theme: {
          background: embedded ? '#050912' : '#0b111a',
          foreground: '#e2e8f0',
          cursor: '#60a5fa',
          selectionBackground: '#1e3a5f',
          black: '#1e293b',
          red: '#f87171',
          green: '#4ade80',
          yellow: '#fbbf24',
          blue: '#60a5fa',
          magenta: '#c084fc',
          cyan: '#22d3ee',
          white: '#f8fafc',
        },
      });

      const fitAddon = new XTermFitAddon();
      term.loadAddon(fitAddon);
      term.open(container);
      fitAddon.fit();

      terminalRef.current = term;
      fitAddonRef.current = fitAddon;
      lineBufferRef.current = '';
      historyIdxRef.current = -1;
      busyRef.current = false;
      const activeTerm = term;

      const writePrompt = () => {
        activeTerm.write(formatPrompt(cwdRef.current));
      };

      const replaceCurrentLine = (nextLine: string) => {
        const clearLen = lineBufferRef.current.length;
        if (clearLen > 0) {
          activeTerm.write('\b \b'.repeat(clearLen));
        }
        lineBufferRef.current = nextLine;
        activeTerm.write(nextLine);
      };

    const connectSocket = async () => {
      let ticketSuffix = '';
      if (activeAuthToken) {
        try {
          const issued = await createTerminalWsTicket(challengeId, activeAuthToken);
          if (cancelled) return;
          ticketSuffix = `&ticket=${encodeURIComponent(issued.ticket)}`;
        } catch {
          if (!cancelled) {
            setAuthPromptNeeded(true);
            setConnectionState('error');
          }
          return;
        }
      }

      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws/terminal?challengeId=${encodeURIComponent(
        challengeId
      )}${ticketSuffix}`;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      let openedOnce = false;
      ws.addEventListener('open', () => {
        openedOnce = true;
        setConnectionState('connected');
        fitAddon.fit();
        ws.send(JSON.stringify({ type: 'resize', cols: activeTerm.cols, rows: activeTerm.rows }));
      });

      ws.addEventListener('message', (event) => {
        let msg: ServerWsMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerWsMessage;
        } catch {
          return;
        }

        if (msg.type === 'ready') {
          cwdRef.current = msg.virtualCwd;
          busyRef.current = false;
          setCommandBusy(false);
          setLastTimedOut(false);
          setVirtualCwd(msg.virtualCwd);
          setDriverLabel(msg.driverName);
          setExecutesHost(msg.executesHostCommands);
          if (msg.isolation) {
            setReadyIsolation(msg.isolation);
          }
          historyRef.current = msg.historyCommands ?? [];
          historyIdxRef.current = -1;

          activeTerm.writeln(`\x1b[1;34mB345T 44\x1b[0m · ${msg.driverName}`);
          activeTerm.writeln(
            `Workspace: \x1b[36m${msg.challengeId}\x1b[0m (${msg.virtualCwd}) · Type \x1b[33mhelp\x1b[0m for commands.`
          );
          writePrompt();
          return;
        }

        if (msg.type === 'clear') {
          activeTerm.clear();
          return;
        }

        if (msg.type === 'output') {
          const text = normalizeTerminalText(msg.data);
          if (msg.stream === 'stderr') {
            activeTerm.write(`\x1b[31m${text}\x1b[0m`);
          } else {
            activeTerm.write(text);
          }
          return;
        }

        if (msg.type === 'cancelled') {
          activeTerm.writeln('\x1b[33m[Process cancelled]\x1b[0m');
          return;
        }

        if (msg.type === 'prompt') {
          busyRef.current = false;
          setCommandBusy(false);
          setLastExitCode(msg.exitCode);
          setLastTimedOut(Boolean(msg.timedOut));
          cwdRef.current = msg.virtualCwd;
          setVirtualCwd(msg.virtualCwd);
          if (msg.timedOut) {
            activeTerm.writeln('\x1b[33m[Command timed out and was terminated]\x1b[0m');
          }
          writePrompt();
          void refreshMetadata();
          return;
        }

        if (msg.type === 'error') {
          busyRef.current = false;
          setCommandBusy(false);
          activeTerm.writeln(`\r\n\x1b[31mError: ${msg.message}\x1b[0m`);
          writePrompt();
        }
      });

      ws.addEventListener('close', (ev) => {
        busyRef.current = false;
        setCommandBusy(false);
        setConnectionState((prev) => (prev === 'error' ? 'error' : 'disconnected'));
        if (!openedOnce && !cancelled) {
          activeTerm.writeln(
            `\r\n\x1b[31m[terminal handshake failed (code ${ev.code}) — click Reconnect or verify server/origin settings]\x1b[0m`
          );
        } else {
          activeTerm.writeln('\r\n\x1b[90m[terminal session closed]\x1b[0m');
        }
      });

      ws.addEventListener('error', () => {
        busyRef.current = false;
        setCommandBusy(false);
        setConnectionState('error');
      });
    };

    void connectSocket();

      activeTerm.attachCustomKeyEventHandler((ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'c') {
          const selection = activeTerm.getSelection();
          if (selection && navigator.clipboard) {
            void navigator.clipboard.writeText(selection);
          }
          return false;
        }
        return true;
      });

      dataDispose = activeTerm.onData((data) => {
        const activeWs = wsRef.current;
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN) {
          return;
        }

        // Ctrl+C must work both while a command is running (process cancellation) and at an idle prompt.
        if (data === '\x03') {
          lineBufferRef.current = '';
          historyIdxRef.current = -1;
          activeTerm.write('^C\r\n');
          if (busyRef.current) {
            activeWs.send(JSON.stringify({ type: 'cancel' }));
          } else {
            writePrompt();
          }
          return;
        }

        if (busyRef.current) {
          return;
        }

        // Handle multi-char paste or keystrokes
        if (data === '\r' || data === '\n') {
          const command = lineBufferRef.current;
          activeTerm.write('\r\n');
          lineBufferRef.current = '';
          historyIdxRef.current = -1;

          if (command.trim().length > 0) {
            historyRef.current.push(command);
          }

          busyRef.current = true;
          setCommandBusy(true);
          setLastTimedOut(false);
          activeWs.send(JSON.stringify({ type: 'command', command }));
          return;
        }

        if (data === '\x0c') {
          // Ctrl+L
          activeTerm.clear();
          writePrompt();
          activeTerm.write(lineBufferRef.current);
          return;
        }

        if (data === '\x7f' || data === '\b') {
          if (lineBufferRef.current.length > 0) {
            lineBufferRef.current = lineBufferRef.current.slice(0, -1);
            activeTerm.write('\b \b');
          }
          return;
        }

        if (data === '\x1b[A') {
          // Arrow Up
          const hist = historyRef.current;
          if (hist.length === 0) return;
          const nextIdx =
            historyIdxRef.current === -1
              ? hist.length - 1
              : Math.max(0, historyIdxRef.current - 1);
          historyIdxRef.current = nextIdx;
          replaceCurrentLine(hist[nextIdx]);
          return;
        }

        if (data === '\x1b[B') {
          // Arrow Down
          const hist = historyRef.current;
          if (historyIdxRef.current === -1) return;
          if (historyIdxRef.current >= hist.length - 1) {
            historyIdxRef.current = -1;
            replaceCurrentLine('');
          } else {
            const nextIdx = historyIdxRef.current + 1;
            historyIdxRef.current = nextIdx;
            replaceCurrentLine(hist[nextIdx]);
          }
          return;
        }

        // Ignore other ANSI escape sequences
        if (data.startsWith('\x1b')) {
          return;
        }

        // Sanitize pasted text (strip newlines in inline paste)
        const printable = data.replace(/[\r\n]+/g, ' ');
        if (printable.length > 0) {
          lineBufferRef.current += printable;
          activeTerm.write(printable);
        }
      });

      resizeObserver = new ResizeObserver(() => {
        fitAddon.fit();
        const activeWs = wsRef.current;
        if (activeWs && activeWs.readyState === WebSocket.OPEN) {
          activeWs.send(JSON.stringify({ type: 'resize', cols: activeTerm.cols, rows: activeTerm.rows }));
        }
      });
      resizeObserver.observe(container);
    };

    void initTerminal();

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      dataDispose?.dispose();
      const activeWs = wsRef.current;
      if (activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
        activeWs.close();
      }
      wsRef.current = null;
      term?.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [challengeId, reconnectToken, refreshMetadata, activeAuthToken, authPromptNeeded, embedded]);

  const handleClear = () => {
    const term = terminalRef.current;
    if (!term) return;
    term.clear();
    term.write(formatPrompt(cwdRef.current));
    term.write(lineBufferRef.current);
    term.focus();
  };

  const handleCopySelection = async () => {
    const term = terminalRef.current;
    if (!term) return;
    const text = term.getSelection();
    if (!text) {
      setCopyFeedback('Select terminal text first');
      setTimeout(() => setCopyFeedback(null), 1800);
      return;
    }
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      setCopyFeedback('Copied');
      setTimeout(() => setCopyFeedback(null), 1500);
    }
  };

  const handleCancelRunning = () => {
    const activeWs = wsRef.current;
    if (!activeWs || activeWs.readyState !== WebSocket.OPEN || !busyRef.current) {
      return;
    }
    terminalRef.current?.write('^C\r\n');
    activeWs.send(JSON.stringify({ type: 'cancel' }));
  };

  const handleReconnect = () => {
    setConnectionState('connecting');
    setReconnectToken((n) => n + 1);
  };

  const isolationInfo = terminalStatus?.isolation ?? readyIsolation;
  const toolSummary = terminalStatus?.toolSummary;

  return (
    <section
      className={
        embedded
          ? 'flex h-full min-h-0 flex-col bg-[#050912]'
          : 'overflow-hidden rounded-xl border border-white/10 bg-[#0b1120]/90 backdrop-blur-md'
      }
    >
      {/* Terminal Toolbar */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] ${
          embedded ? 'bg-[#080e1a] px-4 py-2.5' : 'border-white/10 px-5 py-3.5'
        }`}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <TerminalSquare className={`h-4 w-4 ${embedded ? 'text-blue-400' : 'text-cyan-300'}`} />
            <h2 className={`font-display font-semibold text-white ${embedded ? 'text-sm' : 'text-base'}`}>
              {embedded ? 'Execution Terminal' : 'Educational Workspace Terminal'}
            </h2>
            <span className="text-slate-600" aria-hidden="true">
              ·
            </span>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${CONNECTION_CLASSES[connectionState]}`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  connectionState === 'connected'
                    ? 'bg-emerald-400'
                    : connectionState === 'connecting'
                      ? 'bg-amber-400'
                      : connectionState === 'error'
                        ? 'bg-red-400'
                        : 'bg-slate-500'
                }`}
              />
              {CONNECTION_LABELS[connectionState]}
            </span>
            {commandBusy ? (
              <span className="rounded border border-cyan-400/35 bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[11px] text-cyan-200">
                Running
              </span>
            ) : lastExitCode !== null ? (
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${
                  lastTimedOut
                    ? 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                    : lastExitCode === 0
                      ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300'
                      : 'border-red-400/30 bg-red-500/15 text-red-200'
                }`}
              >
                {lastTimedOut ? `Timed Out (exit ${lastExitCode})` : `exit ${lastExitCode}`}
              </span>
            ) : null}
          </div>
          <p className="truncate font-mono text-xs text-slate-400">
            Workspace: {challengeId} · CWD: {virtualCwd} · Driver: {driverLabel}
            {terminalStatus?.executionHost?.state === 'CONNECTED'
              ? ' (Remote Linux Execution Connected)'
              : terminalStatus?.executionHost?.state === 'DISCONNECTED'
                ? ' (Remote Disconnected · Preview Fallback)'
                : terminalStatus?.executionHost?.state === 'AUTHENTICATION_FAILED'
                  ? ' (Remote Auth Failed · Preview Fallback)'
                  : terminalStatus?.executionHost?.state === 'EXECUTION_UNAVAILABLE'
                    ? ' (Remote Execution Unavailable · Preview Fallback)'
                    : executesHost
                      ? ''
                      : ' (Preview Sandbox - No Real Host Shell)'}
            <span className="ml-2 text-slate-500">
              · Manual sandbox terminal (separate from OpenCode tool execution)
            </span>
          </p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
            <span className="text-slate-500">Terminal Allowed Targets:</span>
            {challengePolicy && challengePolicy.allowedTargets.length > 0 ? (
              challengePolicy.allowedTargets.map((target) => (
                <span
                  key={`${target.protocol}:${target.host}:${target.port}:${target.scope}`}
                  className="rounded border border-emerald-400/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-emerald-200"
                >
                  {target.protocol}://{target.host}:{target.port} ({target.scope})
                </span>
              ))
            ) : (
              <span className="rounded border border-white/10 bg-slate-900 px-1.5 py-0.5 font-mono text-slate-400">
                Offline (No external targets authorized)
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {commandBusy ? (
            <button
              type="button"
              onClick={handleCancelRunning}
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-400/40 bg-red-500/15 px-2.5 py-1.5 text-xs font-medium text-red-200 transition-colors hover:bg-red-500/25 whitespace-nowrap shrink-0"
            >
              <Ban className="h-3.5 w-3.5" />
              Cancel (Ctrl+C)
            </button>
          ) : null}

          <button
            type="button"
            onClick={() =>
              setActiveSubPanel((prev) => (prev === 'tools' ? 'none' : 'tools'))
            }
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeSubPanel === 'tools'
                ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200'
                : 'border-white/10 bg-white/5 text-slate-200 hover:bg-white/10'
            }`}
          >
            <Wrench className="h-3.5 w-3.5" />
            Tools{toolSummary ? ` (${toolSummary.installedCount}/${toolSummary.total})` : ''}
          </button>

          <button
            type="button"
            onClick={() =>
              setActiveSubPanel((prev) => (prev === 'history' ? 'none' : 'history'))
            }
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeSubPanel === 'history'
                ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200'
                : 'border-white/10 bg-white/5 text-slate-200 hover:bg-white/10'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            History ({historyEntries.length})
          </button>

          <button
            type="button"
            onClick={() => void handleCopySelection()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
          >
            <Copy className="h-3.5 w-3.5" />
            {copyFeedback ?? 'Copy'}
          </button>

          <button
            type="button"
            onClick={handleClear}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>

          {!embedded ? (
            <button
              type="button"
              onClick={() => {
                setExpandedHeight((prev) => !prev);
                setTimeout(() => fitAddonRef.current?.fit(), 50);
              }}
              aria-label={expandedHeight ? 'Compact terminal height' : 'Expand terminal height'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
            >
              {expandedHeight ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              {expandedHeight ? 'Compact' : 'Expand'}
            </button>
          ) : null}

          <button
            type="button"
            onClick={handleReconnect}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10 whitespace-nowrap shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reconnect
          </button>
        </div>
      </div>

      {/* Optional Tools or History Inspection Drawer */}
      {activeSubPanel === 'tools' && terminalStatus ? (
        <div className="space-y-3 border-b border-white/10 bg-[#060911]/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <span>
              Active Driver: <strong className="text-slate-100">{terminalStatus.driverName}</strong>
              {toolSummary ? (
                <span className="ml-2 font-mono text-[11px] text-slate-400">
                  ({toolSummary.installedCount} installed · {toolSummary.missingCount} missing ·{' '}
                  {toolSummary.disabledCount} disabled)
                </span>
              ) : null}
            </span>
            <span className="font-mono tabular-nums">
              Timeout {terminalStatus.resourceLimits.maxCommandTimeoutMs} ms · Output cap{' '}
              {Math.round(terminalStatus.resourceLimits.maxOutputBytes / 1024)} KB · AI execution{' '}
              {terminalStatus.aiCommandExecutionEnabled ? 'enabled' : 'disabled'}
            </span>
          </div>

          {isolationInfo ? (
            <div className="flex items-start gap-2 rounded-lg border border-white/10 bg-[#0b1120] px-3 py-2 text-[11px] text-slate-300">
              <AlertTriangle
                className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                  isolationInfo.osSandboxed ? 'text-emerald-400' : 'text-amber-300'
                }`}
              />
              <div>
                <span className="font-medium text-slate-100">
                  {isolationInfo.ptySupported ? 'PTY active' : 'No PTY (safe non-shell piped execution)'}:
                </span>{' '}
                {isolationInfo.summary}
              </div>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {terminalStatus.tools.map((tool) => {
              const state =
                tool.status ?? (tool.availableInActiveDriver ? 'installed' : tool.hostInstalled ? 'disabled' : 'missing');
              const stateLabel =
                state === 'installed' ? 'Installed' : state === 'missing' ? 'Missing' : 'Disabled';
              const stateColor =
                state === 'installed'
                  ? 'text-emerald-400'
                  : state === 'missing'
                    ? 'text-amber-300'
                    : 'text-slate-500';
              return (
                <div
                  key={tool.name}
                  className="flex items-start justify-between gap-2 rounded-lg border border-white/10 bg-[#0b1120] px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono font-medium text-slate-100">{tool.name}</div>
                    <div className="text-slate-400">{tool.availabilityNote}</div>
                    {state === 'missing' && tool.installHint ? (
                      <div className="mt-0.5 font-mono text-[10px] text-amber-300/80">
                        {tool.installHint}
                      </div>
                    ) : null}
                  </div>
                  <span className={`shrink-0 font-medium ${stateColor}`}>{stateLabel}</span>
                </div>
              );
            })}
          </div>

          {toolSummary?.installCommandHint ? (
            <div className="rounded-lg border border-amber-400/20 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200">
              Optional manual apt install (never run automatically):{' '}
              <code className="break-all font-mono text-amber-100">{toolSummary.installCommandHint}</code>
            </div>
          ) : null}
        </div>
      ) : null}

      {activeSubPanel === 'history' ? (
        <div className="max-h-56 overflow-y-auto border-b border-white/10 bg-[#060911]/80 p-4">
          {historyEntries.length === 0 ? (
            <p className="text-xs text-slate-400">
              No commands recorded for this challenge workspace yet.
            </p>
          ) : (
            <div className="divide-y divide-white/5">
              {[...historyEntries].reverse().slice(0, 20).map((entry) => (
                <div key={entry.id} className="flex items-center justify-between gap-4 py-2 text-xs">
                  <div className="min-w-0">
                    <span className="font-mono font-medium text-slate-100">{entry.command}</span>
                    <span className="ml-2 font-mono text-slate-400">({entry.cwd})</span>
                  </div>
                  <div className="shrink-0 font-mono tabular-nums text-slate-400">
                    exit {entry.exitCode} · {entry.durationMs} ms
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* Optional Terminal Auth Prompt when TERMINAL_ACCESS_TOKEN is configured */}
      {authPromptNeeded ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!authTokenDraft.trim()) return;
            const clean = authTokenDraft.trim();
            setApiAuthToken(clean);
            setActiveAuthToken(clean);
            setAuthPromptNeeded(false);
            setConnectionState('connecting');
            setReconnectToken((n) => n + 1);
          }}
          className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/20 bg-amber-950/20 px-5 py-3 text-xs"
        >
          <span className="text-amber-200">
            Terminal access authentication is enabled. Enter your operator access token (stored in memory only).
          </span>
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={authTokenDraft}
              onChange={(e) => setAuthTokenDraft(e.target.value)}
              placeholder="Terminal access token"
              className="rounded-lg border border-white/15 bg-slate-950/80 px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/60 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-lg bg-cyan-400 px-3 py-1.5 font-semibold text-slate-950 hover:brightness-110"
            >
              Unlock Terminal
            </button>
          </div>
        </form>
      ) : null}

      {/* Dark Linux xterm.js Canvas (drag vertical edge or click Expand to resize when standalone) */}
      <div className={embedded ? 'min-h-0 flex-1 bg-[#050912] p-2.5' : 'bg-[#060a12] p-3'}>
        <div
          ref={containerRef}
          className={
            embedded
              ? 'h-full min-h-[16rem] w-full overflow-hidden'
              : `${expandedHeight ? 'h-[34rem]' : 'h-80'} min-h-[14rem] w-full resize-y overflow-hidden`
          }
          aria-label="Isolated workspace Linux terminal"
        />
      </div>

      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] bg-[#070c16] text-slate-400 ${
          embedded ? 'px-4 py-1.5 text-[11px]' : 'px-5 py-2.5 text-xs'
        }`}
      >
        <span>
          Manual workspace inspection only. AI-proposed command execution remains disabled unless explicitly approved.
        </span>
        <span className="font-mono">Ctrl+C: Cancel · Ctrl+L: Clear · Up/Down: History · Ctrl+Shift+C: Copy</span>
      </div>
    </section>
  );
}
