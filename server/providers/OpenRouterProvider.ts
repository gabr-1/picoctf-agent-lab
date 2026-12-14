import type {
  ModelCapability,
  ModelPricingSummary,
  ModelTier,
  ProviderCatalogueStatus,
} from '../../shared/types.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
  ProviderRefreshResult,
} from '../interfaces/models.js';

export const OPENROUTER_API_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_OPENROUTER_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_OPENROUTER_TIMEOUT_MS = 10_000;
export const DEFAULT_OPENROUTER_COMPLETION_TIMEOUT_MS = 30_000;
export const DEFAULT_OPENROUTER_MAX_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MB
export const DEFAULT_OPENROUTER_MAX_COMPLETION_BYTES = 1 * 1024 * 1024; // 1 MB
export const MAX_COMPLETION_MESSAGES = 20;
export const MAX_COMPLETION_INPUT_CHARS = 48_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1_200;
export const MAX_ALLOWED_OUTPUT_TOKENS = 2_048;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ProviderErrorCategory =
  | 'auth'
  | 'policy'
  | 'validation'
  | 'transient'
  | 'cancelled'
  | 'malformed';

export class ProviderExecutionError extends Error {
  public readonly statusCode: number;
  public readonly category: ProviderErrorCategory;
  public readonly retryable: boolean;

  constructor(
    message: string,
    statusCode: number,
    category: ProviderErrorCategory = 'transient',
    retryable?: boolean
  ) {
    super(message);
    this.name = 'ProviderExecutionError';
    this.statusCode = statusCode;
    this.category = category;
    this.retryable = retryable ?? category === 'transient';
  }
}

export interface OpenRouterProviderOptions {
  apiKey?: string;
  cacheTtlMs?: number;
  requestTimeoutMs?: number;
  completionTimeoutMs?: number;
  maxResponseBytes?: number;
  maxCompletionResponseBytes?: number;
  fetchFn?: FetchLike;
  nowFn?: () => number;
}

interface RawOpenRouterPricing {
  prompt?: unknown;
  completion?: unknown;
  request?: unknown;
  image?: unknown;
}

interface RawOpenRouterArchitecture {
  modality?: unknown;
  input_modalities?: unknown;
  inputModalities?: unknown;
  output_modalities?: unknown;
  outputModalities?: unknown;
}

interface RawOpenRouterModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  contextLength?: unknown;
  pricing?: RawOpenRouterPricing;
  architecture?: RawOpenRouterArchitecture;
  supported_parameters?: unknown;
  supportedParameters?: unknown;
  endpoints?: unknown;
  supports_streaming?: unknown;
}

const VALID_CAPABILITY_SET = new Set<ModelCapability>([
  'triage',
  'coding',
  'reasoning',
  'verification',
  'vision',
]);

export function redactProviderSecrets(input: string, extraSecrets: Array<string | undefined> = []): string {
  let sanitized = input;

  const dynamicProviderSecrets = Object.entries(process.env)
    .filter(([k]) => k.startsWith('PROVIDER_API_KEY_'))
    .map(([, v]) => v);

  const candidates = [
    process.env.OPENROUTER_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.TERMINAL_ACCESS_TOKEN,
    ...dynamicProviderSecrets,
    ...extraSecrets,
  ];

  for (const secret of candidates) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]');
    }
  }

  sanitized = sanitized
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/sk-or-v1-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED]');

  return sanitized;
}

function parseNonNegativePrice(value: unknown): { raw: string; numeric: number } | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return { raw: String(value), numeric: value };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return null;
    }
    return { raw: trimmed, numeric: parsed };
  }
  return null;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const clean = item.trim().toLowerCase();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

function parseModalitiesFromShorthand(
  shorthand: unknown
): { inputs: string[]; outputs: string[] } {
  if (typeof shorthand !== 'string' || !shorthand.includes('->')) {
    return { inputs: [], outputs: [] };
  }
  const [lhs, rhs] = shorthand.split('->');
  const parseSide = (side: string) =>
    side
      .split('+')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  return {
    inputs: parseSide(lhs),
    outputs: parseSide(rhs),
  };
}

function toPerMillionUsd(perToken: number): number {
  return Number((perToken * 1_000_000).toFixed(6));
}

