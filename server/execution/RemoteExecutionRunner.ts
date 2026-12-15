import crypto from 'node:crypto';
import type {
  TerminalDriverKind,
  TerminalToolStatus,
} from '../../shared/types.js';
import type {
  ExecutionRequest,
  ExecutionRunner,
  ExecutionRunnerSession,
  NetworkPolicySpec,
  RunnerHealthStatus,
  RunnerSessionConfig,
  WorkspaceSyncBundle,
} from '../interfaces/executionRunner.js';
import type {
  SandboxCommandOutcome,
  SandboxDriver,
  SandboxSession,
} from '../interfaces/terminal.js';
import { createOfflineNetworkPolicy } from '../terminal/networkPolicy.js';
import { PLANNED_CTF_TOOLS } from '../terminal/toolAvailability.js';
import { RemoteExecutionClient } from './RemoteExecutionClient.js';

export interface RemoteExecutionRunnerOptions {
  client?: RemoteExecutionClient;
  serviceUrl?: string;
  token?: string;
}

export class RemoteExecutionRunner implements ExecutionRunner, SandboxDriver {
  public readonly requiresWorkspaceSync = true;
  private readonly client: RemoteExecutionClient;

  public get executesHostCommands(): boolean {
    const report = this.client.getLastReport();
    return report?.state === 'CONNECTED' && Boolean(report.executesRealLinuxProcesses);
  }

  constructor(options: RemoteExecutionRunnerOptions = {}) {
    this.client =
      options.client ??
      new RemoteExecutionClient({
        serviceUrl: options.serviceUrl,
        token: options.token,
      });
  }

  public getClient(): RemoteExecutionClient {
    return this.client;
  }

  public get kind(): TerminalDriverKind {
    const report = this.client.getLastReport();
    if (report?.state === 'CONNECTED') {
      return report.driver;
    }
    return 'remote-sandbox';
  }

  public get displayName(): string {
    const report = this.client.getLastReport();
    if (report?.state === 'CONNECTED') {
      return `Remote ${report.driverDisplayName}`;
    }
    return 'Remote Linux Execution Service';
  }

  public async isAvailable(): Promise<boolean> {
    const report = await this.client.checkConnection();
    return report.state === 'CONNECTED';
  }

  public async healthCheck(): Promise<RunnerHealthStatus> {
    const report = await this.client.checkConnection();
    return {
      available: report.state === 'CONNECTED',
      driver: report.driver,
      executesHostCommands: report.executesRealLinuxProcesses,
      detail: report.statusDetail,
      checkedAt: report.lastCheckedAt,
    };
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    return this.client.probeTools();
  }

  public getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[] {
    const report = this.client.getLastReport();
    if (report?.state === 'CONNECTED' && report.tools.length > 0) {
      return report.tools;
    }

    const avail = runnerToolAvailability ?? hostAvailability;
    return PLANNED_CTF_TOOLS.map((tool) => {
      const installed = Boolean(avail[tool.name]);
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled: installed,
        availableInActiveDriver: installed,
        status: installed ? ('installed' as const) : ('missing' as const),
        availabilityNote: installed
          ? 'Available on remote Linux execution service.'
          : 'Not installed on remote execution host.',
      };
    });
  }

  public async syncWorkspace(bundle: WorkspaceSyncBundle): Promise<void> {
    await this.client.syncWorkspace(bundle);
  }

  public async openSession(config: RunnerSessionConfig): Promise<ExecutionRunnerSession> {
    const sessionId = `term_rem_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    const wsPath =
      config.workspaceSource.kind === 'local-directory'
        ? config.workspaceSource.hostPath
        : `/workspace/${config.challengeId}`;

    return {
      sessionId,
      challengeId: config.challengeId,
      ownerId: config.ownerId,
      workspacePath: wsPath,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: config.networkPolicy.mode,
      createdAt: now,
      lastActivityAt: now,
      remoteSessionId: sessionId,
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
      limits: {
        maxCommandTimeoutMs: 15000,
        maxOutputBytes: 256 * 1024,
        maxFileReadBytes: 2 * 1024 * 1024,
        maxWorkspaceBytes: 100 * 1024 * 1024,
        maxFileDescriptors: 256,
        maxFileWriteBytes: 25 * 1024 * 1024,
        maxSessionIdleMs: 10 * 60 * 1000,
        cpus: '0.5',
        memoryMb: 256,
        pidsLimit: 64,
      },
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
    void this.client.cancelExecution(sessionId).catch(() => {});
    return true;
  }

  public async closeSession(session: ExecutionRunnerSession): Promise<void> {
    await this.client.closeSession(session.sessionId);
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
            limits: {
              maxCommandTimeoutMs: 15000,
              maxOutputBytes: 256 * 1024,
              maxFileReadBytes: 2 * 1024 * 1024,
              maxWorkspaceBytes: 100 * 1024 * 1024,
              maxFileDescriptors: 256,
              maxFileWriteBytes: 25 * 1024 * 1024,
              maxSessionIdleMs: 10 * 60 * 1000,
              cpus: '0.5',
              memoryMb: 256,
              pidsLimit: 64,
            },
            networkPolicy: createOfflineNetworkPolicy(),
          }
        : commandOrRequest;

    const outcome = await this.client.executeCommand(request, signal);
    session.virtualCwd = outcome.virtualCwd;
    return outcome;
  }
}
