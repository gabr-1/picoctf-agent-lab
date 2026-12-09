import type {
  ArchitectureOverviewResponse,
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeUpdateInput,
  TerminalHistoryEntry,
  TerminalStatusResponse,
} from '@shared/types';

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

export async function fetchTerminalStatus(): Promise<TerminalStatusResponse> {
  const res = await fetch('/api/terminal/status');
  return parseJsonResponse<TerminalStatusResponse>(res);
}

export async function fetchTerminalHistory(
  challengeId: string
): Promise<TerminalHistoryEntry[]> {
  const res = await fetch(`/api/terminal/${encodeURIComponent(challengeId)}/history`);
  const data = await parseJsonResponse<{ history: TerminalHistoryEntry[] }>(res);
  return data.history;
}
