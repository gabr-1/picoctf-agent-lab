import type {
  ChallengeCategory,
  ModelCapability,
  ModelTier,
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
}

export interface ModelCompletionResponse {
  modelId: string;
  providerId: string;
  text: string;
  finishReason: string;
}

export interface ModelRoutingRequest {
  challengeCategory: ChallengeCategory;
  requiredCapabilities: ModelCapability[];
  allowPaidTiers: boolean;
}

export interface ModelRoutingDecision {
  selectedModel: PublicModelDescriptor | null;
  strategy: 'free_first';
  reason: string;
}

export interface ModelProvider {
  readonly id: string;
  readonly name: string;
  readonly tierDefault: ModelTier;
  isConfigured(): boolean;
  listModels(): ModelDescriptor[];
  generateCompletion(request: ModelCompletionRequest): Promise<ModelCompletionResponse>;
}
