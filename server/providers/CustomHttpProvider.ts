import net from 'node:net';
import type {
  ManagedModelConfig,
  ModelCapability,
  ModelTier,
  ProviderCatalogueStatus,
  ProviderKind,
  ProviderTestResult,
} from '../../shared/types.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
  ProviderRefreshResult,
} from '../interfaces/models.js';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_ALLOWED_OUTPUT_TOKENS,
  MAX_COMPLETION_INPUT_CHARS,
  MAX_COMPLETION_MESSAGES,
  ProviderExecutionError,
  redactProviderSecrets,
  type FetchLike,
} from './OpenRouterProvider.js';

export interface CustomHttpProviderConfig {
  id: string;
  name: string;
  kind: Exclude<ProviderKind, 'openrouter'>;
  baseUrl?: string;
  enabled: boolean;
  tierDefault: ModelTier;
  apiKey?: string;
  models: ManagedModelConfig[];
  fetchFn?: FetchLike;
  timeoutMs?: number;
}

const BLOCKED_PROVIDER_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  '169.254.169.254',
  '0.0.0.0',
  '::',
]);

export function validateProviderBaseUrl(
  rawUrl: string
): { ok: true; normalizedUrl: string; isLoopback: boolean } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Provider base URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Provider base URL must be a valid http:// or https:// URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Provider base URL must use http:// or https://.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials in provider URLs are not permitted.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    BLOCKED_PROVIDER_HOSTS.has(host) ||
    host.endsWith('.internal') ||
    host.startsWith('169.254.') ||
    host.startsWith('fe80:')
  ) {
    return { ok: false, error: `Provider host "${host}" is blocked for security reasons.` };
  }

  const isLoopback =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost');

  if (net.isIPv4(host) && host.startsWith('169.254.')) {
    return { ok: false, error: 'Link-local metadata addresses are blocked.' };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.origin}${cleanPath}`;
  return { ok: true, normalizedUrl, isLoopback };
}

function normalizeCapabilities(raw: unknown): ModelCapability[] {
  if (!Array.isArray(raw)) return ['triage', 'reasoning'];
  const valid = raw.filter(
    (c): c is ModelCapability =>
      c === 'triage' ||
      c === 'coding' ||
      c === 'reasoning' ||
      c === 'verification' ||
      c === 'vision'
  );
  return valid.length > 0 ? valid : ['triage'];
}

export class CustomHttpProvider implements ModelProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly kind: Exclude<ProviderKind, 'openrouter'>;
  public readonly baseUrl?: string;
  public readonly enabled: boolean;
  public readonly tierDefault: ModelTier;

  private readonly apiKey?: string;
  private readonly isLoopback: boolean;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private models: ModelDescriptor[];
  private lastUpdatedAt: string | null = null;
  private lastError: string | null = null;

  constructor(config: CustomHttpProviderConfig) {
    this.id = config.id;
    this.name = config.name;
    this.kind = config.kind;
    this.enabled = config.enabled;
    this.tierDefault = config.tierDefault;
    this.apiKey = config.apiKey?.trim() || undefined;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
    this.timeoutMs = config.timeoutMs ?? 6_000;

    if (config.baseUrl?.trim()) {
      const check = validateProviderBaseUrl(config.baseUrl);
      if (!check.ok) {
        this.baseUrl = config.baseUrl.trim();
        this.isLoopback = false;
        this.lastError = check.error;
      } else {
        this.baseUrl = check.normalizedUrl;
        this.isLoopback = check.isLoopback;
      }
    } else {
      this.isLoopback = false;
    }

    this.models = config.models.map((m) => this.toDescriptor(m));
  }

  private toDescriptor(model: ManagedModelConfig): ModelDescriptor {
    const tier: ModelTier =
      model.tier === 'free' || model.tier === 'local' || model.tier === 'paid'
        ? model.tier
        : this.tierDefault;
    return {
      id: model.id,
      providerId: this.id,
      displayName: model.displayName || model.id,
      tier,
      capabilities: normalizeCapabilities(model.capabilities),
      enabled: this.enabled && model.enabled,
      notes: model.notes || `Managed ${this.kind} model`,
      ...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
      isFree: tier === 'free' || tier === 'local',
      providerConfigured: this.isConfigured(),
      taskSuitabilityNote: `${this.name} (${this.kind})`,
    };
  }

  public isConfigured(): boolean {
    if (!this.enabled) {
      return false;
    }
    if (this.kind === 'custom-catalog') {
      return this.models.some((m) => m.enabled);
    }
    if (!this.baseUrl) {
      return false;
    }
    const check = validateProviderBaseUrl(this.baseUrl);
    if (!check.ok) {
      return false;
    }
    if (this.kind === 'openai-compatible' && !this.isLoopback && !this.apiKey) {
      return false;
    }
    return true;
  }

  public listModels(): ModelDescriptor[] {
    const configured = this.isConfigured();
    return this.models.map((m) => ({
      ...m,
      enabled: this.enabled && m.enabled,
      providerConfigured: configured,
    }));
  }

  public getCatalogueStatus(): ProviderCatalogueStatus {
    return {
      id: this.id,
      name: this.name,
      configured: this.isConfigured(),
      tierDefault: this.tierDefault,
      modelsCount: this.listModels().filter((m) => m.enabled).length,
      lastUpdatedAt: this.lastUpdatedAt,
      stale: false,
      cacheTtlMs: 300_000,
      lastError: this.lastError,
    };
  }

  public async testConnection(): Promise<ProviderTestResult> {
    const started = Date.now();
    const testedAt = new Date().toISOString();

    if (!this.enabled) {
      return {
        providerId: this.id,
        ok: false,
        status: 'disabled',
        message: 'Provider is currently disabled. Enable it before testing the connection.',
        latencyMs: Date.now() - started,
        testedAt,
      };
    }

    if (this.kind === 'custom-catalog' && !this.baseUrl) {
      return {
        providerId: this.id,
        ok: false,
        status: this.models.length > 0 ? 'unavailable' : 'invalid',
        message:
          'Custom catalog providers without a baseUrl cannot run a live HTTP connection check.',
        latencyMs: Date.now() - started,
        testedAt,
      };
    }

    if (!this.baseUrl) {
      return {
        providerId: this.id,
        ok: false,
        status: 'invalid',
        message: 'Base URL is missing.',
        latencyMs: Date.now() - started,
        testedAt,
      };
    }

    const urlCheck = validateProviderBaseUrl(this.baseUrl);
    if (!urlCheck.ok) {
      this.lastError = urlCheck.error;
      return {
        providerId: this.id,
        ok: false,
        status: 'invalid',
        message: urlCheck.error,
        latencyMs: Date.now() - started,
        testedAt,
      };
    }

    if (this.kind === 'openai-compatible' && !urlCheck.isLoopback && !this.apiKey) {
      return {
        providerId: this.id,
        ok: false,
        status: 'unavailable',
        message: 'API key is not set for this remote OpenAI-compatible provider.',
        latencyMs: Date.now() - started,
        testedAt,
      };
    }

    const probeUrl =
      this.kind === 'ollama-local'
        ? urlCheck.normalizedUrl.endsWith('/v1')
          ? `${urlCheck.normalizedUrl}/models`
          : `${urlCheck.normalizedUrl}/api/tags`
        : `${urlCheck.normalizedUrl}/models`;

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(probeUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const msg =
          response.status === 401 || response.status === 403
            ? `Authentication rejected (HTTP ${response.status}). Verify provider credential.`
            : `Provider probe returned HTTP ${response.status}.`;
        this.lastError = msg;
        return {
          providerId: this.id,
          ok: false,
          status: response.status === 401 || response.status === 403 ? 'invalid' : 'unavailable',
          message: msg,
          latencyMs: Date.now() - started,
          testedAt,
        };
      }

      const payload = (await response.json().catch(() => null)) as
        | { data?: unknown; models?: unknown }
        | null;

      if (!payload || typeof payload !== 'object') {
        const msg = 'Provider endpoint returned non-JSON response.';
        this.lastError = msg;
        return {
          providerId: this.id,
          ok: false,
          status: 'invalid',
          message: msg,
          latencyMs: Date.now() - started,
          testedAt,
        };
      }

      const discoveredList = Array.isArray(payload.data)
        ? payload.data
        : Array.isArray(payload.models)
          ? payload.models
          : null;

      if (!discoveredList) {
        const msg = 'Endpoint responded 200 OK but did not include a models/data list.';
        this.lastError = msg;
        return {
          providerId: this.id,
          ok: false,
          status: 'invalid',
          message: msg,
          latencyMs: Date.now() - started,
          testedAt,
        };
      }

      this.lastUpdatedAt = testedAt;
      this.lastError = null;

      return {
        providerId: this.id,
        ok: true,
        status: 'connected',
        message: `Connected successfully (${discoveredList.length} model${discoveredList.length === 1 ? '' : 's'} reported by endpoint).`,
        latencyMs: Date.now() - started,
        discoveredModelsCount: discoveredList.length,
        testedAt,
      };
    } catch (err) {
      const rawMsg =
        err instanceof Error
          ? err.name === 'AbortError'
            ? `Connection probe timed out after ${this.timeoutMs}ms.`
            : err.message
          : 'Failed to connect to provider endpoint.';
      const safeMsg = redactProviderSecrets(rawMsg, [this.apiKey]);
      this.lastError = safeMsg;
      return {
        providerId: this.id,
        ok: false,
        status: 'unavailable',
        message: safeMsg,
        latencyMs: Date.now() - started,
        testedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async refreshModels(_force = false): Promise<ProviderRefreshResult> {
    if (!this.enabled || !this.baseUrl || this.kind === 'custom-catalog') {
      return {
        providerId: this.id,
        ok: this.isConfigured(),
        fromCache: true,
        stale: false,
        models: this.listModels(),
        lastUpdatedAt: this.lastUpdatedAt,
        error: this.lastError,
      };
    }
    const test = await this.testConnection();
    return {
      providerId: this.id,
      ok: test.ok,
      fromCache: false,
      stale: !test.ok,
      models: this.listModels(),
      lastUpdatedAt: this.lastUpdatedAt,
      error: test.ok ? null : test.message,
    };
  }

  public async generateCompletion(request: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    if (!this.isConfigured() || !this.baseUrl) {
      throw new ProviderExecutionError(
        `Provider "${this.name}" is not configured for completion calls.`,
        503,
        'auth',
        false
      );
    }
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new ProviderExecutionError('Completion request requires at least one message.', 400, 'validation', false);
    }
    if (request.messages.length > MAX_COMPLETION_MESSAGES) {
      throw new ProviderExecutionError(
        `Too many messages in completion request (max ${MAX_COMPLETION_MESSAGES}).`,
        400,
        'validation',
        false
      );
    }
    const totalChars = request.messages.reduce((acc, m) => acc + (m.content?.length ?? 0), 0);
    if (totalChars > MAX_COMPLETION_INPUT_CHARS) {
      throw new ProviderExecutionError(
        `Input exceeds maximum allowed character budget (${MAX_COMPLETION_INPUT_CHARS}).`,
        400,
        'validation',
        false
      );
    }

    const urlCheck = validateProviderBaseUrl(this.baseUrl);
    if (!urlCheck.ok) {
      throw new ProviderExecutionError(urlCheck.error, 400, 'validation', false);
    }

    const endpoint =
      this.kind === 'ollama-local' && !urlCheck.normalizedUrl.endsWith('/v1')
        ? `${urlCheck.normalizedUrl}/api/chat`
        : `${urlCheck.normalizedUrl}/chat/completions`;

    const maxTokens = Math.min(
      MAX_ALLOWED_OUTPUT_TOKENS,
      Math.max(64, request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS)
    );

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const body =
      endpoint.endsWith('/api/chat')
        ? {
            model: request.modelId,
            messages: request.messages,
            stream: false,
            options: {
              temperature: request.temperature ?? 0.2,
              num_predict: maxTokens,
            },
          }
        : {
            model: request.modelId,
            messages: request.messages,
            temperature: request.temperature ?? 0.2,
            max_tokens: maxTokens,
            stream: false,
          };

    const controller = new AbortController();
    const abortListener = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        throw new ProviderExecutionError('Model call cancelled.', 499, 'cancelled', false);
      }
      request.signal.addEventListener('abort', abortListener, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        const safeErr = redactProviderSecrets(errBody.slice(0, 240), [this.apiKey]);
        const category = response.status === 401 || response.status === 403 ? 'auth' : 'transient';
        throw new ProviderExecutionError(
          `Provider "${this.name}" returned HTTP ${response.status}${safeErr ? `: ${safeErr}` : ''}`,
          response.status,
          category,
          response.status >= 500 || response.status === 429
        );
      }

      const data = (await response.json()) as {
        model?: string;
        message?: { content?: string };
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        prompt_eval_count?: number;
        eval_count?: number;
      };

      const text =
        data.choices?.[0]?.message?.content ??
        data.message?.content ??
        '';
      if (!text.trim()) {
        throw new ProviderExecutionError(
          `Provider "${this.name}" returned an empty completion response.`,
          502,
          'malformed',
          false
        );
      }

      const promptTokens = data.usage?.prompt_tokens ?? data.prompt_eval_count;
      const completionTokens = data.usage?.completion_tokens ?? data.eval_count;
      const totalTokens =
        data.usage?.total_tokens ??
        (promptTokens !== undefined && completionTokens !== undefined
          ? promptTokens + completionTokens
          : undefined);

      return {
        modelId: request.modelId,
        providerId: this.id,
        text,
        finishReason: data.choices?.[0]?.finish_reason ?? 'stop',
        rawModelId: data.model,
        usage: {
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(completionTokens !== undefined ? { completionTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
        },
      };
    } catch (err) {
      if (err instanceof ProviderExecutionError) {
        throw err;
      }
      const message = redactProviderSecrets(
        err instanceof Error ? err.message : 'Provider request failed.',
        [this.apiKey]
      );
      throw new ProviderExecutionError(message, 502, 'transient', true);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abortListener);
    }
  }
}
