import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  TerminalResourceLimits,
  TerminalToolStatus,
  WslEnvironmentReport,
} from '../../../shared/types.js';
import { detectWslEnvironment, toWslMountPath, type WslDetectorOptions } from '../../config/wslDetector.js';
import type {
  ExecutionRequest,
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
import { PLANNED_CTF_TOOLS } from '../toolAvailability.js';
import {
  auditWorkspaceSymlinks,
  measureWorkspaceBytes,
  resolveConfinedWorkspacePath,
} from '../workspacePathGuard.js';

const NETWORK_TOOLS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'ping', 'nmap']);
const MAX_COMMAND_LENGTH = 2048;

export interface WslCommandSpawnSpec {
  executable: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
}

export type WslSpawnExecutor = (
  spec: WslCommandSpawnSpec,
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal
) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}>;

export interface Wsl2SandboxDriverOptions {
  detectorOptions?: WslDetectorOptions;
  spawnExecutor?: WslSpawnExecutor;
}

function clampWorkspaceVirtualCwd(rawCwd: string, fallback: string): string {
  const cleaned = rawCwd.trim();
  if (cleaned === '/workspace' || cleaned.startsWith('/workspace/')) {
    return cleaned;
  }
  return fallback;
}

function extractLeadingCommandTokens(rawCommand: string): string[] {
  return rawCommand
    .split(/[|;&\n\r]+/)
    .map((segment) => segment.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean)
    .map((token) => path.basename(token).toLowerCase());
}

