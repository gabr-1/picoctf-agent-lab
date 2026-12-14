import type {
  HostEnvironmentReport,
  TerminalHistoryEntry,
  TerminalResourceLimits,
  TerminalStatusResponse,
  WslEnvironmentReport,
} from '../../shared/types.js';
import { detectHostEnvironment } from '../config/hostEnvironmentDetector.js';
import type { WslDetectorOptions } from '../config/wslDetector.js';
import type {
  ExecutionRunner,
  NetworkPolicySpec,
  WorkspaceSyncBundle,
} from '../interfaces/executionRunner.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type {
  CommandApprovalRecord,
  CommandApprovalRequest,
  CommandExecutionResult,
  SandboxPolicy,
  SandboxSession,
  TerminalService,
  TerminalSessionSpec,
} from '../interfaces/terminal.js';
import { CommandApprovalStore } from './CommandApprovalStore.js';
import { ContainerSandboxDriver } from './drivers/ContainerSandboxDriver.js';
import { LinuxProcessSandboxDriver } from './drivers/LinuxProcessSandboxDriver.js';
import { PreviewSandboxDriver } from './drivers/PreviewSandboxDriver.js';
import { Wsl2SandboxDriver } from './drivers/Wsl2SandboxDriver.js';
import { buildNetworkPolicyFromEnv, createOfflineNetworkPolicy } from './networkPolicy.js';
import { TerminalHistoryStore } from './TerminalHistoryStore.js';
import { probeHostToolAvailability } from './toolAvailability.js';
import { auditWorkspaceSymlinks, measureWorkspaceBytes } from './workspacePathGuard.js';

export const DEFAULT_TERMINAL_RESOURCE_LIMITS: TerminalResourceLimits = {
  maxCommandTimeoutMs: 15000,
  maxOutputBytes: 256 * 1024,
  maxFileReadBytes: 2 * 1024 * 1024,
  maxWorkspaceBytes: 100 * 1024 * 1024, // 100 MB per workspace quota
  maxFileDescriptors: 256,
  maxFileWriteBytes: 25 * 1024 * 1024, // 25 MB max file write inside container
  maxSessionIdleMs: 10 * 60 * 1000, // 10 minutes idle session timeout
  cpus: '0.5',
  memoryMb: 256,
  pidsLimit: 64,
};

export interface SandboxTerminalServiceOptions {
  authRequired?: boolean;
  networkPolicy?: NetworkPolicySpec;
  runner?: ExecutionRunner;
  approvalStore?: CommandApprovalStore;
  resourceLimits?: Partial<TerminalResourceLimits>;
  wslDetectorOptions?: WslDetectorOptions;
}

export class SandboxTerminalService implements TerminalService {
  private readonly store: ChallengeStore;
  private readonly historyStore: TerminalHistoryStore;
  private readonly approvalStore: CommandApprovalStore;
  private readonly previewDriver: PreviewSandboxDriver;
  private readonly wslDriver: Wsl2SandboxDriver;
  private readonly containerDriver: ContainerSandboxDriver;
  private readonly linuxDriver: LinuxProcessSandboxDriver;
  private activeDriver: ExecutionRunner;
  private containerAvailable = false;
  private wslReport: WslEnvironmentReport | null = null;
  private hostEnvironment: HostEnvironmentReport | null = null;
  private authRequired: boolean;
  private networkPolicy: NetworkPolicySpec;
  private hostTools: Record<string, boolean> = {};
  private runnerTools: Record<string, boolean> | undefined;
  private readonly sessions = new Map<string, SandboxSession>();
  private readonly policy: SandboxPolicy;
  private idleReaper: NodeJS.Timeout | null = null;

