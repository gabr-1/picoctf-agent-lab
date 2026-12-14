import type {
  ManagedModelConfig,
  ManagedProviderSummary,
  ModelCapability,
  ModelProvidersSettingsResponse,
  ModelTier,
  ProviderConnectionStatus,
  ProviderKind,
  ProviderTestResult,
} from '../../shared/types.js';
import { persistEnvUpdates } from '../config/environmentConfig.js';
import { CustomHttpProvider, validateProviderBaseUrl } from './CustomHttpProvider.js';
import {
  OPENROUTER_API_BASE_URL,
  OpenRouterProvider,
  redactProviderSecrets,
  type FetchLike,
} from './OpenRouterProvider.js';
import type { ProviderRegistry } from './ProviderRegistry.js';

export interface StoredProviderEntry {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl?: string;
  enabled: boolean;
  tierDefault: ModelTier;
  credentialEnvKey?: string;
  models: ManagedModelConfig[];
  updatedAt: string;
}

export interface StoredProviderConfigDocument {
  version: 1;
  providers: StoredProviderEntry[];
  models: ManagedModelConfig[];
}

export interface ProviderManagerOptions {
  rootDir: string;
  registry: ProviderRegistry;
  env?: NodeJS.ProcessEnv;
  fetchFn?: FetchLike;
}

export interface UpsertProviderInput {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl?: string;
  enabled?: boolean;
  tierDefault?: ModelTier;
  apiKey?: string;
  clearApiKey?: boolean;
  models?: Array<Partial<ManagedModelConfig> & { id: string }>;
  confirmOverwrite?: boolean;
}

export class ProviderManagerError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'ProviderManagerError';
    this.statusCode = statusCode;
  }
}

const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const RESERVED_PROVIDER_IDS = new Set(['gemini-api', 'auto']);
const VALID_CAPS = new Set<ModelCapability>([
  'triage',
  'coding',
  'reasoning',
  'verification',
  'vision',
]);

export function credentialEnvKeyForProvider(providerId: string): string {
  if (providerId === 'openrouter') {
    return 'OPENROUTER_API_KEY';
  }
  const normalized = providerId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `PROVIDER_API_KEY_${normalized}`;
}

function sanitizeModels(
  providerId: string,
  tierDefault: ModelTier,
  rawModels: Array<Partial<ManagedModelConfig> & { id: string }> | undefined
): ManagedModelConfig[] {
  if (!Array.isArray(rawModels)) return [];

  const deduped = new Map<string, ManagedModelConfig>();
  for (const raw of rawModels) {
    if (!raw || typeof raw.id !== 'string') continue;
    const id = raw.id.trim();
    if (!id || id.length > 160) continue;

    const tier: ModelTier =
      raw.tier === 'free' || raw.tier === 'local' || raw.tier === 'paid'
        ? raw.tier
        : tierDefault;
    const capabilities = Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((c): c is ModelCapability => VALID_CAPS.has(c as ModelCapability))
      : [];

    deduped.set(id, {
      id,
      providerId,
      displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : id,
      tier,
      capabilities: capabilities.length > 0 ? capabilities : ['triage', 'reasoning'],
      enabled: raw.enabled !== false,
      notes: typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 240) : '',
      ...(typeof raw.contextLength === 'number' && Number.isFinite(raw.contextLength) && raw.contextLength > 0
        ? { contextLength: Math.floor(raw.contextLength) }
        : {}),
    });
  }

  return Array.from(deduped.values());
}

export class ProviderManagerService {
  private readonly rootDir: string;
  private readonly registry: ProviderRegistry;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchFn: FetchLike;
  private readonly lastTestResults = new Map<string, ProviderTestResult>();

  constructor(options: ProviderManagerOptions) {
    this.rootDir = options.rootDir;
    this.registry = options.registry;
    this.env = options.env ?? process.env;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
  }