async function defaultSpawnExecutor(
  spec: WslCommandSpawnSpec,
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}> {
  return new Promise((resolve) => {
    const child = spawn(spec.executable, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const abortHandler = () => {
      timedOut = true;
      child.kill('SIGKILL');
    };
    if (signal) {
      if (signal.aborted) {
        abortHandler();
      } else {
        signal.addEventListener('abort', abortHandler, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    const collect = (target: Buffer[], chunk: Buffer) => {
      const cap = maxOutputBytes + 512; // headroom for CWD sentinel line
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

    child.stdout.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: `WSL2 execution error: ${err.message}\n`,
        timedOut: false,
        truncated: false,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: timedOut
          ? `WSL2 command execution timed out after ${timeoutMs}ms.\n`
          : Buffer.concat(stderrChunks).toString('utf-8'),
        timedOut,
        truncated,
      });
    });
  });
}

export class Wsl2SandboxDriver implements SandboxDriver {
  public readonly kind = 'wsl2-ubuntu' as const;
  public readonly displayName = 'WSL2 Ubuntu Sandbox (Workspace-Confined)';
  public readonly executesHostCommands = true;
  public readonly requiresWorkspaceSync = false;

  private readonly limits: TerminalResourceLimits;
  private readonly detectorOptions: WslDetectorOptions;
  private readonly spawnExecutor: WslSpawnExecutor;
  private lastReport: WslEnvironmentReport | null = null;

  constructor(limits: TerminalResourceLimits, options: Wsl2SandboxDriverOptions = {}) {
    this.limits = limits;
    this.detectorOptions = options.detectorOptions ?? {};
    this.spawnExecutor = options.spawnExecutor ?? defaultSpawnExecutor;
  }

  public async detect(forceRefresh = false): Promise<WslEnvironmentReport> {
    if (!forceRefresh && this.lastReport) {
      return this.lastReport;
    }
    const report = await detectWslEnvironment(this.detectorOptions);
    this.lastReport = report;
    return report;
  }

  public getLastReport(): WslEnvironmentReport | null {
    return this.lastReport;
  }

  public async isAvailable(): Promise<boolean> {
    const report = await this.detect(true);
    return Boolean(
      report.wsl2Detected &&
        report.ubuntuDetected &&
        report.backendValidated &&
        report.selectedDistro
    );
  }

  public async healthCheck(): Promise<RunnerHealthStatus> {
    const report = await this.detect(true);
    const available = Boolean(
      report.wsl2Detected &&
        report.ubuntuDetected &&
        report.backendValidated &&
        report.selectedDistro
    );
    return {
      available,
      driver: this.kind,
      executesHostCommands: true,
      detail: report.validationReason,
      checkedAt: report.checkedAt,
    };
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    const report = await this.detect(true);
    return { ...report.utilities };
  }

  public async syncWorkspace(_bundle: WorkspaceSyncBundle): Promise<void> {
    // WSL2 reads the confined challenge workspace directory directly via /mnt/... or local WSL mount
  }

  public async openSession(config: RunnerSessionConfig): Promise<SandboxSession> {
    if (config.workspaceSource.kind !== 'local-directory') {
      throw new Error('Wsl2SandboxDriver requires a local-directory workspace source.');
    }
    return this.createSession(
      config.challengeId,
      config.workspaceSource.hostPath,
      config.ownerId,
      config.networkPolicy
    );
  }

  public async createSession(
    challengeId: string,
    workspacePath: string,
    ownerId = 'local-dev',
    networkPolicy: NetworkPolicySpec = createOfflineNetworkPolicy()
  ): Promise<SandboxSession> {
    const report = await this.detect();
    if (!report.wsl2Detected || !report.ubuntuDetected || !report.backendValidated || !report.selectedDistro) {
      throw new Error(`WSL2 Ubuntu terminal backend is not validated: ${report.validationReason}`);
    }

    if (networkPolicy.mode !== 'offline') {
      throw new Error(
        'WSL2 Ubuntu terminal enforces offline network restriction by default. External target access is disabled.'
      );
    }

    const symlinkAudit = await auditWorkspaceSymlinks(workspacePath, {
      removeBlockedSymlinks: true,
    });
    if (!symlinkAudit.clean) {
      throw new Error(
        `Workspace blocked symlinks quarantined: ${symlinkAudit.blockedPaths.join(', ')}`
      );
    }

    const now = new Date().toISOString();
    return {
      sessionId: `wsl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      challengeId,
      ownerId,
      workspacePath,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: networkPolicy.mode,
      createdAt: now,
      lastActivityAt: now,
    };
  }

  public resize(session: SandboxSession, cols: number, rows: number): void {
    session.cols = Math.max(20, Math.min(300, Math.floor(cols)));
    session.rows = Math.max(5, Math.min(120, Math.floor(rows)));
  }

  public resizeSession(session: SandboxSession, cols: number, rows: number): void {
    this.resize(session, cols, rows);
  }

  public async closeSession(_session: SandboxSession): Promise<void> {
    // Commands run as bounded per-invocation WSL invocations; no daemon container left running
  }

  public getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[] {
    const probed = runnerToolAvailability ?? this.lastReport?.utilities;
    const distro = this.lastReport?.selectedDistro ?? 'Ubuntu';
    const ready = Boolean(this.lastReport?.backendValidated);

    return PLANNED_CTF_TOOLS.map((tool) => {
      const installed = probed ? Boolean(probed[tool.name]) : false;
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled: Boolean(hostAvailability[tool.name]),
        availableInActiveDriver: ready && installed,
        availabilityNote: ready
          ? installed
            ? `Verified inside WSL2 (${distro})`
            : `Not installed inside WSL2 (${distro}); run: sudo apt-get install ${tool.binary}`
          : 'WSL2 Ubuntu backend is not active on this host',
      };
    });
  }

  public buildExecutionSpec(params: {
    report: WslEnvironmentReport;
    hostWorkspaceRoot: string;
    hostCwd: string;
    virtualCwd: string;
    command: string;
    cols: number;
    rows: number;
    cwdNonce: string;
  }): WslCommandSpawnSpec {
    const wslRoot = toWslMountPath(params.hostWorkspaceRoot);
    const wslCwd = toWslMountPath(params.hostCwd);
    if (!wslRoot || !wslCwd) {
      throw new Error('Unable to translate challenge workspace path into WSL2 mount path.');
    }

    const wrappedScript = [
      `__PICO_ROOT=${JSON.stringify(wslRoot)}`,
      `cd ${JSON.stringify(wslCwd)} || exit 1`,
      'export HOME="$__PICO_ROOT"',
      'export NETWORK_ACCESS=disabled',
      'export HTTP_PROXY="" HTTPS_PROXY="" ALL_PROXY="" http_proxy="" https_proxy="" all_proxy=""',
      'unset OPENROUTER_API_KEY GEMINI_API_KEY TERMINAL_ACCESS_TOKEN OPENCODE_PASSWORD MODEL_PROVIDER_CONFIG',
      'for __pico_v in $(env | cut -d= -f1 | grep "^PROVIDER_API_KEY_" || true); do unset "$__pico_v"; done',
      params.command,
      '__pico_ec=$?',
      '__pico_pwd="$(pwd -P)"',
      'case "$__pico_pwd" in',
      '  "$__PICO_ROOT") __pico_rel="/workspace" ;;',
      '  "$__PICO_ROOT"/*) __pico_rel="/workspace/${__pico_pwd#"$__PICO_ROOT"/}" ;;',
      '  *) __pico_rel="/workspace" ;;',
      'esac',
      `printf '\\n__PICO_WSL_CWD_${params.cwdNonce}__:%s\\n' "$__pico_rel"`,
      'exit "$__pico_ec"',
    ].join('\n');

    const safeEnv: Record<string, string> = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      TERM: 'xterm-256color',
      COLUMNS: String(params.cols),
      LINES: String(params.rows),
      WSLENV: '',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    };

    if (!params.report.runningInsideWsl && params.report.selectedDistro) {
      return {
        executable: 'wsl.exe',
        args: ['-d', params.report.selectedDistro, '--cd', wslCwd, '--', '/bin/sh', '-c', wrappedScript],
        env: safeEnv,
      };
    }

    return {
      executable: '/bin/sh',
      args: ['-c', wrappedScript],
      cwd: params.hostCwd,
      env: safeEnv,
    };
  }

  public async runCommand(
    session: SandboxSession,
    commandOrRequest: string | ExecutionRequest,
    signal?: AbortSignal
  ): Promise<SandboxCommandOutcome> {
    const start = Date.now();
    const rawCommand =
      typeof commandOrRequest === 'string' ? commandOrRequest : commandOrRequest.command;
    const effectiveTimeoutMs =
      typeof commandOrRequest === 'string'
        ? this.limits.maxCommandTimeoutMs
        : Math.min(this.limits.maxCommandTimeoutMs, commandOrRequest.limits.maxCommandTimeoutMs);

    session.lastActivityAt = new Date().toISOString();
    const trimmed = rawCommand.trim();

    if (signal?.aborted) {
      return {
        exitCode: 124,
        stdout: '',
        stderr: 'Command execution aborted.\n',
        timedOut: true,
        truncated: false,
        durationMs: 0,
        virtualCwd: session.virtualCwd,
      };
    }

    if (!trimmed) {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: 0,
        virtualCwd: session.virtualCwd,
      };
    }

    if (trimmed.length > MAX_COMMAND_LENGTH) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `Command exceeds maximum length of ${MAX_COMMAND_LENGTH} characters.\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    const report = await this.detect();
    if (!report.wsl2Detected || !report.ubuntuDetected || !report.backendValidated) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `WSL2 Ubuntu backend unavailable: ${report.validationReason}\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    // Enforce offline network restriction before spawning WSL
    const leadingCmds = extractLeadingCommandTokens(trimmed);
    const blockedNetTool = leadingCmds.find((cmd) => NETWORK_TOOLS.has(cmd));
    if (blockedNetTool && session.networkMode === 'offline') {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Network restricted: "${blockedNetTool}" is blocked in the offline WSL2 workspace.\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    if (trimmed === 'clear') {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
        clearScreen: true,
      };
    }

    const preAudit = await auditWorkspaceSymlinks(session.workspacePath, {
      removeBlockedSymlinks: true,
    });
    if (!preAudit.clean) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Blocked workspace symlink(s): ${preAudit.blockedPaths.join(', ')}\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    const currentBytes = await measureWorkspaceBytes(session.workspacePath);
    if (currentBytes > this.limits.maxWorkspaceBytes) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Workspace disk quota exceeded (${currentBytes} > ${this.limits.maxWorkspaceBytes} bytes).\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    const resolvedCwd = await resolveConfinedWorkspacePath(
      session.workspacePath,
      session.virtualCwd,
      '.'
    );
    const cwdStat = await fs.stat(resolvedCwd.absolutePath).catch(() => null);
    const activeHostCwd = cwdStat?.isDirectory() ? resolvedCwd.absolutePath : session.workspacePath;

    const cwdNonce = crypto.randomBytes(8).toString('hex');
    const sentinelPrefix = `__PICO_WSL_CWD_${cwdNonce}__:`;
    const spawnSpec = this.buildExecutionSpec({
      report,
      hostWorkspaceRoot: session.workspacePath,
      hostCwd: activeHostCwd,
      virtualCwd: session.virtualCwd,
      command: trimmed,
      cols: session.cols,
      rows: session.rows,
      cwdNonce,
    });

    const outcome = await this.spawnExecutor(
      spawnSpec,
      effectiveTimeoutMs,
      this.limits.maxOutputBytes,
      signal
    );

    let rawStdout = outcome.stdout;
    const sentinelIdx = rawStdout.lastIndexOf(sentinelPrefix);
    if (sentinelIdx !== -1) {
      const after = rawStdout.slice(sentinelIdx + sentinelPrefix.length);
      const nextNewline = after.indexOf('\n');
      const reportedCwd = (nextNewline === -1 ? after : after.slice(0, nextNewline)).trim();
      session.virtualCwd = clampWorkspaceVirtualCwd(reportedCwd, session.virtualCwd);
      rawStdout = rawStdout.slice(0, sentinelIdx).replace(/\n$/, '') + (sentinelIdx > 0 ? '\n' : '');
    }

    let truncated = outcome.truncated;
    const outBuf = Buffer.from(rawStdout, 'utf-8');
    if (outBuf.byteLength > this.limits.maxOutputBytes) {
      truncated = true;
      rawStdout =
        outBuf.subarray(0, this.limits.maxOutputBytes).toString('utf-8') +
        `\n[output truncated at ${Math.round(this.limits.maxOutputBytes / 1024)} KB limit]\n`;
    }

    await auditWorkspaceSymlinks(session.workspacePath, {
      removeBlockedSymlinks: true,
    }).catch(() => {});

    return {
      exitCode: outcome.exitCode,
      stdout: rawStdout,
      stderr: outcome.stderr,
      timedOut: outcome.timedOut,
      truncated,
      durationMs: Date.now() - start,
      virtualCwd: session.virtualCwd,
    };
  }
}
