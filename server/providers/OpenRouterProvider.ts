import type {
  ModelCapability,
  ModelTier,
  ProviderCatalogueStatus,
  ProviderTestResult,
} from '../../shared/types.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
  ProviderRefreshResult,
} from '../interfaces/models.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const OPENROUTER_API_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_MAX_OUTPUT_TOKENS = 2048;
export const MAX_ALLOWED_OUTPUT_TOKENS = 8192;
export const MAX_COMPLETION_INPUT_CHARS = 128_000;
export const MAX_COMPLETION_MESSAGES = 100;

export class ProviderExecutionError extends Error {
  public readonly statusCode: number;
  public readonly category: 'auth' | 'transient' | 'validation' | 'malformed' | 'cancelled' | 'policy';
  public readonly retryable: boolean;

  constructor(
    message: string,
    statusCode = 502,
    category: 'auth' | 'transient' | 'validation' | 'malformed' | 'cancelled' | 'policy' = 'transient',
    retryable = true
  ) {
    super(message);
    this.name = 'ProviderExecutionError';
    this.statusCode = statusCode;
    this.category = category;
    this.retryable = retryable;
  }
}

export function redactProviderSecrets(text: string, secrets: Array<string | undefined> = []): string {
  let redacted = text;
  const candidateSecrets = [
    ...secrets,
    process.env.OPENROUTER_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.TERMINAL_ACCESS_TOKEN,
    process.env.OPENCODE_PASSWORD,
    process.env.OPENCODE_API_KEY,
    process.env.EXECUTION_SERVICE_TOKEN,
  ];
  for (const secret of candidateSecrets) {
    if (secret && secret.trim().length > 4) {
      redacted = redacted.split(secret.trim()).join('[REDACTED]');
    }
  }
  redacted = redacted
    .replace(/\bsk-or-v1-[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  return redacted;
}

export function normalizeOpenRouterModel(
  raw: Record<string, unknown> | null | undefined,
  providerConfigured = true
): ModelDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) {
    return null;
  }

  const displayName =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName.trim()
        : id;

  const contextLength =
    typeof raw.context_length === 'number' && Number.isFinite(raw.context_length) && raw.context_length > 0
      ? raw.context_length
      : typeof raw.contextLength === 'number' && Number.isFinite(raw.contextLength) && raw.contextLength > 0
        ? raw.contextLength
        : undefined;

  const rawPricing =
    raw.pricing && typeof raw.pricing === 'object' && !Array.isArray(raw.pricing)
      ? (raw.pricing as Record<string, unknown>)
      : null;

  let pricing: ModelDescriptor['pricing'];
  let hasExplicitZeroPricing = false;

  if (rawPricing) {
    const promptRaw =
      typeof rawPricing.prompt === 'string' || typeof rawPricing.prompt === 'number'
        ? String(rawPricing.prompt).trim()
        : '';
    const completionRaw =
      typeof rawPricing.completion === 'string' || typeof rawPricing.completion === 'number'
        ? String(rawPricing.completion).trim()
        : '';
    const promptVal = promptRaw !== '' ? Number(promptRaw) : Number.NaN;
    const completionVal = completionRaw !== '' ? Number(completionRaw) : Number.NaN;

    if (
      Number.isFinite(promptVal) &&
      Number.isFinite(completionVal) &&
      promptVal >= 0 &&
      completionVal >= 0
    ) {
      hasExplicitZeroPricing = promptVal === 0 && completionVal === 0;
      pricing = {
        prompt: promptRaw,
        completion: completionRaw,
        promptPerMillionUsd: Math.round(promptVal * 1_000_000 * 1e6) / 1e6,
        completionPerMillionUsd: Math.round(completionVal * 1_000_000 * 1e6) / 1e6,
      };
    }
  }

  const isFree = hasExplicitZeroPricing || id.endsWith(':free');
  const tier: ModelTier = isFree ? 'free' : 'paid';

  const arch =
    raw.architecture && typeof raw.architecture === 'object' && !Array.isArray(raw.architecture)
      ? (raw.architecture as Record<string, unknown>)
      : null;

  const inputModalities = Array.isArray(arch?.input_modalities)
    ? arch.input_modalities.filter((m): m is string => typeof m === 'string')
    : undefined;
  const outputModalities = Array.isArray(arch?.output_modalities)
    ? arch.output_modalities.filter((m): m is string => typeof m === 'string')
    : undefined;

  const supportedParams = Array.isArray(raw.supported_parameters)
    ? raw.supported_parameters.filter((p): p is string => typeof p === 'string')
    : [];

  const supportsTools = supportedParams.includes('tools');
  const supportsReasoning =
    supportedParams.includes('reasoning') || supportedParams.includes('include_reasoning');

  // Derive conservative capabilities strictly from documented API metadata — never model name heuristics
  const capabilities: ModelCapability[] = ['triage'];
  if (inputModalities?.includes('image')) {
    capabilities.push('vision');
  }
  if (supportsReasoning) {
    capabilities.push('reasoning');
  }

  return {
    id,
    providerId: 'openrouter',
    displayName,
    tier,
    capabilities,
    enabled: raw.enabled !== false,
    notes: typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, 180)
      : isFree
        ? 'OpenRouter free-tier model'
        : 'OpenRouter paid model',
    isFree,
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(pricing !== undefined ? { pricing } : {}),
    ...(inputModalities !== undefined ? { inputModalities } : {}),
    ...(outputModalities !== undefined ? { outputModalities } : {}),
    supportsTools,
    supportsReasoning,
    supportsStreaming: true,
    supportedParameters: supportedParams,
    providerConfigured,
  };
}

