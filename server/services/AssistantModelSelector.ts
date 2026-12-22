import type {
  AssistantModelCandidate,
  AssistantModelConfig,
  PublicModelDescriptor,
} from '../../shared/types.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { hasDocumentedZeroPricing } from './ModelUsageLedger.js';

const NON_CONVERSATIONAL_HINTS = [
  'embedding',
  'embed ',
  'rerank',
  'moderation',
  'guardrail',
  'safety classifier',
  'speech-to-text',
  'text-to-speech',
  'whisper',
  'ocr',
  'image generation',
  'video generation',
];

const CONVERSATIONAL_POSITIVE_HINTS = [
  'chat',
  'conversat',
  'assistant',
  'instruct',
  'dialogue',
  'general-purpose',
  'general purpose',
  'helpful',
  'reasoning',
];

function cleanFriendlyLabel(model: PublicModelDescriptor, isVerifiedFree: boolean): string {
  const base = (model.displayName || model.id)
    .replace(/\s*\(free\)\s*/gi, '')
    .replace(/:free$/i, '')
    .trim();
  const suffix = isVerifiedFree ? ' (Free)' : model.pricing ? '' : ' (Unpriced)';
  return `${base}${suffix}`;
}

function formatPricingLabel(model: PublicModelDescriptor, isVerifiedFree: boolean): string {
  if (isVerifiedFree) {
    return 'Verified Free ($0.00)';
  }
  if (
    model.pricing &&
    typeof model.pricing.promptPerMillionUsd === 'number' &&
    Number.isFinite(model.pricing.promptPerMillionUsd) &&
    typeof model.pricing.completionPerMillionUsd === 'number' &&
    Number.isFinite(model.pricing.completionPerMillionUsd)
  ) {
    const p = model.pricing.promptPerMillionUsd.toFixed(2);
    const c = model.pricing.completionPerMillionUsd.toFixed(2);
    return `$${p} / $${c} per 1M tokens`;
  }
  return 'Pricing undocumented';
}

function evaluateConversationalModel(model: PublicModelDescriptor): {
  eligible: boolean;
  candidate: AssistantModelCandidate | null;
} {
  if (!model.enabled) {
    return { eligible: false, candidate: null };
  }

  // Must support text input and text output (when modalities are documented)
  const inputMods = model.inputModalities?.map((m) => m.toLowerCase()) ?? [];
  const outputMods = model.outputModalities?.map((m) => m.toLowerCase()) ?? [];
  if (inputMods.length > 0 && !inputMods.includes('text')) {
    return { eligible: false, candidate: null };
  }
  if (outputMods.length > 0 && !outputMods.includes('text')) {
    return { eligible: false, candidate: null };
  }

  const textBlob = `${model.displayName} ${model.notes ?? ''} ${model.id}`.toLowerCase();
  if (NON_CONVERSATIONAL_HINTS.some((hint) => textBlob.includes(hint))) {
    return { eligible: false, candidate: null };
  }

  // Strict zero-dollar verification: ONLY explicit documented 0/0 pricing qualifies as Verified Free.
  // Never treat missing/undocumented pricing as free!
  const isVerifiedFree = hasDocumentedZeroPricing(model);
  const contextLength =
    typeof model.contextLength === 'number' && Number.isFinite(model.contextLength) && model.contextLength > 0
      ? model.contextLength
      : null;

  // Skip models with tiny context windows unsuitable for multi-turn conversation
  if (contextLength !== null && contextLength < 2048) {
    return { eligible: false, candidate: null };
  }

  const supportedParams = Array.isArray(model.supportedParameters) ? model.supportedParameters : [];
  let score = 0;
  const reasons: string[] = [];

  if (isVerifiedFree) {
    score += 100;
    reasons.push('verified $0.00 pricing');
  } else if (!model.pricing) {
    score -= 40;
  }

  if (contextLength !== null) {
    if (contextLength >= 128_000) {
      score += 24;
      reasons.push(`${Math.round(contextLength / 1024)}K context`);
    } else if (contextLength >= 32_000) {
      score += 18;
      reasons.push(`${Math.round(contextLength / 1024)}K context`);
    } else if (contextLength >= 8_192) {
      score += 12;
      reasons.push(`${Math.round(contextLength / 1024)}K context`);
    } else {
      score += 4;
    }
  }

  const matchedChatHints = CONVERSATIONAL_POSITIVE_HINTS.filter((h) => textBlob.includes(h));
  if (matchedChatHints.length > 0) {
    score += Math.min(20, matchedChatHints.length * 6);
    reasons.push('conversational tuning');
  }

  if (supportedParams.includes('temperature')) score += 6;
  if (supportedParams.includes('max_tokens')) score += 6;
  if (supportedParams.includes('top_p')) score += 3;
  if (supportedParams.length > 0) {
    reasons.push('chat parameters documented');
  }
  if (model.supportsReasoning) {
    score += 4;
  }
  if (model.providerId === 'openrouter') {
    score += 5;
  }

  // Deprioritize ultra-specialized coder-only models when general chat models exist
  if (/\bcoder\b|\bcodellama\b|\bcode\b/i.test(model.displayName) && !/general|chat/i.test(model.notes ?? '')) {
    score -= 10;
  }

  return {
    eligible: true,
    candidate: {
      id: model.id,
      providerId: model.providerId,
      friendlyLabel: cleanFriendlyLabel(model, isVerifiedFree),
      displayName: model.displayName,
      isVerifiedFree,
      pricingLabel: formatPricingLabel(model, isVerifiedFree),
      contextLength,
      supportedParameters: supportedParams,
      supportsStreaming: model.supportsStreaming !== false,
      suitabilityScore: score,
      suitabilityReason:
        reasons.length > 0 ? reasons.join(', ') : 'text-capable OpenRouter model',
      description: (model.notes ?? '').slice(0, 220),
    },
  };
}

