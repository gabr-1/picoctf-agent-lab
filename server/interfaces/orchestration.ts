import type { AgentAnalyzeResponse, RoutingAttemptRecord } from '../../shared/types.js';

export type AgentRunState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface AgentRunTaskStatus {
  stage: 'queued' | 'loading_evidence' | 'calling_model' | 'finalizing' | 'complete' | 'error' | 'cancelled';
  message: string;
  progress: number;
  updatedAt: string;
}

export interface AgentRunRecord {
  id: string;
  schemaVersion: 1;
  ownerId: string;
  challengeId: string;
  state: AgentRunState;
  idempotencyKey?: string;
  request: {
    modelChoice: string;
    userPrompt?: string;
    includeFiles: boolean;
    maxOutputTokens?: number;
  };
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

export interface CreateAgentRunInput {
  challengeId: string;
  ownerId: string;
  modelChoice?: string;
  userPrompt?: string;
  includeFiles?: boolean;
  maxOutputTokens?: number;
  idempotencyKey?: string;
}

export interface AgentRunPage {
  runs: AgentRunRecord[];
  limit: number;
  offset: number;
  total: number;
}

export interface ModelUsageEvent {
  id: string;
  runId: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  providerReportedCostUsd?: number;
  estimatedCostUsd?: number;
  pricingMetadata?: { promptPerMillionUsd?: number; completionPerMillionUsd?: number };
  timestamp: string;
}