  constructor(
    store: ChallengeStore,
    dataDir: string,
    workspacesRoot: string,
    options: SandboxTerminalServiceOptions = {}
  ) {
    this.store = store;
    this.historyStore = new TerminalHistoryStore(dataDir);
    this.approvalStore = options.approvalStore ?? new CommandApprovalStore();
    const limits: TerminalResourceLimits = {
      ...DEFAULT_TERMINAL_RESOURCE_LIMITS,
      ...options.resourceLimits,
    };

    this.previewDriver = new PreviewSandboxDriver(limits);
    this.wslDriver = new Wsl2SandboxDriver(limits, {
      detectorOptions: options.wslDetectorOptions,
    });
    this.containerDriver = new ContainerSandboxDriver(limits);
    this.linuxDriver = new LinuxProcessSandboxDriver(limits, {
      kind: process.env.CLOUD_SHELL === 'true' || Boolean(process.env.DEVSHELL_PROJECT_ID) ? 'cloud-shell-process' : 'linux-process',
      displayName: process.env.CLOUD_SHELL === 'true' || Boolean(process.env.DEVSHELL_PROJECT_ID) ? 'Google Cloud Shell Linux Process' : 'Linux Process Sandbox',
    });
    this.activeDriver = options.runner ?? this.previewDriver;
    this.authRequired = Boolean(options.authRequired);
    this.networkPolicy = options.networkPolicy ?? createOfflineNetworkPolicy();

    this.policy = {
      stageStatus: 'manual_sandbox_active',
      activeDriver: this.activeDriver.kind,
      workspaceIsolated: true,
      networkRestricted: true,
      networkMode: this.networkPolicy.mode,
      requireUserApprovalForAI: true,
      maxCommandTimeoutMs: limits.maxCommandTimeoutMs,
      maxOutputBytes: limits.maxOutputBytes,
      // AI command execution MUST stay disabled until Stage 4 approval UI & agent pipeline
      commandExecutionEnabled: false,
      manualTerminalEnabled: true,
      allowedWorkspaceRoot: workspacesRoot,
      blockedEnvKeys: [
        'GEMINI_API_KEY',
        'OPENROUTER_API_KEY',
        'OPENCODE_PASSWORD',
        'MODEL_PROVIDER_CONFIG',
        'TERMINAL_ACCESS_TOKEN',
      ],
      resourceLimits: limits,
    };
  }

  public async init(): Promise<void> {
    await this.historyStore.init();
    this.hostTools = await probeHostToolAvailability();
    this.hostEnvironment = await detectHostEnvironment({
      dataDir: this.policy.allowedWorkspaceRoot,
    });
    this.wslReport = await this.wslDriver.detect(true);

    const wslAvailable = Boolean(
      this.wslReport.wsl2Detected &&
        this.wslReport.ubuntuDetected &&
        this.wslReport.backendValidated &&
        this.wslReport.selectedDistro
    );

    const preferred = process.env.TERMINAL_DRIVER?.trim();
    const dockerOptedIn =
      preferred === 'container' && process.env.ENABLE_DOCKER_SANDBOX?.trim() === 'true';
    this.containerAvailable = dockerOptedIn ? await this.containerDriver.isAvailable() : false;

    if (!this.optionsHadCustomRunner()) {
      if ((preferred === 'wsl2-ubuntu' || (!preferred && this.hostEnvironment.isWsl)) && wslAvailable) {
        this.activeDriver = this.wslDriver;
      } else if (dockerOptedIn && this.containerAvailable) {
        this.activeDriver = this.containerDriver;
      } else if (
        preferred === 'cloud-shell-process' ||
        preferred === 'linux-process' ||
        ((!preferred || preferred === 'auto' || preferred === 'preview-sandbox') &&
          process.platform === 'linux' &&
          !wslAvailable)
      ) {
        this.activeDriver = this.linuxDriver;
      } else {
        this.activeDriver = this.previewDriver;
      }
    }

    if (this.networkPolicy.mode === 'offline') {
      try {
        const envPolicy = buildNetworkPolicyFromEnv();
        if (this.activeDriver.kind !== 'container-docker' || envPolicy.mode === 'offline') {
          this.networkPolicy = envPolicy;
        }
      } catch {
        this.networkPolicy = createOfflineNetworkPolicy();
      }
    }

    this.policy.activeDriver = this.activeDriver.kind;
    this.policy.networkMode = this.networkPolicy.mode;
    this.runnerTools = await this.activeDriver.probeTools();

    if (!this.idleReaper) {
      const intervalMs = Math.min(30_000, Math.max(500, Math.floor(this.policy.resourceLimits.maxSessionIdleMs / 2)));
      this.idleReaper = setInterval(() => {
        void this.reapIdleSessions();
      }, intervalMs);
      this.idleReaper.unref();
    }
  }

  private optionsHadCustomRunner(): boolean {
    return (
      this.activeDriver !== this.previewDriver &&
      this.activeDriver !== this.wslDriver &&
      this.activeDriver !== this.containerDriver
    );
  }

  public getWslReport(): WslEnvironmentReport | null {
    return this.wslReport;
  }

  public setAuthRequired(required: boolean): void {
    this.authRequired = required;
  }

  public getPolicy(): SandboxPolicy {
    return this.policy;
  }

  public getActiveDriver(): ExecutionRunner {
    return this.activeDriver;
  }

