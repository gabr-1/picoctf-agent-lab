import crypto from 'node:crypto';
import type {
  ExecutionIsolationStatus,
  HostEnvironmentReport,
  TerminalHistoryEntry,
  TerminalResourceLimits,
  TerminalStatusResponse,
} from '../../shared/types.js';
import {
  buildExecutionIsolationStatus,
  detectHostEnvironment,
  type HostDetectorOptions,
} from '../config/hostEnvironmentDetector.js';
import type {
  AuthorizedTargetRule,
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
import { RemoteExecutionClient } from '../execution/RemoteExecutionClient.js';
import { RemoteExecutionRunner } from '../execution/RemoteExecutionRunner.js';
import {
  buildNetworkPolicyFromEnv,
  createOfflineNetworkPolicy,
  PROTECTED_INTERNAL_CIDRS,
} from './networkPolicy.js';
import { TerminalHistoryStore } from './TerminalHistoryStore.js';
import { categorizeToolStatuses, probeHostToolAvailability } from './toolAvailability.js';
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
  executionClient?: RemoteExecutionClient;
  executionServiceUrl?: string;
  executionServiceToken?: string;
  approvalStore?: CommandApprovalStore;
  resourceLimits?: Partial<TerminalResourceLimits>;
  hostDetectorOptions?: HostDetectorOptions;
}

export class SandboxTerminalService implements TerminalService {
  private readonly store: ChallengeStore;
  private readonly historyStore: TerminalHistoryStore;
  private readonly approvalStore: CommandApprovalStore;
  private readonly previewDriver: PreviewSandboxDriver;
  private readonly containerDriver: ContainerSandboxDriver;
  private readonly linuxDriver: LinuxProcessSandboxDriver;
  private readonly remoteDriver: RemoteExecutionRunner;
  private readonly executionClient: RemoteExecutionClient;
  private readonly hostDetectorOptions?: HostDetectorOptions;
  private activeDriver: ExecutionRunner;
  private containerAvailable = false;
  private hostEnvironment: HostEnvironmentReport | null = null;
  private authRequired: boolean;
  private networkPolicy: NetworkPolicySpec;
  private readonly perChallengeAllowedTargets = new Map<
    string,
    { rules: AuthorizedTargetRule[]; expiresAtMs: number | null }
  >();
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
    this.hostDetectorOptions = options.hostDetectorOptions;
    const limits: TerminalResourceLimits = {
      ...DEFAULT_TERMINAL_RESOURCE_LIMITS,
      ...options.resourceLimits,
    };

    const isCloudShell =
      process.env.CLOUD_SHELL === 'true' ||
      Boolean(process.env.DEVSHELL_PROJECT_ID?.trim()) ||
      process.env.GOOGLE_CLOUD_SHELL === 'true';