  private parseStoredConfig(): {
    doc: StoredProviderConfigDocument;
    legacyArrayFormatDetected: boolean;
  } {
    const raw = this.env.MODEL_PROVIDER_CONFIG?.trim();
    if (!raw) {
      return {
        doc: { version: 1, providers: [], models: [] },
        legacyArrayFormatDetected: false,
      };
    }

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const models = sanitizeModels('custom', 'free', parsed as Array<Partial<ManagedModelConfig> & { id: string }>);
        const grouped = new Map<string, ManagedModelConfig[]>();
        for (const item of parsed as Array<{ providerId?: unknown; id?: unknown }>) {
          if (typeof item?.providerId !== 'string' || typeof item?.id !== 'string') continue;
          const pid = item.providerId.trim();
          const cleaned = sanitizeModels(pid, 'free', [item as Partial<ManagedModelConfig> & { id: string }])[0];
          if (!pid || !cleaned) continue;
          const list = grouped.get(pid) ?? [];
          list.push(cleaned);
          grouped.set(pid, list);
        }

        const now = new Date().toISOString();
        const providers: StoredProviderEntry[] = [];
        for (const [pid, pModels] of grouped.entries()) {
          if (pid === 'openrouter') continue;
          providers.push({
            id: pid,
            name: pid,
            kind: 'custom-catalog',
            enabled: true,
            tierDefault: pModels[0]?.tier ?? 'free',
            credentialEnvKey: credentialEnvKeyForProvider(pid),
            models: pModels,
            updatedAt: now,
          });
        }

        return {
          doc: {
            version: 1,
            providers,
            models: models.filter((m) => m.providerId === 'openrouter'),
          },
          legacyArrayFormatDetected: true,
        };
      }

