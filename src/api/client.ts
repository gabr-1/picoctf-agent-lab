import type {
  AdaptiveLearningStateResponse,
  AgentAnalyzeRequest,
  AgentAnalyzeResponse,
  ArchitectureOverviewResponse,
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeInstanceConfig,
  ChallengeInstanceDetection,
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
  ExecutionHostReport,
  HypothesisRecord,
  HypothesisStatus,
  InvestigationPlan,
  InvestigationStepStatus,
  LearningConversationMessage,
  ListAgentRunsResponse,
  ManagedModelConfig,
  ManagedProviderSummary,
  ModelCapability,
  ModelProvidersSettingsResponse,
  ModelsCatalogueResponse,
  ModelsRefreshResponse,
  ModelTier,
  NotebookEvidenceClassification,
  OpenCodeHealthStatus,
  OpenCodeMessage,
  OpenCodeProposal,
  OpenCodeSession,
  OpenCodeWorkspaceResponse,
  PlanAdaptationEvent,
  ProgressiveHintLevel,
  ProviderKind,
  ProviderTestResult,
  PublicAgentRun,
  RevealedHintRecord,
  SolutionExplanationReport,
  SystemConfigurationReport,
  TerminalAllowedTargetEntry,
  TerminalHistoryEntry,
  TerminalStatusResponse,
  VerificationAndReportsResponse,
  VerificationAssessment,
  PublicSolveResult,
  StartSolveRequest,
} from '@shared/types';

export interface ModelsCatalogueQuery {
  search?: string;
  freeOnly?: boolean;
  capability?: ModelCapability | '';
  providerId?: string;
  limit?: number;
  offset?: number;
}

// Strict in-memory operator token store (never persisted to localStorage, sessionStorage, or cookies).
let inMemoryAuthToken = '';
let authRequiredState = false;
const authListeners = new Set<(state: { authRequired: boolean; hasToken: boolean }) => void>();

function notifyAuthListeners(): void {
  const snapshot = {
    authRequired: authRequiredState,
    hasToken: inMemoryAuthToken.length > 0,
  };
  for (const listener of authListeners) {
    listener(snapshot);
  }
}

export function setApiAuthToken(token: string): void {
  inMemoryAuthToken = token.trim();
  if (inMemoryAuthToken) {
    authRequiredState = false;
  }
  notifyAuthListeners();
}

export function getApiAuthToken(): string {
  return inMemoryAuthToken;
}

export function isApiAuthRequired(): boolean {
  return authRequiredState;
}

export function subscribeAuthState(
  listener: (state: { authRequired: boolean; hasToken: boolean }) => void
): () => void {
  authListeners.add(listener);
  return () => {
    authListeners.delete(listener);
  };
}

function resolveBearerToken(explicitToken?: string): string {
  return (explicitToken ?? inMemoryAuthToken).trim();
}

async function authorizedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  explicitToken?: string
): Promise<Response> {
  const token = resolveBearerToken(explicitToken);
  const headers = new Headers(init.headers);
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(input, { ...init, headers });
  if (res.status === 401) {
    authRequiredState = true;
    notifyAuthListeners();
  } else if (res.ok && authRequiredState) {
    authRequiredState = false;
    notifyAuthListeners();
  }
  return res;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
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
  const res = await authorizedFetch('/api/challenges');
  const data = await parseJsonResponse<{ challenges: Challenge[] }>(res);
  return data.challenges;
}

