import type {
  ModelCapability,
  ModelTier,
  ModelsCatalogueResponse,
  ProviderCatalogueStatus,
  PublicModelDescriptor,
  PublicProviderSummary,
} from '../../shared/types.js';
import type {
  CatalogueQueryOptions,
  ExecutionModelResolution,
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
  ModelRoutingDecision,
  ModelRoutingRequest,
  ProviderRefreshResult,
} from '../interfaces/models.js';

interface EnvConfiguredModel {
  id: string;
  providerId: string;
  displayName?: string;
  tier?: ModelTier;
  capabilities?: ModelCapability[];
  enabled?: boolean;
  notes?: string;
}

const TIER_PRIORITY: Record<ModelTier, number> = {
  free: 0,
  local: 1,
  paid: 2,
};

function makeModelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

function toPublicModel(model: ModelDescriptor): PublicModelDescriptor {
  return {
    id: model.id,
    providerId: model.providerId,
    displayName: model.displayName,
    tier: model.tier,
    capabilities: model.capabilities,
    enabled: model.enabled,
    notes: model.notes,
    ...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
    ...(model.isFree !== undefined ? { isFree: model.isFree } : {}),
    ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
    ...(model.inputModalities !== undefined ? { inputModalities: model.inputModalities } : {}),
    ...(model.outputModalities !== undefined ? { outputModalities: model.outputModalities } : {}),
    ...(model.supportsStreaming !== undefined ? { supportsStreaming: model.supportsStreaming } : {}),
    ...(model.supportsTools !== undefined ? { supportsTools: model.supportsTools } : {}),
    ...(model.supportsReasoning !== undefined ? { supportsReasoning: model.supportsReasoning } : {}),
    ...(model.providerConfigured !== undefined
      ? { providerConfigured: model.providerConfigured }
      : {}),
    ...(model.taskSuitabilityNote !== undefined
      ? { taskSuitabilityNote: model.taskSuitabilityNote }
      : {}),
  };
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ModelProvider>();
  private readonly dynamicModels = new Map<string, ModelDescriptor>();

  public registerProvider(provider: ModelProvider): void {
    this.providers.set(provider.id, provider);
    this.replaceProviderModels(provider.id, provider.listModels());
  }

  public unregisterProvider(providerId: string): void {
    this.providers.delete(providerId);
    for (const [key, existing] of this.dynamicModels.entries()) {
      if (existing.providerId === providerId) {
        this.dynamicModels.delete(key);
      }
    }
  }

  public getProvider(providerId: string): ModelProvider | undefined {
    return this.providers.get(providerId);
  }

  public registerModel(descriptor: ModelDescriptor): void {
    this.dynamicModels.set(makeModelKey(descriptor.providerId, descriptor.id), descriptor);
  }

  public clearProviderModels(providerId: string): void {
    for (const [key, existing] of this.dynamicModels.entries()) {
      if (existing.providerId === providerId) {
        this.dynamicModels.delete(key);
      }
    }
  }

  private replaceProviderModels(providerId: string, models: ModelDescriptor[]): void {
    this.clearProviderModels(providerId);
    for (const model of models) {
      this.dynamicModels.set(makeModelKey(model.providerId, model.id), model);
    }
  }

  public loadFromEnvironment(): void {
    const rawConfig = process.env.MODEL_PROVIDER_CONFIG?.trim();
    if (!rawConfig) {
      return;
    }

    try {
      const parsed = JSON.parse(rawConfig) as unknown;
      const modelItems: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : [];

      // Also support structured providers[] containing inline models[]
      const structuredProviders =
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Array.isArray((parsed as { providers?: unknown }).providers)
          ? (parsed as { providers: Array<{ id?: unknown; enabled?: unknown; models?: unknown[] }> })
              .providers
          : [];

      const disabledProviderIds = new Set<string>();
      for (const prov of structuredProviders) {
        if (typeof prov.id === 'string' && prov.enabled === false) {
          disabledProviderIds.add(prov.id.trim());
        }
        if (typeof prov.id === 'string' && prov.enabled !== false && Array.isArray(prov.models)) {
          for (const m of prov.models) {
            if (m && typeof m === 'object' && !Array.isArray(m)) {
              modelItems.push({ ...(m as Record<string, unknown>), providerId: prov.id.trim() });
            }
          }
        }
      }

      for (const entry of modelItems) {
        const item = entry as Partial<EnvConfiguredModel>;
        if (typeof item.id !== 'string' || typeof item.providerId !== 'string') {
          continue;
        }
        const providerId = item.providerId.trim();
        const id = item.id.trim();
        if (!providerId || !id) {
          continue;
        }
        const tier: ModelTier =
          item.tier === 'free' || item.tier === 'local' || item.tier === 'paid'
            ? item.tier
            : 'free';

        const capabilities: ModelCapability[] = Array.isArray(item.capabilities)
          ? item.capabilities.filter(
              (c): c is ModelCapability =>
                c === 'triage' ||
                c === 'coding' ||
                c === 'reasoning' ||
                c === 'verification' ||
                c === 'vision'
            )
          : ['triage'];

        const providerEnabled = !disabledProviderIds.has(providerId);
        this.registerModel({
          id,
          providerId,
          displayName: item.displayName?.trim() || id,
          tier,
          capabilities,
          enabled: providerEnabled && item.enabled !== false,
          notes: item.notes?.trim() || 'Configured via MODEL_PROVIDER_CONFIG',
          isFree: tier === 'free',
          providerConfigured: true,
        });
      }
    } catch {
      console.warn('[ProviderRegistry] Ignoring invalid MODEL_PROVIDER_CONFIG JSON');
    }
  }

  public async refreshProviderModels(
    providerId: string,
    force = false
  ): Promise<ProviderRefreshResult | null> {
    const provider = this.providers.get(providerId);
    if (!provider || typeof provider.refreshModels !== 'function') {
      return null;
    }

    const result = await provider.refreshModels(force);
    if (result.ok || result.models.length > 0) {
      this.replaceProviderModels(provider.id, result.models);
    }
    return result;
  }

  public async refreshAllProviders(force = false): Promise<{
    results: ProviderRefreshResult[];
    refreshed: boolean;
    fromCache: boolean;
    warnings: string[];
  }> {
    const refreshable = Array.from(this.providers.values()).filter(
      (p) => typeof p.refreshModels === 'function'
    );

    const results = await Promise.all(
      refreshable.map(async (provider) => {
        const result = await provider.refreshModels!(force);
        if (result.ok || result.models.length > 0) {
          this.replaceProviderModels(provider.id, result.models);
        }
        return result;
      })
    );

    const warnings = results
      .map((r) => r.error)
      .filter((err): err is string => typeof err === 'string' && err.length > 0);
    const refreshed = results.some((r) => r.ok && !r.fromCache);
    const fromCache = results.length > 0 && results.every((r) => r.fromCache);

    return { results, refreshed, fromCache, warnings };
  }

  public async ensureCataloguePopulated(): Promise<void> {
    const refreshable = Array.from(this.providers.values()).filter(
      (p) => typeof p.refreshModels === 'function'
    );
    await Promise.all(
      refreshable.map(async (provider) => {
        const status = provider.getCatalogueStatus?.();
        const needsLoad = !status || status.lastUpdatedAt === null || status.stale;
        if (needsLoad) {
          const result = await provider.refreshModels!(false);
          if (result.ok || result.models.length > 0) {
            this.replaceProviderModels(provider.id, result.models);
          }
        }
      })
    );
  }

  public listProviderSummaries(): PublicProviderSummary[] {
    const summaries: PublicProviderSummary[] = [];

    for (const provider of this.providers.values()) {
      const count = Array.from(this.dynamicModels.values()).filter(
        (m) => m.providerId === provider.id && m.enabled
      ).length;
      summaries.push({
        id: provider.id,
        name: provider.name,
        configured: provider.isConfigured(),
        tierDefault: provider.tierDefault,
        modelsCount: count,
      });
    }

    const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
    if (!this.providers.has('gemini-api')) {
      const count = Array.from(this.dynamicModels.values()).filter(
        (m) => m.providerId === 'gemini-api' && m.enabled
      ).length;
      summaries.push({
        id: 'gemini-api',
        name: 'Google Gemini API Adapter (Stage 3)',
        configured: geminiConfigured,
        tierDefault: 'free',
        modelsCount: count,
      });
    }

    return summaries;
  }

  public listProviderCatalogueStatuses(): ProviderCatalogueStatus[] {
    const statuses: ProviderCatalogueStatus[] = [];

    for (const provider of this.providers.values()) {
      if (typeof provider.getCatalogueStatus === 'function') {
        const status = provider.getCatalogueStatus();
        const enabledCount = Array.from(this.dynamicModels.values()).filter(
          (m) => m.providerId === provider.id && m.enabled
        ).length;
        statuses.push({
          ...status,
          modelsCount: enabledCount,
        });
      } else {
        const enabledCount = Array.from(this.dynamicModels.values()).filter(
          (m) => m.providerId === provider.id && m.enabled
        ).length;
        statuses.push({
          id: provider.id,
          name: provider.name,
          configured: provider.isConfigured(),
          tierDefault: provider.tierDefault,
          modelsCount: enabledCount,
          lastUpdatedAt: null,
          stale: false,
          cacheTtlMs: 0,
          lastError: null,
        });
      }
    }

    return statuses;
  }

  public listPublicModels(options: { includeDisabled?: boolean } = {}): PublicModelDescriptor[] {
    const results: PublicModelDescriptor[] = [];
    for (const model of this.dynamicModels.values()) {
      if (!options.includeDisabled && !model.enabled) {
        continue;
      }
      const provider = this.providers.get(model.providerId);
      const effectiveConfigured = provider
        ? provider.isConfigured()
        : model.providerConfigured;
      results.push(
        toPublicModel({
          ...model,
          ...(effectiveConfigured !== undefined
            ? { providerConfigured: effectiveConfigured }
            : {}),
        })
      );
    }
    return results;
  }

  public queryModels(options: CatalogueQueryOptions = {}): ModelsCatalogueResponse {
    const freeOnly = options.freeOnly !== false;
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const search = options.search?.trim().toLowerCase() ?? '';

    const allEnabled = this.listPublicModels({
      includeDisabled: options.includeDisabled,
    });

    const filtered = allEnabled
      .filter((model) => {
        if (options.providerId && model.providerId !== options.providerId) {
          return false;
        }
        if (freeOnly && model.tier !== 'free' && model.isFree !== true) {
          return false;
        }
        if (options.capability && !model.capabilities.includes(options.capability)) {
          return false;
        }
        if (search) {
          const hay = `${model.id} ${model.displayName} ${model.providerId}`.toLowerCase();
          if (!hay.includes(search)) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => {
        const tierDiff = TIER_PRIORITY[a.tier] - TIER_PRIORITY[b.tier];
        if (tierDiff !== 0) return tierDiff;
        const aConfigured = a.providerConfigured === false ? 1 : 0;
        const bConfigured = b.providerConfigured === false ? 1 : 0;
        if (aConfigured !== bConfigured) return aConfigured - bConfigured;
        return a.displayName.localeCompare(b.displayName);
      });

    const paged = filtered.slice(offset, offset + limit);
    const providerStatuses = this.listProviderCatalogueStatuses();
    const updatedTimestamps = providerStatuses
      .map((s) => s.lastUpdatedAt)
      .filter((ts): ts is string => typeof ts === 'string')
      .sort();
    const lastUpdatedAt =
      updatedTimestamps.length > 0 ? updatedTimestamps[updatedTimestamps.length - 1] : null;
    const stale = providerStatuses.some((s) => s.stale);

    return {
      models: paged,
      totalCount: allEnabled.length,
      filteredCount: filtered.length,
      limit,
      offset,
      freeOnlyDefault: true,
      lastUpdatedAt,
      stale,
      providers: providerStatuses,
    };
  }

  public isPaidExecutionAllowed(override?: boolean): boolean {
    if (override !== undefined) {
      return override;
    }
    return process.env.ALLOW_PAID_MODEL_EXECUTION?.trim() === 'true';
  }

  public resolveModelForExecution(options: {
    modelChoice?: string;
    requiredCapabilities?: ModelCapability[];
    minContextTokens?: number;
    allowPaidTiers?: boolean;
  }): ExecutionModelResolution {
    const choice = options.modelChoice?.trim() || 'auto';
    const allowPaid = this.isPaidExecutionAllowed(options.allowPaidTiers);
    const requiredCapabilities = options.requiredCapabilities ?? [];
    const allModels = this.listPublicModels({ includeDisabled: true });

    if (choice === 'auto') {
      const eligible = allModels
        .filter((model) => model.enabled)
        .filter((model) => {
          const provider = this.providers.get(model.providerId);
          return Boolean(provider && provider.isConfigured());
        })
        .filter((model) => allowPaid || (model.tier !== 'paid' && model.isFree !== false))
        .filter((model) =>
          requiredCapabilities.every((cap) => model.capabilities.includes(cap))
        )
        .filter((model) => {
          if (
            options.minContextTokens !== undefined &&
            model.contextLength !== undefined &&
            model.contextLength < options.minContextTokens
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const tierDiff = TIER_PRIORITY[a.tier] - TIER_PRIORITY[b.tier];
          if (tierDiff !== 0) return tierDiff;
          const ctxDiff = (b.contextLength ?? 0) - (a.contextLength ?? 0);
          if (ctxDiff !== 0) return ctxDiff;
          return a.displayName.localeCompare(b.displayName);
        });

      const selected = eligible[0];
      if (!selected) {
        return {
          ok: false,
          statusCode: 503,
          error:
            'No configured free model is currently available for execution. Configure OPENROUTER_API_KEY on the backend or check model context/capability limits.',
        };
      }

      const provider = this.providers.get(selected.providerId);
      if (!provider) {
        return {
          ok: false,
          statusCode: 503,
          error: `Provider "${selected.providerId}" is not registered for execution.`,
        };
      }

      return {
        ok: true,
        provider,
        model: selected,
        selectionMode: 'auto',
        selectionReason: `Auto-selected ${selected.displayName} (${selected.tier} tier) via ${provider.id}.`,
      };
    }

    const matching = allModels.filter((model) => model.id === choice);
    if (matching.length === 0) {
      return {
        ok: false,
        statusCode: 404,
        error: `Requested model "${choice}" was not found in the registered catalogue.`,
      };
    }

    const selected =
      matching.find((m) => {
        const prov = this.providers.get(m.providerId);
        return m.enabled && Boolean(prov && prov.isConfigured());
      }) ?? matching[0];

    if (!selected.enabled) {
      return {
        ok: false,
        statusCode: 400,
        error: `Requested model "${selected.id}" is disabled.`,
      };
    }

    const provider = this.providers.get(selected.providerId);
    if (!provider || !provider.isConfigured()) {
      return {
        ok: false,
        statusCode: 503,
        error: `Provider "${selected.providerId}" is not configured for model "${selected.id}" (API key missing).`,
      };
    }

    if (selected.tier === 'paid' && !allowPaid) {
      return {
        ok: false,
        statusCode: 403,
        error: `Paid model "${selected.id}" cannot be executed under the server free-first policy. Choose a free model or use auto selection.`,
      };
    }

    if (
      options.minContextTokens !== undefined &&
      selected.contextLength !== undefined &&
      selected.contextLength < options.minContextTokens
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: `Challenge payload exceeds the ${selected.contextLength}-token context limit of "${selected.id}".`,
      };
    }

    if (
      requiredCapabilities.length > 0 &&
      selected.capabilities.length > 0 &&
      !requiredCapabilities.every((cap) => selected.capabilities.includes(cap))
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: `Model "${selected.id}" lacks required documented capabilities (${requiredCapabilities.join(', ')}).`,
      };
    }

    return {
      ok: true,
      provider,
      model: selected,
      selectionMode: 'explicit',
      selectionReason: `Explicitly selected ${selected.displayName} (${selected.tier} tier) via ${provider.id}.`,
    };
  }

  public async executeCompletion(
    providerId: string,
    request: ModelCompletionRequest
  ): Promise<ModelCompletionResponse> {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Provider "${providerId}" is not registered.`);
    }
    return provider.generateCompletion(request);
  }

  public selectModelForTask(request: ModelRoutingRequest): ModelRoutingDecision {
    const candidates = this.listPublicModels()
      .filter((model) => model.enabled)
      .filter((model) => {
        const provider = this.providers.get(model.providerId);
        return provider ? provider.isConfigured() : model.providerConfigured !== false;
      })
      .filter((model) => request.allowPaidTiers || model.tier !== 'paid')
      .filter((model) =>
        request.requiredCapabilities.every((cap) => model.capabilities.includes(cap))
      )
      .filter((model) => {
        if (
          request.minContextTokens !== undefined &&
          model.contextLength !== undefined &&
          model.contextLength < request.minContextTokens
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => TIER_PRIORITY[a.tier] - TIER_PRIORITY[b.tier]);

    if (request.preferredModelId && request.preferredModelId !== 'auto') {
      const explicit = candidates.find((m) => m.id === request.preferredModelId) ?? null;
      if (explicit) {
        return {
          selectedModel: explicit,
          strategy: 'free_first',
          reason: `Selected ${explicit.displayName} (${explicit.tier} tier) per explicit workspace selection.`,
        };
      }
    }

    const selected = candidates[0] ?? null;
    if (!selected) {
      return {
        selectedModel: null,
        strategy: 'free_first',
        reason:
          'No configured, eligible models are currently available for execution. Configure OPENROUTER_API_KEY or MODEL_PROVIDER_CONFIG to enable Stage 3B inference.',
      };
    }

    return {
      selectedModel: selected,
      strategy: 'free_first',
      reason: `Selected ${selected.displayName} (${selected.tier} tier) for ${request.challengeCategory}`,
    };
  }
}