  public getApprovalStore(): CommandApprovalStore {
    return this.approvalStore;
  }

  public getNetworkPolicy(): NetworkPolicySpec {
    return this.networkPolicy;
  }

  public getStatus(): TerminalStatusResponse {
    return {
      activeDriver: this.activeDriver.kind,
      driverName: this.activeDriver.displayName,
      executesHostCommands: this.activeDriver.executesHostCommands,
      containerRuntimeAvailable: this.containerAvailable,
      aiCommandExecutionEnabled: this.policy.commandExecutionEnabled,
      authRequired: this.authRequired,
      networkMode: this.networkPolicy.mode,
      resourceLimits: this.policy.resourceLimits,
      tools: this.activeDriver.getToolStatuses(this.hostTools, this.runnerTools),
      hostEnvironment: this.hostEnvironment ?? undefined,
      ...(this.wslReport ? { wsl: this.wslReport } : {}),
    };
  }

  public getHostEnvironment(): HostEnvironmentReport | null {
    return this.hostEnvironment;
  }

  public cancelSessionCommand(sessionId: string, ownerId?: string): boolean {
    const session = this.getSession(sessionId, ownerId);
    if (!session) return false;
    if (this.activeDriver instanceof LinuxProcessSandboxDriver) {
      return this.activeDriver.cancelSessionCommand(sessionId);
    }
    return false;
  }

  public allowChallengeTarget(host: string, port: number, protocol: 'tcp' | 'udp' = 'tcp'): void {
    const exists = this.networkPolicy.allowedTargets.some(
      (t) => t.host.toLowerCase() === host.toLowerCase() && t.port === port && t.protocol === protocol
    );
    if (!exists) {
      this.networkPolicy.allowedTargets.push({ host, port, protocol });
    }
  }

  public async createSession(
    challengeId: string,
    ownerId = 'local-dev'
  ): Promise<TerminalSessionSpec> {
    const challenge = await this.store.getById(challengeId);
    const workspacePath = await this.store.resolveWorkspacePath(challengeId);
    if (!challenge || !workspacePath) {
      throw new Error('Challenge not found.');
    }

    const symlinkAudit = await auditWorkspaceSymlinks(workspacePath, {
      removeBlockedSymlinks: true,
    });
    if (!symlinkAudit.clean) {
      throw new Error('Blocked unsafe symbolic links in challenge workspace.');
    }

    if (this.activeDriver.requiresWorkspaceSync) {
      const bundle: WorkspaceSyncBundle = {
        challengeId,
        files: challenge.files.map((f) => ({
          relativePath: f.storedName,
          sizeBytes: f.sizeBytes,
          sha256: f.sha256,
        })),
        totalBytes: await measureWorkspaceBytes(workspacePath),
        syncedAt: new Date().toISOString(),
        localWorkspacePath: workspacePath,
      };
      await this.activeDriver.syncWorkspace(bundle);
    }

    const session = await this.activeDriver.openSession({
      challengeId,
      ownerId,
      workspaceSource: { kind: 'local-directory', hostPath: workspacePath },
      networkPolicy: this.networkPolicy,
      limits: this.policy.resourceLimits,
    });
    this.sessions.set(session.sessionId, session);

    return {
      sessionId: session.sessionId,
      challengeId: session.challengeId,
      ownerId: session.ownerId,
      workspacePath: session.workspacePath,
      virtualCwd: session.virtualCwd,
      driver: this.activeDriver.kind,
      networkMode: session.networkMode,
      createdAt: session.createdAt,
    };
  }

  public getSession(sessionId: string, ownerId?: string): SandboxSession | null {
    const session = this.sessions.get(sessionId) ?? null;
    if (!session) return null;
    if (ownerId && session.ownerId !== ownerId) {
      return null;
    }
    return session;
  }