export async function createChallenge(input: ChallengeCreateInput): Promise<Challenge> {
  const res = await authorizedFetch('/api/challenges', {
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
  const res = await authorizedFetch(`/api/challenges/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await parseJsonResponse<{ challenge: Challenge }>(res);
  return data.challenge;
}

export async function deleteChallenge(id: string): Promise<void> {
  const res = await authorizedFetch(`/api/challenges/${encodeURIComponent(id)}`, {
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

  const res = await authorizedFetch(`/api/challenges/${encodeURIComponent(challengeId)}/files`, {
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
  const res = await authorizedFetch(
    `/api/challenges/${encodeURIComponent(challengeId)}/files/${encodeURIComponent(fileId)}`,
    { method: 'DELETE' }
  );
  await parseJsonResponse<{ deleted: boolean }>(res);
}

export function getChallengeFileDownloadUrl(challengeId: string, fileId: string): string {
  return `/api/challenges/${encodeURIComponent(challengeId)}/files/${encodeURIComponent(fileId)}/download`;
}

export async function downloadChallengeFile(
  challengeId: string,
  fileId: string,
  filename: string
): Promise<void> {
  const res = await authorizedFetch(getChallengeFileDownloadUrl(challengeId, fileId));
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Download failed with status ${res.status}`);
  }
  const blob = await res.blob();
  triggerBrowserDownload(blob, filename || `${fileId}.bin`);
}

export async function fetchArchitectureOverview(): Promise<ArchitectureOverviewResponse> {
  const res = await authorizedFetch('/api/system/architecture');
  return parseJsonResponse<ArchitectureOverviewResponse>(res);
}

export async function fetchSystemConfig(): Promise<SystemConfigurationReport> {
  const res = await authorizedFetch('/api/system/config');
  return parseJsonResponse<SystemConfigurationReport>(res);
}

export async function revalidateSystemConfig(): Promise<SystemConfigurationReport> {
  const res = await authorizedFetch('/api/system/config/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonResponse<SystemConfigurationReport>(res);
}

export async function regenerateTerminalToken(): Promise<{
  ok: boolean;
  token: string;
  report: SystemConfigurationReport;
}> {
  const res = await authorizedFetch('/api/system/config/terminal-token/regenerate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonResponse<{
    ok: boolean;
    token: string;
    report: SystemConfigurationReport;
  }>(res);
}

export async function copyTerminalToken(): Promise<{ ok: boolean; token: string }> {
  const res = await authorizedFetch('/api/system/config/terminal-token/copy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonResponse<{ ok: boolean; token: string }>(res);
}

export async function saveTerminalAllowedTargets(
  allowedTargets: Array<{ protocol: 'tcp' | 'udp'; host: string; port: number }> | string
): Promise<{
  ok: boolean;
  allowedTargets: TerminalAllowedTargetEntry[];
  report: SystemConfigurationReport;
}> {
  const res = await authorizedFetch('/api/system/config/terminal-security', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowedTargets }),
  });
  return parseJsonResponse<{
    ok: boolean;
    allowedTargets: TerminalAllowedTargetEntry[];
    report: SystemConfigurationReport;
  }>(res);
}

export async function testExecutionService(
  serviceUrl?: string,
  token?: string
): Promise<{
  ok: boolean;
  executionHost: ExecutionHostReport;
  report?: SystemConfigurationReport;
}> {
  const res = await authorizedFetch('/api/system/config/execution-service/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serviceUrl, token }),
  });
  return parseJsonResponse<{
    ok: boolean;
    executionHost: ExecutionHostReport;
    report?: SystemConfigurationReport;
  }>(res);
}

export async function saveExecutionServiceConfig(
  serviceUrl: string,
  token?: string
): Promise<{ ok: boolean; report: SystemConfigurationReport }> {
  const res = await authorizedFetch('/api/system/config/execution-service', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serviceUrl, token }),
  });
  return parseJsonResponse<{ ok: boolean; report: SystemConfigurationReport }>(res);
}

