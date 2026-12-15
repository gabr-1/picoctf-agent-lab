import type {
  NetworkPolicyMode,
  TerminalDriverKind,
  TerminalResourceLimits,
  TerminalToolStatus,
} from '../../shared/types.js';

export interface AuthorizedTargetRule {
  host: string;
  port: number;
  protocol: 'tcp' | 'udp';
}

export interface NetworkPolicySpec {
  mode: NetworkPolicyMode;
  defaultEgress: 'deny';
  allowedTargets: AuthorizedTargetRule[];
  blockedCidrs: readonly string[];
}

export interface WorkspaceFileDescriptor {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface WorkspaceSyncBundle {
  challengeId: string;
  files: WorkspaceFileDescriptor[];
  totalBytes: number;
  syncedAt: string;
  localWorkspacePath?: string;
}

export interface RunnerHealthStatus {
  available: boolean;
  driver: TerminalDriverKind;
  executesHostCommands: boolean;
  detail: string;
  checkedAt: string;
}

export interface RunnerSessionConfig {
  challengeId: string;
  ownerId: string;
  workspaceSource:
    | { kind: 'local-directory'; hostPath: string }
    | { kind: 'synced-bundle'; bundleId: string };
  networkPolicy: NetworkPolicySpec;
  limits: TerminalResourceLimits;
}

export interface ExecutionRequest {
  sessionId: string;
  challengeId: string;
  command: string;
  args?: string[];
  virtualCwd: string;
  limits: TerminalResourceLimits;
  networkPolicy: NetworkPolicySpec;
  approvalId?: string;
  approval?: {
    approvalId?: string;
    approved: boolean;
    commandHash?: string;
    proposedByRole?: string;
  };
  onOutput?: (stream: 'stdout' | 'stderr', data: string) => void;
}

export interface ExecutionRunnerSession {
  sessionId: string;
  challengeId: string;
  ownerId: string;
  workspacePath: string;
  virtualCwd: string;
  cols: number;
  rows: number;
  networkMode: NetworkPolicyMode;
  createdAt: string;
  lastActivityAt: string;
  containerName?: string;
  remoteSessionId?: string;
}

export interface ExecutionRunnerOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  virtualCwd: string;
  clearScreen?: boolean;
  streamed?: boolean;
}

export interface ExecutionRunner {
  readonly kind: TerminalDriverKind;
  readonly displayName: string;
  readonly executesHostCommands: boolean;
  readonly requiresWorkspaceSync: boolean;

  healthCheck(): Promise<RunnerHealthStatus>;
  probeTools(): Promise<Record<string, boolean>>;
  getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[];

  syncWorkspace(bundle: WorkspaceSyncBundle): Promise<void>;
  openSession(config: RunnerSessionConfig): Promise<ExecutionRunnerSession>;
  runCommand(
    session: ExecutionRunnerSession,
    request: ExecutionRequest,
    signal?: AbortSignal
  ): Promise<ExecutionRunnerOutcome>;
  resizeSession(session: ExecutionRunnerSession, cols: number, rows: number): Promise<void> | void;
  closeSession(session: ExecutionRunnerSession): Promise<void>;
}