    this.previewDriver = new PreviewSandboxDriver(limits);
    this.containerDriver = new ContainerSandboxDriver(limits);
    this.linuxDriver = new LinuxProcessSandboxDriver(limits, {
      kind: isCloudShell ? 'cloud-shell-process' : 'linux-process',
      displayName: isCloudShell ? 'Google Cloud Shell Linux Process' : 'Linux Process Sandbox',
    });
    this.executionClient =
      options.executionClient ??
      new RemoteExecutionClient({
        serviceUrl: options.executionServiceUrl,
        token: options.executionServiceToken,
      });
    this.remoteDriver = new RemoteExecutionRunner({ client: this.executionClient });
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
      // AI command execution MUST stay disabled unless explicit user-approval flow is unlocked
      commandExecutionEnabled: false,
      manualTerminalEnabled: true,
      allowedWorkspaceRoot: workspacesRoot,
      blockedEnvKeys: [
        'GEMINI_API_KEY',
        'OPENROUTER_API_KEY',
        'OPENCODE_PASSWORD',
        'OPENCODE_API_KEY',
        'MODEL_PROVIDER_CONFIG',
        'TERMINAL_ACCESS_TOKEN',
        'EXECUTION_SERVICE_TOKEN',
      ],
      resourceLimits: limits,
    };
  }

  public async init(): Promise<void> {
    await this.historyStore.init();
    this.hostTools = await probeHostToolAvailability();
    this.hostEnvironment = await detectHostEnvironment({
      ...this.hostDetectorOptions,
      workspacesRoot: this.policy.allowedWorkspaceRoot,
    });

    const preferred = process.env.TERMINAL_DRIVER?.trim();
    const dockerOptedIn =
      preferred === 'container' && process.env.ENABLE_DOCKER_SANDBOX?.trim() === 'true';
    this.containerAvailable = dockerOptedIn ? await this.containerDriver.isAvailable() : false;

    if (!this.optionsHadCustomRunner()) {
      if (this.executionClient.isConfigured()) {
        const report = await this.executionClient.checkConnection();
        if (report.state === 'CONNECTED') {
          this.activeDriver = this.remoteDriver;
        } else {
          this.activeDriver = this.selectLocalFallbackDriver(preferred, dockerOptedIn);
        }
      } else if (preferred === 'remote-sandbox') {
        this.activeDriver = this.remoteDriver;
      } else {
        this.activeDriver = this.selectLocalFallbackDriver(preferred, dockerOptedIn);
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

    const isolation = this.getIsolationStatus();
    this.policy.isolationSummary = isolation.summary;

    if (!this.idleReaper) {
      const intervalMs = Math.min(
        30_000,
        Math.max(500, Math.floor(this.policy.resourceLimits.maxSessionIdleMs / 2))
      );
      this.idleReaper = setInterval(() => {
        void this.reapIdleSessions();
      }, intervalMs);
      this.idleReaper.unref();
    }
  }

  private selectLocalFallbackDriver(preferred?: string, dockerOptedIn?: boolean): ExecutionRunner {
    if (dockerOptedIn && this.containerAvailable) {
      return this.containerDriver;
    }
    if (preferred === 'preview-sandbox' || preferred === 'preview') {
      return this.previewDriver;
    }
    if (
      preferred === 'cloud-shell-process' ||
      preferred === 'linux-process' ||
      ((!preferred || preferred === 'auto') && process.platform === 'linux')
    ) {
      return this.linuxDriver;
    }
    return this.previewDriver;
  }

  private optionsHadCustomRunner(): boolean {
    return (
      this.activeDriver !== this.previewDriver &&
      this.activeDriver !== this.containerDriver &&
      this.activeDriver !== this.linuxDriver &&
      this.activeDriver !== this.remoteDriver
    );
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

  public getEffectiveNetworkPolicyForChallenge(challengeId: string): NetworkPolicySpec {
    const entry = this.perChallengeAllowedTargets.get(challengeId);
    if (entry && entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs) {
      this.perChallengeAllowedTargets.delete(challengeId);
      return this.networkPolicy;
    }

    const challengeTargets = entry?.rules ?? [];
    if (challengeTargets.length === 0) {
      return this.networkPolicy;
    }

    const merged = new Map<string, AuthorizedTargetRule>();
    for (const rule of this.networkPolicy.allowedTargets) {
      merged.set(`${rule.protocol}:${rule.host.toLowerCase()}:${rule.port}`, rule);
    }
    for (const rule of challengeTargets) {
      merged.set(`${rule.protocol}:${rule.host.toLowerCase()}:${rule.port}`, rule);
    }

    return {
      mode: 'restricted-competition',
      defaultEgress: 'deny',
      allowedTargets: Array.from(merged.values()),
      blockedCidrs: PROTECTED_INTERNAL_CIDRS,
    };
  }

  public getChallengeNetworkPolicySummary(challengeId: string): {
    challengeId: string;
    networkMode: NetworkPolicySpec['mode'];
    defaultEgress: NetworkPolicySpec['defaultEgress'];
    allowedTargets: Array<{
      host: string;
      port: number;
      protocol: 'tcp' | 'udp';
      scope: 'workspace' | 'global';
    }>;
  } {
    const effective = this.getEffectiveNetworkPolicyForChallenge(challengeId);
    const globalKeys = new Set(
      this.networkPolicy.allowedTargets.map(
        (rule) => `${rule.protocol}:${rule.host.toLowerCase()}:${rule.port}`
      )
    );
    return {
      challengeId,
      networkMode: effective.mode,
      defaultEgress: effective.defaultEgress,
      allowedTargets: effective.allowedTargets.map((rule) => {
        const key = `${rule.protocol}:${rule.host.toLowerCase()}:${rule.port}`;
        return {
          host: rule.host,
          port: rule.port,
          protocol: rule.protocol,
          scope: globalKeys.has(key) ? 'global' : 'workspace',
        };
      }),
    };
  }

  public async enforceChallengeTargetLifecycle(challengeId: string): Promise<void> {
    const challenge = await this.store.getById(challengeId);
    if (!challenge) {
      this.perChallengeAllowedTargets.delete(challengeId);
      return;
    }

    const inst = challenge.instance;
    if (!inst) {
      this.perChallengeAllowedTargets.delete(challengeId);
      return;
    }

    const expiresAtMs = inst.expiresAt ? Date.parse(inst.expiresAt) : NaN;
    const isExpiredByTime = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
    const shouldRevoke =
      !inst.active ||
      inst.status === 'stopped' ||
      inst.status === 'expired' ||
      isExpiredByTime;

    if (shouldRevoke) {
      this.revokeChallengeTarget(challengeId);
      if (inst.allowedInNetworkPolicy || (isExpiredByTime && inst.status !== 'expired')) {
        await this.store.update(challengeId, {
          instance: {
            ...inst,
            allowedInNetworkPolicy: false,
            ...(isExpiredByTime ? { active: false, status: 'expired' as const } : {}),
          },
        });
      }
    }
  }

  public getIsolationStatus(): ExecutionIsolationStatus {
    return buildExecutionIsolationStatus({
      driver: this.activeDriver.kind,
      isCloudShell: Boolean(this.hostEnvironment?.isCloudShell),
      isContainer: Boolean(this.hostEnvironment?.isContainer),
    });
  }

  public getStatus(): TerminalStatusResponse {
    const tools = this.activeDriver.getToolStatuses(this.hostTools, this.runnerTools);
    const toolSummary = categorizeToolStatuses(tools);
    const isolation = this.getIsolationStatus();
    return {
      activeDriver: this.activeDriver.kind,
      driverName: this.activeDriver.displayName,
      executesHostCommands: this.activeDriver.executesHostCommands,
      containerRuntimeAvailable: this.containerAvailable,
      aiCommandExecutionEnabled: this.policy.commandExecutionEnabled,
      authRequired: this.authRequired,
      networkMode: this.networkPolicy.mode,
      resourceLimits: this.policy.resourceLimits,
      tools,
      toolSummary,
      isolation,
      hostEnvironment: this.hostEnvironment ?? undefined,
      executionConnectionState: this.executionClient.getState(),
      executionHost: this.executionClient.getLastReport() ?? undefined,
    };
  }

  public getExecutionClient(): RemoteExecutionClient {
    return this.executionClient;
  }

  public async recheckExecutionService(): Promise<import('../../shared/types.js').ExecutionHostReport> {
    const report = await this.executionClient.checkConnection();
    const preferred = process.env.TERMINAL_DRIVER?.trim();
    const dockerOptedIn =
      preferred === 'container' && process.env.ENABLE_DOCKER_SANDBOX?.trim() === 'true';

    if (!this.optionsHadCustomRunner()) {
      if (report.state === 'CONNECTED') {
        this.activeDriver = this.remoteDriver;
      } else {
        this.activeDriver = this.selectLocalFallbackDriver(preferred, dockerOptedIn);
      }
      this.policy.activeDriver = this.activeDriver.kind;
      this.runnerTools = await this.activeDriver.probeTools();
      this.policy.isolationSummary = this.getIsolationStatus().summary;
    }
    return report;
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
    if (this.activeDriver instanceof RemoteExecutionRunner) {
      return this.activeDriver.cancelSessionCommand(sessionId);
    }
    return false;
  }

  public allowChallengeTarget(
    host: string,
    port: number,
    protocol: 'tcp' | 'udp' = 'tcp',
    challengeId?: string,
    expiresAt?: string | null
  ): void {
    const target: AuthorizedTargetRule = { host: host.trim().toLowerCase(), port, protocol };
    if (challengeId) {
      const parsedExpiry = expiresAt ? Date.parse(expiresAt) : NaN;
      const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : null;
      if (expiresAtMs !== null && expiresAtMs <= Date.now()) {
        this.perChallengeAllowedTargets.delete(challengeId);
        return;
      }

      const existing = this.perChallengeAllowedTargets.get(challengeId)?.rules ?? [];
      const dup = existing.some(
        (t) =>
          t.host.toLowerCase() === target.host && t.port === target.port && t.protocol === target.protocol
      );
      const nextRules = dup ? existing : [...existing, target];
      this.perChallengeAllowedTargets.set(challengeId, { rules: nextRules, expiresAtMs });
      return;
    }

    const exists = this.networkPolicy.allowedTargets.some(
      (t) => t.host.toLowerCase() === target.host && t.port === target.port && t.protocol === target.protocol
    );
    if (!exists) {
      this.networkPolicy.allowedTargets.push(target);
    }
  }

  public revokeChallengeTarget(challengeId: string): void {
    this.perChallengeAllowedTargets.delete(challengeId);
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

    await this.enforceChallengeTargetLifecycle(challengeId);
    const effectivePolicy = this.getEffectiveNetworkPolicyForChallenge(challengeId);
    const session = await this.activeDriver.openSession({
      challengeId,
      ownerId,
      workspaceSource: { kind: 'local-directory', hostPath: workspacePath },
      networkPolicy: effectivePolicy,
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
    expectedChallengeId?: string,
    onOutput?: (stream: 'stdout' | 'stderr', data: string) => void
  ): Promise<CommandExecutionResult & { clearScreen?: boolean }> {
    const session = this.assertAuthorizedSession(sessionId, ownerId, expectedChallengeId);
    const cwdBefore = session.virtualCwd;
    session.lastActivityAt = new Date().toISOString();

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.policy.resourceLimits.maxCommandTimeoutMs + 1000
    );

    await this.enforceChallengeTargetLifecycle(session.challengeId);
    const effectivePolicy = this.getEffectiveNetworkPolicyForChallenge(session.challengeId);
    session.networkMode = effectivePolicy.mode;

    try {
      const commandHash = crypto.createHash('sha256').update(command.trim()).digest('hex');
      const outcome = await this.activeDriver.runCommand(
        session,
        {
          sessionId: session.sessionId,
          challengeId: session.challengeId,
          command,
          virtualCwd: session.virtualCwd,
          limits: this.policy.resourceLimits,
          networkPolicy: effectivePolicy,
          approval: {
            approvalId: `manual_${crypto.randomUUID().slice(0, 8)}`,
            approved: true,
            commandHash,
            proposedByRole: 'operator',
          },
          ...(onOutput ? { onOutput } : {}),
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
    this.perChallengeAllowedTargets.delete(challengeId);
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
