import type {
  ChallengeCategory,
  ModelCapability,
  ModelTier,
  ProviderCatalogueStatus,
  PublicModelDescriptor,
} from '../../shared/types.js';

export interface ModelDescriptor extends PublicModelDescriptor {
  maxContextTokens?: number;
  supportsStreaming?: boolean;
}

export interface ModelCompletionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelCompletionRequest {
  modelId: string;
  messages: ModelCompletionMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface ModelTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  costUsd?: number;
}

export interface ModelCompletionResponse {
  modelId: string;
  providerId: string;
  text: string;
  finishReason: string;
  usage?: ModelTokenUsage;
  rawModelId?: string;
}

export interface ModelRoutingRequest {
  challengeCategory: ChallengeCategory;
  requiredCapabilities: ModelCapability[];
  allowPaidTiers: boolean;
  preferredModelId?: string;
  minContextTokens?: number;
}

export interface ModelRoutingDecision {
  selectedModel: PublicModelDescriptor | null;
  strategy: 'free_first';
  reason: string;
}

export type ExecutionModelResolution =
  | {
      ok: true;
      provider: ModelProvider;
      model: PublicModelDescriptor;
      selectionMode: 'auto' | 'explicit';
      selectionReason: string;
    }
  | {
      ok: false;
      statusCode: number;
      error: string;
    };

export interface ProviderRefreshResult {
  providerId: string;
  ok: boolean;
  fromCache: boolean;
  stale: boolean;
  models: ModelDescriptor[];
  lastUpdatedAt: string | null;
  error: string | null;
}

export interface CatalogueQueryOptions {
  search?: string;
  freeOnly?: boolean;
  capability?: ModelCapability;
  providerId?: string;
  includeDisabled?: boolean;
  limit?: number;
  offset?: number;
}

export interface ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly tierDefault: ModelTier;
  isConfigured(): boolean;
  listModels(): ModelDescriptor[];
  refreshModels?(force?: boolean): Promise<ProviderRefreshResult>;
  getCatalogueStatus?(): ProviderCatalogueStatus;
  generateCompletion(request: ModelCompletionRequest): Promise<ModelCompletionResponse>;
}