export async function probeChallengeInstance(challengeId: string): Promise<{
  challenge: Challenge;
  probe: {
    reachable: boolean;
    status: string;
    latencyMs: number;
    message: string;
    probedAt: string;
  };
}> {
  const res = await authorizedFetch(
    `/api/challenges/${encodeURIComponent(challengeId)}/instance/probe`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
  return parseJsonResponse(res);
}

export async function detectChallengeInstance(payload: {
  title?: string;
  description?: string;
  notes?: string;
  instructions?: string;
  officialLinks?: string[];
  uploadedFiles?: Array<{ name: string; contentPreview?: string }>;
  useAi?: boolean;
  modelChoice?: string;
}): Promise<{
  detection: ChallengeInstanceDetection;
  proposedInstance: Partial<ChallengeInstanceConfig> | null;
}> {
  const res = await authorizedFetch('/api/challenges/detect-instance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(res);
}

export async function detectStoredChallengeInstance(
  challengeId: string,
  payload: {
    instructions?: string;
    officialLinks?: string[];
    useAi?: boolean;
    modelChoice?: string;
  } = {}
): Promise<{
  challenge: Challenge;
  detection: ChallengeInstanceDetection;
}> {
  const res = await authorizedFetch(
    `/api/challenges/${encodeURIComponent(challengeId)}/instance/detect`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  return parseJsonResponse(res);
}

export interface TerminalChallengePolicyResponse {
  challengeId: string;
  networkMode: 'offline' | 'restricted-competition';
  defaultEgress: 'deny' | 'allow';
  allowedTargets: Array<{
    host: string;
    port: number;
    protocol: 'tcp' | 'udp';
    scope: 'workspace' | 'global';
  }>;
}

export async function fetchTerminalChallengePolicy(
  challengeId: string,
  explicitToken?: string
): Promise<TerminalChallengePolicyResponse> {
  const res = await authorizedFetch(
    `/api/terminal/${encodeURIComponent(challengeId)}/policy`,
    {},
    explicitToken
  );
  return parseJsonResponse<TerminalChallengePolicyResponse>(res);
}

export async function allowChallengeInstanceTarget(
  challengeId: string,
  approved: boolean
): Promise<{
  ok: boolean;
  challenge: Challenge;
  allowedTarget: { protocol: string; host: string; port: number } | null;
}> {
  const res = await authorizedFetch(
    `/api/challenges/${encodeURIComponent(challengeId)}/instance/allow`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved }),
    }
  );
  return parseJsonResponse(res);
}

export interface SaveProviderRequestPayload {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl?: string;
  enabled?: boolean;
  tierDefault?: ModelTier;
  apiKey?: string;
  clearApiKey?: boolean;
  models?: Array<Partial<ManagedModelConfig> & { id: string }>;
  confirmOverwrite?: boolean;
}

export async function fetchManagedProviders(): Promise<ModelProvidersSettingsResponse> {
  const res = await authorizedFetch('/api/system/config/providers');
  return parseJsonResponse<ModelProvidersSettingsResponse>(res);
}

export async function createManagedProvider(
  payload: SaveProviderRequestPayload
): Promise<{ provider: ManagedProviderSummary; state: ModelProvidersSettingsResponse }> {
  const res = await authorizedFetch('/api/system/config/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse<{
    provider: ManagedProviderSummary;
    state: ModelProvidersSettingsResponse;
  }>(res);
}

export async function updateManagedProvider(
  providerId: string,
  payload: SaveProviderRequestPayload
): Promise<{ provider: ManagedProviderSummary; state: ModelProvidersSettingsResponse }> {
  const res = await authorizedFetch(
    `/api/system/config/providers/${encodeURIComponent(providerId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  return parseJsonResponse<{
    provider: ManagedProviderSummary;
    state: ModelProvidersSettingsResponse;
  }>(res);
}

export async function deleteManagedProvider(
  providerId: string
): Promise<{ deleted: boolean; state: ModelProvidersSettingsResponse }> {
  const res = await authorizedFetch(
    `/api/system/config/providers/${encodeURIComponent(providerId)}`,
    { method: 'DELETE' }
  );
  return parseJsonResponse<{ deleted: boolean; state: ModelProvidersSettingsResponse }>(res);
}

export async function testManagedProvider(
  providerId: string
): Promise<{ result: ProviderTestResult; state: ModelProvidersSettingsResponse }> {
  const res = await authorizedFetch(
    `/api/system/config/providers/${encodeURIComponent(providerId)}/test`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
  return parseJsonResponse<{
    result: ProviderTestResult;
    state: ModelProvidersSettingsResponse;
  }>(res);
}

export async function fetchModelsCatalogue(
  query: ModelsCatalogueQuery = {},
  authToken?: string
): Promise<ModelsCatalogueResponse> {
  const qs = buildModelsQueryString(query);
  const res = await authorizedFetch(`/api/models${qs}`, {}, authToken);
  return parseJsonResponse<ModelsCatalogueResponse>(res);
}

export async function refreshModelsCatalogue(
  query: ModelsCatalogueQuery = {},
  authToken?: string
): Promise<ModelsRefreshResponse> {
  const qs = buildModelsQueryString(query);
  const res = await authorizedFetch(
    `/api/models/refresh${qs}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
    authToken
  );
  return parseJsonResponse<ModelsRefreshResponse>(res);
}

