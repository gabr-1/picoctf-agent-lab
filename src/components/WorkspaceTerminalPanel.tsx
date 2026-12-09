import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Copy,
  History,
  RefreshCw,
  TerminalSquare,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { TerminalHistoryEntry, TerminalStatusResponse } from '@shared/types';
import { fetchTerminalHistory, fetchTerminalStatus } from '@/api/client';

interface WorkspaceTerminalPanelProps {
  challengeId: string;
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
    }
  | { type: 'output'; stream: 'stdout' | 'stderr' | 'system'; data: string }
  | { type: 'prompt'; virtualCwd: string; exitCode: number }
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
  return `\x1b[1;36mpicoctf\x1b[0m:\x1b[1;34m${cwd}\x1b[0m$ `;
}

function normalizeTerminalText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

export function WorkspaceTerminalPanel({ challengeId }: WorkspaceTerminalPanelProps) {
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
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [activeSubPanel, setActiveSubPanel] = useState<'none' | 'tools' | 'history'>('none');
  const [terminalStatus, setTerminalStatus] = useState<TerminalStatusResponse | null>(null);
  const [historyEntries, setHistoryEntries] = useState<TerminalHistoryEntry[]>([]);
  const [reconnectToken, setReconnectToken] = useState(0);

  const refreshMetadata = useCallback(async () => {
    try {
      const [status, history] = await Promise.all([
        fetchTerminalStatus(),
        fetchTerminalHistory(challengeId),
      ]);
      setTerminalStatus(status);
      setHistoryEntries(history);
    } catch {
      // Metadata drawer handles missing data gracefully
    }
  }, [challengeId]);

  useEffect(() => {
    let active = true;
    Promise.all([fetchTerminalStatus(), fetchTerminalHistory(challengeId)])
      .then(([status, history]) => {
        if (active) {
          setTerminalStatus(status);
          setHistoryEntries(history);
        }
      })
      .catch(() => {
        // Metadata drawer handles missing data gracefully
      });
    return () => {
      active = false;
    };
  }, [challengeId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 2000,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.35,
      theme: {
        background: '#0b111a',
        foreground: '#e2e8f0',
        cursor: '#38bdf8',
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

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;
    lineBufferRef.current = '';
    historyIdxRef.current = -1;
    busyRef.current = false;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/terminal?challengeId=${encodeURIComponent(
      challengeId
    )}`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    const writePrompt = () => {
      term.write(formatPrompt(cwdRef.current));
    };

    const replaceCurrentLine = (nextLine: string) => {
      const clearLen = lineBufferRef.current.length;
      if (clearLen > 0) {
        term.write('\b \b'.repeat(clearLen));
      }
      lineBufferRef.current = nextLine;
      term.write(nextLine);
    };

    ws.addEventListener('open', () => {
      setConnectionState('connected');
      fitAddon.fit();
      ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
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
        setVirtualCwd(msg.virtualCwd);
        setDriverLabel(msg.driverName);
        setExecutesHost(msg.executesHostCommands);
        historyRef.current = msg.historyCommands ?? [];
        historyIdxRef.current = -1;

        term.writeln(`\x1b[1;34mPicoCTF Agent Lab\x1b[0m · ${msg.driverName}`);
        term.writeln(
          `Workspace: \x1b[36m${msg.challengeId}\x1b[0m (${msg.virtualCwd}) · Type \x1b[33mhelp\x1b[0m for commands.`
        );
        writePrompt();
        return;
      }

      if (msg.type === 'clear') {
        term.clear();
        return;
      }

      if (msg.type === 'output') {
        const text = normalizeTerminalText(msg.data);
        if (msg.stream === 'stderr') {
          term.write(`\x1b[31m${text}\x1b[0m`);
        } else {
          term.write(text);
        }
        return;
      }

      if (msg.type === 'prompt') {
        busyRef.current = false;
        cwdRef.current = msg.virtualCwd;
        setVirtualCwd(msg.virtualCwd);
        writePrompt();
        void refreshMetadata();
        return;
      }

      if (msg.type === 'error') {
        busyRef.current = false;
        term.writeln(`\r\n\x1b[31mError: ${msg.message}\x1b[0m`);
        writePrompt();
      }
    });

    ws.addEventListener('close', () => {
      busyRef.current = false;
      setConnectionState((prev) => (prev === 'error' ? 'error' : 'disconnected'));
      term.writeln('\r\n\x1b[90m[terminal session closed]\x1b[0m');
    });

    ws.addEventListener('error', () => {
      busyRef.current = false;
      setConnectionState('error');
    });

    term.attachCustomKeyEventHandler((ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'c') {
        const selection = term.getSelection();
        if (selection && navigator.clipboard) {
          void navigator.clipboard.writeText(selection);
        }
        return false;
      }
      return true;
    });

    const dataDispose = term.onData((data) => {
      if (ws.readyState !== WebSocket.OPEN || busyRef.current) {
        return;
      }

      // Handle multi-char paste or keystrokes
      if (data === '\r' || data === '\n') {
        const command = lineBufferRef.current;
        term.write('\r\n');
        lineBufferRef.current = '';
        historyIdxRef.current = -1;

        if (command.trim().length > 0) {
          historyRef.current.push(command);
        }

        busyRef.current = true;
        ws.send(JSON.stringify({ type: 'command', command }));
        return;
      }

      if (data === '\x03') {
        // Ctrl+C
        lineBufferRef.current = '';
        historyIdxRef.current = -1;
        term.write('^C\r\n');
        writePrompt();
        return;
      }

      if (data === '\x0c') {
        // Ctrl+L
        term.clear();
        writePrompt();
        term.write(lineBufferRef.current);
        return;
      }

      if (data === '\x7f' || data === '\b') {
        if (lineBufferRef.current.length > 0) {
          lineBufferRef.current = lineBufferRef.current.slice(0, -1);
          term.write('\b \b');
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
        term.write(printable);
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      dataDispose.dispose();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      wsRef.current = null;
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [challengeId, reconnectToken, refreshMetadata]);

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

  const handleReconnect = () => {
    setConnectionState('connecting');
    setReconnectToken((n) => n + 1);
  };

  return (
    <section className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      {/* Terminal Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <TerminalSquare className="h-4 w-4 text-slate-600 dark:text-slate-300" />
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Educational Workspace Terminal
            </h2>
            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
              ·
            </span>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${CONNECTION_CLASSES[connectionState]}`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  connectionState === 'connected'
                    ? 'bg-emerald-500'
                    : connectionState === 'connecting'
                      ? 'bg-amber-400'
                      : connectionState === 'error'
                        ? 'bg-red-500'
                        : 'bg-slate-400'
                }`}
              />
              {CONNECTION_LABELS[connectionState]}
            </span>
          </div>
          <p className="truncate font-mono text-xs text-slate-500 dark:text-slate-400">
            Workspace: {challengeId} · CWD: {virtualCwd} · Driver: {driverLabel}
            {executesHost ? '' : ' (No host shell)'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() =>
              setActiveSubPanel((prev) => (prev === 'tools' ? 'none' : 'tools'))
            }
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeSubPanel === 'tools'
                ? 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-300'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800'
            }`}
          >
            <Wrench className="h-3.5 w-3.5" />
            Tools
          </button>

          <button
            type="button"
            onClick={() =>
              setActiveSubPanel((prev) => (prev === 'history' ? 'none' : 'history'))
            }
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              activeSubPanel === 'history'
                ? 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-300'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            History ({historyEntries.length})
          </button>

          <button
            type="button"
            onClick={() => void handleCopySelection()}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Copy className="h-3.5 w-3.5" />
            {copyFeedback ?? 'Copy'}
          </button>

          <button
            type="button"
            onClick={handleClear}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>

          <button
            type="button"
            onClick={handleReconnect}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reconnect
          </button>
        </div>
      </div>

      {/* Optional Tools or History Inspection Drawer */}
      {activeSubPanel === 'tools' && terminalStatus ? (
        <div className="border-b border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
            <span>
              Active Driver: <strong className="text-slate-900 dark:text-slate-100">{terminalStatus.driverName}</strong>
            </span>
            <span className="font-mono tabular-nums">
              Timeout {terminalStatus.resourceLimits.maxCommandTimeoutMs} ms · Output cap{' '}
              {Math.round(terminalStatus.resourceLimits.maxOutputBytes / 1024)} KB · AI execution{' '}
              {terminalStatus.aiCommandExecutionEnabled ? 'enabled' : 'disabled'}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {terminalStatus.tools.map((tool) => (
              <div
                key={tool.name}
                className="flex items-start justify-between gap-2 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="min-w-0">
                  <div className="font-mono font-medium text-slate-900 dark:text-slate-100">
                    {tool.name}
                  </div>
                  <div className="text-slate-500 dark:text-slate-400">
                    {tool.availabilityNote}
                  </div>
                </div>
                <span
                  className={`shrink-0 font-medium ${
                    tool.availableInActiveDriver
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {tool.availableInActiveDriver ? 'Ready' : 'Container Only'}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {activeSubPanel === 'history' ? (
        <div className="max-h-56 overflow-y-auto border-b border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
          {historyEntries.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              No commands recorded for this challenge workspace yet.
            </p>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {[...historyEntries].reverse().slice(0, 20).map((entry) => (
                <div key={entry.id} className="flex items-center justify-between gap-4 py-2 text-xs">
                  <div className="min-w-0">
                    <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                      {entry.command}
                    </span>
                    <span className="ml-2 font-mono text-slate-500 dark:text-slate-400">
                      ({entry.cwd})
                    </span>
                  </div>
                  <div className="shrink-0 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    exit {entry.exitCode} · {entry.durationMs} ms
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* Dark Linux xterm.js Canvas */}
      <div className="bg-[#0b111a] p-3">
        <div
          ref={containerRef}
          className="h-80 w-full overflow-hidden"
          aria-label="Isolated workspace Linux terminal"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-2.5 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
        <span>
          Manual workspace inspection only. AI-proposed command execution remains disabled until Stage 4 approval gating.
        </span>
        <span className="font-mono">Up/Down: History · Ctrl+L: Clear · Ctrl+Shift+C: Copy</span>
      </div>
    </section>
  );
}
