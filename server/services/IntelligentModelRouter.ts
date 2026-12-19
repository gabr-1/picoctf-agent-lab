import type {
  Challenge,
  ContextEstimateSummary,
  ModelCapability,
  ModelTier,
  PublicModelDescriptor,
  RoutingAttemptRecord,
  RoutingTaskCategory,
} from '../../shared/types.js';
import type {
  ModelCompletionMessage,
  ModelCompletionResponse,
  ModelProvider,
} from '../interfaces/models.js';
import { ProviderExecutionError, redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { hasDocumentedZeroPricing } from './ModelUsageLedger.js';

export const MAX_ROUTING_ATTEMPTS = 3;
export const DEFAULT_MAX_TOTAL_ROUTING_DURATION_MS = 45_000;
export const DEFAULT_CONTEXT_SAFETY_MARGIN_TOKENS = 256;

const TIER_PRIORITY: Record<ModelTier, number> = {
  free: 0,
  local: 1,
  paid: 2,
};

const STEGO_KEYWORD_REGEX =
  /\b(stego|steganography|steghide|stegsolve|zsteg|exif|lsb|binwalk|spectrogram|hidden\s+(?:data|message|payload)|pixel\s+bits)\b/i;
const IMAGE_AUDIO_EXT_REGEX = /\.(png|jpg|jpeg|bmp|gif|webp|wav|mp3|flac)$/i;

export class RoutingError extends Error {
  public readonly statusCode: number;
  public readonly attempts: RoutingAttemptRecord[];
  public readonly contextEstimate?: ContextEstimateSummary;
  public readonly taskCategory?: RoutingTaskCategory;

  constructor(
    message: string,
    statusCode: number,
    details: {
      attempts?: RoutingAttemptRecord[];
      contextEstimate?: ContextEstimateSummary;
      taskCategory?: RoutingTaskCategory;
    } = {}
  ) {
    super(message);
    this.name = 'RoutingError';
    this.statusCode = statusCode;
    this.attempts = details.attempts ?? [];
    this.contextEstimate = details.contextEstimate;
    this.taskCategory = details.taskCategory;
  }
}

export interface RoutedModelCandidate {
  provider: ModelProvider;
  model: PublicModelDescriptor;
  pricingClass: ModelTier;
  reasonNote: string;
}

export interface RoutingPlan {
  requestedModel: string;
  selectionMode: 'auto' | 'explicit';
  taskCategory: RoutingTaskCategory;
  contextEstimate: ContextEstimateSummary;
  requiredCapabilities: ModelCapability[];
  primary: RoutedModelCandidate;
  fallbacks: RoutedModelCandidate[];
  routingReason: string;
}

export interface RoutingExecutionResult {
  plan: RoutingPlan;
  selectedCandidate: RoutedModelCandidate;
  completion: ModelCompletionResponse;
  fallbackUsed: boolean;
  attempts: RoutingAttemptRecord[];
  routingReason: string;
}

export interface PlanRouteInput {
  challenge: Challenge;
  userPrompt?: string;
  includeFiles?: boolean;
  modelChoice?: string;
  messages: ModelCompletionMessage[];
  maxOutputTokens: number;
  requiredCapabilities?: ModelCapability[];
  requireTools?: boolean;
  allowPaidTiers?: boolean;
  requireVerifiedZeroPricing?: boolean;
}

export interface IntelligentRouterOptions {
  maxAttempts?: number;
  maxTotalDurationMs?: number;
  safetyMarginTokens?: number;
}

export function getModelPricingClass(model: PublicModelDescriptor): ModelTier {
  if (hasDocumentedZeroPricing(model)) {
    return 'free';
  }
  const hasAnyPricing =
    model.pricing?.promptPerMillionUsd !== undefined ||
    model.pricing?.completionPerMillionUsd !== undefined;
  if (!hasAnyPricing && model.isFree === true && model.id.endsWith(':free')) {
    return 'free';
  }
  if (!hasAnyPricing && model.tier === 'local') {
    return 'local';
  }
  return 'paid';
}

export function classifyCtfTaskCategory(
  challenge: Challenge,
  userPrompt?: string
): RoutingTaskCategory {
  const combinedText = [
    challenge.title,
    challenge.description,
    challenge.notes,
    userPrompt ?? '',
    challenge.files.map((f) => f.originalName).join(' '),
  ]
    .join('\n')
    .trim();

  const hasImageOrAudioFile = challenge.files.some((f) =>
    IMAGE_AUDIO_EXT_REGEX.test(f.originalName)
  );
  const hasStegoKeywords = STEGO_KEYWORD_REGEX.test(combinedText);

  if (
    hasStegoKeywords &&
    (challenge.category === 'Forensics' ||
      challenge.category === 'General Skills' ||
      hasImageOrAudioFile)
  ) {
    return 'steganography';
  }

  switch (challenge.category) {
    case 'Cryptography':
      return 'cryptography';
    case 'Web Exploitation':
      return 'web_exploitation';
    case 'Forensics':
      return hasImageOrAudioFile && /\b(hidden|extract|image|audio|channel)\b/i.test(combinedText)
        ? 'steganography'
        : 'digital_forensics';
    case 'Reverse Engineering':
      return 'reverse_engineering';
    case 'Binary Exploitation':
      return 'binary_exploitation';
    case 'General Skills':
      return hasStegoKeywords ? 'steganography' : 'general_problem_solving';
    default:
      return 'general_problem_solving';
  }
}

export function estimateContextRequirement(
  messages: ModelCompletionMessage[],
  reservedOutputTokens: number,
  safetyMarginTokens = DEFAULT_CONTEXT_SAFETY_MARGIN_TOKENS
): ContextEstimateSummary {
  let charTokens = 0;
  for (const msg of messages) {
    // Conservative ~3 chars/token estimate plus per-message structural framing overhead
    charTokens += Math.ceil(msg.content.length / 3) + 16;
  }
  const estimatedInputTokens = charTokens + 32;
  const totalRequiredTokens = estimatedInputTokens + reservedOutputTokens + safetyMarginTokens;

  return {
    estimatedInputTokens,
    reservedOutputTokens,
    safetyMarginTokens,
    totalRequiredTokens,
    estimationMethod: 'conservative_char_heuristic',
    isExactTokenCount: false,
  };
}

function classifyFailureRetryability(err: unknown): {
  statusCode: number;
  retryable: boolean;
  summary: string;
} {
  if (err instanceof ProviderExecutionError) {
    const safeSummary = redactProviderSecrets(err.message);
    if (
      err.category === 'auth' ||
      err.category === 'policy' ||
      err.category === 'validation' ||
      err.category === 'cancelled' ||
      err.category === 'malformed' ||
      err.statusCode === 400 ||
      err.statusCode === 401 ||
      err.statusCode === 402 ||
      err.statusCode === 403 ||
      err.statusCode === 404 ||
      err.statusCode === 499
    ) {
      return {
        statusCode: err.statusCode,
        retryable: false,
        summary: safeSummary,
      };
    }
    return {
      statusCode: err.statusCode,
      retryable: err.retryable,
      summary: safeSummary,
    };
  }

  if (err instanceof RoutingError) {
    return {
      statusCode: err.statusCode,
      retryable: false,
      summary: redactProviderSecrets(err.message),
    };
  }

  const rawMsg = err instanceof Error ? err.message : 'Model completion attempt failed.';
  const isTimeout = err instanceof Error && err.name === 'AbortError';
  return {
    statusCode: isTimeout ? 504 : 502,
    retryable: true,
    summary: redactProviderSecrets(rawMsg),
  };
}

function createAttemptSignal(
  deadlineMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const remainingMs = Math.max(1, deadlineMs - Date.now());
  const timer = setTimeout(() => controller.abort(), remainingMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export class IntelligentModelRouter {
  private readonly registry: ProviderRegistry;
  private readonly maxAttempts: number;
  private readonly maxTotalDurationMs: number;
  private readonly safetyMarginTokens: number;

  constructor(registry: ProviderRegistry, options: IntelligentRouterOptions = {}) {
    this.registry = registry;
    this.maxAttempts = Math.max(1, Math.min(MAX_ROUTING_ATTEMPTS, options.maxAttempts ?? MAX_ROUTING_ATTEMPTS));
    this.maxTotalDurationMs = options.maxTotalDurationMs ?? DEFAULT_MAX_TOTAL_ROUTING_DURATION_MS;
    this.safetyMarginTokens = options.safetyMarginTokens ?? DEFAULT_CONTEXT_SAFETY_MARGIN_TOKENS;
  }

  private checkEligibility(
    model: PublicModelDescriptor,
    params: {
      allowPaid: boolean;
      requireVerifiedZeroPricing: boolean;
      requiredCapabilities: ModelCapability[];
      requireTools: boolean;
      contextEstimate: ContextEstimateSummary;
    }
  ): { ok: true; candidate: RoutedModelCandidate } | { ok: false; statusCode: number; reason: string } {
    if (!model.enabled) {
      return {
        ok: false,
        statusCode: 400,
        reason: `Requested model "${model.id}" is disabled in the model registry.`,
      };
    }

    const provider = this.registry.getProvider(model.providerId);
    if (!provider || !provider.isConfigured()) {
      return {
        ok: false,
        statusCode: 503,
        reason: `Provider "${model.providerId}" is not configured for model "${model.id}" (API key missing).`,
      };
    }

    const pricingClass = getModelPricingClass(model);
    if (pricingClass === 'paid' && !params.allowPaid) {
      return {
        ok: false,
        statusCode: 403,
        reason: `Paid model "${model.id}" is blocked by the server free-first pricing policy. Select a free model or use "auto".`,
      };
    }

    if (params.requireVerifiedZeroPricing && !hasDocumentedZeroPricing(model)) {
      return {
        ok: false,
        statusCode: 403,
        reason: `Model "${model.id}" does not have documented $0.00 input and output pricing and is blocked under the $0.00 spending ceiling.`,
      };
    }

    if (
      Array.isArray(model.outputModalities) &&
      model.outputModalities.length > 0 &&
      !model.outputModalities.includes('text')
    ) {
      return {
        ok: false,
        statusCode: 400,
        reason: `Model "${model.id}" does not document text output modality support.`,
      };
    }

    if (
      params.requiredCapabilities.length > 0 &&
      !params.requiredCapabilities.every((cap) => model.capabilities.includes(cap))
    ) {
      return {
        ok: false,
        statusCode: 400,
        reason: `Model "${model.id}" lacks required documented capabilities (${params.requiredCapabilities.join(', ')}).`,
      };
    }

    if (params.requireTools && !model.supportsTools) {
      return {
        ok: false,
        statusCode: 400,
        reason: `Model "${model.id}" does not document tool/function parameter support.`,
      };
    }

    if (
      model.contextLength !== undefined &&
      model.contextLength < params.contextEstimate.totalRequiredTokens
    ) {
      return {
        ok: false,
        statusCode: 400,
        reason: `Conservative context estimate (~${params.contextEstimate.totalRequiredTokens} tokens incl. ${params.contextEstimate.reservedOutputTokens} reserved output tokens, not exact) exceeds model "${model.id}"'s ${model.contextLength}-token context limit. Reduce uploaded material or select a larger-context model.`,
      };
    }

    return {
      ok: true,
      candidate: {
        provider,
        model,
        pricingClass,
        reasonNote: `Eligible (${pricingClass} tier, documented capabilities: ${
          model.capabilities.join(', ') || 'none'
        }${model.contextLength ? `, ${model.contextLength.toLocaleString()} ctx` : ''})`,
      },
    };
  }

  private rankCandidatesForTask(
    candidates: RoutedModelCandidate[],
    taskCategory: RoutingTaskCategory,
    hasImageArtifact: boolean
  ): RoutedModelCandidate[] {
    const preferenceScore = (candidate: RoutedModelCandidate): number => {
      let score = 0;
      const m = candidate.model;
      const hasReasoning = Boolean(m.supportsReasoning || m.capabilities.includes('reasoning'));
      const hasVision = Boolean(
        m.capabilities.includes('vision') || m.inputModalities?.includes('image')
      );

      if (
        taskCategory === 'cryptography' ||
        taskCategory === 'reverse_engineering' ||
        taskCategory === 'binary_exploitation' ||
        taskCategory === 'web_exploitation'
      ) {
        if (hasReasoning) score += 2;
        if (m.supportsTools) score += 1;
      } else if (taskCategory === 'steganography' || taskCategory === 'digital_forensics') {
        if (hasImageArtifact && hasVision) score += 2;
        if (hasReasoning) score += 1;
      } else if (hasReasoning) {
        score += 1;
      }

      return score;
    };

    return [...candidates].sort((a, b) => {
      const tierDiff = TIER_PRIORITY[a.pricingClass] - TIER_PRIORITY[b.pricingClass];
      if (tierDiff !== 0) return tierDiff;

      const zeroDiff =
        (hasDocumentedZeroPricing(b.model) ? 1 : 0) - (hasDocumentedZeroPricing(a.model) ? 1 : 0);
      if (zeroDiff !== 0) return zeroDiff;

      const prefDiff = preferenceScore(b) - preferenceScore(a);
      if (prefDiff !== 0) return prefDiff;

      const ctxDiff = (b.model.contextLength ?? 0) - (a.model.contextLength ?? 0);
      if (ctxDiff !== 0) return ctxDiff;

      const nameDiff = a.model.displayName.localeCompare(b.model.displayName);
      if (nameDiff !== 0) return nameDiff;
      return a.model.id.localeCompare(b.model.id);
    });
  }

  private selectDistinctFallbacks(
    rankedPool: RoutedModelCandidate[],
    primary: RoutedModelCandidate
  ): RoutedModelCandidate[] {
    const seenIds = new Set<string>([primary.model.id]);
    const seenComposite = new Set<string>([`${primary.model.providerId}::${primary.model.id}`]);
    const fallbacks: RoutedModelCandidate[] = [];

    for (const item of rankedPool) {
      if (fallbacks.length >= this.maxAttempts - 1) {
        break;
      }
      const composite = `${item.model.providerId}::${item.model.id}`;
      if (seenIds.has(item.model.id) || seenComposite.has(composite)) {
        continue;
      }
      seenIds.add(item.model.id);
      seenComposite.add(composite);
      fallbacks.push(item);
    }

    return fallbacks;
  }

  public planRoute(input: PlanRouteInput): RoutingPlan {
    const requestedModel = input.modelChoice?.trim() || 'auto';
    const allowPaid = this.registry.isPaidExecutionAllowed(input.allowPaidTiers);
    const requiredCapabilities =
      input.requiredCapabilities && input.requiredCapabilities.length > 0
        ? input.requiredCapabilities
        : (['triage'] as ModelCapability[]);
    const requireTools = input.requireTools === true;
    const taskCategory = classifyCtfTaskCategory(input.challenge, input.userPrompt);
    const contextEstimate = estimateContextRequirement(
      input.messages,
      input.maxOutputTokens,
      this.safetyMarginTokens
    );
    const hasImageArtifact =
      input.includeFiles !== false &&
      input.challenge.files.some((f) => IMAGE_AUDIO_EXT_REGEX.test(f.originalName));

    const allModels = this.registry.listPublicModels({ includeDisabled: true });

    const eligibilityParams = {
      allowPaid,
      requireVerifiedZeroPricing: input.requireVerifiedZeroPricing === true,
      requiredCapabilities,
      requireTools,
      contextEstimate,
    };

    const eligiblePool: RoutedModelCandidate[] = [];
    const rejectionReasons: Array<{ statusCode: number; reason: string }> = [];

    for (const model of allModels) {
      const check = this.checkEligibility(model, eligibilityParams);
      if (check.ok) {
        eligiblePool.push(check.candidate);
      } else {
        rejectionReasons.push({ statusCode: check.statusCode, reason: check.reason });
      }
    }

    const rankedEligible = this.rankCandidatesForTask(eligiblePool, taskCategory, hasImageArtifact);

    if (requestedModel === 'auto') {
      const primary = rankedEligible[0];
      if (!primary) {
        const contextFailures = rejectionReasons.filter((r) =>
          r.reason.includes('context limit')
        );
        if (contextFailures.length > 0) {
          throw new RoutingError(
            `Conservative token estimate (~${contextEstimate.totalRequiredTokens} tokens, not exact) exceeds the context window of all available free models. Reduce uploaded challenge material or uncheck Include files.`,
            400,
            { contextEstimate, taskCategory }
          );
        }

        const capabilityFailures = rejectionReasons.filter(
          (r) => r.statusCode === 400 && r.reason.includes('capabilities')
        );
        if (capabilityFailures.length > 0 && rejectionReasons.every((r) => r.statusCode === 400 || r.statusCode === 403)) {
          throw new RoutingError(
            `No eligible free model supports the required documented capabilities (${requiredCapabilities.join(', ')}).`,
            400,
            { contextEstimate, taskCategory }
          );
        }

        const zeroPricingFailures = rejectionReasons.filter((r) =>
          r.reason.includes('$0.00 spending ceiling')
        );
        if (zeroPricingFailures.length > 0 && eligibilityParams.requireVerifiedZeroPricing) {
          throw new RoutingError(
            'No configured free model with documented $0.00 input and output pricing is currently available under the $0.00 spending ceiling. Models with missing pricing are blocked.',
            403,
            { contextEstimate, taskCategory }
          );
        }

        throw new RoutingError(
          'No configured free model is currently available for execution. Configure OPENROUTER_API_KEY on the backend or check model availability.',
          503,
          { contextEstimate, taskCategory }
        );
      }

      const fallbacks = this.selectDistinctFallbacks(rankedEligible, primary);
      const routingReason =
        `Auto-selected ${primary.model.displayName} (${primary.pricingClass} tier via ${primary.provider.id}) for "${taskCategory}" using documented metadata only` +
        `${primary.model.contextLength ? ` (${primary.model.contextLength.toLocaleString()} ctx vs ~${contextEstimate.totalRequiredTokens} est. tokens)` : ''}` +
        `${fallbacks.length > 0 ? `; ${fallbacks.length} eligible fallback(s) staged.` : '.'}`;

      return {
        requestedModel: 'auto',
        selectionMode: 'auto',
        taskCategory,
        contextEstimate,
        requiredCapabilities,
        primary,
        fallbacks,
        routingReason,
      };
    }

    // Explicit model selection — never silently override an ineligible explicit selection
    const matching = allModels.filter((m) => m.id === requestedModel);
    if (matching.length === 0) {
      throw new RoutingError(
        `Requested model "${requestedModel}" was not found in the registered catalogue.`,
        404,
        { contextEstimate, taskCategory }
      );
    }

    const orderedMatches = [...matching].sort((a, b) => {
      const aProv = this.registry.getProvider(a.providerId);
      const bProv = this.registry.getProvider(b.providerId);
      const aScore = (a.enabled ? 2 : 0) + (aProv?.isConfigured() ? 1 : 0);
      const bScore = (b.enabled ? 2 : 0) + (bProv?.isConfigured() ? 1 : 0);
      return bScore - aScore;
    });

    const chosenDescriptor = orderedMatches[0];
    const explicitCheck = this.checkEligibility(chosenDescriptor, eligibilityParams);
    if (!explicitCheck.ok) {
      throw new RoutingError(explicitCheck.reason, explicitCheck.statusCode, {
        contextEstimate,
        taskCategory,
      });
    }

    const primary = explicitCheck.candidate;
    const fallbacks = this.selectDistinctFallbacks(rankedEligible, primary);
    const routingReason =
      `Explicitly selected ${primary.model.displayName} (${primary.pricingClass} tier via ${primary.provider.id}) for "${taskCategory}"` +
      `${primary.model.contextLength ? ` (${primary.model.contextLength.toLocaleString()} ctx vs ~${contextEstimate.totalRequiredTokens} est. tokens)` : ''}` +
      `${fallbacks.length > 0 ? `; ${fallbacks.length} eligible fallback(s) available on transient failure.` : '.'}`;

    return {
      requestedModel,
      selectionMode: 'explicit',
      taskCategory,
      contextEstimate,
      requiredCapabilities,
      primary,
      fallbacks,
      routingReason,
    };
  }

  public async executeWithFallback(
    plan: RoutingPlan,
    requestBuilder: (candidate: RoutedModelCandidate) => {
      messages: ModelCompletionMessage[];
      temperature?: number;
      maxOutputTokens?: number;
    },
    signal?: AbortSignal
  ): Promise<RoutingExecutionResult> {
    const queue = [plan.primary, ...plan.fallbacks].slice(0, this.maxAttempts);
    const attempts: RoutingAttemptRecord[] = [];
    const seenKeys = new Set<string>();
    const deadlineMs = Date.now() + this.maxTotalDurationMs;

    let lastFailure: { statusCode: number; summary: string } | null = null;

    for (let idx = 0; idx < queue.length; idx += 1) {
      if (attempts.length >= this.maxAttempts) {
        break;
      }

      if (signal?.aborted) {
        throw new RoutingError('Analysis request was cancelled.', 499, {
          attempts,
          contextEstimate: plan.contextEstimate,
          taskCategory: plan.taskCategory,
        });
      }

      if (Date.now() >= deadlineMs) {
        throw new RoutingError(
          `Analysis exceeded the ${this.maxTotalDurationMs} ms routing duration budget.`,
          504,
          {
            attempts,
            contextEstimate: plan.contextEstimate,
            taskCategory: plan.taskCategory,
          }
        );
      }

      const candidate = queue[idx];
      const compositeKey = `${candidate.model.providerId}::${candidate.model.id}`;
      if (seenKeys.has(compositeKey) || seenKeys.has(candidate.model.id)) {
        continue;
      }
      seenKeys.add(compositeKey);
      seenKeys.add(candidate.model.id);

      const attemptNumber = attempts.length + 1;
      const startMs = Date.now();
      const { signal: attemptSignal, cleanup } = createAttemptSignal(deadlineMs, signal);

      try {
        const completionPayload = requestBuilder(candidate);
        const completion = await candidate.provider.generateCompletion({
          modelId: candidate.model.id,
          messages: completionPayload.messages,
          temperature: completionPayload.temperature,
          maxOutputTokens: completionPayload.maxOutputTokens,
          signal: attemptSignal,
        });

        attempts.push({
          attemptNumber,
          modelId: candidate.model.id,
          providerId: candidate.model.providerId,
          tier: candidate.pricingClass,
          status: 'succeeded',
          durationMs: Date.now() - startMs,
        });

        const fallbackUsed = attemptNumber > 1;
        const routingReason = fallbackUsed && lastFailure
          ? `Primary model "${plan.primary.model.id}" failed transiently (${lastFailure.summary}); fell back to ${candidate.model.displayName} (${candidate.pricingClass} tier via ${candidate.provider.id}) on attempt ${attemptNumber}.`
          : plan.routingReason;

        return {
          plan,
          selectedCandidate: candidate,
          completion,
          fallbackUsed,
          attempts,
          routingReason,
        };
      } catch (err) {
        const failure = classifyFailureRetryability(err);
        attempts.push({
          attemptNumber,
          modelId: candidate.model.id,
          providerId: candidate.model.providerId,
          tier: candidate.pricingClass,
          status: 'failed',
          durationMs: Date.now() - startMs,
          errorStatusCode: failure.statusCode,
          errorSummary: failure.summary,
          retryable: failure.retryable,
        });

        lastFailure = {
          statusCode: failure.statusCode,
          summary: failure.summary,
        };

        // Do NOT retry authentication failures, policy errors, invalid inputs, cancellations, or malformed payloads
        if (!failure.retryable) {
          throw new RoutingError(failure.summary, failure.statusCode, {
            attempts,
            contextEstimate: plan.contextEstimate,
            taskCategory: plan.taskCategory,
          });
        }
      } finally {
        cleanup();
      }
    }

    throw new RoutingError(
      lastFailure?.summary ?? 'All eligible model attempts failed.',
      lastFailure?.statusCode ?? 503,
      {
        attempts,
        contextEstimate: plan.contextEstimate,
        taskCategory: plan.taskCategory,
      }
    );
  }
}