      if (parsed && typeof parsed === 'object') {
        const obj = parsed as { providers?: unknown; models?: unknown };
        const rawProviders = Array.isArray(obj.providers) ? obj.providers : [];
        const providers: StoredProviderEntry[] = [];

        for (const rawProv of rawProviders) {
          if (!rawProv || typeof rawProv !== 'object') continue;
          const p = rawProv as Partial<StoredProviderEntry>;
          if (typeof p.id !== 'string' || !p.id.trim()) continue;
          const id = p.id.trim();
          const kind: ProviderKind =
            p.kind === 'openrouter' ||
            p.kind === 'openai-compatible' ||
            p.kind === 'ollama-local' ||
            p.kind === 'custom-catalog'
              ? p.kind
              : 'openai-compatible';
          const tierDefault: ModelTier =
            p.tierDefault === 'free' || p.tierDefault === 'local' || p.tierDefault === 'paid'
              ? p.tierDefault
              : kind === 'ollama-local'
                ? 'local'
                : 'free';

          providers.push({
            id,
            name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id,
            kind,
            ...(typeof p.baseUrl === 'string' && p.baseUrl.trim() ? { baseUrl: p.baseUrl.trim() } : {}),
            enabled: p.enabled !== false,
            tierDefault,
            credentialEnvKey: p.credentialEnvKey || credentialEnvKeyForProvider(id),
            models: sanitizeModels(
              id,
              tierDefault,
              Array.isArray(p.models)
                ? (p.models as Array<Partial<ManagedModelConfig> & { id: string }>)
                : []
            ),
            updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
          });
        }

        const standaloneModels: ManagedModelConfig[] = [];
        if (Array.isArray(obj.models)) {
          for (const rawM of obj.models) {
            if (!rawM || typeof rawM !== 'object') continue;
            const rm = rawM as Partial<ManagedModelConfig>;
            if (typeof rm.id !== 'string' || typeof rm.providerId !== 'string') continue;
            const cleaned = sanitizeModels(rm.providerId.trim(), 'free', [
              rm as Partial<ManagedModelConfig> & { id: string },
            ])[0];
            if (cleaned) standaloneModels.push(cleaned);
          }
        }

        return {
          doc: { version: 1, providers, models: standaloneModels },
          legacyArrayFormatDetected: false,
        };
      }
    } catch {
      // Ignore malformed env JSON when reading; saving validates cleanly
    }

    return {
      doc: { version: 1, providers: [], models: [] },
      legacyArrayFormatDetected: false,
    };
  }

  public syncRegistryFromConfig(): void {
    const { doc } = this.parseStoredConfig();

    const openRouterOverride = doc.providers.find((p) => p.id === 'openrouter');
    if (openRouterOverride && openRouterOverride.enabled === false) {
      this.registry.unregisterProvider('openrouter');
    } else if (!this.registry.getProvider('openrouter')) {
      this.registry.registerProvider(
        new OpenRouterProvider({
          apiKey: this.env.OPENROUTER_API_KEY,
          fetchFn: this.fetchFn,
        })
      );
    }

    // Re-sync custom HTTP providers without disturbing OpenRouter cached models when enabled
    for (const prov of doc.providers) {
      if (prov.id === 'openrouter') continue;
      if (!prov.enabled) {
        this.registry.unregisterProvider(prov.id);
        continue;
      }
      const envKey = prov.credentialEnvKey || credentialEnvKeyForProvider(prov.id);
      const apiKey = this.env[envKey]?.trim();
      const customProvider = new CustomHttpProvider({
        id: prov.id,
        name: prov.name,
        kind: prov.kind === 'custom-catalog' || prov.kind === 'ollama-local' ? prov.kind : 'openai-compatible',
        baseUrl: prov.baseUrl,
        enabled: prov.enabled,
        tierDefault: prov.tierDefault,
        apiKey,
        models: prov.models,
        fetchFn: this.fetchFn,
      });
      this.registry.registerProvider(customProvider);
    }

    // Re-apply standalone models from MODEL_PROVIDER_CONFIG
    this.registry.loadFromEnvironment();
  }

  private buildOpenRouterSummary(override?: StoredProviderEntry): ManagedProviderSummary {
    const enabled = override ? override.enabled : true;
    const hasKey = Boolean(this.env.OPENROUTER_API_KEY?.trim());
    const lastTest = this.lastTestResults.get('openrouter');
    const registryProvider = this.registry.getProvider('openrouter');
    const regStatus = registryProvider?.getCatalogueStatus?.();
    const modelsCount = regStatus?.modelsCount ?? 0;

    let status: ProviderConnectionStatus;
    let statusDetail: string;

    if (!enabled) {
      status = 'disabled';
      statusDetail = 'OpenRouter provider is disabled by workspace configuration.';
    } else if (!hasKey) {
      status = modelsCount > 0 ? 'detected' : 'unavailable';
      statusDetail =
        modelsCount > 0
          ? `Public free catalogue detected (${modelsCount} models), but OPENROUTER_API_KEY is missing for inference.`
          : 'OPENROUTER_API_KEY is not set.';
    } else if (lastTest) {
      status = lastTest.ok ? 'connected' : lastTest.status;
      statusDetail = lastTest.message;
    } else {
      status = 'configured';
      statusDetail = `API key configured (${modelsCount} models loaded). Run Test Connection to verify live access.`;
    }

    return {
      id: 'openrouter',
      name: 'OpenRouter (Built-in Primary)',
      kind: 'openrouter',
      baseUrl: OPENROUTER_API_BASE_URL,
      enabled,
      builtIn: true,
      hasCredential: hasKey,
      credentialEnvKey: 'OPENROUTER_API_KEY',
      tierDefault: 'free',
      status,
      statusDetail,
      lastTestedAt: lastTest?.testedAt ?? null,
      lastTestOk: lastTest ? lastTest.ok : null,
      ...(lastTest ? { lastTestLatencyMs: lastTest.latencyMs } : {}),
      models: override?.models ?? [],
      updatedAt: override?.updatedAt ?? new Date(0).toISOString(),
    };
  }

  private buildCustomSummary(entry: StoredProviderEntry): ManagedProviderSummary {
    const envKey = entry.credentialEnvKey || credentialEnvKeyForProvider(entry.id);
    const hasCredential = Boolean(this.env[envKey]?.trim());
    const lastTest = this.lastTestResults.get(entry.id);

    let status: ProviderConnectionStatus;
    let statusDetail: string;

    const baseUrlCheck = entry.baseUrl ? validateProviderBaseUrl(entry.baseUrl) : null;

    if (!entry.enabled) {
      status = 'disabled';
      statusDetail = 'Provider is disabled.';
    } else if (entry.kind !== 'custom-catalog' && !entry.baseUrl) {
      status = 'invalid';
      statusDetail = 'Missing baseUrl.';
    } else if (baseUrlCheck && !baseUrlCheck.ok) {
      status = 'invalid';
      statusDetail = baseUrlCheck.error;
    } else if (entry.kind === 'openai-compatible' && baseUrlCheck && baseUrlCheck.ok && !baseUrlCheck.isLoopback && !hasCredential) {
      status = 'unavailable';
      statusDetail = `Credential ${envKey} is missing.`;
    } else if (lastTest) {
      status = lastTest.ok ? 'connected' : lastTest.status;
      statusDetail = lastTest.message;
    } else if (entry.kind === 'custom-catalog') {
      status = entry.models.some((m) => m.enabled) ? 'detected' : 'configured';
      statusDetail = `${entry.models.length} model entry(s) configured in MODEL_PROVIDER_CONFIG.`;
    } else {
      status = 'configured';
      statusDetail = `Configured (${entry.models.length} model${entry.models.length === 1 ? '' : 's'}). Run Test Connection to verify endpoint reachability.`;
    }

    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
      enabled: entry.enabled,
      builtIn: false,
      hasCredential,
      credentialEnvKey: envKey,
      tierDefault: entry.tierDefault,
      status,
      statusDetail,
      lastTestedAt: lastTest?.testedAt ?? null,
      lastTestOk: lastTest ? lastTest.ok : null,
      ...(lastTest ? { lastTestLatencyMs: lastTest.latencyMs } : {}),
      models: entry.models,
      updatedAt: entry.updatedAt,
    };
  }

  public listManagedProviders(): ModelProvidersSettingsResponse {
    const { doc, legacyArrayFormatDetected } = this.parseStoredConfig();
    const openRouterOverride = doc.providers.find((p) => p.id === 'openrouter');

    const providers: ManagedProviderSummary[] = [
      this.buildOpenRouterSummary(openRouterOverride),
      ...doc.providers
        .filter((p) => p.id !== 'openrouter')
        .map((p) => this.buildCustomSummary(p)),
    ];

    return {
      providers,
      allowPaidExecution: this.registry.isPaidExecutionAllowed(),
      routingPreserved: true,
      legacyArrayFormatDetected,
    };
  }

  private async persistConfigDoc(
    doc: StoredProviderConfigDocument,
    extraEnvEntries: Array<{ key: string; value: string }> = []
  ): Promise<void> {
    const serialized =
      doc.providers.length === 0 && doc.models.length === 0 ? '' : JSON.stringify(doc);
    this.env.MODEL_PROVIDER_CONFIG = serialized;
    for (const entry of extraEnvEntries) {
      if (entry.value === '') {
        delete this.env[entry.key];
      } else {
        this.env[entry.key] = entry.value;
      }
    }

    await persistEnvUpdates(
      this.rootDir,
      [{ key: 'MODEL_PROVIDER_CONFIG', value: serialized }, ...extraEnvEntries],
      { allowExplicitSecretOverwrite: true }
    );
  }

  public async createProvider(input: UpsertProviderInput): Promise<ManagedProviderSummary> {
    const rawId = (input.id || input.name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');

    if (!PROVIDER_ID_REGEX.test(rawId) || RESERVED_PROVIDER_IDS.has(rawId) || rawId === 'openrouter') {
      throw new ProviderManagerError(
        'Provider ID must be 2–40 lowercase alphanumeric/hyphen/underscore characters and cannot be a reserved ID ("openrouter", "auto", "gemini-api").',
        400
      );
    }

    const { doc } = this.parseStoredConfig();
    const existingIdx = doc.providers.findIndex((p) => p.id === rawId);
    if (existingIdx !== -1 && !input.confirmOverwrite) {
      throw new ProviderManagerError(
        `Provider "${rawId}" already exists. Confirm overwrite before replacing its configuration.`,
        409
      );
    }

    return this.saveValidatedProvider(rawId, input, doc, existingIdx);
  }

  public async updateProvider(
    providerId: string,
    input: UpsertProviderInput
  ): Promise<ManagedProviderSummary> {
    const id = providerId.trim();
    const { doc } = this.parseStoredConfig();
    const existingIdx = doc.providers.findIndex((p) => p.id === id);

    if (id !== 'openrouter' && existingIdx === -1) {
      throw new ProviderManagerError(`Provider "${id}" was not found.`, 404);
    }

    if (!input.confirmOverwrite) {
      throw new ProviderManagerError(
        `Confirmation is required before updating existing provider "${id}".`,
        409
      );
    }

    if (id === 'openrouter') {
      const enabled = input.enabled !== false;
      const now = new Date().toISOString();
      const extraEnv: Array<{ key: string; value: string }> = [];

      if (input.clearApiKey) {
        extraEnv.push({ key: 'OPENROUTER_API_KEY', value: '' });
      } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
        extraEnv.push({ key: 'OPENROUTER_API_KEY', value: input.apiKey.trim() });
      }

      const nextEntry: StoredProviderEntry = {
        id: 'openrouter',
        name: 'OpenRouter (Built-in Primary)',
        kind: 'openrouter',
        baseUrl: OPENROUTER_API_BASE_URL,
        enabled,
        tierDefault: 'free',
        credentialEnvKey: 'OPENROUTER_API_KEY',
        models: [],
        updatedAt: now,
      };

      if (existingIdx !== -1) {
        doc.providers[existingIdx] = nextEntry;
      } else if (!enabled) {
        doc.providers.unshift(nextEntry);
      }

      await this.persistConfigDoc(doc, extraEnv);
      this.lastTestResults.delete('openrouter');

      if (!enabled) {
        this.registry.unregisterProvider('openrouter');
      } else {
        const provider = new OpenRouterProvider({
          apiKey: this.env.OPENROUTER_API_KEY,
          fetchFn: this.fetchFn,
        });
        this.registry.registerProvider(provider);
      }

      return this.buildOpenRouterSummary(enabled ? undefined : nextEntry);
    }

    return this.saveValidatedProvider(id, input, doc, existingIdx);
  }

  private async saveValidatedProvider(
    id: string,
    input: UpsertProviderInput,
    doc: StoredProviderConfigDocument,
    existingIdx: number
  ): Promise<ManagedProviderSummary> {
    const existing = existingIdx !== -1 ? doc.providers[existingIdx] : undefined;
    const name = (input.name ?? existing?.name ?? '').trim();
    if (name.length < 2 || name.length > 80) {
      throw new ProviderManagerError('Provider display name must be between 2 and 80 characters.', 400);
    }

    const kind = input.kind ?? existing?.kind;
    if (kind !== 'openai-compatible' && kind !== 'ollama-local' && kind !== 'custom-catalog') {
      throw new ProviderManagerError(
        'Custom provider kind must be "openai-compatible", "ollama-local", or "custom-catalog".',
        400
      );
    }

    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true;
    const tierDefault: ModelTier =
      input.tierDefault === 'free' || input.tierDefault === 'local' || input.tierDefault === 'paid'
        ? input.tierDefault
        : existing?.tierDefault ?? (kind === 'ollama-local' ? 'local' : 'free');

    let normalizedBaseUrl: string | undefined;
    const rawBaseUrl = input.baseUrl !== undefined ? input.baseUrl.trim() : existing?.baseUrl;
    if (kind === 'openai-compatible' || kind === 'ollama-local') {
      if (!rawBaseUrl) {
        throw new ProviderManagerError(`Base URL is required for ${kind} providers.`, 400);
      }
      const check = validateProviderBaseUrl(rawBaseUrl);
      if (!check.ok) {
        throw new ProviderManagerError(check.error, 400);
      }
      normalizedBaseUrl = check.normalizedUrl;
    } else if (rawBaseUrl) {
      const check = validateProviderBaseUrl(rawBaseUrl);
      if (!check.ok) {
        throw new ProviderManagerError(check.error, 400);
      }
      normalizedBaseUrl = check.normalizedUrl;
    }

    const models =
      input.models !== undefined
        ? sanitizeModels(id, tierDefault, input.models)
        : existing?.models ?? [];

    if (kind === 'custom-catalog' && models.length === 0) {
      throw new ProviderManagerError(
        'Custom catalog providers require at least one configured model.',
        400
      );
    }

    const envKey = credentialEnvKeyForProvider(id);
    const extraEnv: Array<{ key: string; value: string }> = [];
    if (input.clearApiKey) {
      extraEnv.push({ key: envKey, value: '' });
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      extraEnv.push({ key: envKey, value: input.apiKey.trim() });
    }

    const nextEntry: StoredProviderEntry = {
      id,
      name,
      kind,
      ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
      enabled,
      tierDefault,
      credentialEnvKey: envKey,
      models,
      updatedAt: new Date().toISOString(),
    };

    if (existingIdx !== -1) {
      doc.providers[existingIdx] = nextEntry;
    } else {
      doc.providers.push(nextEntry);
    }

    await this.persistConfigDoc(doc, extraEnv);
    this.lastTestResults.delete(id);

    if (!enabled) {
      this.registry.unregisterProvider(id);
    } else {
      const apiKey = this.env[envKey]?.trim();
      const provider = new CustomHttpProvider({
        id,
        name,
        kind,
        baseUrl: normalizedBaseUrl,
        enabled,
        tierDefault,
        apiKey,
        models,
        fetchFn: this.fetchFn,
      });
      this.registry.registerProvider(provider);
    }

    return this.buildCustomSummary(nextEntry);
  }

  public async deleteProvider(providerId: string): Promise<void> {
    const id = providerId.trim();
    if (id === 'openrouter') {
      throw new ProviderManagerError(
        'Built-in OpenRouter provider cannot be deleted; disable it instead if desired.',
        400
      );
    }

    const { doc } = this.parseStoredConfig();
    const existingIdx = doc.providers.findIndex((p) => p.id === id);
    if (existingIdx === -1) {
      throw new ProviderManagerError(`Provider "${id}" was not found.`, 404);
    }

    const [removed] = doc.providers.splice(existingIdx, 1);
    const envKey = removed.credentialEnvKey || credentialEnvKeyForProvider(id);
    await this.persistConfigDoc(doc, [{ key: envKey, value: '' }]);
    this.lastTestResults.delete(id);
    this.registry.unregisterProvider(id);
  }

  public async testProviderConnection(providerId: string): Promise<ProviderTestResult> {
    const id = providerId.trim();
    const { doc } = this.parseStoredConfig();

    if (id === 'openrouter') {
      const override = doc.providers.find((p) => p.id === 'openrouter');
      const started = Date.now();
      const testedAt = new Date().toISOString();

      if (override && !override.enabled) {
        const result: ProviderTestResult = {
          providerId: 'openrouter',
          ok: false,
          status: 'disabled',
          message: 'OpenRouter is currently disabled.',
          latencyMs: Date.now() - started,
          testedAt,
        };
        this.lastTestResults.set('openrouter', result);
        return result;
      }

      const apiKey = this.env.OPENROUTER_API_KEY?.trim();
      if (!apiKey) {
        const result: ProviderTestResult = {
          providerId: 'openrouter',
          ok: false,
          status: 'unavailable',
          message: 'OPENROUTER_API_KEY is not configured.',
          latencyMs: Date.now() - started,
          testedAt,
        };
        this.lastTestResults.set('openrouter', result);
        return result;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6_000);
      try {
        const authRes = await this.fetchFn(`${OPENROUTER_API_BASE_URL}/auth/key`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
        });

        if (!authRes.ok) {
          const result: ProviderTestResult = {
            providerId: 'openrouter',
            ok: false,
            status: authRes.status === 401 || authRes.status === 403 ? 'invalid' : 'unavailable',
            message:
              authRes.status === 401 || authRes.status === 403
                ? `OpenRouter rejected OPENROUTER_API_KEY (HTTP ${authRes.status}).`
                : `OpenRouter connection check returned HTTP ${authRes.status}.`,
            latencyMs: Date.now() - started,
            testedAt,
          };
          this.lastTestResults.set('openrouter', result);
          return result;
        }

        const authJson = (await authRes.json().catch(() => null)) as { data?: unknown } | null;
        if (!authJson || typeof authJson !== 'object' || !authJson.data) {
          const result: ProviderTestResult = {
            providerId: 'openrouter',
            ok: false,
            status: 'invalid',
            message: 'OpenRouter key verification endpoint returned an unexpected response.',
            latencyMs: Date.now() - started,
            testedAt,
          };
          this.lastTestResults.set('openrouter', result);
          return result;
        }

        const refreshRes = await this.registry.refreshProviderModels('openrouter', true);
        const result: ProviderTestResult = {
          providerId: 'openrouter',
          ok: true,
          status: 'connected',
          message: `OpenRouter API key verified (${refreshRes?.models.length ?? 0} models synced).`,
          latencyMs: Date.now() - started,
          discoveredModelsCount: refreshRes?.models.length,
          testedAt,
        };
        this.lastTestResults.set('openrouter', result);
        return result;
      } catch (err) {
        const result: ProviderTestResult = {
          providerId: 'openrouter',
          ok: false,
          status: 'unavailable',
          message: redactProviderSecrets(
            err instanceof Error ? err.message : 'Unable to reach OpenRouter.',
            [apiKey]
          ),
          latencyMs: Date.now() - started,
          testedAt,
        };
        this.lastTestResults.set('openrouter', result);
        return result;
      } finally {
        clearTimeout(timer);
      }
    }

    const entry = doc.providers.find((p) => p.id === id);
    if (!entry) {
      throw new ProviderManagerError(`Provider "${id}" was not found.`, 404);
    }

    const envKey = entry.credentialEnvKey || credentialEnvKeyForProvider(entry.id);
    const apiKey = this.env[envKey]?.trim();
    const provider = new CustomHttpProvider({
      id: entry.id,
      name: entry.name,
      kind:
        entry.kind === 'custom-catalog' || entry.kind === 'ollama-local'
          ? entry.kind
          : 'openai-compatible',
      baseUrl: entry.baseUrl,
      enabled: entry.enabled,
      tierDefault: entry.tierDefault,
      apiKey,
      models: entry.models,
      fetchFn: this.fetchFn,
    });

    const result = await provider.testConnection();
    this.lastTestResults.set(entry.id, result);
    if (entry.enabled) {
      this.registry.registerProvider(provider);
    }
    return result;
  }
}
