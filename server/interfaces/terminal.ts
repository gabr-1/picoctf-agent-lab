import type {
  SandboxPolicySummary,
  TerminalDriverKind,
  TerminalHistoryEntry,
  TerminalResourceLimits,
  TerminalToolStatus,
} from '../../shared/types.js';

export interface SandboxPolicy extends SandboxPolicySummary {
  allowedWorkspaceRoot: string;
  blockedEnvKeys: string[];
  resourceLimits: TerminalResourceLimits;
}

export interface TerminalSessionSpec {
  sessionId: string;
  challengeId: string;
  workspacePath: string;
  virtualCwd: string;
  driver: TerminalDriverKind;
  createdAt: string;
}

export interface SandboxSession {
  sessionId: string;
  challengeId: string;
  workspacePath: string;
  virtualCwd: string;
  cols: number;
  rows: number;
  createdAt: string;
}

export interface SandboxCommandOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  virtualCwd: string;
  clearScreen?: boolean;
}

export interface SandboxDriver {
  readonly kind: TerminalDriverKind;
  readonly displayName: string;
  readonly executesHostCommands: boolean;
  isAvailable(): Promise<boolean>;
  createSession(challengeId: string, workspacePath: string): Promise<SandboxSession>;
  runCommand(session: SandboxSession, command: string): Promise<SandboxCommandOutcome>;
  resize(session: SandboxSession, cols: number, rows: number): void;
  closeSession(session: SandboxSession): Promise<void>;
  getToolStatuses(hostAvailability: Record<string, boolean>): TerminalToolStatus[];
}

export interface CommandApprovalRequest {
  requestId: string;
  challengeId: string;
  proposedByRole: 'command_proposer' | 'analyst';
  command: string;
  rationale: string;
  approved: boolean;
}

export interface CommandExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  virtualCwd: string;
}

export interface TerminalService {
  getPolicy(): SandboxPolicy;
  getActiveDriver(): SandboxDriver;
  createSession(challengeId: string): Promise<TerminalSessionSpec>;
  executeManualCommand(
    sessionId: string,
    command: string
  ): Promise<CommandExecutionResult & { clearScreen?: boolean }>;
  executeApprovedCommand(
    sessionId: string,
    approval: CommandApprovalRequest
  ): Promise<CommandExecutionResult>;
  resizeSession(sessionId: string, cols: number, rows: number): void;
  getHistory(challengeId: string): Promise<TerminalHistoryEntry[]>;
  closeSession(sessionId: string): Promise<void>;
}
