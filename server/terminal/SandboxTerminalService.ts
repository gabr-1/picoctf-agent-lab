import type {
  TerminalHistoryEntry,
  TerminalResourceLimits,
  TerminalStatusResponse,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type {
  CommandApprovalRequest,
  CommandExecutionResult,
  SandboxDriver,
  SandboxPolicy,
  SandboxSession,
  TerminalService,
  TerminalSessionSpec,
} from '../interfaces/terminal.js';
import { ContainerSandboxDriver } from './drivers/ContainerSandboxDriver.js';
import { PreviewSandboxDriver } from './drivers/PreviewSandboxDriver.js';
import { TerminalHistoryStore } from './TerminalHistoryStore.js';
import { probeHostToolAvailability } from './toolAvailability.js';

export const DEFAULT_TERMINAL_RESOURCE_LIMITS: TerminalResourceLimits = {
  maxCommandTimeoutMs: 15000,
  maxOutputBytes: 256 * 1024,
  maxFileReadBytes: 2 * 1024 * 1024,
  cpus: '0.5',
  memoryMb: 256,
  pidsLimit: 64,
};

export class SandboxTerminalService implements TerminalService {
  private readonly store: ChallengeStore;
  private readonly historyStore: TerminalHistoryStore;
  private readonly previewDriver: PreviewSandboxDriver;
  private readonly containerDriver: ContainerSandboxDriver;
  private activeDriver: SandboxDriver;
  private containerAvailable = false;
  private hostTools: Record<string, boolean> = {};
  private readonly sessions = new Map<string, SandboxSession>();
  private readonly policy: SandboxPolicy;

  constructor(store: ChallengeStore, dataDir: string, workspacesRoot: string) {
    this.store = store;
    this.historyStore = new TerminalHistoryStore(dataDir);
    this.previewDriver = new PreviewSandboxDriver(DEFAULT_TERMINAL_RESOURCE_LIMITS);
    this.containerDriver = new ContainerSandboxDriver(DEFAULT_TERMINAL_RESOURCE_LIMITS);
    this.activeDriver = this.previewDriver;

    this.policy = {
      stageStatus: 'manual_sandbox_active',
      activeDriver: 'preview-sandbox',
      workspaceIsolated: true,
      networkRestricted: true,
      requireUserApprovalForAI: true,
      maxCommandTimeoutMs: DEFAULT_TERMINAL_RESOURCE_LIMITS.maxCommandTimeoutMs,
      maxOutputBytes: DEFAULT_TERMINAL_RESOURCE_LIMITS.maxOutputBytes,
      commandExecutionEnabled: false, // AI command execution remains disabled until Stage 4 approval pipeline
      manualTerminalEnabled: true,
      allowedWorkspaceRoot: workspacesRoot,
      blockedEnvKeys: ['GEMINI_API_KEY', 'MODEL_PROVIDER_CONFIG'],
      resourceLimits: DEFAULT_TERMINAL_RESOURCE_LIMITS,
    };
  }

  public async init(): Promise<void> {
    await this.historyStore.init();
    this.hostTools = await probeHostToolAvailability();
    this.containerAvailable = await this.containerDriver.isAvailable();

    const preferred = process.env.TERMINAL_DRIVER?.trim();
    if (preferred === 'container' && this.containerAvailable) {
      this.activeDriver = this.containerDriver;
    } else if (!preferred && this.containerAvailable && process.env.ENABLE_DOCKER_SANDBOX === 'true') {
      this.activeDriver = this.containerDriver;
    } else {
      this.activeDriver = this.previewDriver;
    }

    this.policy.activeDriver = this.activeDriver.kind;
  }

  public getPolicy(): SandboxPolicy {
    return this.policy;
  }

  public getActiveDriver(): SandboxDriver {
    return this.activeDriver;
  }

  public getStatus(): TerminalStatusResponse {
    return {
      activeDriver: this.activeDriver.kind,
      driverName: this.activeDriver.displayName,
      executesHostCommands: this.activeDriver.executesHostCommands,
      containerRuntimeAvailable: this.containerAvailable,
      aiCommandExecutionEnabled: this.policy.commandExecutionEnabled,
      resourceLimits: this.policy.resourceLimits,
      tools: this.activeDriver.getToolStatuses(this.hostTools),
    };
  }

  public async createSession(challengeId: string): Promise<TerminalSessionSpec> {
    const workspacePath = await this.store.resolveWorkspacePath(challengeId);
    if (!workspacePath) {
      throw new Error('Challenge not found.');
    }

    const session = await this.activeDriver.createSession(challengeId, workspacePath);
    this.sessions.set(session.sessionId, session);

    return {
      sessionId: session.sessionId,
      challengeId: session.challengeId,
      workspacePath: session.workspacePath,
      virtualCwd: session.virtualCwd,
      driver: this.activeDriver.kind,
      createdAt: session.createdAt,
    };
  }

  public getSession(sessionId: string): SandboxSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  public resizeSession(sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.activeDriver.resize(session, cols, rows);
  }

  public async executeManualCommand(
    sessionId: string,
    command: string
  ): Promise<CommandExecutionResult & { clearScreen?: boolean }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('Terminal session not found or closed.');
    }

    const cwdBefore = session.virtualCwd;
    const outcome = await this.activeDriver.runCommand(session, command);

    if (command.trim().length > 0) {
      const combined = outcome.stdout || outcome.stderr;
      const outputPreview = combined.slice(0, 500);
      await this.historyStore.append({
        challengeId: session.challengeId,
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
  }

  public async executeApprovedCommand(
    sessionId: string,
    approval: CommandApprovalRequest
  ): Promise<CommandExecutionResult> {
    if (!this.policy.commandExecutionEnabled) {
      throw new Error(
        'AI-proposed command execution is disabled until the Stage 4 approval pipeline is enabled.'
      );
    }
    if (!approval.approved) {
      throw new Error('Explicit user approval is required before executing AI-proposed commands.');
    }
    return this.executeManualCommand(sessionId, approval.command);
  }

  public async getHistory(challengeId: string): Promise<TerminalHistoryEntry[]> {
    return this.historyStore.list(challengeId);
  }

  public async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    await this.activeDriver.closeSession(session);
  }
}
