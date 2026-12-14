import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  TerminalDriverKind,
  TerminalResourceLimits,
  TerminalToolStatus,
} from '../../../shared/types.js';
import type {
  ExecutionRequest,
  ExecutionRunner,
  ExecutionRunnerOutcome,
  ExecutionRunnerSession,
  NetworkPolicySpec,
  RunnerHealthStatus,
  RunnerSessionConfig,
  WorkspaceSyncBundle,
} from '../../interfaces/executionRunner.js';
import type {
  SandboxCommandOutcome,
  SandboxDriver,
  SandboxSession,
} from '../../interfaces/terminal.js';
import { createOfflineNetworkPolicy } from '../networkPolicy.js';
import { PLANNED_CTF_TOOLS, probeHostToolAvailability } from '../toolAvailability.js';
import {
  auditWorkspaceSymlinks,
  measureWorkspaceBytes,
  resolveConfinedWorkspacePath,
} from '../workspacePathGuard.js';

const NETWORK_TOOLS = new Set([
  'curl',
  'wget',
  'nc',
  'ncat',
  'netcat',
  'ssh',
  'scp',
  'ping',
  'nmap',
]);

const SENSITIVE_ENV_KEYS = new Set([
  'OPENROUTER_API_KEY',
  'TERMINAL_ACCESS_TOKEN',
  'OPENCODE_PASSWORD',
  'MODEL_PROVIDER_CONFIG',
  'GEMINI_API_KEY',
]);

const MAX_COMMAND_LENGTH = 4096;

export interface LinuxProcessSandboxDriverOptions {
  kind?: 'cloud-shell-process' | 'linux-process';
  displayName?: string;
  limits?: TerminalResourceLimits;
  spawnExecutor?: (
    cmd: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
    maxBytes: number,
    signal?: AbortSignal
  ) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
  }>;
}

function extractLeadingCommandTokens(rawCommand: string): string[] {
  return rawCommand
    .split(/[|;&\n\r]+/)
    .map((segment) => segment.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean)
    .map((token) => path.basename(token).toLowerCase());
}

function parseTargetFromNetworkCommand(rawCommand: string): { host: string; port: number } | null {
  // Matches e.g. "nc host port", "nc -v host port", "curl http://host:port"
  const tokens = rawCommand
    .split(/[|;&\n\r]+/)[0]
    ?.trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens || tokens.length === 0) return null;

  const bin = path.basename(tokens[0]).toLowerCase();
  if (bin === 'nc' || bin === 'netcat' || bin === 'ncat') {
    const nonOptions = tokens.slice(1).filter((t) => !t.startsWith('-'));
    if (nonOptions.length >= 2) {
      const host = nonOptions[0];
      const port = Number.parseInt(nonOptions[1], 10);
      if (host && Number.isSafeInteger(port) && port >= 1 && port <= 65535) {
        return { host, port };
      }
    }
  }

  if (bin === 'curl' || bin === 'wget') {
    const urlToken = tokens.slice(1).find((t) => /^https?:\/\//i.test(t));
    if (urlToken) {
      try {
        const u = new URL(urlToken);
        const port = u.port ? Number.parseInt(u.port, 10) : u.protocol === 'https:' ? 443 : 80;
        return { host: u.hostname, port };
      } catch {
        // ignore
      }
    }
  }

  return null;
}

export class LinuxProcessSandboxDriver implements ExecutionRunner, SandboxDriver {
  public readonly kind: TerminalDriverKind;
  public readonly displayName: string;
  public readonly executesHostCommands = true;
  public readonly requiresWorkspaceSync = false;

  private readonly limits: TerminalResourceLimits;
  private readonly runningProcesses = new Map<string, ChildProcess>();
  private readonly customSpawnExecutor?: LinuxProcessSandboxDriverOptions['spawnExecutor'];

  constructor(
    limits: TerminalResourceLimits,
    options: LinuxProcessSandboxDriverOptions = {}
  ) {
    this.limits = limits;
    this.kind = options.kind ?? 'cloud-shell-process';
    this.displayName =
      options.displayName ??
      (this.kind === 'cloud-shell-process'
        ? 'Google Cloud Shell Linux Process'
        : 'Linux Process Sandbox');
    this.customSpawnExecutor = options.spawnExecutor;
  }