export interface OpenRouterProviderConfig {
  apiKey?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  completionTimeoutMs?: number;
  cacheTtlMs?: number;
  nowFn?: () => number;
}

export class OpenRouterProvider implements ModelProvider {
  public readonly id = 'openrouter';
  public readonly name = 'OpenRouter AI Provider';
  public readonly tierDefault: ModelTier = 'free';
  public readonly cacheTtlMs: number;

  private readonly hasExplicitApiKey: boolean;
  private explicitApiKey?: string;
  private fetchFn: FetchLike;
  private timeoutMs: number;
  private lastUpdatedAt: string | null = null;
  private lastError: string | null = null;
  private nowFn: () => number;
  private cachedModels: ModelDescriptor[] = [];
  private inFlightRefresh: Promise<ProviderRefreshResult> | null = null;

  constructor(config: OpenRouterProviderConfig = {}) {
    this.hasExplicitApiKey = config.apiKey !== undefined;
    this.explicitApiKey = config.apiKey?.trim() || undefined;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
    this.timeoutMs = config.timeoutMs ?? config.completionTimeoutMs ?? 30_000;
    this.cacheTtlMs = config.cacheTtlMs ?? 300_000;
    this.nowFn = config.nowFn ?? (() => Date.now());
  }

  private getEffectiveKey(): string | undefined {
    if (this.hasExplicitApiKey) {
      return this.explicitApiKey;
    }
    return process.env.OPENROUTER_API_KEY?.trim() || undefined;
  }

  public isConfigured(): boolean {
    return Boolean(this.getEffectiveKey());
  }

  public isCacheStale(): boolean {
    if (!this.lastUpdatedAt) return true;
    const age = this.nowFn() - new Date(this.lastUpdatedAt).getTime();
    return age >= this.cacheTtlMs;
  }

  public listModels(): ModelDescriptor[] {
    const configured = this.isConfigured();
    return this.cachedModels.map((m) => ({
      ...m,
      providerConfigured: configured,
    }));
  }

