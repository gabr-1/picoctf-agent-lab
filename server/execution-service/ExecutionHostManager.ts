import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ExecutionIsolationStatus,
  ExecutionRecordStatus,
  ExecutionServiceExecutionRecord,
  ExecutionServiceFileReadResponse,
  HostEnvironmentReport,
  NetworkPolicyMode,
  TerminalDriverKind,
  TerminalResourceLimits,
  TerminalToolStatus,
  TerminalToolsSummary,
} from '../../shared/types.js';
import {
  detectHostEnvironment,
  type HostDetectorOptions,
} from '../config/hostEnvironmentDetector.js';
import type {
  ExecutionRequest,
  ExecutionRunnerSession,
  NetworkPolicySpec,
} from '../interfaces/executionRunner.js';
import { LinuxProcessSandboxDriver } from '../terminal/drivers/LinuxProcessSandboxDriver.js';
import { PreviewSandboxDriver } from '../terminal/drivers/PreviewSandboxDriver.js';
import { createOfflineNetworkPolicy } from '../terminal/networkPolicy.js';
import {
  categorizeToolStatuses,
  probeHostToolAvailability,
} from '../terminal/toolAvailability.js';
import {
  auditWorkspaceSymlinks,
  measureWorkspaceBytes,
  resolveConfinedWorkspacePath,
} from '../terminal/workspacePathGuard.js';
import { DEFAULT_TERMINAL_RESOURCE_LIMITS } from '../terminal/SandboxTerminalService.js';

export interface ExecutionHostManagerOptions {
  dataDir?: string;
  workspacesRoot?: string;
  limits?: Partial<TerminalResourceLimits>;
  hostDetectorOptions?: HostDetectorOptions;
}

export class ExecutionHostManager {
  private readonly dataDir: string;
  private readonly workspacesRoot: string;
  private readonly limits: TerminalResourceLimits;
  private readonly hostDetectorOptions?: HostDetectorOptions;

  private hostEnvironment: HostEnvironmentReport | null = null;
  private driver: LinuxProcessSandboxDriver | PreviewSandboxDriver;
  private hostTools: Record<string, boolean> = {};
  private readonly sessions = new Map<string, ExecutionRunnerSession>();
  private readonly executions = new Map<string, ExecutionServiceExecutionRecord>();
  private readonly activeSessionExecutions = new Map<string, string>();

  constructor(options: ExecutionHostManagerOptions = {}) {
    this.dataDir = path.resolve(
      options.dataDir ?? process.env.DATA_DIR ?? path.join(process.cwd(), 'data')
    );
    this.workspacesRoot = path.resolve(
      options.workspacesRoot ?? path.join(this.dataDir, 'workspaces')
    );
    this.limits = {
      ...DEFAULT_TERMINAL_RESOURCE_LIMITS,
      ...options.limits,
    };
    this.hostDetectorOptions = options.hostDetectorOptions;

    const isLinux = process.platform === 'linux';
    const isCloudShell =
      process.env.CLOUD_SHELL === 'true' ||
      Boolean(process.env.DEVSHELL_PROJECT_ID?.trim()) ||
      process.env.GOOGLE_CLOUD_SHELL === 'true';

    if (isLinux) {
      this.driver = new LinuxProcessSandboxDriver(this.limits, {
        kind: isCloudShell ? 'cloud-shell-process' : 'linux-process',
        displayName: isCloudShell
          ? 'Google Cloud Shell Linux Process'
          : 'Linux Process Sandbox',
      });
    } else {
      this.driver = new PreviewSandboxDriver(this.limits);
    }
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.workspacesRoot, { recursive: true });
    this.hostTools = await probeHostToolAvailability();
    this.hostEnvironment = await detectHostEnvironment({
      ...this.hostDetectorOptions,
      workspacesRoot: this.workspacesRoot,
    });

