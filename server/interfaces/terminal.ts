import type {
  SandboxPolicySummary,
  TerminalDriverKind,
  TerminalHistoryEntry,
  TerminalResourceLimits,
  TerminalToolStatus,
} from '../../shared/types.js';
import type {
  ExecutionRunner,
  ExecutionRunnerOutcome,
  ExecutionRunnerSession,
  NetworkPolicySpec,
} from './executionRunner.js';

export interface SandboxPolicy extends SandboxPolicySummary {
  allowedWorkspaceRoot: string;
  blockedEnvKeys: string[];
  resourceLimits: TerminalResourceLimits;
}

export interface TerminalSessionSpec {
  sessionId: string;
  challengeId: string;
  ownerId: string;
  workspacePath: string;
  virtualCwd: string;
  driver: TerminalDriverKind;
  networkMode: NetworkPolicySpec['mode'];
  createdAt: string;
}

export type SandboxSession = ExecutionRunnerSession;
export type SandboxCommandOutcome = ExecutionRunnerOutcome;

export interface SandboxDriver extends ExecutionRunner {
  isAvailable(): Promise<boolean>;
  createSession(
    challengeId: string,
    workspacePath: string,
    ownerId?: string,
    networkPolicy?: NetworkPolicySpec
  ): Promise<SandboxSession>;
  runCommand(
    session: SandboxSession,
    commandOrRequest: string | import('./executionRunner.js').ExecutionRequest,
    signal?: AbortSignal
  ): Promise<SandboxCommandOutcome>;
  resize(session: SandboxSession, cols: number, rows: number): void;
  closeSession(session: SandboxSession): Promise<void>;
  getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[];
}

export interface CommandApprovalRequest {
  approvalId: string;
  challengeId: string;
  proposedByRole: 'command_proposer' | 'analyst';
  command: string;
  rationale: string;
  approved: boolean;
}

export interface CommandApprovalRecord {
  approvalId: string;
  challengeId: string;
  sessionId: string;
  ownerId: string;
  proposedByRole: 'command_proposer' | 'analyst';
  commandHash: string;
  rationale: string;
  approved: boolean;
  used: boolean;
  createdAt: string;
  expiresAt: string;
  approvedAt?: string;
  usedAt?: string;
}

export interface CommandExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  virtualCwd: string;
  streamed?: boolean;
}

export interface TerminalService {
  getPolicy(): SandboxPolicy;
  getActiveDriver(): ExecutionRunner;
  createSession(challengeId: string, ownerId?: string): Promise<TerminalSessionSpec>;
  executeManualCommand(
    sessionId: string,
    command: string,
    ownerId?: string,
    expectedChallengeId?: string,
    onOutput?: (stream: 'stdout' | 'stderr', data: string) => void
  ): Promise<CommandExecutionResult & { clearScreen?: boolean }>;
  executeApprovedCommand(
    sessionId: string,
    approval: CommandApprovalRequest,
    ownerId?: string
  ): Promise<CommandExecutionResult>;
  resizeSession(sessionId: string, cols: number, rows: number, ownerId?: string): void;
  getHistory(challengeId: string, ownerId?: string): Promise<TerminalHistoryEntry[]>;
  closeSession(sessionId: string, ownerId?: string): Promise<void>;
}