export function normalizeOpenRouterModel(
  rawInput: unknown,
  providerConfigured: boolean
): ModelDescriptor | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return null;
  }

  const raw = rawInput as RawOpenRouterModel;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 200) {
    return null;
  }

  const displayName =
    typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : id;

  // Context length validation
  const rawContext =
    typeof raw.context_length === 'number'
      ? raw.context_length
      : typeof raw.contextLength === 'number'
        ? raw.contextLength
        : undefined;
  const contextLength =
    typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext > 0
      ? Math.floor(rawContext)
      : undefined;

  // Pricing normalization — never treat missing pricing as free
  const rawPricing =
    raw.pricing && typeof raw.pricing === 'object' && !Array.isArray(raw.pricing)
      ? raw.pricing
      : null;
  const parsedPrompt = rawPricing ? parseNonNegativePrice(rawPricing.prompt) : null;
  const parsedCompletion = rawPricing ? parseNonNegativePrice(rawPricing.completion) : null;
  const parsedRequest =
    rawPricing && rawPricing.request !== undefined
      ? parseNonNegativePrice(rawPricing.request)
      : null;
  const parsedImage =
    rawPricing && rawPricing.image !== undefined
      ? parseNonNegativePrice(rawPricing.image)
      : null;

  const hasValidPromptAndCompletion = parsedPrompt !== null && parsedCompletion !== null;
  const hasFreeSuffix = id.endsWith(':free');
  const hasExplicitZeroPricing =
    hasValidPromptAndCompletion &&
    parsedPrompt.numeric === 0 &&
    parsedCompletion.numeric === 0 &&
    (parsedRequest === null || parsedRequest.numeric === 0) &&
    (parsedImage === null || parsedImage.numeric === 0);

  const isFree = hasExplicitZeroPricing || hasFreeSuffix;
  const tier: ModelTier = isFree ? 'free' : 'paid';

  let pricing: ModelPricingSummary | undefined;
  if (hasValidPromptAndCompletion) {
    pricing = {
      prompt: parsedPrompt.raw,
      completion: parsedCompletion.raw,
      promptPerMillionUsd: toPerMillionUsd(parsedPrompt.numeric),
      completionPerMillionUsd: toPerMillionUsd(parsedCompletion.numeric),
    };
  }

  // Modalities
  const arch =
    raw.architecture && typeof raw.architecture === 'object' && !Array.isArray(raw.architecture)
      ? raw.architecture
      : null;
  const shorthandModalities = parseModalitiesFromShorthand(arch?.modality);
  const inputModalitiesRaw = normalizeStringArray(
    arch?.input_modalities ?? arch?.inputModalities
  );
  const outputModalitiesRaw = normalizeStringArray(
    arch?.output_modalities ?? arch?.outputModalities
  );

  const inputModalities =
    inputModalitiesRaw.length > 0 ? inputModalitiesRaw : shorthandModalities.inputs;
  const outputModalities =
    outputModalitiesRaw.length > 0 ? outputModalitiesRaw : shorthandModalities.outputs;

  // Supported parameters
  const supportedParameters = normalizeStringArray(
    raw.supported_parameters ?? raw.supportedParameters
  );
  const supportsTools =
    supportedParameters.includes('tools') || supportedParameters.includes('tool_choice');
  const supportsReasoning =
    supportedParameters.includes('reasoning') ||
    supportedParameters.includes('include_reasoning');

  let supportsStreaming: boolean | undefined;
  if (typeof raw.supports_streaming === 'boolean') {
    supportsStreaming = raw.supports_streaming;
  } else if (Array.isArray(raw.endpoints)) {
    supportsStreaming = raw.endpoints.includes('/api/v1/chat/completions');
  } else if (outputModalities.includes('text')) {
    supportsStreaming = true;
  }

  // Conservative capability classification strictly from documented metadata (never from model names)
  const capabilities: ModelCapability[] = [];
  if (outputModalities.includes('text')) {
    capabilities.push('triage');
  }
  if (inputModalities.includes('image')) {
    capabilities.push('vision');
  }
  if (supportsReasoning) {
    capabilities.push('reasoning');
  }

  const validCapabilities = capabilities.filter((c) => VALID_CAPABILITY_SET.has(c));

  const taskSuitabilityNote =
    'Capabilities reflect documented OpenRouter modality/parameter metadata only; CTF coding and verification suitability is not implied or benchmarked.';

  const notes = providerConfigured
    ? `OpenRouter catalogue (${isFree ? 'free' : 'paid'}). ${taskSuitabilityNote}`
    : `OpenRouter catalogue (${isFree ? 'free' : 'paid'}) · OPENROUTER_API_KEY not configured on backend.`;

  return {
    id,
    providerId: 'openrouter',
    displayName,
    tier,
    capabilities: validCapabilities,
    enabled: true,
    notes,
    contextLength,
    maxContextTokens: contextLength,
    isFree,
    pricing,
    inputModalities: inputModalities.length > 0 ? inputModalities : undefined,
    outputModalities: outputModalities.length > 0 ? outputModalities : undefined,
    supportsStreaming,
    supportsTools,
    supportsReasoning,
    providerConfigured,
    taskSuitabilityNote,
  };
}

function parseConfiguredCacheTtlMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return Math.floor(override);
  }
  const rawEnv = process.env.OPENROUTER_CACHE_TTL_MS?.trim();
  if (!rawEnv) {
    return DEFAULT_OPENROUTER_CACHE_TTL_MS;
  }
  const parsed = Number.parseInt(rawEnv, 10);
  if (!Number.isFinite(parsed) || parsed < 10_000 || parsed > 24 * 60 * 60 * 1000) {
    return DEFAULT_OPENROUTER_CACHE_TTL_MS;
  }
  return parsed;
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new Error(`OpenRouter catalogue payload exceeded ${maxBytes} byte limit.`);
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf-8') > maxBytes) {
      throw new Error(`OpenRouter catalogue payload exceeded ${maxBytes} byte limit.`);
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`OpenRouter catalogue payload exceeded ${maxBytes} byte limit.`);
      }
      chunks.push(value);
    }
  }

  const combined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return combined.toString('utf-8');
}

export class OpenRouterProvider implements ModelProvider {
  public readonly id = 'openrouter' as const;
  public readonly name = 'OpenRouter Dynamic Catalogue';
  public readonly tierDefault: ModelTier = 'free';

  private readonly explicitApiKey?: string;
  private readonly cacheTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly completionTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxCompletionResponseBytes: number;
  private readonly fetchFn: FetchLike;
  private readonly nowFn: () => number;

  private cachedModels: ModelDescriptor[] = [];
  private lastUpdatedMs: number | null = null;
  private lastUpdatedAt: string | null = null;
  private lastError: string | null = null;
  private lastFetchFailed = false;
  private inFlightRefresh: Promise<ProviderRefreshResult> | null = null;

