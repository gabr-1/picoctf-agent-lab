export const CHALLENGE_CATEGORIES = [
  'Cryptography',
  'Web Exploitation',
  'Forensics',
  'Reverse Engineering',
  'Binary Exploitation',
  'General Skills',
] as const;

export type ChallengeCategory = (typeof CHALLENGE_CATEGORIES)[number];

export const CHALLENGE_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type ChallengeDifficulty = (typeof CHALLENGE_DIFFICULTIES)[number];

export const CHALLENGE_STATUSES = ['unsolved', 'in_progress', 'solved'] as const;
export type ChallengeStatus = (typeof CHALLENGE_STATUSES)[number];

export interface ChallengeFile {
  id: string;
  originalName: string;
  storedName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  uploadedAt: string;
}

export interface Challenge {
  id: string;
  title: string;
  category: ChallengeCategory;
  difficulty: ChallengeDifficulty;
  points: number;
  status: ChallengeStatus;
  source: string;
  description: string;
  notes: string;
  flagFormat: string;
  submittedFlag: string;
  files: ChallengeFile[];
  createdAt: string;
  updatedAt: string;
}

export interface ChallengeCreateInput {
  title: string;
  category: ChallengeCategory;
  difficulty: ChallengeDifficulty;
  points: number;
  status?: ChallengeStatus;
  source?: string;
  description: string;
  notes?: string;
  flagFormat?: string;
  submittedFlag?: string;
}

export interface ChallengeUpdateInput {
  title?: string;
  category?: ChallengeCategory;
  difficulty?: ChallengeDifficulty;
  points?: number;
  status?: ChallengeStatus;
  source?: string;
  description?: string;
  notes?: string;
  flagFormat?: string;
  submittedFlag?: string;
}

export type ModelTier = 'free' | 'local' | 'paid';

export type ModelCapability =
  | 'triage'
  | 'coding'
  | 'reasoning'
  | 'verification'
  | 'vision';

export interface PublicModelDescriptor {
  id: string;
  providerId: string;
  displayName: string;
  tier: ModelTier;
  capabilities: ModelCapability[];
  enabled: boolean;
  notes: string;
}

export interface PublicProviderSummary {
  id: string;
  name: string;
  configured: boolean;
  tierDefault: ModelTier;
  modelsCount: number;
}

export type TerminalDriverKind = 'preview-sandbox' | 'container-docker';

export interface TerminalToolStatus {
  name: string;
  category: string;
  description: string;
  hostInstalled: boolean;
  availableInActiveDriver: boolean;
  availabilityNote: string;
}

export interface TerminalHistoryEntry {
  id: string;
  challengeId: string;
  command: string;
  cwd: string;
  driver: TerminalDriverKind;
  exitCode: number;
  durationMs: number;
  outputPreview: string;
  truncated: boolean;
  executedAt: string;
}

export interface TerminalResourceLimits {
  maxCommandTimeoutMs: number;
  maxOutputBytes: number;
  maxFileReadBytes: number;
  cpus: string;
  memoryMb: number;
  pidsLimit: number;
}

export interface TerminalStatusResponse {
  activeDriver: TerminalDriverKind;
  driverName: string;
  executesHostCommands: boolean;
  containerRuntimeAvailable: boolean;
  aiCommandExecutionEnabled: boolean;
  resourceLimits: TerminalResourceLimits;
  tools: TerminalToolStatus[];
}

export interface SandboxPolicySummary {
  stageStatus: 'interface_only' | 'manual_sandbox_active';
  activeDriver: TerminalDriverKind;
  workspaceIsolated: boolean;
  networkRestricted: boolean;
  requireUserApprovalForAI: boolean;
  maxCommandTimeoutMs: number;
  maxOutputBytes: number;
  commandExecutionEnabled: boolean;
  manualTerminalEnabled: boolean;
}

export interface ArchitectureOverviewResponse {
  stage: string;
  persistence: {
    driver: string;
    durableAcrossRestarts: boolean;
  };
  providers: PublicProviderSummary[];
  models: PublicModelDescriptor[];
  agentRoles: Array<{
    role: string;
    purpose: string;
    status: 'planned';
  }>;
  sandboxPolicy: SandboxPolicySummary;
}