export async function fetchTerminalStatus(authToken?: string): Promise<TerminalStatusResponse> {
  const res = await authorizedFetch('/api/terminal/status', {}, authToken);
  return parseJsonResponse<TerminalStatusResponse>(res);
}

export async function fetchTerminalHistory(
  challengeId: string,
  authToken?: string
): Promise<TerminalHistoryEntry[]> {
  const res = await authorizedFetch(
    `/api/terminal/${encodeURIComponent(challengeId)}/history`,
    {},
    authToken
  );
  const data = await parseJsonResponse<{ history: TerminalHistoryEntry[] }>(res);
  return data.history;
}

export async function createTerminalWsTicket(
  challengeId: string,
  authToken?: string
): Promise<{ ticket: string; expiresInMs: number }> {
  const res = await authorizedFetch(
    '/api/terminal/ws-ticket',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId }),
    },
    authToken
  );
  return parseJsonResponse<{ ticket: string; expiresInMs: number }>(res);
}

export async function analyzeChallenge(
  input: AgentAnalyzeRequest,
  authToken?: string
): Promise<AgentAnalyzeResponse> {
  const res = await authorizedFetch(
    '/api/agents/analyze',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    authToken
  );
  return parseJsonResponse<AgentAnalyzeResponse>(res);
}

export async function startAgentRun(
  input: CreateAgentRunRequest,
  authToken?: string
): Promise<PublicAgentRun> {
  const res = await authorizedFetch(
    '/api/agents/runs',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    authToken
  );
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

  const res = await authorizedFetch(`/api/agents/runs${query}`, {}, authToken);
  return parseJsonResponse<ListAgentRunsResponse>(res);
}

export async function getAgentRun(runId: string, authToken?: string): Promise<PublicAgentRun> {
  const res = await authorizedFetch(
    `/api/agents/runs/${encodeURIComponent(runId)}`,
    {},
    authToken
  );
  const data = await parseJsonResponse<{ run: PublicAgentRun }>(res);
  return data.run;
}

export async function cancelAgentRun(runId: string, authToken?: string): Promise<PublicAgentRun> {
  const res = await authorizedFetch(
    `/api/agents/runs/${encodeURIComponent(runId)}/cancel`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    },
    authToken
  );
  const data = await parseJsonResponse<{ run: PublicAgentRun }>(res);
  return data.run;
}

// ===== STAGE 5 CLIENT APIS =====

export async function fetchChallengeIntelligence(
  challengeId: string
): Promise<ChallengeIntelligenceResponse> {
  const res = await authorizedFetch(`/api/intelligence/${encodeURIComponent(challengeId)}`);
  return parseJsonResponse<ChallengeIntelligenceResponse>(res);
}

