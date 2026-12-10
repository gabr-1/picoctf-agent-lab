import type {
  AgentAnalyzeRequest,
  AgentAnalyzeResponse,
  AgentRunSummary,
  ModelUsageEventView,
  ArchitectureOverviewResponse,
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeUpdateInput,
  ModelCapability,
  ModelsCatalogueResponse,
  ModelsRefreshResponse,
  TerminalHistoryEntry,
  TerminalStatusResponse,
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

const AUTH_TOKEN_KEY = 'picoctf-terminal-access-token';
export function getConfiguredAccessToken(): string | undefined {
  try { return window.sessionStorage.getItem(AUTH_TOKEN_KEY) || undefined; } catch { return undefined; }
}
export function setConfiguredAccessToken(token: string): void {
  try { window.sessionStorage.setItem(AUTH_TOKEN_KEY, token); } catch { /* browser storage unavailable */ }
}
function authHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const token = getConfiguredAccessToken();
  return token ? { ...headers, Authorization: `Bearer ${token}` } : headers;
}

export async function fetchChallenges(): Promise<Challenge[]> {
  const res = await fetch('/api/challenges', { headers: authHeaders() });
  const data = await parseJsonResponse<{ challenges: Challenge[] }>(res);
  return data.challenges;
}

export async function createChallenge(input: ChallengeCreateInput): Promise<Challenge> {
  const res = await fetch('/api/challenges', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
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
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
  const data = await parseJsonResponse<{ challenge: Challenge }>(res);
  return data.challenge;
}

export async function deleteChallenge(id: string): Promise<void> {
  const res = await fetch(`/api/challenges/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: authHeaders(),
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
    method: 'POST', headers: authHeaders(),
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
    { method: 'DELETE', headers: authHeaders() }
  );
  await parseJsonResponse<{ deleted: boolean }>(res);
}

export function getChallengeFileDownloadUrl(challengeId: string, fileId: string): string {
  return `/api/challenges/${encodeURIComponent(challengeId)}/files/${encodeURIComponent(fileId)}/download`;
}

export async function fetchArchitectureOverview(): Promise<ArchitectureOverviewResponse> {
  const res = await fetch('/api/system/architecture', { headers: authHeaders() });
  return parseJsonResponse<ArchitectureOverviewResponse>(res);
}

export async function fetchModelsCatalogue(
  query: ModelsCatalogueQuery = {},
  authToken?: string
): Promise<ModelsCatalogueResponse> {
  const qs = buildModelsQueryString(query);
  const res = await fetch(`/api/models${qs}`, {
    headers: authHeaders(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  });
  return parseJsonResponse<ModelsCatalogueResponse>(res);
}

export async function refreshModelsCatalogue(
  query: ModelsCatalogueQuery = {},
  authToken?: string
): Promise<ModelsRefreshResponse> {
  const qs = buildModelsQueryString(query);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  Object.assign(headers, authHeaders(authToken ? { Authorization: `Bearer ${authToken}` } : {}));
  const res = await fetch(`/api/models/refresh${qs}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  return parseJsonResponse<ModelsRefreshResponse>(res);
}

export async function fetchTerminalStatus(authToken?: string): Promise<TerminalStatusResponse> {
  const res = await fetch('/api/terminal/status', {
    headers: authHeaders(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  });
  return parseJsonResponse<TerminalStatusResponse>(res);
}

export async function fetchTerminalHistory(
  challengeId: string,
  authToken?: string
): Promise<TerminalHistoryEntry[]> {
  const res = await fetch(`/api/terminal/${encodeURIComponent(challengeId)}/history`, {
    headers: authHeaders(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  });
  const data = await parseJsonResponse<{ history: TerminalHistoryEntry[] }>(res);
  return data.history;
}

export async function createTerminalWsTicket(
  challengeId: string,
  authToken?: string
): Promise<{ ticket: string; expiresInMs: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  Object.assign(headers, authHeaders(authToken ? { Authorization: `Bearer ${authToken}` } : {}));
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
  Object.assign(headers, authHeaders(authToken ? { Authorization: `Bearer ${authToken}` } : {}));
  const res = await fetch('/api/agents/analyze', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  return parseJsonResponse<AgentAnalyzeResponse>(res);
}

export async function createAgentRun(input: AgentAnalyzeRequest & { idempotencyKey?: string }): Promise<{ run: AgentRunSummary; duplicate: boolean }> {
  const res = await fetch('/api/agents/runs', { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(input) });
  return parseJsonResponse(res);
}
export async function fetchAgentRuns(limit = 20, offset = 0): Promise<{ runs: AgentRunSummary[]; total: number; limit: number; offset: number }> {
  const res = await fetch(`/api/agents/runs?limit=${limit}&offset=${offset}`, { headers: authHeaders() });
  return parseJsonResponse(res);
}
export async function fetchAgentRun(runId: string): Promise<{ run: AgentRunSummary; usage: ModelUsageEventView[] }> {
  const res = await fetch(`/api/agents/runs/${encodeURIComponent(runId)}`, { headers: authHeaders() });
  return parseJsonResponse(res);
}
export async function cancelAgentRun(runId: string): Promise<{ run: AgentRunSummary }> {
  const res = await fetch(`/api/agents/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', headers: authHeaders() });
  return parseJsonResponse(res);
}