export interface AssistantModelSelectionResult {
  config: AssistantModelConfig;
  candidates: AssistantModelCandidate[];
  selected: AssistantModelCandidate | null;
  fallbacks: AssistantModelCandidate[];
  verifiedFreeCount: number;
  catalogueCount: number;
  reason: string;
}

export class AssistantModelSelector {
  constructor(
    private readonly registry: ProviderRegistry,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  public getConfig(): AssistantModelConfig {
    const rawModel = (this.env.ASSISTANT_OPENROUTER_MODEL ?? 'auto').trim() || 'auto';
    const allowPaid =
      (this.env.ALLOW_PAID_MODEL_EXECUTION ?? 'false').trim().toLowerCase() === 'true';
    const rawBudget = Number(this.env.MAX_USD_BUDGET_PER_RUN ?? '0');
    const maxUsdBudgetPerRun = Number.isFinite(rawBudget) && rawBudget >= 0 ? rawBudget : 0;
    const freeOnlyEnforced = !allowPaid || maxUsdBudgetPerRun === 0;

    return {
      mode: rawModel === 'auto' ? 'auto' : 'manual',
      selectedModelId: rawModel,
      freeOnlyEnforced,
      maxUsdBudgetPerRun,
    };
  }

  public async selectModels(forceRefresh = false): Promise<AssistantModelSelectionResult> {
    if (forceRefresh) {
      await this.registry.refreshProviderModels('openrouter', true).catch(() => null);
    } else {
      await this.registry.ensureCataloguePopulated().catch(() => null);
    }

    const config = this.getConfig();
    const allModels = this.registry.listPublicModels({ includeDisabled: false });
    const openRouterModels = allModels.filter((m) => m.providerId === 'openrouter');
    const sourceModels = openRouterModels.length > 0 ? openRouterModels : allModels;

    const evaluated: AssistantModelCandidate[] = [];
    for (const model of sourceModels) {
      const { eligible, candidate } = evaluateConversationalModel(model);
      if (!eligible || !candidate) continue;
      // Strict enforcement: NEVER silently select paid or undocumented models when free-only or $0.00 applies
      if (config.freeOnlyEnforced && !candidate.isVerifiedFree) {
        continue;
      }
      // Even when paid execution is allowed, never silently pick undocumented pricing models
      if (!config.freeOnlyEnforced && !candidate.isVerifiedFree && !model.pricing) {
        continue;
      }
      evaluated.push(candidate);
    }

    evaluated.sort((a, b) => b.suitabilityScore - a.suitabilityScore);
    const verifiedFreeCount = evaluated.filter((c) => c.isVerifiedFree).length;

    if (evaluated.length === 0) {
      return {
        config,
        candidates: [],
        selected: null,
        fallbacks: [],
        verifiedFreeCount: 0,
        catalogueCount: sourceModels.length,
        reason:
          sourceModels.length === 0
            ? 'No live models have been loaded from OpenRouter yet. Check your OpenRouter API key and connection.'
            : config.freeOnlyEnforced
              ? 'No verified free ($0.00) conversational models are currently available in the live OpenRouter catalogue.'
              : 'No suitable documented-pricing conversational models are currently available.',
      };
    }

    let selected: AssistantModelCandidate = evaluated[0];
    let reason = `Automatically selected ${selected.friendlyLabel} from live OpenRouter metadata (${selected.suitabilityReason}).`;

    if (config.mode === 'manual') {
      const match = evaluated.find((c) => c.id === config.selectedModelId);
      if (match) {
        selected = match;
        reason = `Using configured conversational model ${selected.friendlyLabel}.`;
      } else {
        reason = `Configured assistant model is unavailable or disallowed by the current pricing policy; fell back to ${selected.friendlyLabel}.`;
      }
    }

    const fallbacks = evaluated.filter((c) => c.id !== selected.id).slice(0, 4);

    return {
      config,
      candidates: evaluated,
      selected,
      fallbacks,
      verifiedFreeCount,
      catalogueCount: sourceModels.length,
      reason,
    };
  }
}