export async function generateChallengeProfile(
  challengeId: string,
  options: { modelChoice?: string; useAi?: boolean } = {}
): Promise<ChallengeProfile> {
  const res = await authorizedFetch(`/api/intelligence/${encodeURIComponent(challengeId)}/profile`, {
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
  const res = await authorizedFetch(`/api/intelligence/${encodeURIComponent(challengeId)}/plan`, {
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
  const res = await authorizedFetch(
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
  const res = await authorizedFetch(
    `/api/intelligence/${encodeURIComponent(challengeId)}/plan/adapt`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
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
  const res = await authorizedFetch(`/api/evidence/${encodeURIComponent(challengeId)}${suffix}`);
  return parseJsonResponse<EvidenceWorkspaceResponse>(res);
}

export async function syncEvidenceFromRuns(
  challengeId: string
): Promise<{ importedCount: number; totalCount: number }> {
  const res = await authorizedFetch(`/api/evidence/${encodeURIComponent(challengeId)}/sync`, {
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
  const res = await authorizedFetch(`/api/evidence/${encodeURIComponent(challengeId)}/notes`, {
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
  const res = await authorizedFetch(
    `/api/evidence/${encodeURIComponent(challengeId)}/relationships`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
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
  const res = await authorizedFetch(`/api/evidence/${encodeURIComponent(challengeId)}/hypotheses`, {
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
  const res = await authorizedFetch(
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
  const res = await authorizedFetch(`/api/learning/${encodeURIComponent(challengeId)}`);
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
  const res = await authorizedFetch(`/api/learning/${encodeURIComponent(challengeId)}/chat`, {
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
  const res = await authorizedFetch(
    `/api/learning/${encodeURIComponent(challengeId)}/hints/reveal`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level, ...(modelChoice ? { modelChoice } : {}) }),
    }
  );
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
  const res = await authorizedFetch(`/api/learning/${encodeURIComponent(challengeId)}/concepts`, {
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
  const res = await authorizedFetch(`/api/verification/${encodeURIComponent(challengeId)}`);
  return parseJsonResponse<VerificationAndReportsResponse>(res);
}

export async function runIndependentVerification(
  challengeId: string,
  modelChoice?: string
): Promise<VerificationAssessment> {
  const res = await authorizedFetch(`/api/verification/${encodeURIComponent(challengeId)}/verify`, {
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
  const res = await authorizedFetch(
    `/api/verification/${encodeURIComponent(challengeId)}/reports`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
  const data = await parseJsonResponse<{ report: SolutionExplanationReport }>(res);
  return data.report;
}

export function getReportMarkdownExportUrl(challengeId: string, reportId: string): string {
  return `/api/verification/${encodeURIComponent(challengeId)}/reports/${encodeURIComponent(reportId)}/export`;
}

export async function downloadReportMarkdown(
  challengeId: string,
  reportId: string,
  filename?: string
): Promise<void> {
  const res = await authorizedFetch(getReportMarkdownExportUrl(challengeId, reportId));
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Export failed with status ${res.status}`);
  }
  const blob = await res.blob();
  triggerBrowserDownload(blob, filename || `${challengeId}-${reportId}.md`);
}

export async function configureOpenRouterApiKey(apiKey: string): Promise<{
  ok: boolean;
  configured: boolean;
  message: string;
  modelsCount: number;
  warnings: string[];
}> {
  const res = await authorizedFetch('/api/models/key', {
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

export async function saveOpenCodeSettings(payload: {
  enabled?: boolean;
  serverUrl?: string;
  password?: string;
  clearPassword?: boolean;
  cliPath?: string;
  model?: string;
}): Promise<{ ok: boolean; report: SystemConfigurationReport }> {
  const res = await authorizedFetch('/api/system/config/opencode', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse<{ ok: boolean; report: SystemConfigurationReport }>(res);
}

// ===== STAGE 6: OPENCODE CLIENT APIS =====

export async function fetchOpenCodeStatus(refresh = false): Promise<OpenCodeHealthStatus> {
  const res = await authorizedFetch(`/api/opencode/status${refresh ? '?refresh=true' : ''}`);
  const data = await parseJsonResponse<{ status: OpenCodeHealthStatus }>(res);
  return data.status;
}

export async function fetchOpenCodeWorkspace(
  challengeId: string,
  refresh = false
): Promise<OpenCodeWorkspaceResponse> {
  const res = await authorizedFetch(
    `/api/opencode/${encodeURIComponent(challengeId)}${refresh ? '?refresh=true' : ''}`
  );
  return parseJsonResponse<OpenCodeWorkspaceResponse>(res);
}

export async function createOpenCodeSession(
  challengeId: string,
  payload: { title?: string; model?: string } = {}
): Promise<OpenCodeSession> {
  const res = await authorizedFetch(`/api/opencode/${encodeURIComponent(challengeId)}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ session: OpenCodeSession }>(res);
  return data.session;
}

export interface OpenCodeMessageOutcome {
  session: OpenCodeSession;
  userMessage: OpenCodeMessage;
  assistantMessage: OpenCodeMessage;
  createdProposals: OpenCodeProposal[];
}

export async function sendOpenCodeMessage(
  challengeId: string,
  sessionId: string,
  payload: { prompt: string; model?: string }
): Promise<OpenCodeMessageOutcome> {
  const res = await authorizedFetch(
    `/api/opencode/${encodeURIComponent(challengeId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  return parseJsonResponse<OpenCodeMessageOutcome>(res);
}

export async function streamOpenCodeMessage(
  challengeId: string,
  sessionId: string,
  payload: { prompt: string; model?: string },
  onChunk: (chunk: string) => void
): Promise<OpenCodeMessageOutcome> {
  const res = await authorizedFetch(
    `/api/opencode/${encodeURIComponent(challengeId)}/sessions/${encodeURIComponent(sessionId)}/messages/stream`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    return parseJsonResponse<OpenCodeMessageOutcome>(res);
  }

  if (!res.body) {
    return sendOpenCodeMessage(challengeId, sessionId, payload);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let outcome: OpenCodeMessageOutcome | null = null;
  let streamError: string | null = null;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sepIndex = buffer.indexOf('\n\n');
    while (sepIndex !== -1) {
      const frame = buffer.slice(0, sepIndex);
      buffer = buffer.slice(sepIndex + 2);
      sepIndex = buffer.indexOf('\n\n');

      let eventType = 'message';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) continue;
      const rawJson = dataLines.join('\n');
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (eventType === 'chunk' && typeof parsed.text === 'string') {
          onChunk(parsed.text);
        } else if (eventType === 'done') {
          outcome = parsed as unknown as OpenCodeMessageOutcome;
        } else if (eventType === 'error' && typeof parsed.error === 'string') {
          streamError = parsed.error;
        }
      } catch {
        // Ignore malformed SSE frame
      }
    }
  }

  if (streamError) {
    throw new Error(streamError);
  }
  if (!outcome) {
    throw new Error('OpenCode stream ended before completion payload arrived.');
  }
  return outcome;
}

export async function approveOpenCodeProposal(
  challengeId: string,
  proposalId: string,
  decisionNote?: string
): Promise<{ proposal: OpenCodeProposal; appliedFiles: string[]; warnings: string[] }> {
  const res = await authorizedFetch(
    `/api/opencode/${encodeURIComponent(challengeId)}/proposals/${encodeURIComponent(proposalId)}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(decisionNote ? { decisionNote } : {}),
    }
  );
  return parseJsonResponse<{
    proposal: OpenCodeProposal;
    appliedFiles: string[];
    warnings: string[];
  }>(res);
}

export async function rejectOpenCodeProposal(
  challengeId: string,
  proposalId: string,
  decisionNote?: string
): Promise<{ proposal: OpenCodeProposal }> {
  const res = await authorizedFetch(
    `/api/opencode/${encodeURIComponent(challengeId)}/proposals/${encodeURIComponent(proposalId)}/reject`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(decisionNote ? { decisionNote } : {}),
    }
  );
  return parseJsonResponse<{ proposal: OpenCodeProposal }>(res);
}

// ===== AUTOMATED CHALLENGE SOLVE WORKFLOW =====

export async function startSolve(payload: StartSolveRequest): Promise<PublicSolveResult> {
  const res = await authorizedFetch('/api/solve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await parseJsonResponse<{ solveRun: PublicSolveResult }>(res);
  return data.solveRun;
}

export async function fetchSolveStatus(solveId: string): Promise<PublicSolveResult> {
  const res = await authorizedFetch(`/api/solve/${encodeURIComponent(solveId)}`);
  const data = await parseJsonResponse<{ solveRun: PublicSolveResult }>(res);
  return data.solveRun;
}

export async function fetchChallengeLatestSolve(
  challengeId: string
): Promise<PublicSolveResult | null> {
  const res = await authorizedFetch(`/api/solve/challenge/${encodeURIComponent(challengeId)}`);
  const data = await parseJsonResponse<{ solveRun: PublicSolveResult | null }>(res);
  return data.solveRun;
}

export async function fetchSolveHistory(limit = 25): Promise<PublicSolveResult[]> {
  const res = await authorizedFetch(`/api/solve?limit=${encodeURIComponent(String(limit))}`);
  const data = await parseJsonResponse<{ solveRuns: PublicSolveResult[] }>(res);
  return data.solveRuns;
}

export async function retrySolve(solveId: string): Promise<PublicSolveResult> {
  const res = await authorizedFetch(`/api/solve/${encodeURIComponent(solveId)}/retry`, {
    method: 'POST',
  });
  const data = await parseJsonResponse<{ solveRun: PublicSolveResult }>(res);
  return data.solveRun;
}

export async function cancelSolve(solveId: string): Promise<PublicSolveResult> {
  const res = await authorizedFetch(`/api/solve/${encodeURIComponent(solveId)}/cancel`, {
    method: 'POST',
  });
  const data = await parseJsonResponse<{ solveRun: PublicSolveResult }>(res);
  return data.solveRun;
}
