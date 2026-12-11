import type {
  AgentCommandRecommendation,
  AgentRunLimits,
  AgentTaskStatus,
  AgentTaskSummary,
  AnalyzedChallengeFileSummary,
  Challenge,
  ConsolidatedInvestigationReport,
  ContradictionRecord,
  EvidenceConfidenceLevel,
  EvidenceKind,
  EvidenceSourceRef,
  InvestigationEvent,
  ModelTier,
  OrchestrationRunStatus,
  PublicModelDescriptor,
  PublicModelUsageSummary,
  RoutingTaskCategory,
  SandboxInventorySummary,
  SharedEvidenceItem,
  SpecialistRoleId,
  TerminalHistoryEntry,
} from '../../shared/types.js';

export type AgentRunStatus = OrchestrationRunStatus;
export type { AgentTaskStatus, AgentRunLimits };

export interface AgentTask extends AgentTaskSummary {
  runId: string;
  ownerId: string;
}

export interface AgentRunResult {
  report: ConsolidatedInvestigationReport;
  completedAt: string;
}

export interface AgentRun {
  runId: string;
  ownerId: string;
  challengeId: string;
  challengeTitle: string;
  taskCategory: RoutingTaskCategory;
  status: AgentRunStatus;
  phase: string;
  requestedModel: string;
  userPrompt?: string;
  includeFiles: boolean;
  maxOutputTokens: number;
  selectedSpecialists: SpecialistRoleId[];
  skippedSpecialists: Array<{ role: SpecialistRoleId; reason: string }>;
  tasks: AgentTask[];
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

export interface ModelUsageRecord {
  eventId: string;
  runId: string;
  taskId: string;
  ownerId: string;
  challengeId: string;
  providerId: string;
  modelId: string;
  pricingClass: ModelTier;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedPromptTokens: number;
  providerReportedCostUsd: number | null;
  estimatedCostUsd: number | null;
  pricingDocumented: boolean;
  recordedAt: string;
}

export interface ModelUsageSummary {
  runId: string;
  ownerId: string;
  totalCalls: number;
  actualPromptTokens: number;
  actualCompletionTokens: number;
  actualTotalTokens: number;
  estimatedPromptTokensTotal: number;
  providerReportedCostUsd: number | null;
  estimatedCostUsd: number | null;
  undocumentedPricingCalls: number;
  modelsUsed: string[];
}

export interface AgentRunListOptions {
  ownerId?: string;
  challengeId?: string;
  status?: AgentRunStatus;
  limit?: number;
  offset?: number;
}

export interface AgentRunStore {
  init(): Promise<void>;
  createRun(run: AgentRun): Promise<AgentRun>;
  getRun(runId: string): Promise<AgentRun | null>;
  listRuns(options?: AgentRunListOptions): Promise<{ runs: AgentRun[]; totalCount: number; filteredCount: number }>;
  updateRun(runId: string, updater: (current: AgentRun) => AgentRun): Promise<AgentRun | null>;
  countActiveRuns(ownerId?: string): Promise<{ globalActive: number; ownerActive: number }>;
}

export interface ModelUsageStore {
  init(): Promise<void>;
  recordUsage(record: ModelUsageRecord): Promise<{ recorded: boolean; record: ModelUsageRecord }>;
  getRunUsageSummary(runId: string, maxCallsBudget: number, usdCeiling: number | null, freeOnlyDefault: boolean): Promise<PublicModelUsageSummary>;
  getOwnerUsageSummary(ownerId: string): Promise<{
    totalCalls: number;
    actualTotalTokens: number;
    estimatedPromptTokensTotal: number;
    providerReportedCostUsd: number | null;
    estimatedCostUsd: number | null;
  }>;
}

export interface WorkspaceEvidencePacket {
  fileSections: string[];
  summaries: AnalyzedChallengeFileSummary[];
  verifiedFileNames: Map<string, { id: string; sha256Prefix: string }>;
  terminalHistory: TerminalHistoryEntry[];
}

export interface SpecialistFindingDraft {
  kind: EvidenceKind;
  claim: string;
  confidence: EvidenceConfidenceLevel;
  confidenceBasis: string;
  sources: EvidenceSourceRef[];
}

export interface SpecialistExecutionOutput {
  summary: string;
  findings: SpecialistFindingDraft[];
  unresolvedQuestions: string[];
  commandRecommendations: Array<{
    command: string;
    rationale: string;
  }>;
}

export interface SpecialistExecutionContext {
  runId: string;
  taskId: string;
  ownerId: string;
  challenge: Challenge;
  taskCategory: RoutingTaskCategory;
  userPrompt?: string;
  includeFiles: boolean;
  maxOutputTokens: number;
  requestedModel: string;
  allowPaidTiers: boolean;
  evidencePacket: WorkspaceEvidencePacket;
  priorFindings: SharedEvidenceItem[];
  contradictions: ContradictionRecord[];
  signal: AbortSignal;
}

export interface SpecialistModelExecutionResult {
  text: string;
  selectedModel: PublicModelDescriptor;
  providerId: string;
  pricingClass: ModelTier;
  routingReason: string;
  fallbackUsed: boolean;
  attempts: AgentTaskSummary['attempts'];
  estimatedPromptTokens: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  providerReportedCostUsd?: number | null;
  finishReason: string;
  durationMs: number;
}

export interface SpecialistSelectionResult {
  selected: Array<{ role: SpecialistRoleId; reason: string }>;
  skipped: Array<{ role: SpecialistRoleId; reason: string }>;
}

export type SpecialistCommandProposal = Omit<AgentCommandRecommendation, 'id'>;