  public getCatalogueStatus(): ProviderCatalogueStatus {
    const configured = this.isConfigured();
    return {
      id: this.id,
      name: this.name,
      configured,
      tierDefault: this.tierDefault,
      modelsCount: this.cachedModels.filter((m) => m.enabled).length,
      lastUpdatedAt: this.lastUpdatedAt,
      stale: this.isCacheStale(),
      cacheTtlMs: this.cacheTtlMs,
      lastError: this.lastError,
    };
  }

  public async testConnection(): Promise<ProviderTestResult> {
    const started = this.nowFn();
    const testedAt = new Date(started).toISOString();
    const key = this.getEffectiveKey();

    if (!key) {
      return {
        providerId: this.id,
        ok: false,
        status: 'invalid',
        message: 'OpenRouter API key is not configured.',
        latencyMs: this.nowFn() - started,
        testedAt,
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const res = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/auth/key`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
      });
      const httpRes = res as Response;
      if (!httpRes.ok) {
        const isAuth = httpRes.status === 401 || httpRes.status === 403;
        this.lastError = isAuth
          ? `OpenRouter authentication failed (HTTP ${httpRes.status}). Verify OPENROUTER_API_KEY.`
          : `OpenRouter authentication check failed with HTTP ${httpRes.status}.`;
        return {
          providerId: this.id,
          ok: false,
          status: isAuth ? 'invalid' : 'unavailable',
          message: this.lastError,
          latencyMs: this.nowFn() - started,
          testedAt,
        };
      }
      this.lastError = null;
      return {
        providerId: this.id,
        ok: true,
        status: 'connected',
        message: 'OpenRouter connection verified successfully.',
        latencyMs: this.nowFn() - started,
        testedAt,
      };
    } catch (err) {
      const msg = timedOut
        ? `OpenRouter authentication check timed out after ${this.timeoutMs}ms.`
        : err instanceof Error
          ? err.message
          : 'Connection failed';
      this.lastError = redactProviderSecrets(msg, [key]);
      return {
        providerId: this.id,
        ok: false,
        status: 'unavailable',
        message: this.lastError,
        latencyMs: this.nowFn() - started,
        testedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async refreshModels(force = false): Promise<ProviderRefreshResult> {
    if (!force && !this.isCacheStale() && this.cachedModels.length > 0) {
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

    const executeRefresh = async (): Promise<ProviderRefreshResult> => {
      const key = this.getEffectiveKey();
      const headers: Record<string, string> = {};
      if (key) {
        headers.Authorization = `Bearer ${key}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/models`, {
          headers,
          signal: controller.signal,
        });
        const httpRes = res as Response;

        if (!httpRes.ok) {
          const errText = await httpRes.text().catch(() => '');
          const safeText = redactProviderSecrets(errText.slice(0, 300), [key]);
          const msg =
            httpRes.status === 401 || httpRes.status === 403
              ? `OpenRouter authentication failed (HTTP ${httpRes.status}): ${safeText}`
              : `OpenRouter model catalogue returned HTTP ${httpRes.status}: ${safeText}`;
          this.lastError = msg;
          return {
            providerId: this.id,
            ok: false,
            fromCache: false,
            stale: true,
            models: this.listModels(),
            lastUpdatedAt: this.lastUpdatedAt,
            error: msg,
          };
        }

        const payload = (await httpRes.json()) as { data?: unknown[] };
        if (!payload || !Array.isArray(payload.data)) {
          const msg = 'OpenRouter model catalogue returned malformed JSON payload.';
          this.lastError = msg;
          return {
            providerId: this.id,
            ok: false,
            fromCache: false,
            stale: true,
            models: this.listModels(),
            lastUpdatedAt: this.lastUpdatedAt,
            error: msg,
          };
        }

        const configured = this.isConfigured();
        const normalized: ModelDescriptor[] = [];
        for (const item of payload.data) {
          const desc = normalizeOpenRouterModel(
            item as Record<string, unknown>,
            configured
          );
          if (desc) {
            normalized.push(desc);
          }
        }

        this.cachedModels = normalized;
        this.lastUpdatedAt = new Date(this.nowFn()).toISOString();
        this.lastError = null;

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
        const rawMsg = err instanceof Error ? err.message : 'OpenRouter catalogue request failed.';
        const safeMsg = redactProviderSecrets(rawMsg, [key]);
        this.lastError = safeMsg;
        return {
          providerId: this.id,
          ok: false,
          fromCache: false,
          stale: true,
          models: this.listModels(),
          lastUpdatedAt: this.lastUpdatedAt,
          error: safeMsg,
        };
      } finally {
        clearTimeout(timer);
        this.inFlightRefresh = null;
      }
    };

    this.inFlightRefresh = executeRefresh();
    return this.inFlightRefresh;
  }

  public async generateCompletion(request: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    const key = this.getEffectiveKey();
    if (!key) {
      throw new ProviderExecutionError('OpenRouter API key is not configured.', 503, 'auth', false);
    }
    if (!request.messages || request.messages.length === 0) {
      throw new ProviderExecutionError(
        'Completion request requires at least one message.',
        400,
        'validation',
        false
      );
    }
    if (request.messages.length > MAX_COMPLETION_MESSAGES) {
      throw new ProviderExecutionError(
        `Completion request exceeds maximum of ${MAX_COMPLETION_MESSAGES} messages.`,
        400,
        'validation',
        false
      );
    }
    let totalChars = 0;
    for (const msg of request.messages) {
      totalChars += typeof msg.content === 'string' ? msg.content.length : 0;
    }
    if (totalChars > MAX_COMPLETION_INPUT_CHARS) {
      throw new ProviderExecutionError(
        `Completion input exceeds maximum of ${MAX_COMPLETION_INPUT_CHARS} characters.`,
        400,
        'validation',
        false
      );
    }

    const controller = new AbortController();
    let timedOutInternally = false;
    const timer = setTimeout(() => {
      timedOutInternally = true;
      controller.abort();
    }, this.timeoutMs);

    const onExternalAbort = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        controller.abort();
      } else {
        request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      const res = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          'HTTP-Referer': 'https://picoctf-agent-lab.local',
          'X-Title': 'B345T 44',
        },
        body: JSON.stringify({
          model: request.modelId,
          messages: request.messages,
          temperature: request.temperature ?? 0.2,
          max_tokens: Math.min(
            MAX_ALLOWED_OUTPUT_TOKENS,
            request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
          ),
        }),
        signal: controller.signal,
      });

      const httpRes = res as Response;
      if (!httpRes.ok) {
        const errText = await httpRes.text().catch(() => '');
        const safeErr = redactProviderSecrets(errText.slice(0, 300), [key]);
        const cat =
          httpRes.status === 401 || httpRes.status === 403
            ? 'auth'
            : httpRes.status === 400
              ? 'validation'
              : 'transient';
        throw new ProviderExecutionError(
          `OpenRouter returned HTTP ${httpRes.status}: ${safeErr}`,
          httpRes.status,
          cat,
          httpRes.status >= 500 || httpRes.status === 429
        );
      }

      const data = (await httpRes.json()) as {
        error?: { code?: number; message?: string } | string;
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          cost?: number;
        };
        model?: string;
      };

      if (data?.error) {
        const errCode =
          typeof data.error === 'object' && typeof data.error.code === 'number'
            ? data.error.code
            : 502;
        const errMsg =
          typeof data.error === 'string'
            ? data.error
            : data.error.message || 'OpenRouter error payload';
        const safeErr = redactProviderSecrets(errMsg, [key]);
        throw new ProviderExecutionError(
          `OpenRouter returned error: ${safeErr}`,
          errCode,
          errCode === 401 || errCode === 403 ? 'auth' : 'transient',
          errCode >= 500 || errCode === 429
        );
      }

      const text = data.choices?.[0]?.message?.content ?? '';
      if (!text.trim()) {
        throw new ProviderExecutionError(
          'OpenRouter returned an empty completion response.',
          502,
          'malformed',
          false
        );
      }

      return {
        modelId: request.modelId,
        providerId: this.id,
        text,
        finishReason: data.choices?.[0]?.finish_reason ?? 'stop',
        rawModelId: data.model,
        usage: {
          promptTokens: data.usage?.prompt_tokens,
          completionTokens: data.usage?.completion_tokens,
          totalTokens: data.usage?.total_tokens,
          ...(typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost)
            ? { costUsd: data.usage.cost }
            : {}),
        },
      };
    } catch (err) {
      if (err instanceof ProviderExecutionError) {
        throw err;
      }
      if (timedOutInternally) {
        throw new ProviderExecutionError(
          `OpenRouter request timed out after ${this.timeoutMs}ms.`,
          504,
          'transient',
          true
        );
      }
      if (request.signal?.aborted) {
        throw new ProviderExecutionError('OpenRouter request was cancelled.', 499, 'cancelled', false);
      }
      const msg = err instanceof Error ? err.message : 'OpenRouter request failed';
      throw new ProviderExecutionError(redactProviderSecrets(msg, [key]), 502, 'transient', true);
    } finally {
      clearTimeout(timer);
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  public async generateStreamingCompletion(
    request: ModelCompletionRequest,
    onDelta: (chunk: string) => void
  ): Promise<ModelCompletionResponse> {
    const key = this.getEffectiveKey();
    if (!key) {
      throw new ProviderExecutionError('OpenRouter API key is not configured.', 503, 'auth', false);
    }
    if (!request.messages || request.messages.length === 0) {
      throw new ProviderExecutionError(
        'Completion request requires at least one message.',
        400,
        'validation',
        false
      );
    }
    if (request.messages.length > MAX_COMPLETION_MESSAGES) {
      throw new ProviderExecutionError(
        `Completion request exceeds maximum of ${MAX_COMPLETION_MESSAGES} messages.`,
        400,
        'validation',
        false
      );
    }
    let totalChars = 0;
    for (const msg of request.messages) {
      totalChars += typeof msg.content === 'string' ? msg.content.length : 0;
    }
    if (totalChars > MAX_COMPLETION_INPUT_CHARS) {
      throw new ProviderExecutionError(
        `Completion input exceeds maximum of ${MAX_COMPLETION_INPUT_CHARS} characters.`,
        400,
        'validation',
        false
      );
    }

    const controller = new AbortController();
    let timedOutInternally = false;
    const timer = setTimeout(() => {
      timedOutInternally = true;
      controller.abort();
    }, this.timeoutMs);

    const onExternalAbort = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        controller.abort();
      } else {
        request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      const res = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${key}`,
          'HTTP-Referer': 'https://b345t44.local',
          'X-Title': 'B345T 44',
        },
        body: JSON.stringify({
          model: request.modelId,
          messages: request.messages,
          stream: true,
          temperature: request.temperature ?? 0.35,
          max_tokens: Math.min(
            MAX_ALLOWED_OUTPUT_TOKENS,
            request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
          ),
        }),
        signal: controller.signal,
      });