  constructor(options: OpenRouterProviderOptions = {}) {
    this.explicitApiKey = options.apiKey;
    this.cacheTtlMs = parseConfiguredCacheTtlMs(options.cacheTtlMs);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_OPENROUTER_TIMEOUT_MS;
    this.completionTimeoutMs =
      options.completionTimeoutMs ?? DEFAULT_OPENROUTER_COMPLETION_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_OPENROUTER_MAX_RESPONSE_BYTES;
    this.maxCompletionResponseBytes =
      options.maxCompletionResponseBytes ?? DEFAULT_OPENROUTER_MAX_COMPLETION_BYTES;
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private resolveApiKey(): string | null {
    const raw = this.explicitApiKey !== undefined ? this.explicitApiKey : process.env.OPENROUTER_API_KEY;
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  }

  public isConfigured(): boolean {
    return this.resolveApiKey() !== null;
  }

  public isCacheStale(now = this.nowFn()): boolean {
    if (this.lastUpdatedMs === null) {
      return false;
    }
    if (this.lastFetchFailed) {
      return true;
    }
    return now - this.lastUpdatedMs >= this.cacheTtlMs;
  }

  public listModels(): ModelDescriptor[] {
    const configured = this.isConfigured();
    return this.cachedModels.map((model) => ({
      ...model,
      providerConfigured: configured,
      notes: configured
        ? `OpenRouter catalogue (${model.isFree ? 'free' : 'paid'}). ${model.taskSuitabilityNote ?? ''}`.trim()
        : `OpenRouter catalogue (${model.isFree ? 'free' : 'paid'}) · OPENROUTER_API_KEY not configured on backend.`,
    }));
  }

  public getCatalogueStatus(): ProviderCatalogueStatus {
    return {
      id: this.id,
      name: this.name,
      configured: this.isConfigured(),
      tierDefault: this.tierDefault,
      modelsCount: this.cachedModels.length,
      lastUpdatedAt: this.lastUpdatedAt,
      stale: this.isCacheStale(),
      cacheTtlMs: this.cacheTtlMs,
      lastError: this.lastError,
    };
  }

  public async refreshModels(force = false): Promise<ProviderRefreshResult> {
    const now = this.nowFn();
    if (
      !force &&
      this.lastUpdatedMs !== null &&
      this.cachedModels.length > 0 &&
      !this.lastFetchFailed &&
      now - this.lastUpdatedMs < this.cacheTtlMs
    ) {
      return {
        providerId: this.id,
        ok: true,
        fromCache: true,
        stale: false,
        models: this.listModels(),
        lastUpdatedAt: this.lastUpdatedAt,
        error: null,
      };
    }

    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const refreshPromise = this.performRefresh().finally(() => {
      this.inFlightRefresh = null;
    });
    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  private async performRefresh(): Promise<ProviderRefreshResult> {
    const apiKey = this.resolveApiKey();
    const configured = apiKey !== null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const res = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/models`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if (!res.ok) {
        let message: string;
        if (res.status === 401 || res.status === 403) {
          message = `OpenRouter authentication failed (HTTP ${res.status}). Check OPENROUTER_API_KEY.`;
        } else if (res.status === 429) {
          message = 'OpenRouter catalogue rate limit exceeded (HTTP 429). Try again shortly.';
        } else {
          message = `OpenRouter catalogue request failed (HTTP ${res.status}).`;
        }
        return this.recordRefreshFailure(message, apiKey);
      }

      const rawText = await readResponseTextBounded(res, this.maxResponseBytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return this.recordRefreshFailure('OpenRouter returned invalid JSON.', apiKey);
      }

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !Array.isArray((parsed as { data?: unknown }).data)
      ) {
        return this.recordRefreshFailure(
          'OpenRouter catalogue response failed schema validation (missing data array).',
          apiKey
        );
      }

      const rawEntries = (parsed as { data: unknown[] }).data;
      const normalized: ModelDescriptor[] = [];
      const seenIds = new Set<string>();

      for (const entry of rawEntries) {
        const descriptor = normalizeOpenRouterModel(entry, configured);
        if (descriptor && !seenIds.has(descriptor.id)) {
          seenIds.add(descriptor.id);
          normalized.push(descriptor);
        }
      }

      if (rawEntries.length > 0 && normalized.length === 0) {
        return this.recordRefreshFailure(
          'OpenRouter catalogue contained no valid model records.',
          apiKey
        );
      }

      const updatedAtMs = this.nowFn();
      this.cachedModels = normalized;
      this.lastUpdatedMs = updatedAtMs;
      this.lastUpdatedAt = new Date(updatedAtMs).toISOString();
      this.lastError = null;
      this.lastFetchFailed = false;

      return {
        providerId: this.id,
        ok: true,
        fromCache: false,
        stale: false,
        models: this.listModels(),
        lastUpdatedAt: this.lastUpdatedAt,
        error: null,
      };
    } catch (err) {
      const rawMessage =
        err instanceof Error && err.name === 'AbortError'
          ? `OpenRouter catalogue request timed out after ${this.requestTimeoutMs} ms.`
          : err instanceof Error
            ? err.message
            : 'Failed to retrieve OpenRouter model catalogue.';
      return this.recordRefreshFailure(rawMessage, apiKey);
    } finally {
      clearTimeout(timer);
    }
  }

  private recordRefreshFailure(
    rawError: string,
    apiKey: string | null
  ): ProviderRefreshResult {
    const safeError = redactProviderSecrets(rawError, apiKey ? [apiKey] : []);
    this.lastError = safeError;
    this.lastFetchFailed = true;

    return {
      providerId: this.id,
      ok: false,
      fromCache: this.cachedModels.length > 0,
      stale: this.cachedModels.length > 0,
      models: this.listModels(),
      lastUpdatedAt: this.lastUpdatedAt,
      error: safeError,
    };
  }

  public async generateCompletion(
    request: ModelCompletionRequest
  ): Promise<ModelCompletionResponse> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new ProviderExecutionError(
        'OPENROUTER_API_KEY is not configured on the backend.',
        503,
        'auth',
        false
      );
    }

    const modelId = typeof request.modelId === 'string' ? request.modelId.trim() : '';
    if (!modelId || modelId.length > 200) {
      throw new ProviderExecutionError('Invalid completion model identifier.', 400, 'validation', false);
    }

    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new ProviderExecutionError(
        'Completion request requires at least one message.',
        400,
        'validation',
        false
      );
    }
    if (request.messages.length > MAX_COMPLETION_MESSAGES) {
      throw new ProviderExecutionError(
        `Completion request exceeds the ${MAX_COMPLETION_MESSAGES} message limit.`,
        400,
        'validation',
        false
      );
    }

    let totalChars = 0;
    const validatedMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
    for (const msg of request.messages) {
      if (
        !msg ||
        (msg.role !== 'system' && msg.role !== 'user' && msg.role !== 'assistant') ||
        typeof msg.content !== 'string' ||
        msg.content.trim().length === 0
      ) {
        throw new ProviderExecutionError(
          'Each completion message must have a valid role (system, user, assistant) and non-empty string content.',
          400,
          'validation',
          false
        );
      }
      totalChars += msg.content.length;
      if (totalChars > MAX_COMPLETION_INPUT_CHARS) {
        throw new ProviderExecutionError(
          `Completion request exceeds the ${MAX_COMPLETION_INPUT_CHARS} character input limit.`,
          400,
          'validation',
          false
        );
      }
      validatedMessages.push({
        role: msg.role,
        content: msg.content,
      });
    }

    const temperature =
      typeof request.temperature === 'number' && Number.isFinite(request.temperature)
        ? Math.max(0, Math.min(1, request.temperature))
        : 0.2;

    const maxTokens =
      typeof request.maxOutputTokens === 'number' && Number.isFinite(request.maxOutputTokens)
        ? Math.max(64, Math.min(MAX_ALLOWED_OUTPUT_TOKENS, Math.floor(request.maxOutputTokens)))
        : DEFAULT_MAX_OUTPUT_TOKENS;

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();

    if (request.signal) {
      if (request.signal.aborted) {
        throw new ProviderExecutionError('Completion request was cancelled.', 499, 'cancelled', false);
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.completionTimeoutMs);

    try {
      const res = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Title': 'PicoCTF Agent Lab',
        },
        body: JSON.stringify({
          model: modelId,
          messages: validatedMessages,
          temperature,
          max_tokens: maxTokens,
          stream: false,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new ProviderExecutionError(
            `OpenRouter authentication failed (HTTP ${res.status}). Check OPENROUTER_API_KEY.`,
            res.status,
            'auth',
            false
          );
        }
        if (res.status === 402) {
          throw new ProviderExecutionError(
            'OpenRouter rejected the request due to insufficient credits (HTTP 402).',
            402,
            'policy',
            false
          );
        }
        if (res.status === 429) {
          throw new ProviderExecutionError(
            'OpenRouter rate limit exceeded (HTTP 429). Please retry shortly.',
            429,
            'transient',
            true
          );
        }
        if (res.status === 400 || res.status === 404) {
          throw new ProviderExecutionError(
            `OpenRouter rejected the completion request for model "${modelId}" (HTTP ${res.status}).`,
            res.status === 404 ? 404 : 400,
            'validation',
            false
          );
        }
        throw new ProviderExecutionError(
          `OpenRouter completion request failed (HTTP ${res.status}).`,
          res.status >= 500 && res.status <= 504 ? res.status : 502,
          'transient',
          true
        );
      }

      const rawText = await readResponseTextBounded(res, this.maxCompletionResponseBytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new ProviderExecutionError('OpenRouter returned invalid JSON.', 502, 'malformed', false);
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ProviderExecutionError(
          'OpenRouter returned a malformed response payload.',
          502,
          'malformed',
          false
        );
      }

      const body = parsed as {
        model?: unknown;
        error?: { code?: unknown; message?: unknown };
        choices?: Array<{
          message?: { role?: unknown; content?: unknown };
          finish_reason?: unknown;
        }>;
        usage?: {
          prompt_tokens?: unknown;
          completion_tokens?: unknown;
          total_tokens?: unknown;
          cost?: unknown;
        };
      };

      // OpenRouter can return HTTP 200 with a nested error object on mid-stream/upstream failures
      if (body.error && typeof body.error === 'object') {
        const errCode = typeof body.error.code === 'number' ? body.error.code : 502;
        if (errCode === 401 || errCode === 403) {
          throw new ProviderExecutionError(
            `OpenRouter authentication failed (code ${errCode}).`,
            errCode,
            'auth',
            false
          );
        }
        if (errCode === 402) {
          throw new ProviderExecutionError(
            'OpenRouter rejected the request due to insufficient credits (code 402).',
            402,
            'policy',
            false
          );
        }
        if (errCode === 400 || errCode === 404) {
          throw new ProviderExecutionError(
            `OpenRouter rejected the completion request (code ${errCode}).`,
            errCode,
            'validation',
            false
          );
        }
        const safeCode = errCode === 429 ? 429 : 502;
        throw new ProviderExecutionError(
          `OpenRouter upstream provider error (code ${errCode}).`,
          safeCode,
          'transient',
          true
        );
      }

      const firstChoice = Array.isArray(body.choices) ? body.choices[0] : undefined;
      const content = firstChoice?.message?.content;
      const role = firstChoice?.message?.role;
      if (
        !firstChoice ||
        typeof content !== 'string' ||
        content.trim().length === 0 ||
        (role !== undefined && role !== 'assistant')
      ) {
        throw new ProviderExecutionError(
          'OpenRouter response did not include a valid assistant completion.',
          502,
          'malformed',
          false
        );
      }

      const finishReason =
        typeof firstChoice.finish_reason === 'string' && firstChoice.finish_reason.trim()
          ? firstChoice.finish_reason.trim()
          : 'stop';

      const usage =
        body.usage && typeof body.usage === 'object'
          ? {
              ...(typeof body.usage.prompt_tokens === 'number'
                ? { promptTokens: body.usage.prompt_tokens }
                : {}),
              ...(typeof body.usage.completion_tokens === 'number'
                ? { completionTokens: body.usage.completion_tokens }
                : {}),
              ...(typeof body.usage.total_tokens === 'number'
                ? { totalTokens: body.usage.total_tokens }
                : {}),
              ...(typeof body.usage.cost === 'number' &&
              Number.isFinite(body.usage.cost) &&
              body.usage.cost >= 0
                ? { costUsd: body.usage.cost }
                : {}),
            }
          : undefined;

      const returnedModelId =
        typeof body.model === 'string' && body.model.trim() ? body.model.trim() : modelId;

      return {
        modelId: returnedModelId,
        rawModelId: modelId,
        providerId: this.id,
        text: content,
        finishReason,
        ...(usage ? { usage } : {}),
      };
    } catch (err) {
      if (err instanceof ProviderExecutionError) {
        throw new ProviderExecutionError(
          redactProviderSecrets(err.message, [apiKey]),
          err.statusCode,
          err.category,
          err.retryable
        );
      }
      if (err instanceof Error && err.name === 'AbortError') {
        if (timedOut) {
          throw new ProviderExecutionError(
            `OpenRouter completion timed out after ${this.completionTimeoutMs} ms.`,
            504,
            'transient',
            true
          );
        }
        throw new ProviderExecutionError(
          'OpenRouter completion request was cancelled.',
          499,
          'cancelled',
          false
        );
      }
      const rawMessage =
        err instanceof Error ? err.message : 'OpenRouter completion request failed.';
      throw new ProviderExecutionError(
        redactProviderSecrets(rawMessage, [apiKey]),
        502,
        'transient',
        true
      );
    } finally {
      clearTimeout(timer);
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
