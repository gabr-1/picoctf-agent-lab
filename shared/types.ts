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

export type ExecutionMode = 'guided' | 'agent' | 'solve';

export interface ChallengeFile {
  id: string;
  originalName: string;
  storedName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  uploadedAt: string;
}

export type ChallengeInstanceProtocol = 'nc' | 'tcp' | 'udp' | 'http';
export type ChallengeInstanceStatus = 'stopped' | 'running' | 'expired' | 'unreachable' | 'unknown';

export interface ChallengeInstanceConfig {
  host: string;
  port: number;
  protocol: ChallengeInstanceProtocol;
  connectionCommand?: string;
  active: boolean;
  status: ChallengeInstanceStatus;
  expiresAt?: string | null;
  lastProbedAt?: string | null;
  probeLatencyMs?: number | null;
  probeMessage?: string | null;
  allowedInNetworkPolicy?: boolean;
}

export const INSTANCE_DETECTION_STATUSES = [
  'INSTANCE_AVAILABLE',
  'NO_INSTANCE',
  'INSTANCE_UNCONFIRMED',
] as const;

export type ChallengeInstanceDetectionStatus =
  (typeof INSTANCE_DETECTION_STATUSES)[number];

export interface ChallengeInstanceDetection {
  status: ChallengeInstanceDetectionStatus;
  detectedCategory: ChallengeCategory;
  categoryConfidence: 'high' | 'medium' | 'low';
  hostname: string | null;
  port: number | null;
  protocol: ChallengeInstanceProtocol | null;
  connectionInstructions: string | null;
  credentialsRequired: boolean;
  credentialsHint?: string | null;
  sourceExcerpt: string | null;
  sourceLocation?: string | null;
  missingInformation: string[];
  downloadableFiles: string[];
  referenceLinks: string[];
  reason: string;
  detectionMode: 'deterministic' | 'ai_assisted';
  analyzedAt: string;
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
  instance?: ChallengeInstanceConfig;
  instanceDetection?: ChallengeInstanceDetection;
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
  instance?: Partial<ChallengeInstanceConfig>;
  instanceDetection?: ChallengeInstanceDetection;
  autoDetectInstance?: boolean;
  autoDetectCategory?: boolean;
  instructions?: string;
  officialLinks?: string[];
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
  instance?: Partial<ChallengeInstanceConfig> | null;
  instanceDetection?: ChallengeInstanceDetection | null;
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
  supportedParameters?: string[];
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

export type TerminalDriverKind =
  | 'preview-sandbox'
  | 'container-docker'
  | 'remote-sandbox'
  | 'cloud-shell-process'
  | 'linux-process';

export type HostEnvironmentKind =
  | 'cloud-shell'
  | 'generic-linux'
  | 'windows'
  | 'native-ubuntu'
  | 'container';

export interface ExecutionIsolationStatus {
  level: 'container' | 'workspace-confined-process' | 'virtual-sandbox';
  osSandboxed: boolean;
  ptySupported: boolean;
  summary: string;
  enforcedControls: string[];
  limitations: string[];
}

export interface HostEnvironmentReport {
  environment: HostEnvironmentKind;
  displayName: string;
  platform: string;
  arch: string;
  osRelease: string;
  nodeVersion: string;
  isCloudShell: boolean;
  isContainer: boolean;
  isUbuntu: boolean;
  isWindows: boolean;
  workspaceRoot: string;
  bashAvailable: boolean;
  pythonAvailable: boolean;
  recommendedDriver: TerminalDriverKind;
  isolation: ExecutionIsolationStatus;
  details: string;
  checkedAt: string;
}

export type NetworkPolicyMode = 'offline' | 'restricted-competition';

export type EnvVarConfigStatus =
  | 'automatically_configured'
  | 'detected'
  | 'requires_user_input'
  | 'optional_disabled'
  | 'missing_dependency'
  | 'invalid_configuration';

export interface EnvConfigVariableReport {
  key: string;
  category: 'core' | 'ai_models' | 'terminal_env' | 'security' | 'opencode' | 'legacy';
  status: EnvVarConfigStatus;
  required: boolean;
  isSecret: boolean;
  hasValue: boolean;
  displayValue: string | null;
  assignmentPolicy?: 'agent_managed' | 'user_managed';
  source:
    | 'auto_configured'
    | 'detected'
    | 'generated_local'
    | 'existing_env'
    | 'user_input_required'
    | 'optional_disabled'
    | 'deprecated_disabled';
  description: string;
  diagnostic?: string;
}

export interface SystemConfigDiagnostic {
  severity: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  keys: string[];
}

export interface TerminalAllowedTargetEntry {
  protocol: 'tcp' | 'udp';
  host: string;
  port: number;
  raw: string;
}

export interface TerminalSecuritySettingsSummary {
  tokenConfigured: boolean;
  tokenSource: EnvConfigVariableReport['source'];
  authRequired: boolean;
  networkMode: NetworkPolicyMode;
  competitionModeEnabled: boolean;
  allowedTargets: TerminalAllowedTargetEntry[];
  workspaceBoundaryRoot: string;
  aiCommandExecutionEnabled: false;
  targetFormatNote: string;
}

export type ProviderKind = 'openrouter' | 'openai-compatible' | 'ollama-local' | 'custom-catalog';

export type ProviderConnectionStatus =
  | 'connected'
  | 'configured'
  | 'detected'
  | 'unavailable'
  | 'invalid'
  | 'disabled';

export interface ManagedModelConfig {
  id: string;
  providerId: string;
  displayName: string;
  tier: ModelTier;
  capabilities: ModelCapability[];
  enabled: boolean;
  notes: string;
  contextLength?: number;
}

export interface ManagedProviderSummary {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl?: string;
  enabled: boolean;
  builtIn: boolean;
  hasCredential: boolean;
  credentialEnvKey?: string;
  tierDefault: ModelTier;
  status: ProviderConnectionStatus;
  statusDetail: string;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestLatencyMs?: number;
  models: ManagedModelConfig[];
  updatedAt: string;
}

export interface ProviderTestResult {
  providerId: string;
  ok: boolean;
  status: ProviderConnectionStatus;
  message: string;
  latencyMs: number;
  discoveredModelsCount?: number;
  testedAt: string;
}

export interface ModelProvidersSettingsResponse {
  providers: ManagedProviderSummary[];
  allowPaidExecution: boolean;
  routingPreserved: true;
  legacyArrayFormatDetected: boolean;
}

export type ToolAvailabilityState = 'installed' | 'missing' | 'disabled';

export interface TerminalToolStatus {
  name: string;
  category: string;
  description: string;
  hostInstalled: boolean;
  availableInActiveDriver: boolean;
  status?: ToolAvailabilityState;
  availabilityNote: string;
  installHint?: string;
}

export interface TerminalToolsSummary {
  total: number;
  installedCount: number;
  missingCount: number;
  disabledCount: number;
  installed: TerminalToolStatus[];
  missing: TerminalToolStatus[];
  disabled: TerminalToolStatus[];
  installCommandHint: string | null;
}

export interface SystemConfigurationReport {
  initializedAt: string;
  envFilePath: string | null;
  envFilePresent: boolean;
  valid: boolean;
  activeTerminalBackend: TerminalDriverKind;
  hostEnvironment: HostEnvironmentReport;
  nodeVersion: string;
  workspaceRoot: string;
  isolation: ExecutionIsolationStatus;
  toolsSummary?: TerminalToolsSummary;
  terminalSecurity?: TerminalSecuritySettingsSummary;
  executionHost?: ExecutionHostReport;
  variables: EnvConfigVariableReport[];
  diagnostics: SystemConfigDiagnostic[];
  securityInvariants: {
    secretsExposedToFrontend: false;
    envGitIgnored: boolean;
    dockerDisabled: boolean;
    externalNetworkDisabledByDefault: boolean;
    paidModelsDisabledByDefault: boolean;
    aiCommandExecutionDisabled: boolean;
    explicitUserApprovalRequired: boolean;
  };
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

export type ExecutionConnectionState =
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'AUTHENTICATION_FAILED'
  | 'EXECUTION_UNAVAILABLE'
  | 'PREVIEW_FALLBACK';

export interface ExecutionHostReport {
  state: ExecutionConnectionState;
  configured: boolean;
  serviceUrl?: string;
  driver: TerminalDriverKind;
  driverDisplayName: string;
  executesRealLinuxProcesses: boolean;
  runtimeOs: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  isCloudShell: boolean;
  isContainer: boolean;
  networkMode: NetworkPolicyMode;
  tools: TerminalToolStatus[];
  toolsSummary?: TerminalToolsSummary;
  isolation: ExecutionIsolationStatus;
  statusDetail: string;
  lastCheckedAt: string;
  latencyMs?: number;
  testExecutionOk?: boolean;
}

export interface ExecutionServiceHealthResponse {
  status: 'ok';
  service: 'picoctf-execution-service';
  version: string;
  driver: TerminalDriverKind;
  driverDisplayName: string;
  executesRealLinuxProcesses: boolean;
  runtimeOs: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  isCloudShell: boolean;
  isContainer: boolean;
  networkMode: NetworkPolicyMode;
  checkedAt: string;
}

export interface ExecutionServiceTestResponse {
  ok: boolean;
  driver: TerminalDriverKind;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  verifiedRealLinux: boolean;
}

export interface ExecutionServiceSyncFile {
  relativePath: string;
  contentBase64?: string;
  sizeBytes: number;
  sha256?: string;
}

export interface ExecutionServiceSyncRequest {
  challengeId: string;
  files: ExecutionServiceSyncFile[];
  cleanObsolete?: boolean;
}

export interface ExecutionServiceSyncResponse {
  synced: boolean;
  challengeId: string;
  syncedFilesCount: number;
  totalBytes: number;
  workspacePath: string;
}

export interface ExecutionServiceExecuteRequest {
  challengeId: string;
  sessionId: string;
  command: string;
  args?: string[];
  virtualCwd?: string;
  limits?: Partial<TerminalResourceLimits>;
  networkPolicy?: import('../server/interfaces/executionRunner.js').NetworkPolicySpec;
  approval?: {
    approvalId?: string;
    approved: boolean;
    commandHash?: string;
    proposedByRole?: string;
  };
  stream?: boolean;
}

export type ExecutionRecordStatus = 'running' | 'completed' | 'cancelled' | 'timed_out' | 'failed';

export interface ExecutionServiceExecutionRecord {
  executionId: string;
  sessionId: string;
  challengeId: string;
  status: ExecutionRecordStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  virtualCwd: string;
  startedAt: string;
  completedAt?: string;
}

export interface ExecutionServiceFileReadResponse {
  challengeId: string;
  relativePath: string;
  contentBase64: string;
  sizeBytes: number;
  sha256: string;
}

export interface ExecutionServiceExecuteResponse {
  executionId: string;
  sessionId: string;
  challengeId: string;
  status?: ExecutionRecordStatus;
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
  toolSummary?: TerminalToolsSummary;
  isolation?: ExecutionIsolationStatus;
  hostEnvironment?: HostEnvironmentReport;
  executionConnectionState?: ExecutionConnectionState;
  executionHost?: ExecutionHostReport;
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
  isolationSummary?: string;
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
    status: 'planned' | 'active' | 'idle' | 'unavailable';
  }>;
  sandboxPolicy: SandboxPolicySummary;
  openCode?: OpenCodeHealthStatus;
  executionHost?: ExecutionHostReport;
  configuration?: SystemConfigurationReport;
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

// ===== STAGE 4: MULTI-AGENT ORCHESTRATION SHARED CONTRACTS =====

export const ORCHESTRATION_RUN_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
] as const;

export type OrchestrationRunStatus = (typeof ORCHESTRATION_RUN_STATUSES)[number];

export const AGENT_TASK_STATUSES = [
  'queued',
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
] as const;

export type AgentTaskStatus = (typeof AGENT_TASK_STATUSES)[number];

export const SPECIALIST_ROLE_IDS = [
  'challenge_analyst',
  'digital_forensics_analyst',
  'reverse_engineering_analyst',
  'cryptography_analyst',
  'web_challenge_analyst',
  'verification_analyst',
] as const;

export type SpecialistRoleId = (typeof SPECIALIST_ROLE_IDS)[number];

export type EvidenceKind = 'observation' | 'hypothesis' | 'verification' | 'unresolved_question';

export type EvidenceConfidenceLevel = 'low' | 'medium' | 'high';

export type EvidenceSourceType =
  | 'challenge_field'
  | 'workspace_file'
  | 'terminal_history'
  | 'specialist_finding';

export interface EvidenceSourceRef {
  sourceType: EvidenceSourceType;
  refId: string;
  label: string;
  sha256Prefix?: string;
  excerpt?: string;
}

export interface SharedEvidenceItem {
  id: string;
  runId: string;
  challengeId: string;
  specialistRole: SpecialistRoleId;
  taskId: string;
  kind: EvidenceKind;
  claim: string;
  confidence: EvidenceConfidenceLevel;
  confidenceBasis: string;
  sources: EvidenceSourceRef[];
  verifiedByTaskIds: string[];
  duplicateOfId?: string;
  contradictsIds: string[];
  createdAt: string;
}

export interface ContradictionRecord {
  id: string;
  itemAId: string;
  itemBId: string;
  summary: string;
  detectedAt: string;
  resolved: boolean;
  resolutionNote?: string;
}

export interface InvestigationEvent {
  id: string;
  timestamp: string;
  phase: string;
  type:
    | 'run_queued'
    | 'run_started'
    | 'coordinator_plan'
    | 'specialist_started'
    | 'specialist_completed'
    | 'specialist_failed'
    | 'specialist_skipped'
    | 'evidence_recorded'
    | 'contradiction_detected'
    | 'verification_started'
    | 'verification_completed'
    | 'command_recommended'
    | 'budget_warning'
    | 'run_completed'
    | 'run_failed'
    | 'run_cancelled';
  specialistRole?: SpecialistRoleId;
  message: string;
}

export interface AgentCommandRecommendation {
  id: string;
  specialistRole: SpecialistRoleId;
  command: string;
  rationale: string;
  requiresApproval: true;
  autoExecutionDisabled: true;
}

export interface AgentRunLimits {
  maxActiveRunsPerOwner: number;
  maxGlobalActiveRuns: number;
  maxConcurrentModelCallsPerRun: number;
  maxModelCallsPerRun: number;
  maxSpecialistDurationMs: number;
  maxRunDurationMs: number;
  maxUsdBudgetPerRun: number | null;
  allowPaidTiers: boolean;
}

export interface AgentTaskSummary {
  taskId: string;
  role: SpecialistRoleId;
  displayName: string;
  status: AgentTaskStatus;
  selectionReason: string;
  requestedModel: string;
  selectedModel?: string;
  providerId?: string;
  modelPricingClass?: ModelTier;
  routingReason?: string;
  fallbackUsed: boolean;
  attempts: RoutingAttemptRecord[];
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  estimatedPromptTokens?: number;
  providerReportedCostUsd?: number | null;
  estimatedCostUsd?: number | null;
  durationMs?: number;
  summary?: string;
  findingsCount: number;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ConsolidatedConfidenceAssessment {
  overallLevel: EvidenceConfidenceLevel;
  basis: string;
  verifiedCount: number;
  supportedCount: number;
  unverifiedCount: number;
  contradictionCount: number;
  unresolvedCount: number;
}

export interface ConsolidatedInvestigationReport {
  executiveSummary: string;
  taskCategory: RoutingTaskCategory;
  specialistsExecuted: SpecialistRoleId[];
  specialistsSkipped: Array<{ role: SpecialistRoleId; reason: string }>;
  verifiedFindings: SharedEvidenceItem[];
  supportedHypotheses: SharedEvidenceItem[];
  unverifiedHypotheses: SharedEvidenceItem[];
  contradictoryEvidence: ContradictionRecord[];
  unresolvedQuestions: string[];
  commandRecommendations: AgentCommandRecommendation[];
  confidenceAssessment: ConsolidatedConfidenceAssessment;
  generatedAt: string;
}

export interface PublicModelUsageSummary {
  runId: string;
  totalCalls: number;
  maxCallsBudget: number;
  actualPromptTokens: number;
  actualCompletionTokens: number;
  actualTotalTokens: number;
  estimatedPromptTokensTotal: number;
  hasProviderReportedCost: boolean;
  providerReportedCostUsd: number | null;
  estimatedCostUsd: number | null;
  undocumentedPricingCalls: number;
  usdCeiling: number | null;
  freeOnlyDefault: boolean;
  modelsUsed: string[];
}

export interface SandboxInventorySummary {
  activeDriver: TerminalDriverKind;
  networkMode: NetworkPolicyMode;
  aiCommandExecutionEnabled: false;
  workspaceFileCount: number;
  analyzedFiles: AnalyzedChallengeFileSummary[];
  terminalHistoryCount: number;
}

export interface PublicAgentRun {
  runId: string;
  challengeId: string;
  challengeTitle: string;
  taskCategory: RoutingTaskCategory;
  status: OrchestrationRunStatus;
  phase: string;
  requestedModel: string;
  userPrompt?: string;
  includeFiles: boolean;
  selectedSpecialists: SpecialistRoleId[];
  skippedSpecialists: Array<{ role: SpecialistRoleId; reason: string }>;
  tasks: AgentTaskSummary[];
  evidence: SharedEvidenceItem[];
  contradictions: ContradictionRecord[];
  events: InvestigationEvent[];
  limits: AgentRunLimits;
  usageSummary: PublicModelUsageSummary;
  sandboxInventory: SandboxInventorySummary;
  report: ConsolidatedInvestigationReport | null;
  warnings: string[];
  error?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface CreateAgentRunRequest {
  challengeId: string;
  modelChoice?: string;
  userPrompt?: string;
  includeFiles?: boolean;
  maxOutputTokens?: number;
  allowDuplicate?: boolean;
}

export interface CreateAgentRunResponse {
  run: PublicAgentRun;
}

export interface ListAgentRunsResponse {
  runs: PublicAgentRun[];
  totalCount: number;
  filteredCount: number;
  limit: number;
  offset: number;
}

// ===== STAGE 5: INTELLIGENT CTF INVESTIGATION & LEARNING CONTRACTS =====

export const STAGE5_CATEGORIES = [
  'Cryptography',
  'Digital Forensics',
  'Reverse Engineering',
  'Web Security',
  'General Skills',
  'Binary Exploitation',
  'Network Analysis',
  'Steganography',
  'Programming',
  'Miscellaneous',
  'Insufficient Information',
] as const;

export type Stage5CategoryLabel = (typeof STAGE5_CATEGORIES)[number];

export const INVESTIGATION_STEP_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'skipped',
  'blocked',
] as const;

export type InvestigationStepStatus = (typeof INVESTIGATION_STEP_STATUSES)[number];

export interface ChallengeKnownFact {
  id: string;
  text: string;
  provenance: 'challenge_fact' | 'workspace_observation';
  ref?: string;
}

export interface ChallengeClassificationResult {
  primaryCategory: Stage5CategoryLabel;
  confidence: 'high' | 'medium' | 'low' | 'insufficient_data';
  rationale: string;
  alternativeCategories: Stage5CategoryLabel[];
  insufficientData: boolean;
}

export interface DifficultyEstimateResult {
  estimatedDifficulty: ChallengeDifficulty | 'uncertain';
  isEstimate: true;
  rationale: string;
  contributingFactors: string[];
}

export interface ChallengeProfile {
  challengeId: string;
  summary: string;
  classification: ChallengeClassificationResult;
  difficultyAssessment: DifficultyEstimateResult;
  relevantConcepts: string[];
  subjectAreas: string[];
  knownInformation: ChallengeKnownFact[];
  aiHypotheses: string[];
  unknownInformation: string[];
  initialQuestions: string[];
  learningPrerequisites: string[];
  investigationDirections: string[];
  generationMode: 'ai_assisted' | 'deterministic_fallback';
  aiModelUsed?: string;
  aiUnavailableReason?: string;
  warnings: string[];
  generatedAt: string;
}

export interface InvestigationStep {
  stepId: string;
  stepNumber: number;
  title: string;
  objective: string;
  explanation: string;
  whyItMatters: string;
  requiredEvidence: string[];
  expectedObservations: string[];
  completionCriteria: string;
  relevantConcepts: string[];
  estimatedDifficulty: ChallengeDifficulty;
  status: InvestigationStepStatus;
  userObservations: string;
  linkedEvidenceIds: string[];
  suggestedManualChecks: string[];
  autoCommandExecutionDisabled: true;
  adaptedFromEvidence?: boolean;
  updatedAt: string;
}

export interface PlanAdaptationEvent {
  id: string;
  adaptedAt: string;
  reason: string;
  completedStepIds: string[];
  newUnresolvedQuestions: string[];
  newHypotheses: string[];
  addedStepIds: string[];
  summary: string;
}

export interface InvestigationPlan {
  planId: string;
  challengeId: string;
  summary: string;
  steps: InvestigationStep[];
  recommendedNextStepId: string | null;
  generationMode: 'ai_assisted' | 'deterministic_fallback';
  aiModelUsed?: string;
  aiUnavailableReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChallengeIntelligenceResponse {
  profile: ChallengeProfile | null;
  plan: InvestigationPlan | null;
  adaptations: PlanAdaptationEvent[];
  aiAvailable: boolean;
}

export const NOTEBOOK_EVIDENCE_CLASSIFICATIONS = [
  'verified_finding',
  'supported_hypothesis',
  'unverified_hypothesis',
  'contradictory_evidence',
  'personal_observation',
  'unresolved_question',
] as const;

export type NotebookEvidenceClassification =
  (typeof NOTEBOOK_EVIDENCE_CLASSIFICATIONS)[number];

export const EVIDENCE_RELATIONSHIP_TYPES = [
  'supports',
  'contradicts',
  'derived_from',
  'related_to',
  'verifies',
] as const;

export type EvidenceRelationshipType = (typeof EVIDENCE_RELATIONSHIP_TYPES)[number];

export interface EvidenceNotebookEntry {
  id: string;
  challengeId: string;
  sourceRunId?: string;
  sourceTaskId?: string;
  origin: 'user' | 'specialist_agent' | 'workspace_file' | 'terminal_history';
  specialistRole?: SpecialistRoleId;
  classification: NotebookEvidenceClassification;
  claim: string;
  notes?: string;
  confidence: EvidenceConfidenceLevel;
  confidenceBasis: string;
  sources: EvidenceSourceRef[];
  linkedStepIds: string[];
  linkedHypothesisIds: string[];
  verifiedByTaskIds: string[];
  duplicateOfId?: string;
  contradictsIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceRelationship {
  id: string;
  challengeId: string;
  fromItemId: string;
  toItemId: string;
  relationshipType: EvidenceRelationshipType;
  rationale: string;
  createdBy: 'user' | 'system' | SpecialistRoleId;
  createdAt: string;
}

export const HYPOTHESIS_STATUSES = [
  'proposed',
  'under_investigation',
  'supported',
  'contradicted',
  'unresolved',
  'rejected',
] as const;

export type HypothesisStatus = (typeof HYPOTHESIS_STATUSES)[number];

export interface HypothesisRecord {
  hypothesisId: string;
  challengeId: string;
  description: string;
  supportingEvidenceIds: string[];
  contradictingEvidenceIds: string[];
  confidence: EvidenceConfidenceLevel;
  status: HypothesisStatus;
  createdBy: 'user' | SpecialistRoleId;
  rationale?: string;
  createdAt: string;
  updatedAt: string;
}

export interface InvestigationTimelineEntry {
  id: string;
  challengeId: string;
  timestamp: string;
  source:
    | 'challenge'
    | 'agent_run'
    | 'evidence_notebook'
    | 'hypothesis'
    | 'investigation_plan'
    | 'verification'
    | 'report';
  eventType: string;
  title: string;
  detail: string;
  actor: string;
  relatedId?: string;
}

export interface EvidenceWorkspaceResponse {
  items: EvidenceNotebookEntry[];
  totalCount: number;
  filteredCount: number;
  relationships: EvidenceRelationship[];
  hypotheses: HypothesisRecord[];
  timeline: InvestigationTimelineEntry[];
}

export type ProgressiveHintLevel = 1 | 2 | 3 | 4;

export interface RevealedHintRecord {
  id: string;
  challengeId: string;
  level: ProgressiveHintLevel;
  levelTitle: string;
  content: string;
  relatedConcepts: string[];
  evidenceReferences: string[];
  generationMode: 'ai_assisted' | 'deterministic_fallback';
  modelUsed?: string;
  requestedAt: string;
}

export interface LearningConversationMessage {
  id: string;
  challengeId: string;
  role: 'user' | 'assistant';
  content: string;
  relatedConcepts: string[];
  evidenceReferences: string[];
  followUpQuestions: string[];
  commonMistakes: string[];
  generationMode?: 'ai_assisted' | 'deterministic_fallback';
  modelUsed?: string;
  createdAt: string;
}

export interface ChallengeLearningState {
  conceptsExplored: string[];
  hintsRequestedLevels: ProgressiveHintLevel[];
  explanationsViewed: number;
  questionsAnswered: number;
  conceptsNeedingReview: string[];
  lastActivityAt: string | null;
}

export interface AdaptiveLearningStateResponse {
  challengeId: string;
  aiAvailable: boolean;
  aiStatusMessage: string;
  messages: LearningConversationMessage[];
  revealedHints: RevealedHintRecord[];
  learningProgress: ChallengeLearningState;
  stepsCompletedCount: number;
  totalStepsCount: number;
}

export const VERIFICATION_FINDING_STATUSES = [
  'verified',
  'supported',
  'inconclusive',
  'contradicted',
  'rejected',
] as const;

export type VerificationFindingStatus = (typeof VERIFICATION_FINDING_STATUSES)[number];

export interface VerificationFindingEvaluation {
  evidenceId: string;
  claim: string;
  originalClassification: NotebookEvidenceClassification;
  verdict: VerificationFindingStatus;
  confidence: EvidenceConfidenceLevel;
  explanation: string;
  evidenceUsed: string[];
  unsupportedAssumptions: string[];
  alternativeInterpretations: string[];
  contradictingEvidenceIds: string[];
  missingEvidence: string[];
  reproducibilityNote: string;
  aiAgreementOnlyWarning: boolean;
}

export interface VerificationAssessment {
  id: string;
  challengeId: string;
  generatedAt: string;
  generationMode: 'ai_assisted' | 'deterministic_fallback';
  modelUsed?: string;
  overallSummary: string;
  evaluations: VerificationFindingEvaluation[];
  contradictionsDetected: Array<{
    itemAId: string;
    itemBId: string;
    summary: string;
  }>;
  remainingUncertainties: string[];
  warnings: string[];
}

export interface ReportReproducibilityRecord {
  evidenceUsed: string[];
  analysisPerformed: string[];
  relevantSteps: string[];
  expectedObservations: string[];
  actualObservations: string[];
  verificationStatus: string;
  autoCommandExecutionDisabled: true;
}

export interface SolutionExplanationReport {
  id: string;
  challengeId: string;
  generatedAt: string;
  verificationId?: string;
  challengeSummary: string;
  problemInterpretation: string;
  relevantConcepts: string[];
  investigationApproach: string[];
  importantObservations: string[];
  evidenceReferences: string[];
  reasoning: string[];
  verificationResultsSummary: string;
  remainingUncertainties: string[];
  educationalLessons: string[];
  reproducibility: ReportReproducibilityRecord;
  solutionVerified: boolean;
  unverifiedNotice?: string;
  markdownExport: string;
}

export type FlagVerificationStatus = 'verified' | 'rejected' | 'verification_unavailable';

export interface FlagVerificationRecord {
  id: string;
  challengeId: string;
  candidateFlag: string;
  status: FlagVerificationStatus;
  verified: boolean;
  verifierSource: 'server_sha256_verifier' | 'none';
  candidateSource?: string;
  explanation: string;
  checkedAt: string;
}

export interface VerificationAndReportsResponse {
  assessments: VerificationAssessment[];
  reports: SolutionExplanationReport[];
  flagVerifications?: FlagVerificationRecord[];
  trustedVerifierConfigured?: boolean;
  aiAvailable: boolean;
}

// ===== STAGE 6: OPENCODE LOCAL CODING & ANALYSIS ASSISTANT CONTRACTS =====

export type OpenCodeConnectionMode = 'local' | 'remote' | 'unconfigured';
export type OpenCodeRuntimeEnvironment = 'ai-studio-preview' | 'cloud-run' | 'cloud-shell' | 'local';

export interface OpenCodeHealthStatus {
  enabled: boolean;
  available: boolean;
  mode: 'http-server' | 'cli' | 'unavailable' | 'disabled';
  serverUrl?: string;
  version?: string;
  model?: string;
  reason: string;
  aiCommandExecutionEnabled: false;
  autoApplyDisabled: true;
  checkedAt: string;
  connectionMode?: OpenCodeConnectionMode;
  runtimeEnvironment?: OpenCodeRuntimeEnvironment;
  authConfigured?: boolean;
  managedInternally?: boolean;
  apiCompatible?: boolean;
  connectedProviders?: string[];
  configuredModel?: string;
  providerConfigured?: boolean;
  modelAvailable?: boolean;
  setupRequired?: boolean;
  nativeConfigPath?: string;
  lastSuccessfulModelResponseAt?: string;
  lastModelError?: string;
  inFlightRequests?: number;
  lastSessionActivityAt?: string;
  /** @deprecated Legacy alias reflecting OpenCode's native OpenRouter provider only (never Assistant key). */
  openRouterProviderConnected?: boolean;
  /** @deprecated Legacy alias for configuredModel. */
  openRouterModel?: string;
}

export type OpenCodeRuntimeState =
  | 'not_installed'
  | 'bootstrapping'
  | 'starting'
  | 'running'
  | 'crashed'
  | 'stopping'
  | 'stopped'
  | 'external'
  | 'unavailable';

export interface HostingCapabilityCheck {
  supported: boolean;
  detail: string;
}

export interface HostingCapabilitiesReport {
  platform: string;
  arch: string;
  nodeVersion: string;
  runtimeEnvironment: OpenCodeRuntimeEnvironment;
  childProcesses: HostingCapabilityCheck;
  nativeBinaryExecution: HostingCapabilityCheck;
  persistentStorage: HostingCapabilityCheck;
  backgroundProcesses: HostingCapabilityCheck;
  workspaceConfinement: HostingCapabilityCheck;
  previewProxy: HostingCapabilityCheck;
  restartRecovery: HostingCapabilityCheck;
  allRequiredSupported: boolean;
  missingCapabilities: string[];
  recommendedAlternative?: string;
  checkedAt: string;
}

export interface OpenCodeApiProbeSummary {
  globalHealth: boolean;
  globalHealthStatus?: number;
  session: boolean;
  config: boolean;
  provider: boolean;
  apiInfo: 'json' | 'html_spa' | 'unreachable';
  unauthenticatedRejected: boolean;
}

export interface OpenCodeRuntimeStatus {
  state: OpenCodeRuntimeState;
  managedInternally: boolean;
  installed: boolean;
  binarySource: 'pinned_dependency' | 'cached' | 'env_cli_path' | 'missing';
  binaryVersion?: string;
  compatibleVersion: boolean;
  serverUrl?: string;
  port?: number;
  pid?: number;
  authMode: 'auto_generated' | 'configured' | 'none';
  authConfigured: boolean;
  apiCompatible: boolean;
  apiProbes: OpenCodeApiProbeSummary;
  connectedProviders?: string[];
  configuredModel?: string;
  providerConfigured?: boolean;
  modelAvailable?: boolean;
  setupRequired?: boolean;
  nativeConfigPath?: string;
  lastSuccessfulModelResponseAt?: string;
  lastModelError?: string;
  /** @deprecated Legacy alias reflecting OpenCode's native OpenRouter provider only (never Assistant key). */
  openRouterProviderConnected: boolean;
  /** @deprecated Legacy alias for configuredModel. */
  openRouterModel?: string;
  openRouterConfigWritten?: boolean;
  nativeCatalogFreeCount?: number;
  nativeCatalogToolcallFreeCount?: number;
  restartCount: number;
  maxAutoRestarts: number;
  credentialRotatedAt?: string;
  lastStartedAt?: string;
  lastHealthCheckAt?: string;
  lastError?: string;
  inFlightRequests?: number;
  lastSessionActivityAt?: string;
  reason: string;
  hosting: HostingCapabilitiesReport;
}

export type IntegrationBadgeState =
  | 'installed'
  | 'configured'
  | 'running'
  | 'connected'
  | 'tested_successfully'
  | 'unavailable';

export interface IntegrationStatusDashboard {
  checkedAt: string;
  openCode: {
    badge: IntegrationBadgeState;
    installed: boolean;
    configured: boolean;
    running: boolean;
    connected: boolean;
    testedSuccessfully: boolean;
    managedInternally: boolean;
    version?: string;
    apiCompatible: boolean;
    apiProbes: OpenCodeApiProbeSummary;
    serverUrl?: string;
    authMode: 'auto_generated' | 'configured' | 'none';
    connectedProviders?: string[];
    configuredModel?: string;
    providerConfigured?: boolean;
    modelAvailable?: boolean;
    setupRequired?: boolean;
    nativeConfigPath?: string;
    lastSuccessfulModelResponseAt?: string;
    lastModelError?: string;
    /** @deprecated Legacy alias reflecting OpenCode's native OpenRouter provider only (never Assistant key). */
    openRouterProviderConnected: boolean;
    state?: OpenCodeRuntimeState;
    inFlightRequests?: number;
    lastSessionActivityAt?: string;
    restartCount: number;
    credentialRotatedAt?: string;
    lastHealthCheckAt?: string;
    reason: string;
  };
  openRouter: {
    badge: IntegrationBadgeState;
    configured: boolean;
    connected: boolean;
    testedSuccessfully: boolean;
    modelsCount: number;
    selectedModel: string;
    selectedModelPricingStatus: 'verified_free' | 'paid' | 'unpriced' | 'auto';
    freeOnlyDefault: boolean;
    maxUsdBudgetPerRun: number;
    maxModelCallsPerRun: number;
    lastUpdatedAt?: string | null;
    reason: string;
  };
  workspaceStorage: {
    badge: IntegrationBadgeState;
    driver: string;
    writable: boolean;
    workspaceCount: number;
    detail: string;
  };
  terminal: {
    badge: IntegrationBadgeState;
    driver: string;
    available: boolean;
    detail: string;
  };
  preview: {
    badge: IntegrationBadgeState;
    available: boolean;
    detail: string;
  };
  hosting: HostingCapabilitiesReport;
}

export interface OpenCodePatchChange {
  changeId: string;
  filePath: string;
  action: 'create' | 'modify';
  diffPreview: string;
  newContent: string;
  sizeBytes: number;
}

export type OpenCodeProposalStatus = 'pending' | 'approved' | 'rejected';

export interface OpenCodeProposal {
  proposalId: string;
  sessionId: string;
  challengeId: string;
  messageId: string;
  title: string;
  summary: string;
  status: OpenCodeProposalStatus;
  autoApplyDisabled: true;
  changes: OpenCodePatchChange[];
  createdAt: string;
  decidedAt?: string;
  decisionNote?: string;
}

export interface OpenCodeToolCallSummary {
  tool: string;
  callId: string;
  status: 'pending' | 'running' | 'completed' | 'error';
  title?: string;
  inputSummary?: string;
  outputSummary?: string;
}

export interface OpenCodeMessage {
  id: string;
  sessionId: string;
  challengeId: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  proposalIds: string[];
  toolCalls?: OpenCodeToolCallSummary[];
  modifiedFiles?: string[];
  nativeDiffCount?: number;
  warnings: string[];
  createdAt: string;
}

export interface OpenCodeSession {
  sessionId: string;
  challengeId: string;
  taskId?: string;
  title: string;
  remoteSessionId?: string;
  model?: string;
  status: 'active' | 'fallback';
  workspaceScope: string;
  secretsExcluded: true;
  initialPlanSent?: boolean;
  initialPlanHash?: string;
  initialPlanSentAt?: string;
  messages: OpenCodeMessage[];
  proposals: OpenCodeProposal[];
  createdAt: string;
  updatedAt: string;
}

export interface OpenCodeWorkspaceResponse {
  challengeId: string;
  status: OpenCodeHealthStatus;
  sessions: OpenCodeSession[];
  activeSessionId: string | null;
}

// ===== PHASE 5: NATIVE OPENCODE PROVIDER SETUP & CONFIG RECOVERY =====

export interface OpenCodeNativeModelOption {
  fullId: string;
  providerID: string;
  modelID: string;
  name: string;
  status: string;
  isFree: boolean;
  costInput?: number;
  costOutput?: number;
  contextLimit?: number;
  toolcall: boolean;
  reasoning: boolean;
}

export interface OpenCodeNativeProviderOption {
  id: string;
  name: string;
  connected: boolean;
  hasStoredCredential: boolean;
  defaultModel?: string;
  modelsCount: number;
  freeModelsCount: number;
  models: OpenCodeNativeModelOption[];
}

export type OpenCodeModelStatus =
  | 'verified'
  | 'catalog_only'
  | 'unauthenticated'
  | 'rate_limited'
  | 'unavailable'
  | 'unconfigured'
  | 'invalid';

export type OpenCodeVerifyErrorCategory =
  | 'runtime_unavailable'
  | 'unconfigured'
  | 'unauthenticated'
  | 'rate_limited'
  | 'model_unavailable'
  | 'timeout'
  | 'upstream_error';

export type OpenCodeConfigIssueCode =
  | 'INVALID_MODEL'
  | 'MODEL_NOT_FOUND'
  | 'PROVIDER_NOT_CONNECTED'
  | 'MODEL_DEPRECATED'
  | 'UNCONFIGURED'
  | 'AUTH_MISSING'
  | 'AUTH_EXPIRED'
  | 'RATE_LIMITED'
  | 'LEGACY_EMPTY_PROVIDER'
  | 'PARSE_ERROR';

export interface OpenCodeConfigIssue {
  code: OpenCodeConfigIssueCode;
  severity: 'error' | 'warning' | 'info';
  message: string;
  field?: string;
}

export interface OpenCodeConfigBackupSummary {
  fileName: string;
  createdAt: string;
  sizeBytes: number;
}

export interface OpenCodeVerifyModelResult {
  ok: boolean;
  checkedAt: string;
  model?: string;
  latencyMs: number;
  message: string;
  responsePreview?: string;
  error?: string;
  errorCategory?: OpenCodeVerifyErrorCategory;
  recoveryAction?: string;
  diagnostics?: OpenCodeNativeConfigDiagnostics;
}

export interface OpenCodeNativeConfigDiagnostics {
  checkedAt: string;
  configPath: string;
  authStorePath?: string;
  runtimeReachable?: boolean;
  configExists: boolean;
  validJson: boolean;
  configuredModel?: string;
  configuredSmallModel?: string;
  configuredProviderIDs: string[];
  emptyLegacyProviderIDs: string[];
  connectedProviders: string[];
  credentialedProviderIDs: string[];
  permissionsSummary: Record<string, string>;
  providerConfigured: boolean;
  modelAvailable: boolean;
  modelStatus?: OpenCodeModelStatus;
  setupRequired: boolean;
  recoveryRecommended: boolean;
  issues: OpenCodeConfigIssue[];
  providers: OpenCodeNativeProviderOption[];
  backups: OpenCodeConfigBackupSummary[];
  authCommandHint: string;
  lastSuccessfulModelResponseAt?: string;
  lastModelError?: string;
  lastVerificationResult?: Omit<OpenCodeVerifyModelResult, 'diagnostics'>;
}

export interface OpenCodeSetAuthPayload {
  providerID: string;
  apiKey: string;
}

export interface OpenCodeAuthMutationResult {
  ok: boolean;
  providerID: string;
  action: 'set' | 'removed';
  message: string;
  diagnostics: OpenCodeNativeConfigDiagnostics;
}

export interface OpenCodeApplyConfigPayload {
  providerID: string;
  modelID: string;
  setSmallModel?: boolean;
  removeEmptyLegacyProviders?: boolean;
  allowPaid?: boolean;
  confirmReplace: boolean;
}

export interface OpenCodeApplyConfigResult {
  ok: boolean;
  message: string;
  backupCreated: boolean;
  backupFileName?: string;
  restarted: boolean;
  appliedModel: string;
  diagnostics: OpenCodeNativeConfigDiagnostics;
}

// ===== AUTOMATED CHALLENGE SOLVE WORKFLOW CONTRACTS =====

export const SOLVE_PROGRESS_STAGES = [
  'analyzing_challenge',
  'specialists_working',
  'verifying_solution',
  'flag_found',
  'not_verified',
  'failed',
] as const;

export type SolveProgressStage = (typeof SOLVE_PROGRESS_STAGES)[number];

export interface PublicSolveEvidenceSummary {
  fileCount: number;
  inspectedArtifacts: string[];
  evidenceCount: number;
  contradictionCount: number;
  verifiedFindingCount: number;
}

export interface RejectedFlagCandidate {
  flag: string;
  reason: string;
}

export interface SolveTechnicalDetails {
  workspace: {
    workspaceId: string;
    ready: boolean;
    fileCount: number;
    terminalDriver: TerminalDriverKind | 'unavailable';
    terminalConnected: boolean;
    networkMode: NetworkPolicyMode | 'offline';
  };
  openRouter: {
    configured: boolean;
    status: 'completed' | 'partial' | 'failed' | 'unconfigured' | 'skipped';
    modelsUsed: string[];
    totalCalls: number;
    maxCallsBudget: number;
    actualTotalTokens: number;
    estimatedPromptTokensTotal: number;
    providerReportedCostUsd: number | null;
    estimatedCostUsd: number | null;
    usdCeiling: number | null;
    freeOnlyDefault: boolean;
    error?: string;
  };
  openCode: {
    enabled: boolean;
    available: boolean;
    mode: OpenCodeHealthStatus['mode'];
    connectionMode?: OpenCodeConnectionMode;
    sessionId?: string;
    proposedFilesCount: number;
    findingsRecordedCount: number;
    statusReason: string;
    error?: string;
  };
  specialists: Array<{
    role: SpecialistRoleId;
    displayName: string;
    status: AgentTaskStatus;
    selectedModel?: string;
    findingsCount: number;
    durationMs?: number;
    error?: string;
  }>;
  executionErrors: string[];
  iterationsCompleted: number;
}

export interface PublicSolveResult {
  solveId: string;
  challengeId: string;
  challengeTitle: string;
  detectedCategory: ChallengeCategory;
  stage: SolveProgressStage;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  outcome: 'pending' | 'flag_found' | 'not_verified' | 'failed';
  verified: boolean;
  verifiedFlag: string | null;
  shortExplanation: string;
  verificationSummary: string;
  unresolvedReasons: string[];
  rejectedCandidates: RejectedFlagCandidate[];
  selectedSpecialists: SpecialistRoleId[];
  openCodeUsed: boolean;
  openCodeStatusReason: string;
  instanceDetection?: ChallengeInstanceDetection;
  agentRunId?: string;
  evidenceSummary: PublicSolveEvidenceSummary;
  technicalDetails?: SolveTechnicalDetails;
  warnings: string[];
  startedAt: string;
  completedAt?: string;
  updatedAt: string;
}

export interface StartSolveRequest {
  challengeId: string;
  objective?: string;
  instructions?: string;
  officialLinks?: string[];
  modelChoice?: string;
  allowDuplicate?: boolean;
}

// ===== DUAL-MODE AUTONOMOUS AGENT PLATFORM CONTRACTS =====

export const TASK_WORKFLOW_MODES = ['BUILD', 'SOLVE', 'ASSISTANT', 'NEEDS_CLARIFICATION'] as const;
export type TaskWorkflowMode = (typeof TASK_WORKFLOW_MODES)[number];

export type PlatformTarget = 'builder' | 'ctf' | 'assistant';

export const DUAL_TASK_PROGRESS_STAGES = [
  'understanding_request',
  'selecting_workflow',
  'preparing_workspace',
  'agents_working',
  'testing_verification',
  'completed',
  'needs_clarification',
  'failed',
] as const;

export type DualTaskProgressStage = (typeof DUAL_TASK_PROGRESS_STAGES)[number];

export const GENERAL_TASK_CATEGORIES = [
  'NEW_PROJECT',
  'MODIFY_PROJECT',
  'DEBUG_PROJECT',
  'EXPLAIN_CODE',
  'AUTOMATE_TASK',
  'DATA_ANALYSIS',
  'SECURITY_CTF',
  'CHALLENGE_ANALYSIS',
  'GENERAL_ASSISTANCE',
  'NEEDS_CLARIFICATION',
  'OTHER',
] as const;

export type GeneralTaskCategory = (typeof GENERAL_TASK_CATEGORIES)[number];

export const GENERAL_SPECIALIST_ROLES = [
  'software_architect',
  'frontend_developer',
  'backend_developer',
  'database_engineer',
  'ui_ux_specialist',
  'debugging_specialist',
  'testing_qa',
  'security_reviewer',
  'code_reviewer',
  'documentation_specialist',
] as const;

export type GeneralSpecialistRoleId = (typeof GENERAL_SPECIALIST_ROLES)[number];

export interface GeneralSpecialistProfile {
  role: GeneralSpecialistRoleId;
  displayName: string;
  focus: string;
}

export type ProjectPreviewStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'failed'
  | 'unsupported';

export interface ProjectPreviewState {
  workspaceId: string;
  status: ProjectPreviewStatus;
  kind?: 'static' | 'node-server';
  port?: number;
  previewPath?: string;
  entrypoint?: string;
  command?: string;
  startedAt?: string;
  lastLog?: string;
  error?: string;
  logs: string[];
}

export interface ProjectConversationTurn {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  summary?: string;
}

export interface ProjectFileTreeNode {
  path: string;
  name: string;
  sizeBytes: number;
  extension: string;
}

export interface ProjectWorkspaceSummary {
  workspaceId: string;
  platform?: 'builder';
  rootPathLabel?: string;
  title: string;
  description: string;
  category: GeneralTaskCategory;
  techStack: string[];
  fileCount: number;
  taskCount: number;
  lastTaskStatus?: 'running' | 'completed' | 'needs_clarification' | 'failed' | 'cancelled';
  buildStatus?: BuildVerificationStatus;
  previewStatus: ProjectPreviewStatus;
  previewPath?: string;
  latestTaskId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AnalystClassificationDecision {
  mode: TaskWorkflowMode;
  taskCategory?: GeneralTaskCategory;
  generalSpecialists?: GeneralSpecialistRoleId[];
  confidence: 'high' | 'medium' | 'low';
  rationale: string;
  objective: string;
  detectedDomain: string;
  requiredTools: string[];
  suggestedStack?: string[];
  selectedSpecialists: SpecialistRoleId[];
  executionPlan: string[];
  clarificationQuestion?: string;
  classifiedBy: 'openrouter_ai' | 'deterministic_heuristic';
  modelUsed?: string;
  signals: string[];
}

export interface CollaborationExchangeRecord {
  round: number;
  actor: 'analyst_team' | 'openrouter' | 'opencode' | 'workspace_runner';
  phase: 'classify' | 'plan' | 'execute' | 'review' | 'improve' | 'verify';
  summary: string;
  artifactsReferenced: string[];
  errorsDetected: string[];
  timestamp: string;
}

export interface BuildProjectFileSummary {
  path: string;
  sizeBytes: number;
  action: 'created' | 'modified';
  appliedBy: 'openrouter' | 'opencode';
}

export interface BuildCommandRecord {
  command: string;
  purpose: string;
  exitCode: number;
  durationMs: number;
  outputPreview: string;
  status: 'passed' | 'failed' | 'blocked';
  round: number;
  executedAt: string;
}

export type BuildVerificationStatus =
  | 'verified_passing'
  | 'build_failed'
  | 'files_generated_untested'
  | 'blocked';

export interface BuildProjectResult {
  projectSummary: string;
  techStack: string[];
  workspaceId: string;
  buildStatus: BuildVerificationStatus;
  testsRun: boolean;
  testsPassed: boolean;
  buildRun: boolean;
  buildPassed: boolean;
  artifacts: BuildProjectFileSummary[];
  commandsExecuted: BuildCommandRecord[];
  collaborationRounds: number;
  openRouterUsed: boolean;
  openRouterStatusReason: string;
  openCodeUsed: boolean;
  openCodeStatusReason: string;
  openRouterNotes: string[];
  openCodeNotes: string[];
  unresolvedIssues: string[];
  modelsUsed: string[];
  totalModelCalls: number;
  actualTotalTokens: number;
  providerReportedCostUsd: number | null;
  estimatedCostUsd: number | null;
  freeOnlyMode: boolean;
  usdCeiling: number | null;
}

export interface ImplementationPlanStep {
  step: number;
  description: string;
  expectedResult: string;
}

export interface ImplementationPlan {
  taskId: string;
  workspaceId: string;
  workspaceType: 'builder' | 'ctf';
  originalRequest: string;
  taskClassification: string;
  projectContext: {
    existingProject: boolean;
    projectName: string;
    workspacePath: string;
  };
  analysis: {
    requirements: string[];
    assumptions: string[];
    technicalDecisions: string[];
    risks: string[];
  };
  architecture: {
    frontend: string[];
    backend: string[];
    database: string[];
    integrations: string[];
  };
  implementationPlan: ImplementationPlanStep[];
  dependencies: string[];
  acceptanceCriteria: string[];
  testingPlan: string[];
  securityRequirements: string[];
  completionRequirements: string[];
}

export interface PlanValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  planHash: string;
  refined: boolean;
}

export interface PlanningSpecialistContribution {
  specialist: string;
  status: 'completed' | 'skipped' | 'failed';
  summary: string;
  modelUsed?: string;
}

export interface OpenCodeHandoffRecord {
  taskId: string;
  workspaceId: string;
  sessionId?: string;
  remoteSessionId?: string;
  planHash: string;
  initialMessageDelivered: boolean;
  duplicatePrevented: boolean;
  configuredModel?: string;
  nativeFilesModified?: string[];
  toolCalls?: OpenCodeToolCallSummary[];
  deliveredAt?: string;
  error?: string;
}

export interface DualTaskTechnicalDetails {
  workspace: {
    workspaceId: string;
    ready: boolean;
    fileCount: number;
    terminalDriver: TerminalDriverKind | 'unavailable';
    terminalConnected: boolean;
    networkMode: NetworkPolicyMode | 'offline';
  };
  planning?: {
    status:
      | 'completed'
      | 'unconfigured'
      | 'auth_failed'
      | 'no_eligible_model'
      | 'invalid_plan'
      | 'timeout'
      | 'failed'
      | 'deterministic_fallback';
    source: 'openrouter_ai' | 'deterministic_fallback' | 'none';
    validationPassed: boolean;
    validationErrors: string[];
    planHash?: string;
    specialistsConsulted: string[];
    modelsUsed: string[];
    refined: boolean;
    error?: string;
  };
  openRouter: {
    configured: boolean;
    status: 'completed' | 'partial' | 'failed' | 'unconfigured' | 'skipped';
    modelsUsed: string[];
    totalCalls: number;
    maxCallsBudget: number;
    actualTotalTokens: number;
    providerReportedCostUsd: number | null;
    estimatedCostUsd: number | null;
    usdCeiling: number | null;
    freeOnlyDefault: boolean;
    error?: string;
  };
  openCode: {
    enabled: boolean;
    available: boolean;
    mode: OpenCodeHealthStatus['mode'];
    connectionMode?: OpenCodeConnectionMode;
    sessionId?: string;
    remoteSessionId?: string;
    configuredModel?: string;
    initialPlanDelivered?: boolean;
    duplicatePrevented?: boolean;
    proposedFilesCount: number;
    appliedFilesCount: number;
    statusReason: string;
    error?: string;
  };
  executionErrors: string[];
  iterationsCompleted: number;
}

export const ORCHESTRATOR_LOGICAL_ROLES = [
  'analyst',
  'planner',
  'software_architect',
  'frontend_developer',
  'backend_developer',
  'database_engineer',
  'ui_ux_specialist',
  'opencode_executor',
  'debugging_specialist',
  'testing_qa',
  'security_reviewer',
  'code_reviewer',
  'documentation_specialist',
  'verification_analyst',
] as const;

export type OrchestratorLogicalRoleId = (typeof ORCHESTRATOR_LOGICAL_ROLES)[number];

export type OrchestratorSpecialistStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface OrchestratorSpecialistTelemetry {
  role: OrchestratorLogicalRoleId;
  displayName: string;
  category: 'core' | 'engineering' | 'quality';
  status: OrchestratorSpecialistStatus;
  responsibility: string;
  dependencies: OrchestratorLogicalRoleId[];
  modelUsed?: string;
  outputSummary?: string;
  artifacts?: string[];
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface OrchestratorArchitectureTelemetry {
  checkedAt: string;
  orchestratorState: 'idle' | 'active' | 'degraded';
  autonomousMode: true;
  manualEngagementRequired: false;
  activeTasksCount: number;
  totalTasksCount: number;
  openCodeRuntime: {
    state: OpenCodeRuntimeState;
    installed: boolean;
    apiCompatible: boolean;
    managedInternally: boolean;
    version?: string;
    reason: string;
  };
  openRouter: {
    configured: boolean;
    modelsCount: number;
  };
  activeRun: {
    taskId: string;
    title: string;
    mode: TaskWorkflowMode;
    taskCategory?: GeneralTaskCategory;
    stage: DualTaskProgressStage;
    status: PublicDualTaskResult['status'];
    workspaceId: string;
    startedAt: string;
    completedAt?: string;
    buildStatus?: BuildVerificationStatus;
    verificationPassed: boolean;
    openRouterUsed: boolean;
    openCodeUsed: boolean;
    openCodeStatusReason: string;
    modelsUsed: string[];
    totalModelCalls: number;
    actualTotalTokens: number;
    estimatedCostUsd: number | null;
    collaborationLog: CollaborationExchangeRecord[];
    specialists: OrchestratorSpecialistTelemetry[];
    unresolvedIssues: string[];
  } | null;
  idleRoster: OrchestratorSpecialistTelemetry[];
  recentTasks: Array<{
    taskId: string;
    title: string;
    mode: TaskWorkflowMode;
    taskCategory?: GeneralTaskCategory;
    status: PublicDualTaskResult['status'];
    stage: DualTaskProgressStage;
    workspaceId: string;
    startedAt: string;
    completedAt?: string;
    summary: string;
  }>;
}

export type WorkspaceHandoffType = 'builder' | 'ctf' | 'assistant';

export interface WorkspaceHandoff {
  taskId: string;
  workspaceId: string;
  workspaceType: WorkspaceHandoffType;
  projectId?: string;
  challengeId?: string;
  conversationId?: string;
  route: string;
  status: 'running' | 'completed' | 'needs_clarification' | 'failed' | 'cancelled';
  initialRequest: string;
  matchedExisting?: boolean;
  createdWorkspace?: boolean;
  targetName?: string;
}

export interface PublicDualTaskResult {
  taskId: string;
  workspaceId: string;
  platform?: PlatformTarget;
  handoff?: WorkspaceHandoff;
  title: string;
  requestText: string;
  instructions?: string;
  officialLinks?: string[];
  mode: TaskWorkflowMode;
  taskCategory?: GeneralTaskCategory;
  generalSpecialists?: GeneralSpecialistRoleId[];
  iterationNumber?: number;
  isIteration?: boolean;
  conversationTurns?: ProjectConversationTurn[];
  preview?: ProjectPreviewState;
  stage: DualTaskProgressStage;
  status: 'running' | 'completed' | 'needs_clarification' | 'failed' | 'cancelled';
  analystDecision?: AnalystClassificationDecision;
  implementationPlan?: ImplementationPlan;
  planValidation?: PlanValidationResult;
  openCodeHandoff?: OpenCodeHandoffRecord;
  clarificationQuestion?: string;
  clarificationCandidates?: Array<{
    workspaceType: 'builder' | 'ctf';
    workspaceId: string;
    title: string;
    reason: string;
  }>;
  clarificationHistory: Array<{ question: string; answer: string; answeredAt: string }>;
  collaborationLog: CollaborationExchangeRecord[];
  specialists?: OrchestratorSpecialistTelemetry[];
  solveRunId?: string;
  solveResult?: PublicSolveResult;
  buildResult?: BuildProjectResult;
  assistantResponse?: string;
  assistantConversationId?: string;
  acquisitionSummary?: CtfAcquisitionSummary;
  technicalDetails?: DualTaskTechnicalDetails;
  warnings: string[];
  summary: string;
  startedAt: string;
  completedAt?: string;
  updatedAt: string;
}

export interface SubmitDualTaskRequest {
  title?: string;
  description: string;
  instructions?: string;
  officialLinks?: string[];
  workspaceId?: string;
  modelChoice?: string;
  allowDuplicate?: boolean;
  isIteration?: boolean;
  preferredStack?: string;
  attachmentHints?: Array<{ name: string; sizeBytes?: number }>;
  deferExecution?: boolean;
}

// ===== B345T 44 Assistant (Conversational AI Chatbot) =====

export type AssistantMessageRole = 'user' | 'assistant';

export interface AssistantMessage {
  id: string;
  role: AssistantMessageRole;
  content: string;
  createdAt: string;
  modelLabel?: string;
  modelId?: string;
  providerId?: string;
  fallbackUsed?: boolean;
  streamed?: boolean;
  error?: string;
  status?: 'streaming' | 'completed' | 'error';
}

export interface AssistantConversationSummary {
  id: string;
  title: string;
  messageCount: number;
  lastMessagePreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantConversation {
  id: string;
  title: string;
  messages: AssistantMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface AssistantModelCandidate {
  id: string;
  providerId: string;
  friendlyLabel: string;
  displayName: string;
  isVerifiedFree: boolean;
  pricingLabel: string;
  contextLength: number | null;
  supportedParameters: string[];
  supportsStreaming: boolean;
  suitabilityScore: number;
  suitabilityReason: string;
  description: string;
}

export interface AssistantModelConfig {
  mode: 'auto' | 'manual';
  selectedModelId: string;
  freeOnlyEnforced: boolean;
  maxUsdBudgetPerRun: number;
}

export interface AssistantStatusSummary {
  available: boolean;
  openRouterConfigured: boolean;
  catalogueLoaded: boolean;
  catalogueCount: number;
  verifiedFreeConversationalCount: number;
  config: AssistantModelConfig;
  activeModel: AssistantModelCandidate | null;
  fallbackCount: number;
  builderModelLabel: string;
  openCodeStatusLabel: string;
  pricingPolicyLabel: string;
  reason: string;
  checkedAt: string;
}

export type AssistantStreamEvent =
  | {
      type: 'meta';
      conversationId: string;
      userMessage: AssistantMessage;
      assistantMessageId: string;
      modelLabel: string;
      modelId: string;
      providerId: string;
      fallbackUsed: boolean;
    }
  | {
      type: 'delta';
      text: string;
    }
  | {
      type: 'done';
      message: AssistantMessage;
      conversation: AssistantConversationSummary;
    }
  | {
      type: 'error';
      error: string;
      message?: AssistantMessage;
    };

// ===== DUAL-PLATFORM ARCHITECTURE CONTRACTS (BUILDER IDE + CTF CHALLENGE LAB) =====

export type BuilderProjectTemplate = 'blank' | 'web' | 'react-vite' | 'node-api';

export interface BuilderProjectRecord {
  id: string;
  ownerId: string;
  platform: 'builder';
  title: string;
  description: string;
  category: GeneralTaskCategory;
  template: BuilderProjectTemplate;
  techStack: string[];
  buildStatus: BuildVerificationStatus;
  lastTaskStatus?: 'running' | 'completed' | 'needs_clarification' | 'failed' | 'cancelled';
  latestTaskId?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BuilderFileEntry {
  path: string;
  name: string;
  kind: 'file' | 'folder';
  sizeBytes: number;
  extension: string;
  updatedAt: string;
  children?: BuilderFileEntry[];
}

export interface BuilderSearchMatch {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface BuilderDiagnosticItem {
  path: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'info';
  source: string;
  message: string;
}

export interface BuilderCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  status: 'passed' | 'failed' | 'blocked';
  cwdLabel: string;
  executedAt: string;
  blockedReason?: string;
}

export interface BuilderCommandHistoryEntry {
  id: string;
  command: string;
  exitCode: number;
  status: 'passed' | 'failed' | 'blocked';
  durationMs: number;
  executedAt: string;
}

export interface BuilderGitStatus {
  available: boolean;
  initialized: boolean;
  branch?: string;
  changes: Array<{ status: string; path: string }>;
  summary: string;
}

export interface BuilderEnvKeySummary {
  file: string;
  keys: Array<{ key: string; hasDefault: boolean }>;
}

export interface BuilderProjectMeta {
  projectId: string;
  rootPathLabel: string;
  buildStatus: BuildVerificationStatus;
  dependencies: {
    hasPackageJson: boolean;
    name?: string;
    version?: string;
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  envConfig: BuilderEnvKeySummary[];
  git: BuilderGitStatus;
  logs: Array<{ timestamp: string; level: 'info' | 'warn' | 'error'; message: string }>;
  diagnosticsCount: { errors: number; warnings: number };
  lastTestResult?: BuilderCommandResult;
  lastBuildResult?: BuilderCommandResult;
}

export type CtfAcquisitionStatus =
  | 'idle'
  | 'acquiring'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'no_resources';

export interface CtfAcquiredResource {
  url: string;
  fileName?: string;
  fileId?: string;
  sizeBytes?: number;
  sha256?: string;
  status: 'downloaded' | 'skipped' | 'failed';
  error?: string;
  downloadedAt: string;
}

export interface CtfAcquisitionSummary {
  challengeId: string;
  status: CtfAcquisitionStatus;
  detectedDownloadUrls: string[];
  detectedResourcePages: string[];
  detectedInstanceLinks: string[];
  resources: CtfAcquiredResource[];
  warnings: string[];
  lastRunAt: string;
}

export interface CtfWorkspaceFileEntry {
  path: string;
  name: string;
  kind: 'file' | 'folder';
  sizeBytes: number;
  extension: string;
  updatedAt: string;
  isAttachment: boolean;
  fileId?: string;
  sha256?: string;
}

export interface DualPlatformSubsystemStatus {
  id: string;
  name: string;
  platform: 'shared' | 'builder' | 'ctf';
  state: 'ready' | 'active' | 'degraded' | 'unconfigured' | 'offline';
  summary: string;
  configured?: boolean;
  tested?: boolean;
  available?: boolean;
  lastCheckedAt?: string;
  error?: string;
  metrics: Array<{ label: string; value: string }>;
}

export interface DualPlatformSystemTelemetry {
  checkedAt: string;
  separationEnforced: boolean;
  builderRootLabel: string;
  ctfRootLabel: string;
  subsystems: DualPlatformSubsystemStatus[];
  counts: {
    builderProjects: number;
    builderRunningPreviews: number;
    ctfChallenges: number;
    ctfAcquiredResources: number;
    totalTasks: number;
    assistantConversations: number;
  };
}