  private assertAuthorizedSession(
    sessionId: string,
    ownerId?: string,
    expectedChallengeId?: string
  ): SandboxSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('Terminal session not found or closed.');
    }
    if (ownerId && session.ownerId !== ownerId) {
      throw new Error('Cross-user terminal session access denied.');
    }
    if (expectedChallengeId && session.challengeId !== expectedChallengeId) {
      throw new Error('Cross-challenge terminal session access denied.');
    }
    return session;
  }

  public resizeSession(
    sessionId: string,
    cols: number,
    rows: number,
    ownerId?: string
  ): void {
    const session = this.getSession(sessionId, ownerId);
    if (!session) return;
    session.lastActivityAt = new Date().toISOString();
    void this.activeDriver.resizeSession(session, cols, rows);
  }

  public async executeManualCommand(
    sessionId: string,
    command: string,
    ownerId?: string,
    expectedChallengeId?: string
  ): Promise<CommandExecutionResult & { clearScreen?: boolean }> {
    const session = this.assertAuthorizedSession(sessionId, ownerId, expectedChallengeId);
    const cwdBefore = session.virtualCwd;
    session.lastActivityAt = new Date().toISOString();

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.policy.resourceLimits.maxCommandTimeoutMs + 1000
    );

    try {
      const outcome = await this.activeDriver.runCommand(
        session,
        {
          sessionId: session.sessionId,
          challengeId: session.challengeId,
          command,
          virtualCwd: session.virtualCwd,
          limits: this.policy.resourceLimits,
          networkPolicy: this.networkPolicy,
        },
        controller.signal
      );

      if (command.trim().length > 0) {
        const combined = outcome.stdout || outcome.stderr;
        const outputPreview = combined.slice(0, 500);
        await this.historyStore.append({
          challengeId: session.challengeId,
          ownerId: session.ownerId,
          command: command.trim(),
          cwd: cwdBefore,
          driver: this.activeDriver.kind,
          exitCode: outcome.exitCode,
          durationMs: outcome.durationMs,
          outputPreview,
          truncated: outcome.truncated,
        });
      }

      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  public proposeApprovedCommandRecord(params: {
    sessionId: string;
    challengeId: string;
    ownerId: string;
    command: string;
    rationale: string;
    proposedByRole: 'command_proposer' | 'analyst';
    ttlMs?: number;
  }): CommandApprovalRecord {
    this.assertAuthorizedSession(params.sessionId, params.ownerId, params.challengeId);
    return this.approvalStore.createProposal(params);
  }

  public async executeApprovedCommand(
    sessionId: string,
    approval: CommandApprovalRequest,
    ownerId = 'local-dev'
  ): Promise<CommandExecutionResult> {
    if (!this.policy.commandExecutionEnabled) {
      throw new Error(
        'AI-proposed command execution is disabled until the Stage 4 approval pipeline is enabled.'
      );
    }
    const session = this.assertAuthorizedSession(sessionId, ownerId, approval.challengeId);
    if (!approval.approved) {
      throw new Error('Explicit user approval is required before executing AI-proposed commands.');
    }

    this.approvalStore.verifyAndConsumeApproval({
      approvalId: approval.approvalId,
      challengeId: session.challengeId,
      sessionId: session.sessionId,
      ownerId: session.ownerId,
      command: approval.command,
    });

    return this.executeManualCommand(sessionId, approval.command, ownerId, session.challengeId);
  }

  public async getHistory(
    challengeId: string,
    ownerId?: string
  ): Promise<TerminalHistoryEntry[]> {
    return this.historyStore.list(challengeId, ownerId);
  }

  public async closeSession(sessionId: string, ownerId?: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (ownerId && session.ownerId !== ownerId) {
      throw new Error('Cross-user terminal session close denied.');
    }
    this.sessions.delete(sessionId);
    await this.activeDriver.closeSession(session);
  }

  public async reapIdleSessions(nowMs = Date.now()): Promise<number> {
    const maxIdle = this.policy.resourceLimits.maxSessionIdleMs;
    const expired: SandboxSession[] = [];

    for (const session of this.sessions.values()) {
      const lastActive = Date.parse(session.lastActivityAt);
      if (Number.isFinite(lastActive) && nowMs - lastActive > maxIdle) {
        expired.push(session);
      }
    }

    for (const session of expired) {
      this.sessions.delete(session.sessionId);
      await this.activeDriver.closeSession(session).catch(() => {});
    }

    return expired.length;
  }

  public async cleanupChallengeResources(challengeId: string, ownerId?: string): Promise<void> {
    const toClose: SandboxSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.challengeId === challengeId && (!ownerId || session.ownerId === ownerId)) {
        toClose.push(session);
      }
    }
    for (const session of toClose) {
      this.sessions.delete(session.sessionId);
      await this.activeDriver.closeSession(session).catch(() => {});
    }
    this.approvalStore.deleteForChallenge(challengeId, ownerId);
    await this.historyStore.deleteChallengeHistory(challengeId);
  }

  public async shutdown(): Promise<void> {
    if (this.idleReaper) {
      clearInterval(this.idleReaper);
      this.idleReaper = null;
    }
    const all = Array.from(this.sessions.values());
    this.sessions.clear();
    await Promise.all(all.map((s) => this.activeDriver.closeSession(s).catch(() => {})));
  }
}