    const isCloudShell = Boolean(this.hostEnvironment?.isCloudShell);
    if (process.platform === 'linux') {
      this.driver = new LinuxProcessSandboxDriver(this.limits, {
        kind: isCloudShell ? 'cloud-shell-process' : 'linux-process',
        displayName: isCloudShell
          ? 'Google Cloud Shell Linux Process'
          : 'Linux Process Sandbox',
      });
    }
  }

  public getHostEnvironment(): HostEnvironmentReport | null {
    return this.hostEnvironment;
  }

  public getDriverKind(): TerminalDriverKind {
    return this.driver.kind;
  }

  public getDriverDisplayName(): string {
    return this.driver.displayName;
  }

  public executesRealLinuxProcesses(): boolean {
    return this.driver.executesHostCommands && process.platform === 'linux';
  }

  public getIsolationStatus(): ExecutionIsolationStatus {
    return this.hostEnvironment?.isolation ?? {
      level: 'virtual-sandbox',
      osSandboxed: false,
      ptySupported: false,
      summary: 'Virtual preview sandbox.',
      enforcedControls: [],
      limitations: [],
    };
  }

  public async getTools(): Promise<{
    tools: TerminalToolStatus[];
    toolSummary: TerminalToolsSummary;
  }> {
    const avail = await this.driver.probeTools();
    const toolStatuses = this.driver.getToolStatuses(this.hostTools, avail);
    const summary = categorizeToolStatuses(toolStatuses);
    return { tools: toolStatuses, toolSummary: summary };
  }

  public async getHealth() {
    const isCloudShell = Boolean(this.hostEnvironment?.isCloudShell);
    const isContainer = Boolean(this.hostEnvironment?.isContainer);

    return {
      status: 'ok' as const,
      service: 'picoctf-execution-service' as const,
      version: '1.0.0',
      driver: this.driver.kind,
      driverDisplayName: this.driver.displayName,
      executesRealLinuxProcesses: this.executesRealLinuxProcesses(),
      runtimeOs: this.hostEnvironment?.osRelease ?? process.platform,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      isCloudShell,
      isContainer,
      networkMode: 'offline' as NetworkPolicyMode,
      checkedAt: new Date().toISOString(),
    };
  }

  public async runVerificationTest(testCommand?: string): Promise<{
    ok: boolean;
    driver: TerminalDriverKind;
    stdout: string;
    stderr: string;
    exitCode: number;
    durationMs: number;
    verifiedRealLinux: boolean;
  }> {
    const testDir = path.join(this.workspacesRoot, '__test__');
    await fs.mkdir(testDir, { recursive: true });

    const session: ExecutionRunnerSession = {
      sessionId: `test_${crypto.randomUUID().slice(0, 8)}`,
      challengeId: '__test__',
      ownerId: 'system-verifier',
      workspacePath: testDir,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: 'offline',
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    };

    const cmdToRun = testCommand?.trim() || (process.platform === 'linux' ? 'pwd' : 'help');
    const start = Date.now();

    try {
      const outcome = await this.driver.runCommand(session, {
        sessionId: session.sessionId,
        challengeId: '__test__',
        command: cmdToRun,
        virtualCwd: '/workspace',
        limits: {
          ...this.limits,
          maxCommandTimeoutMs: 5000,
        },
        networkPolicy: createOfflineNetworkPolicy(),
      });

      const verifiedRealLinux =
        this.executesRealLinuxProcesses() &&
        outcome.exitCode === 0 &&
        process.platform === 'linux';

      return {
        ok: outcome.exitCode === 0,
        driver: this.driver.kind,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        exitCode: outcome.exitCode,
        durationMs: Date.now() - start,
        verifiedRealLinux,
      };
    } finally {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  public async resolveChallengeWorkspace(challengeId: string): Promise<string> {
    if (!challengeId || challengeId.includes('..') || challengeId.includes('/') || challengeId.includes('\\')) {
      throw new Error('Invalid challengeId: path traversal blocked.');
    }
    const targetPath = path.join(this.workspacesRoot, challengeId);
    await fs.mkdir(targetPath, { recursive: true });
    return targetPath;
  }

  public async syncWorkspace(params: {
    challengeId: string;
    files: Array<{
      relativePath: string;
      contentBase64?: string;
      sizeBytes: number;
      sha256?: string;
    }>;
    cleanObsolete?: boolean;
  }): Promise<{
    synced: boolean;
    challengeId: string;
    syncedFilesCount: number;
    totalBytes: number;
    workspacePath: string;
  }> {
    const wsPath = await this.resolveChallengeWorkspace(params.challengeId);

    let syncedFilesCount = 0;
    for (const file of params.files) {
      if (!file.relativePath) continue;

      // Confine path inside workspace
      const resolved = await resolveConfinedWorkspacePath(
        wsPath,
        '/workspace',
        file.relativePath
      );

      await fs.mkdir(path.dirname(resolved.absolutePath), { recursive: true });

      if (file.contentBase64 !== undefined) {
        const buf = Buffer.from(file.contentBase64, 'base64');
        if (file.sha256) {
          const hash = crypto.createHash('sha256').update(buf).digest('hex');
          if (hash.toLowerCase() !== file.sha256.toLowerCase()) {
            throw new Error(`Checksum mismatch for synced file ${file.relativePath}`);
          }
        }
        await fs.writeFile(resolved.absolutePath, buf);
        syncedFilesCount += 1;
      }
    }

    // Audit and sanitize any unsafe symlinks
    await auditWorkspaceSymlinks(wsPath, { removeBlockedSymlinks: true });

    const totalBytes = await measureWorkspaceBytes(wsPath);

    return {
      synced: true,
      challengeId: params.challengeId,
      syncedFilesCount,
      totalBytes,
      workspacePath: wsPath,
    };
  }

  public async listWorkspaceFiles(challengeId: string): Promise<Array<{
    relativePath: string;
    sizeBytes: number;
    mtime: string;
  }>> {
    const wsPath = await this.resolveChallengeWorkspace(challengeId);
    const results: Array<{ relativePath: string; sizeBytes: number; mtime: string }> = [];

    const walk = async (currentDir: string) => {
      const entries = await fs.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const st = await fs.stat(full);
          results.push({
            relativePath: path.relative(wsPath, full).replace(/\\/g, '/'),
            sizeBytes: st.size,
            mtime: st.mtime.toISOString(),
          });
        }
      }
    };

    await walk(wsPath);
    return results;
  }

  public async readWorkspaceFile(
    challengeId: string,
    relativePath: string
  ): Promise<ExecutionServiceFileReadResponse> {
    const wsPath = await this.resolveChallengeWorkspace(challengeId);
    const resolved = await resolveConfinedWorkspacePath(wsPath, '/workspace', relativePath);
    const stat = await fs.stat(resolved.absolutePath);
    if (!stat.isFile()) {
      throw new Error('Requested path is not a regular file.');
    }
    if (stat.size > this.limits.maxFileReadBytes) {
      throw new Error(`File exceeds maxFileReadBytes limit (${this.limits.maxFileReadBytes} bytes).`);
    }
    const buf = await fs.readFile(resolved.absolutePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return {
      challengeId,
      relativePath: path.relative(wsPath, resolved.absolutePath).replace(/\\/g, '/'),
      contentBase64: buf.toString('base64'),
      sizeBytes: buf.byteLength,
      sha256,
    };
  }

  public async deleteWorkspace(challengeId: string): Promise<void> {
    if (!challengeId || challengeId.includes('..') || challengeId.includes('/') || challengeId.includes('\\')) {
      throw new Error('Invalid challengeId: path traversal blocked.');
    }
    const targetPath = path.join(this.workspacesRoot, challengeId);
    await fs.rm(targetPath, { recursive: true, force: true });
  }

  private recordExecution(record: ExecutionServiceExecutionRecord): void {
    this.executions.set(record.executionId, record);
    if (this.executions.size > 250) {
      const oldestKey = this.executions.keys().next().value;
      if (oldestKey) {
        this.executions.delete(oldestKey);
      }
    }
  }

  public getExecution(executionId: string): ExecutionServiceExecutionRecord | null {
    return this.executions.get(executionId) ?? null;
  }

  public async executeCommand(params: {
    challengeId: string;
    sessionId: string;
    command: string;
    args?: string[];
    virtualCwd?: string;
    limits?: Partial<TerminalResourceLimits>;
    networkPolicy?: NetworkPolicySpec;
    approval?: {
      approvalId?: string;
      approved: boolean;
      commandHash?: string;
      proposedByRole?: string;
    };
    onOutput?: (stream: 'stdout' | 'stderr', data: string) => void;
  }) {
    const { challengeId, sessionId, command, args } = params;

    if (!challengeId) {
      throw new Error('Missing challengeId.');
    }
    if (!sessionId) {
      throw new Error('Missing sessionId.');
    }
    if (!command || typeof command !== 'string' || !command.trim()) {
      throw new Error('Missing or invalid command.');
    }
    if (args !== undefined) {
      if (!Array.isArray(args) || args.length > 64) {
        throw new Error('Invalid args: expected string array with at most 64 items.');
      }
      for (const item of args) {
        if (typeof item !== 'string' || item.length > 2048 || /[\r\n\0]/.test(item)) {
          throw new Error('Invalid argument item in args array.');
        }
      }
    }

    // Enforce mandatory approval validation on all execution requests
    if (!params.approval || params.approval.approved !== true) {
      throw new Error('Explicit command approval (approval.approved = true) is required.');
    }

    if (params.approval.commandHash) {
      const hashFull = crypto
        .createHash('sha256')
        .update(
          args && args.length > 0 ? `${command.trim()} ${args.join(' ')}` : command.trim()
        )
        .digest('hex');
      const hashBase = crypto.createHash('sha256').update(command.trim()).digest('hex');
      const provided = params.approval.commandHash.toLowerCase();
      if (provided !== hashFull && provided !== hashBase) {
        throw new Error('Command approval hash mismatch: command does not match approved digest.');
      }
    }

    const wsPath = await this.resolveChallengeWorkspace(challengeId);

    // Get or create session
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        challengeId,
        ownerId: 'execution-client',
        workspacePath: wsPath,
        virtualCwd: params.virtualCwd || '/workspace',
        cols: 80,
        rows: 24,
        networkMode: params.networkPolicy?.mode ?? 'offline',
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      };
      this.sessions.set(sessionId, session);
    } else {
      session.lastActivityAt = new Date().toISOString();
      if (params.virtualCwd) {
        session.virtualCwd = params.virtualCwd;
      }
    }

    const effectiveLimits: TerminalResourceLimits = {
      ...this.limits,
      ...params.limits,
    };

    const effectivePolicy: NetworkPolicySpec =
      params.networkPolicy ?? createOfflineNetworkPolicy();

    const executionId = `exec_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record: ExecutionServiceExecutionRecord = {
      executionId,
      sessionId,
      challengeId,
      status: 'running',
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      truncated: false,
      durationMs: 0,
      virtualCwd: session.virtualCwd,
      startedAt: new Date().toISOString(),
    };
    this.recordExecution(record);
    this.activeSessionExecutions.set(sessionId, executionId);

    const previewSafeCommand =
      args && args.length > 0 && !(this.driver instanceof LinuxProcessSandboxDriver)
        ? [command.trim(), ...args.map((a) => `'${a.replace(/'/g, "\\'")}'`)].join(' ')
        : command;

    const request: ExecutionRequest = {
      sessionId,
      challengeId,
      command: previewSafeCommand,
      ...(args !== undefined ? { args } : {}),
      virtualCwd: session.virtualCwd,
      limits: effectiveLimits,
      networkPolicy: effectivePolicy,
      ...(params.approval.approvalId ? { approvalId: params.approval.approvalId } : {}),
      approval: params.approval,
      onOutput: (stream, data) => {
        if (stream === 'stdout') {
          if (record.stdout.length < effectiveLimits.maxOutputBytes) {
            record.stdout += data;
          }
        } else {
          if (record.stderr.length < effectiveLimits.maxOutputBytes) {
            record.stderr += data;
          }
        }
        params.onOutput?.(stream, data);
      },
    };

    try {
      const outcome = await this.driver.runCommand(session, request);
      session.virtualCwd = outcome.virtualCwd;

      const finalStatus: ExecutionRecordStatus =
        record.status === 'cancelled'
          ? 'cancelled'
          : outcome.timedOut
            ? 'timed_out'
            : outcome.exitCode === 0
              ? 'completed'
              : 'failed';

      record.status = finalStatus;
      record.exitCode = outcome.exitCode;
      record.stdout = outcome.stdout;
      record.stderr = outcome.stderr;
      record.timedOut = outcome.timedOut;
      record.truncated = outcome.truncated;
      record.durationMs = outcome.durationMs;
      record.virtualCwd = outcome.virtualCwd;
      record.completedAt = new Date().toISOString();

      return {
        executionId,
        sessionId,
        challengeId,
        status: finalStatus,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        timedOut: outcome.timedOut,
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
        virtualCwd: outcome.virtualCwd,
        clearScreen: outcome.clearScreen,
        streamed: outcome.streamed,
      };
    } catch (err) {
      record.status = record.status === 'cancelled' ? 'cancelled' : 'failed';
      record.stderr = err instanceof Error ? err.message : 'Execution error';
      record.completedAt = new Date().toISOString();
      throw err;
    } finally {
      if (this.activeSessionExecutions.get(sessionId) === executionId) {
        this.activeSessionExecutions.delete(sessionId);
      }
    }
  }

  public cancelExecution(sessionId: string): boolean {
    const activeExecId = this.activeSessionExecutions.get(sessionId);
    if (this.driver instanceof LinuxProcessSandboxDriver) {
      const cancelled = this.driver.cancelSessionCommand(sessionId);
      if (cancelled && activeExecId) {
        const rec = this.executions.get(activeExecId);
        if (rec && rec.status === 'running') {
          rec.status = 'cancelled';
        }
      }
      return cancelled;
    }
    return false;
  }

  public cancelExecutionById(executionId: string): boolean {
    const rec = this.executions.get(executionId);
    if (!rec || rec.status !== 'running') {
      return false;
    }
    const cancelled = this.cancelExecution(rec.sessionId);
    if (cancelled) {
      rec.status = 'cancelled';
    }
    return cancelled;
  }

  public async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.sessions.delete(sessionId);
      await this.driver.closeSession(session).catch(() => {});
    }
  }

  public async shutdown(): Promise<void> {
    const sessions = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(sessions.map((s) => this.driver.closeSession(s).catch(() => {})));
  }
}
