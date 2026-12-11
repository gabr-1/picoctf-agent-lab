import type {
  AdaptiveLearningStateResponse,
  AgentAnalyzeRequest,
  AgentAnalyzeResponse,
  ArchitectureOverviewResponse,
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeIntelligenceResponse,
  ChallengeLearningState,
  ChallengeProfile,
  ChallengeUpdateInput,
  CreateAgentRunRequest,
  CreateAgentRunResponse,
  EvidenceConfidenceLevel,
  EvidenceNotebookEntry,
  EvidenceRelationship,
  EvidenceRelationshipType,
  EvidenceSourceType,
  EvidenceWorkspaceResponse,
  HypothesisRecord,
  HypothesisStatus,
  InvestigationPlan,
  InvestigationStepStatus,
  LearningConversationMessage,
  ListAgentRunsResponse,
  ModelCapability,
  ModelsCatalogueResponse,
  ModelsRefreshResponse,
  NotebookEvidenceClassification,
  PlanAdaptationEvent,
  ProgressiveHintLevel,
  PublicAgentRun,
  RevealedHintRecord,
  SolutionExplanationReport,
  TerminalHistoryEntry,
  TerminalStatusResponse,
  VerificationAndReportsResponse,
  VerificationAssessment,
} from '@shared/types';

export interface ModelsCatalogueQuery {
  search?: string;
  freeOnly?: boolean;
  capability?: ModelCapability | '';
  providerId?: string;
  limit?: number;
  offset?: number;
}