  public async isAvailable(): Promise<boolean> {
    return process.platform === 'linux';
  }

  public async healthCheck(): Promise<RunnerHealthStatus> {
    const isLinux = process.platform === 'linux';
    let bashOk = false;
    try {
      await fs.access('/bin/bash');
      bashOk = true;
    } catch {
      bashOk = false;
    }

    return {
      available: isLinux && bashOk,
      driver: this.kind,
      executesHostCommands: true,
      detail:
        isLinux && bashOk
          ? `${this.displayName} ready with /bin/bash process confinement.`
          : 'Host is not Linux or /bin/bash is missing.',
      checkedAt: new Date().toISOString(),
    };
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    return probeHostToolAvailability();
  }

  public getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[] {
    const avail = runnerToolAvailability ?? hostAvailability;
    return PLANNED_CTF_TOOLS.map((tool) => {
      const installed = Boolean(avail[tool.name] ?? hostAvailability[tool.name]);
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled: installed,
        availableInActiveDriver: installed,
        availabilityNote: installed
          ? 'Available for host process execution inside challenge workspace.'
          : 'Not installed on this host environment.',
      };
    });
  }

  public async syncWorkspace(_bundle: WorkspaceSyncBundle): Promise<void> {
    // Local workspace filesystem is already the execution directory.
  }

  public async openSession(config: RunnerSessionConfig): Promise<ExecutionRunnerSession> {
    let workspacePath: string;
    if (config.workspaceSource.kind === 'local-directory') {
      workspacePath = path.resolve(config.workspaceSource.hostPath);
    } else {
      throw new Error('LinuxProcessSandboxDriver requires a local-directory workspace source.');
    }

    await fs.mkdir(workspacePath, { recursive: true });
    const realRoot = await fs.realpath(workspacePath);

    const sessionId = `term_proc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();

    return {
      sessionId,
      challengeId: config.challengeId,
      ownerId: config.ownerId,
      workspacePath: realRoot,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: config.networkPolicy.mode,
      createdAt: now,
      lastActivityAt: now,
    };
  }

  public async createSession(
    challengeId: string,
    workspacePath: string,
    ownerId = 'local-dev',
    networkPolicy?: NetworkPolicySpec
  ): Promise<SandboxSession> {
    return this.openSession({
      challengeId,
      ownerId,
      workspaceSource: { kind: 'local-directory', hostPath: workspacePath },
      networkPolicy: networkPolicy ?? createOfflineNetworkPolicy(),
      limits: this.limits,
    });
  }

  public resizeSession(session: ExecutionRunnerSession, cols: number, rows: number): void {
    session.cols = Math.max(20, Math.min(cols, 240));
    session.rows = Math.max(5, Math.min(rows, 120));
  }

  public resize(session: SandboxSession, cols: number, rows: number): void {
    this.resizeSession(session, cols, rows);
  }

  public cancelSessionCommand(sessionId: string): boolean {
    const child = this.runningProcesses.get(sessionId);
    if (child && !child.killed) {
      try {
        child.kill('SIGINT');
        setTimeout(() => {
          if (!child.killed) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 400);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  public async closeSession(session: ExecutionRunnerSession): Promise<void> {
    this.cancelSessionCommand(session.sessionId);
    this.runningProcesses.delete(session.sessionId);
  }

  public async runCommand(
    session: SandboxSession,
    commandOrRequest: string | ExecutionRequest,
    signal?: AbortSignal
  ): Promise<SandboxCommandOutcome> {
    const request: ExecutionRequest =
      typeof commandOrRequest === 'string'
        ? {
            sessionId: session.sessionId,
            challengeId: session.challengeId,
            command: commandOrRequest,
            virtualCwd: session.virtualCwd,
            limits: this.limits,
            networkPolicy: createOfflineNetworkPolicy(),
          }
        : commandOrRequest;

    const rawCommand = request.command ?? '';
    const trimmed = rawCommand.trim();
    const startMs = Date.now();

    session.lastActivityAt = new Date().toISOString();

    // 1. Empty command
    if (!trimmed) {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
      };
    }

    // 2. Command length check
    if (rawCommand.length > MAX_COMMAND_LENGTH) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Command exceeds maximum permitted length (${MAX_COMMAND_LENGTH} chars).\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
      };
    }

    // 3. Clear command
    if (trimmed === 'clear') {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
        clearScreen: true,
      };
    }

    // 4. Built-in PWD command
    if (trimmed === 'pwd') {
      return {
        exitCode: 0,
        stdout: `${session.virtualCwd}\n`,
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
      };
    }

    // 5. Intercept standalone 'cd' command
    const cdMatch = trimmed.match(/^cd(?:\s+(.*))?$/);
    if (cdMatch) {
      const targetArg = cdMatch[1]?.trim() || '';
      try {
        const dest = targetArg === '' || targetArg === '~' ? '/workspace' : targetArg;
        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          dest
        );

        const st = await fs.stat(resolved.absolutePath);
        if (!st.isDirectory()) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `cd: not a directory: ${targetArg}\n`,
            timedOut: false,
            truncated: false,
            durationMs: Date.now() - startMs,
            virtualCwd: session.virtualCwd,
          };
        }

        session.virtualCwd = resolved.virtualPath;
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
          durationMs: Date.now() - startMs,
          virtualCwd: session.virtualCwd,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid directory';
        return {
          exitCode: 1,
          stdout: '',
          stderr: `cd: ${msg}\n`,
          timedOut: false,
          truncated: false,
          durationMs: Date.now() - startMs,
          virtualCwd: session.virtualCwd,
        };
      }
    }

    // 6. Network Policy validation
    const leadingTokens = extractLeadingCommandTokens(rawCommand);
    const usesNetworkTool = leadingTokens.some((t) => NETWORK_TOOLS.has(t));
    const networkMode = request.networkPolicy?.mode ?? 'offline';

    if (usesNetworkTool) {
      if (networkMode === 'offline') {
        const blockedToken = leadingTokens.find((t) => NETWORK_TOOLS.has(t)) ?? 'network tool';
        return {
          exitCode: 1,
          stdout: '',
          stderr: `[SECURITY] Network blocked: Command "${blockedToken}" is not permitted in offline network mode. Configure an allowed challenge target or enable competition mode.\n`,
          timedOut: false,
          truncated: false,
          durationMs: Date.now() - startMs,
          virtualCwd: session.virtualCwd,
        };
      }

      if (networkMode === 'restricted-competition') {
        const target = parseTargetFromNetworkCommand(rawCommand);
        const allowedTargets = request.networkPolicy?.allowedTargets ?? [];

        if (target) {
          const isAllowed = allowedTargets.some(
            (rule) =>
              rule.host.toLowerCase() === target.host.toLowerCase() && rule.port === target.port
          );
          if (!isAllowed) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: `[SECURITY] Network blocked: Destination "${target.host}:${target.port}" is not in the TERMINAL_ALLOWED_TARGETS allowlist.\n`,
              timedOut: false,
              truncated: false,
              durationMs: Date.now() - startMs,
              virtualCwd: session.virtualCwd,
            };
          }
        } else if (allowedTargets.length === 0) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `[SECURITY] Network blocked: No competition targets are authorized in TERMINAL_ALLOWED_TARGETS.\n`,
            timedOut: false,
            truncated: false,
            durationMs: Date.now() - startMs,
            virtualCwd: session.virtualCwd,
          };
        }
      }
    }

    // 7. Resolve Host Working Directory confined to workspace
    let hostCwd: string;
    try {
      const resolved = await resolveConfinedWorkspacePath(
        session.workspacePath,
        session.virtualCwd,
        '.'
      );
      hostCwd = resolved.absolutePath;
    } catch {
      hostCwd = session.workspacePath;
      session.virtualCwd = '/workspace';
    }

    // 8. Sanitize Environment (strip all API keys and secrets)
    const sanitizedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (SENSITIVE_ENV_KEYS.has(k) || k.startsWith('PROVIDER_API_KEY_')) {
        continue;
      }
      sanitizedEnv[k] = v;
    }
    sanitizedEnv.HOME = session.workspacePath;
    sanitizedEnv.USER = 'ctf-player';
    sanitizedEnv.LOGNAME = 'ctf-player';
    sanitizedEnv.TERM = 'xterm-256color';
    sanitizedEnv.LANG = 'C.UTF-8';
    sanitizedEnv.LC_ALL = 'C.UTF-8';
    sanitizedEnv.PWD = hostCwd;

    // Sentinel script for post-command working directory tracking
    const wrappedBashScript = [
      rawCommand,
      '__PICO_EXIT__=$?',
      '__PICO_PWD__=$(pwd -P 2>/dev/null)',
      'printf "\n__PICO_SENTINEL_CWD__:%s\n" "$__PICO_PWD__"',
      'exit $__PICO_EXIT__',
    ].join('\n');

    const timeoutMs = request.limits.maxCommandTimeoutMs;
    const maxOutputBytes = request.limits.maxOutputBytes;

    let executionResult: {
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      truncated: boolean;
    };

    if (this.customSpawnExecutor) {
      executionResult = await this.customSpawnExecutor(
        '/bin/bash',
        ['-c', wrappedBashScript],
        hostCwd,
        sanitizedEnv,
        timeoutMs,
        maxOutputBytes,
        signal
      );
    } else {
      executionResult = await new Promise((resolve) => {
        let timedOut = false;
        let truncated = false;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let totalBytes = 0;

        const child = spawn('/bin/bash', ['-c', wrappedBashScript], {
          cwd: hostCwd,
          env: sanitizedEnv,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        this.runningProcesses.set(session.sessionId, child);

        const onAbort = () => {
          timedOut = true;
          try {
            child.kill('SIGINT');
            setTimeout(() => {
              if (!child.killed) {
                try {
                  child.kill('SIGKILL');
                } catch {
                  // ignore
                }
              }
            }, 300);
          } catch {
            // ignore
          }
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, timeoutMs);

        const collect = (target: Buffer[], chunk: Buffer) => {
          const cap = maxOutputBytes + 1024;
          if (totalBytes >= cap) {
            truncated = true;
            return;
          }
          const remaining = cap - totalBytes;
          const slice = chunk.subarray(0, remaining);
          target.push(slice);
          totalBytes += slice.byteLength;
          if (chunk.byteLength > remaining) {
            truncated = true;
          }
        };

        child.stdout?.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
        child.stderr?.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));

        child.on('error', (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.runningProcesses.delete(session.sessionId);
          resolve({
            exitCode: 1,
            stdout: '',
            stderr: `Process spawn error: ${err.message}\n`,
            timedOut: false,
            truncated: false,
          });
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.runningProcesses.delete(session.sessionId);
          resolve({
            exitCode: timedOut ? 124 : (code ?? 0),
            stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
            stderr: timedOut
              ? `Command execution timed out after ${timeoutMs}ms.\n`
              : Buffer.concat(stderrChunks).toString('utf-8'),
            timedOut,
            truncated,
          });
        });
      });
    }

    // 9. Parse and extract CWD sentinel from stdout
    let cleanedStdout = executionResult.stdout;
    const sentinelMatch = cleanedStdout.match(/\n__PICO_SENTINEL_CWD__:(.*?)(?:\n|$)/);

    if (sentinelMatch) {
      const reportedHostPwd = sentinelMatch[1]?.trim();
      cleanedStdout = cleanedStdout.replace(/\n__PICO_SENTINEL_CWD__:.*?(?:\n|$)/, '');

      if (reportedHostPwd) {
        try {
          const realRoot = await fs.realpath(session.workspacePath);
          const realTarget = await fs.realpath(reportedHostPwd);
          if (realTarget === realRoot) {
            session.virtualCwd = '/workspace';
          } else if (realTarget.startsWith(realRoot + path.sep)) {
            const rel = path.relative(realRoot, realTarget).split(path.sep).join('/');
            session.virtualCwd = `/workspace/${rel}`;
          } else {
            // Traversed outside workspace; clamp back to /workspace
            session.virtualCwd = '/workspace';
          }
        } catch {
          // If directory resolution fails, maintain current virtual CWD
        }
      }
    }

    return {
      exitCode: executionResult.exitCode,
      stdout: cleanedStdout,
      stderr: executionResult.stderr,
      timedOut: executionResult.timedOut,
      truncated: executionResult.truncated,
      durationMs: Date.now() - startMs,
      virtualCwd: session.virtualCwd,
    };
  }
}