      const httpRes = res as Response;
      if (!httpRes.ok) {
        const errText = await httpRes.text().catch(() => '');
        const safeErr = redactProviderSecrets(errText.slice(0, 300), [key]);
        const cat =
          httpRes.status === 401 || httpRes.status === 403
            ? 'auth'
            : httpRes.status === 400
              ? 'validation'
              : 'transient';
        throw new ProviderExecutionError(
          `OpenRouter returned HTTP ${httpRes.status}: ${safeErr}`,
          httpRes.status,
          cat,
          httpRes.status >= 500 || httpRes.status === 429 || httpRes.status === 404
        );
      }

      const contentType = (httpRes.headers.get('content-type') ?? '').toLowerCase();
      // Fallback if upstream responded with standard JSON instead of SSE
      if (contentType.includes('application/json') || !httpRes.body) {
        const data = (await httpRes.json()) as {
          error?: { code?: number; message?: string } | string;
          choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
          model?: string;
        };
        if (data?.error) {
          const errCode = typeof data.error === 'object' && typeof data.error.code === 'number' ? data.error.code : 502;
          const errMsg = typeof data.error === 'string' ? data.error : data.error.message || 'OpenRouter error payload';
          throw new ProviderExecutionError(`OpenRouter returned error: ${redactProviderSecrets(errMsg, [key])}`, errCode, errCode === 401 || errCode === 403 ? 'auth' : 'transient', true);
        }
        const text = data.choices?.[0]?.message?.content ?? '';
        if (!text.trim()) {
          throw new ProviderExecutionError('OpenRouter returned an empty response.', 502, 'malformed', true);
        }
        onDelta(text);
        return {
          modelId: request.modelId,
          providerId: this.id,
          text,
          finishReason: data.choices?.[0]?.finish_reason ?? 'stop',
          rawModelId: data.model,
          usage: {
            promptTokens: data.usage?.prompt_tokens,
            completionTokens: data.usage?.completion_tokens,
            totalTokens: data.usage?.total_tokens,
            ...(typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost)
              ? { costUsd: data.usage.cost }
              : {}),
          },
        };
      }

      const reader = httpRes.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let fullText = '';
      let finishReason = 'stop';
      let rawModelId: string | undefined;
      let usage: ModelCompletionResponse['usage'];

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(payload) as {
              error?: { code?: number; message?: string } | string;
              model?: string;
              choices?: Array<{
                delta?: { content?: string };
                message?: { content?: string };
                finish_reason?: string | null;
              }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
            };
            if (parsed.error) {
              const errMsg = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || 'Streaming error';
              throw new ProviderExecutionError(`OpenRouter stream error: ${redactProviderSecrets(errMsg, [key])}`, 502, 'transient', true);
            }
            if (typeof parsed.model === 'string' && parsed.model.trim()) {
              rawModelId = parsed.model.trim();
            }
            if (parsed.usage) {
              usage = {
                promptTokens: parsed.usage.prompt_tokens,
                completionTokens: parsed.usage.completion_tokens,
                totalTokens: parsed.usage.total_tokens,
                ...(typeof parsed.usage.cost === 'number' && Number.isFinite(parsed.usage.cost)
                  ? { costUsd: parsed.usage.cost }
                  : {}),
              };
            }
            const choice = parsed.choices?.[0];
            const delta = choice?.delta?.content ?? '';
            if (delta) {
              fullText += delta;
              onDelta(delta);
            }
            if (choice?.finish_reason) {
              finishReason = choice.finish_reason;
            }
          } catch (err) {
            if (err instanceof ProviderExecutionError) {
              throw err;
            }
            // Skip partial/keepalive JSON lines
          }
        }
      }

      if (!fullText.trim()) {
        throw new ProviderExecutionError(
          'OpenRouter returned an empty streaming response.',
          502,
          'malformed',
          true
        );
      }

      return {
        modelId: request.modelId,
        providerId: this.id,
        text: fullText,
        finishReason,
        rawModelId,
        usage,
      };
    } catch (err) {
      if (err instanceof ProviderExecutionError) {
        throw err;
      }
      if (timedOutInternally) {
        throw new ProviderExecutionError(
          `OpenRouter streaming request timed out after ${this.timeoutMs}ms.`,
          504,
          'transient',
          true
        );
      }
      if (request.signal?.aborted) {
        throw new ProviderExecutionError('OpenRouter request was cancelled.', 499, 'cancelled', false);
      }
      const msg = err instanceof Error ? err.message : 'OpenRouter streaming request failed';
      throw new ProviderExecutionError(redactProviderSecrets(msg, [key]), 502, 'transient', true);
    } finally {
      clearTimeout(timer);
      if (request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