function buildModelsQueryString(query: ModelsCatalogueQuery = {}): string {
  const params = new URLSearchParams();
  if (query.search?.trim()) {
    params.set('search', query.search.trim());
  }
  if (query.freeOnly !== undefined) {
    params.set('freeOnly', String(query.freeOnly));
  }
  if (query.capability) {
    params.set('capability', query.capability);
  }
  if (query.providerId) {
    params.set('providerId', query.providerId);
  }
  if (query.limit !== undefined) {
    params.set('limit', String(query.limit));
  }
  if (query.offset !== undefined) {
    params.set('offset', String(query.offset));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Request failed with status ${res.status}`);
  }
  return data;
}

export async function fetchChallenges(): Promise<Challenge[]> {
  const res = await fetch('/api/challenges');
  const data = await parseJsonResponse<{ challenges: Challenge[] }>(res);
  return data.challenges;
}

export async function createChallenge(input: ChallengeCreateInput): Promise<Challenge> {
  const res = await fetch('/api/challenges', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = await parseJsonResponse<{ challenge: Challenge }>(res);
  return data.challenge;
}

export async function updateChallenge(
  id: string,
  patch: ChallengeUpdateInput
): Promise<Challenge> {
  const res = await fetch(`/api/challenges/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await parseJsonResponse<{ challenge: Challenge }>(res);
  return data.challenge;
}

export async function deleteChallenge(id: string): Promise<void> {
  const res = await fetch(`/api/challenges/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  await parseJsonResponse<{ deleted: boolean }>(res);
}

export async function uploadChallengeFile(
  challengeId: string,
  file: File
): Promise<ChallengeFile> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(`/api/challenges/${encodeURIComponent(challengeId)}/files`, {
    method: 'POST',
    body: formData,
  });
  const data = await parseJsonResponse<{ file: ChallengeFile }>(res);
  return data.file;
}

export async function deleteChallengeFile(
  challengeId: string,
  fileId: string
): Promise<void> {
  const res = await fetch(
    `/api/challenges/${encodeURIComponent(challengeId)}/files/${encodeURIComponent(fileId)}`,
    { method: 'DELETE' }
  );
  await parseJsonResponse<{ deleted: boolean }>(res);
}

export function getChallengeFileDownloadUrl(challengeId: string, fileId: string): string {
  return `/api/challenges/${encodeURIComponent(challengeId)}/files/${encodeURIComponent(fileId)}/download`;
}

export async function fetchArchitectureOverview(): Promise<ArchitectureOverviewResponse> {
  const res = await fetch('/api/system/architecture');
  return parseJsonResponse<ArchitectureOverviewResponse>(res);
}

export async function fetchModelsCatalogue(
  query: ModelsCatalogueQuery = {},
  authToken?: string
): Promise<ModelsCatalogueResponse> {
  const qs = buildModelsQueryString(query);
  const res = await fetch(`/api/models${qs}`, {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  return parseJsonResponse<ModelsCatalogueResponse>(res);
}

export async function refreshModelsCatalogue(
  query: ModelsCatalogueQuery = {},
  authToken?: string
): Promise<ModelsRefreshResponse> {
  const qs = buildModelsQueryString(query);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch(`/api/models/refresh${qs}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  return parseJsonResponse<ModelsRefreshResponse>(res);
}

export async function fetchTerminalStatus(authToken?: string): Promise<TerminalStatusResponse> {
  const res = await fetch('/api/terminal/status', {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  return parseJsonResponse<TerminalStatusResponse>(res);
}

export async function fetchTerminalHistory(
  challengeId: string,
  authToken?: string
): Promise<TerminalHistoryEntry[]> {
  const res = await fetch(`/api/terminal/${encodeURIComponent(challengeId)}/history`, {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  const data = await parseJsonResponse<{ history: TerminalHistoryEntry[] }>(res);
  return data.history;
}

export async function createTerminalWsTicket(
  challengeId: string,
  authToken?: string
): Promise<{ ticket: string; expiresInMs: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch('/api/terminal/ws-ticket', {
    method: 'POST',
    headers,
    body: JSON.stringify({ challengeId }),
  });
  return parseJsonResponse<{ ticket: string; expiresInMs: number }>(res);
}

export async function analyzeChallenge(
  input: AgentAnalyzeRequest,
  authToken?: string
): Promise<AgentAnalyzeResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch('/api/agents/analyze', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  return parseJsonResponse<AgentAnalyzeResponse>(res);
}

export async function startAgentRun(
  input: CreateAgentRunRequest,
  authToken?: string
): Promise<PublicAgentRun> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch('/api/agents/runs', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  const data = await parseJsonResponse<CreateAgentRunResponse>(res);
  return data.run;
}

export async function listAgentRuns(
  params: { challengeId?: string; limit?: number; offset?: number } = {},
  authToken?: string
): Promise<ListAgentRunsResponse> {
  const qs = new URLSearchParams();
  if (params.challengeId) qs.set('challengeId', params.challengeId);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';

  const res = await fetch(`/api/agents/runs${query}`, {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  return parseJsonResponse<ListAgentRunsResponse>(res);
}

export async function getAgentRun(runId: string, authToken?: string): Promise<PublicAgentRun> {
  const res = await fetch(`/api/agents/runs/${encodeURIComponent(runId)}`, {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  const data = await parseJsonResponse<{ run: PublicAgentRun }>(res);
  return data.run;
}

export async function cancelAgentRun(runId: string, authToken?: string): Promise<PublicAgentRun> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch(`/api/agents/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  const data = await parseJsonResponse<{ run: PublicAgentRun }>(res);
  return data.run;
}

// ===== STAGE 5 CLIENT APIS =====

export async function fetchChallengeIntelligence(
  challengeId: string
): Promise<ChallengeIntelligenceResponse> {
  const res = await fetch(`/api/intelligence/${encodeURIComponent(challengeId)}`);
  return parseJsonResponse<ChallengeIntelligenceResponse>(res);
}

export async function generateChallengeProfile(
  challengeId: string,
  options: { modelChoice?: string; useAi?: boolean } = {}
): Promise<ChallengeProfile> {
  const res = await fetch(`/api/intelligence/${encodeURIComponent(challengeId)}/profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  const data = await parseJsonResponse<{ profile: ChallengeProfile }>(res);
  return data.profile;
}

export async function generateInvestigationPlan(
  challengeId: string,
  overwriteExisting = false
): Promise<InvestigationPlan> {
  const res = await fetch(`/api/intelligence/${encodeURIComponent(challengeId)}/plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ overwriteExisting }),
  });
  const data = await parseJsonResponse<{ plan: InvestigationPlan }>(res);
  return data.plan;
}

export async function updateInvestigationStep(
  challengeId: string,
  stepId: string,
  patch: {
    status?: InvestigationStepStatus;
    userObservations?: string;
    linkEvidenceId?: string;
  }
): Promise<InvestigationPlan> {
  const res = await fetch(
    `/api/intelligence/${encodeURIComponent(challengeId)}/plan/steps/${encodeURIComponent(stepId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }
  );
  const data = await parseJsonResponse<{ plan: InvestigationPlan }>(res);
  return data.plan;
}

export async function adaptInvestigationPlan(
  challengeId: string
): Promise<{ plan: InvestigationPlan; adaptation: PlanAdaptationEvent }> {
  const res = await fetch(`/api/intelligence/${encodeURIComponent(challengeId)}/plan/adapt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonResponse<{ plan: InvestigationPlan; adaptation: PlanAdaptationEvent }>(res);
}

export interface EvidenceWorkspaceFilterParams {
  q?: string;
  classification?: NotebookEvidenceClassification | '';
  sourceType?: EvidenceSourceType | '';
  confidence?: EvidenceConfidenceLevel | '';
  stepId?: string;
  hypothesisId?: string;
}

export async function fetchEvidenceWorkspace(
  challengeId: string,
  filters: EvidenceWorkspaceFilterParams = {}
): Promise<EvidenceWorkspaceResponse> {
  const qs = new URLSearchParams();
  if (filters.q?.trim()) qs.set('q', filters.q.trim());
  if (filters.classification) qs.set('classification', filters.classification);
  if (filters.sourceType) qs.set('sourceType', filters.sourceType);
  if (filters.confidence) qs.set('confidence', filters.confidence);
  if (filters.stepId) qs.set('stepId', filters.stepId);
  if (filters.hypothesisId) qs.set('hypothesisId', filters.hypothesisId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await fetch(`/api/evidence/${encodeURIComponent(challengeId)}${suffix}`);
  return parseJsonResponse<EvidenceWorkspaceResponse>(res);
}

export async function syncEvidenceFromRuns(
  challengeId: string
): Promise<{ importedCount: number; totalCount: number }> {
  const res = await fetch(`/api/evidence/${encodeURIComponent(challengeId)}/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonResponse<{ importedCount: number; totalCount: number }>(res);
}

export async function addEvidenceNote(
  challengeId: string,
  payload: {
    claim: string;
    notes?: string;
    classification?: NotebookEvidenceClassification;
    confidence?: EvidenceConfidenceLevel;
    linkedStepIds?: string[];
    linkedHypothesisIds?: string[];
  }
): Promise<EvidenceNotebookEntry> {
  const res = await fetch(`/api/evidence/${encodeURIComponent(challengeId)}/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ item: EvidenceNotebookEntry }>(res);
  return data.item;
}

export async function createEvidenceRelationship(
  challengeId: string,
  payload: {
    fromItemId: string;
    toItemId: string;
    relationshipType: EvidenceRelationshipType;
    rationale?: string;
  }
): Promise<EvidenceRelationship> {
  const res = await fetch(`/api/evidence/${encodeURIComponent(challengeId)}/relationships`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ relationship: EvidenceRelationship }>(res);
  return data.relationship;
}

export async function createHypothesis(
  challengeId: string,
  payload: {
    description: string;
    confidence?: EvidenceConfidenceLevel;
    status?: HypothesisStatus;
    supportingEvidenceIds?: string[];
    contradictingEvidenceIds?: string[];
    rationale?: string;
  }
): Promise<HypothesisRecord> {
  const res = await fetch(`/api/evidence/${encodeURIComponent(challengeId)}/hypotheses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ hypothesis: HypothesisRecord }>(res);
  return data.hypothesis;
}

export async function updateHypothesis(
  challengeId: string,
  hypothesisId: string,
  patch: {
    status?: HypothesisStatus;
    confidence?: EvidenceConfidenceLevel;
    rationale?: string;
    supportingEvidenceIds?: string[];
    contradictingEvidenceIds?: string[];
  }
): Promise<HypothesisRecord> {
  const res = await fetch(
    `/api/evidence/${encodeURIComponent(challengeId)}/hypotheses/${encodeURIComponent(hypothesisId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }
  );
  const data = await parseJsonResponse<{ hypothesis: HypothesisRecord }>(res);
  return data.hypothesis;
}

export async function fetchLearningState(
  challengeId: string
): Promise<AdaptiveLearningStateResponse> {
  const res = await fetch(`/api/learning/${encodeURIComponent(challengeId)}`);
  return parseJsonResponse<AdaptiveLearningStateResponse>(res);
}

export async function askLearningAssistant(
  challengeId: string,
  payload: { question: string; modelChoice?: string }
): Promise<{
  userMessage: LearningConversationMessage;
  assistantMessage: LearningConversationMessage;
  learningProgress: ChallengeLearningState;
}> {
  const res = await fetch(`/api/learning/${encodeURIComponent(challengeId)}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse<{
    userMessage: LearningConversationMessage;
    assistantMessage: LearningConversationMessage;
    learningProgress: ChallengeLearningState;
  }>(res);
}

export async function revealProgressiveHint(
  challengeId: string,
  level: ProgressiveHintLevel,
  modelChoice?: string
): Promise<{
  hint: RevealedHintRecord;
  alreadyRevealed: boolean;
  learningProgress: ChallengeLearningState;
}> {
  const res = await fetch(`/api/learning/${encodeURIComponent(challengeId)}/hints/reveal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level, ...(modelChoice ? { modelChoice } : {}) }),
  });
  return parseJsonResponse<{
    hint: RevealedHintRecord;
    alreadyRevealed: boolean;
    learningProgress: ChallengeLearningState;
  }>(res);
}

export async function updateLearningConcept(
  challengeId: string,
  concept: string,
  needsReview: boolean
): Promise<ChallengeLearningState> {
  const res = await fetch(`/api/learning/${encodeURIComponent(challengeId)}/concepts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ concept, needsReview }),
  });
  const data = await parseJsonResponse<{ learningProgress: ChallengeLearningState }>(res);
  return data.learningProgress;
}

export async function fetchVerificationAndReports(
  challengeId: string
): Promise<VerificationAndReportsResponse> {
  const res = await fetch(`/api/verification/${encodeURIComponent(challengeId)}`);
  return parseJsonResponse<VerificationAndReportsResponse>(res);
}

export async function runIndependentVerification(
  challengeId: string,
  modelChoice?: string
): Promise<VerificationAssessment> {
  const res = await fetch(`/api/verification/${encodeURIComponent(challengeId)}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(modelChoice ? { modelChoice } : {}) }),
  });
  const data = await parseJsonResponse<{ assessment: VerificationAssessment }>(res);
  return data.assessment;
}

export async function generateSolutionReport(
  challengeId: string
): Promise<SolutionExplanationReport> {
  const res = await fetch(`/api/verification/${encodeURIComponent(challengeId)}/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = await parseJsonResponse<{ report: SolutionExplanationReport }>(res);
  return data.report;
}

export function getReportMarkdownExportUrl(challengeId: string, reportId: string): string {
  return `/api/verification/${encodeURIComponent(challengeId)}/reports/${encodeURIComponent(reportId)}/export`;
}

export async function configureOpenRouterApiKey(apiKey: string): Promise<{
  ok: boolean;
  configured: boolean;
  message: string;
  modelsCount: number;
  warnings: string[];
}> {
  const res = await fetch('/api/models/key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey }),
  });
  return parseJsonResponse<{
    ok: boolean;
    configured: boolean;
    message: string;
    modelsCount: number;
    warnings: string[];
  }>(res);
}

