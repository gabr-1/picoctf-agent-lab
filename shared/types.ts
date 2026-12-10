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
  ownerId?: string;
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
  ownerId?: string;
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

export interface ModelPricingSummary {
  prompt: string;
  completion: string;
  promptPerMillionUsd?: number;
  completionPerMillionUsd?: number;
}

export interface PublicModelDescriptor {
  id: string;
  providerId: string;
  displayName: string;
  tier: ModelTier;
  capabilities: ModelCapability[];
  enabled: boolean;
  notes: string;
  contextLength?: number;
  isFree?: boolean;
  pricing?: ModelPricingSummary;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsStreaming?: boolean;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  providerConfigured?: boolean;
  taskSuitabilityNote?: string;
}

export interface PublicProviderSummary {
  id: string;
  name: string;
  configured: boolean;
  tierDefault: ModelTier;
  modelsCount: number;
}

export interface ProviderCatalogueStatus extends PublicProviderSummary {
  lastUpdatedAt: string | null;
  stale: boolean;
  cacheTtlMs: number;
  lastError: string | null;
}

export interface ModelsCatalogueResponse {
  models: PublicModelDescriptor[];
  totalCount: number;
  filteredCount: number;
  limit: number;
  offset: number;
  freeOnlyDefault: boolean;
  lastUpdatedAt: string | null;
  stale: boolean;
  providers: ProviderCatalogueStatus[];
}

export interface ModelsRefreshResponse extends ModelsCatalogueResponse {
  refreshed: boolean;
  fromCache: boolean;
  warnings: string[];
}

export type TerminalDriverKind = 'preview-sandbox' | 'container-docker' | 'remote-sandbox';

export type NetworkPolicyMode = 'offline' | 'restricted-competition';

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
  maxWorkspaceBytes: number;
  maxFileDescriptors: number;
  maxFileWriteBytes: number;
  maxSessionIdleMs: number;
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
  authRequired: boolean;
  networkMode: NetworkPolicyMode;
  resourceLimits: TerminalResourceLimits;
  tools: TerminalToolStatus[];
}

export interface SandboxPolicySummary {
  stageStatus: 'interface_only' | 'manual_sandbox_active';
  activeDriver: TerminalDriverKind;
  workspaceIsolated: boolean;
  networkRestricted: boolean;
  networkMode: NetworkPolicyMode;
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

export interface AgentAnalyzeRequest {
  challengeId: string;
  modelChoice?: string;
  userPrompt?: string;
  includeFiles?: boolean;
  maxOutputTokens?: number;
}

export interface StructuredCtfAnalysis {
  challengeUnderstanding: string;
  relevantObservations: string[];
  hypotheses: string[];
  investigationStrategy: string[];
  possibleCategoryOrVulnerability: string;
  recommendedNextSteps: string[];
  confidenceAndUncertainty: string;
  evidenceReferences: string[];
}

export interface AnalyzedChallengeFileSummary {
  id: string;
  name: string;
  included: boolean;
  note: string;
}

export const ROUTING_TASK_CATEGORIES = [
  'cryptography',
  'web_exploitation',
  'digital_forensics',
  'reverse_engineering',
  'binary_exploitation',
  'steganography',
  'general_problem_solving',
] as const;

export type RoutingTaskCategory = (typeof ROUTING_TASK_CATEGORIES)[number];

export interface ContextEstimateSummary {
  estimatedInputTokens: number;
  reservedOutputTokens: number;
  safetyMarginTokens: number;
  totalRequiredTokens: number;
  estimationMethod: 'conservative_char_heuristic';
  isExactTokenCount: false;
}

export interface RoutingAttemptRecord {
  attemptNumber: number;
  modelId: string;
  providerId: string;
  tier: ModelTier;
  status: 'succeeded' | 'failed';
  durationMs: number;
  errorStatusCode?: number;
  errorSummary?: string;
  retryable?: boolean;
}

export interface AgentAnalyzeResponse {
  challengeId: string;
  requestedModel: string;
  selectedModel: string;
  providerId: string;
  routingReason: string;
  taskCategory: RoutingTaskCategory;
  fallbackUsed: boolean;
  attempts: RoutingAttemptRecord[];
  contextEstimate: ContextEstimateSummary;
  modelPricingClass: ModelTier;
  modelUsed: {
    id: string;
    providerId: string;
    displayName: string;
    tier: ModelTier;
    selectionMode: 'auto' | 'explicit';
    selectionReason: string;
  };
  analysis: StructuredCtfAnalysis;
  analyzedFiles: AnalyzedChallengeFileSummary[];
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  finishReason: string;
  warnings: string[];
  analyzedAt: string;
}

export type AgentRunState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export interface AgentRunTaskStatus {
  stage: string;
  message: string;
  progress: number;
  updatedAt: string;
}
export interface AgentRunSummary {
  id: string;
  challengeId: string;
  state: AgentRunState;
  request: Pick<AgentAnalyzeRequest, 'modelChoice' | 'userPrompt' | 'includeFiles' | 'maxOutputTokens'>;
  task: AgentRunTaskStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: AgentAnalyzeResponse;
  attempts: RoutingAttemptRecord[];
  error?: string;
  recoveryNote?: string;
}
export interface ModelUsageEventView {
  id: string;
  runId: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  providerReportedCostUsd?: number;
  estimatedCostUsd?: number;
  timestamp: string;
}
