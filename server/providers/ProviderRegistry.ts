import type {
  ModelCapability,
  ModelTier,
  PublicModelDescriptor,
  PublicProviderSummary,
} from '../../shared/types.js';
import type {
  ModelDescriptor,
  ModelProvider,
  ModelRoutingDecision,
  ModelRoutingRequest,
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

export class ProviderRegistry {
  private readonly providers = new Map<string, ModelProvider>();
  private readonly dynamicModels = new Map<string, ModelDescriptor>();

  public registerProvider(provider: ModelProvider): void {
    this.providers.set(provider.id, provider);
    for (const model of provider.listModels()) {
      this.dynamicModels.set(model.id, model);
    }
  }

  public registerModel(descriptor: ModelDescriptor): void {
    this.dynamicModels.set(descriptor.id, descriptor);
  }

  public loadFromEnvironment(): void {
    const rawConfig = process.env.MODEL_PROVIDER_CONFIG?.trim();
    if (!rawConfig) {
      return;
    }

    try {
      const parsed = JSON.parse(rawConfig) as unknown;
      if (!Array.isArray(parsed)) {
        return;
      }

      for (const entry of parsed) {
        const item = entry as Partial<EnvConfiguredModel>;
        if (typeof item.id !== 'string' || typeof item.providerId !== 'string') {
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

        this.registerModel({
          id: item.id.trim(),
          providerId: item.providerId.trim(),
          displayName: item.displayName?.trim() || item.id.trim(),
          tier,
          capabilities,
          enabled: item.enabled !== false,
          notes: item.notes?.trim() || 'Configured via MODEL_PROVIDER_CONFIG',
        });
      }
    } catch {
      console.warn('[ProviderRegistry] Ignoring invalid MODEL_PROVIDER_CONFIG JSON');
    }
  }

  public listProviderSummaries(): PublicProviderSummary[] {
    const summaries: PublicProviderSummary[] = [];

    for (const provider of this.providers.values()) {
      const count = Array.from(this.dynamicModels.values()).filter(
        (m) => m.providerId === provider.id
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
        (m) => m.providerId === 'gemini-api'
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

  public listPublicModels(): PublicModelDescriptor[] {
    return Array.from(this.dynamicModels.values()).map((m) => ({
      id: m.id,
      providerId: m.providerId,
      displayName: m.displayName,
      tier: m.tier,
      capabilities: m.capabilities,
      enabled: m.enabled,
      notes: m.notes,
    }));
  }

  public selectModelForTask(request: ModelRoutingRequest): ModelRoutingDecision {
    const candidates = this.listPublicModels()
      .filter((model) => model.enabled)
      .filter((model) => request.allowPaidTiers || model.tier !== 'paid')
      .filter((model) =>
        request.requiredCapabilities.every((cap) => model.capabilities.includes(cap))
      )
      .sort((a, b) => TIER_PRIORITY[a.tier] - TIER_PRIORITY[b.tier]);

    const selected = candidates[0] ?? null;
    if (!selected) {
      return {
        selectedModel: null,
        strategy: 'free_first',
        reason:
          'No verified models are currently registered in MODEL_PROVIDER_CONFIG for Stage 1. Model execution activates in Stage 3.',
      };
    }

    return {
      selectedModel: selected,
      strategy: 'free_first',
      reason: `Selected ${selected.displayName} (${selected.tier} tier) for ${request.challengeCategory}`,
    };
  }
}
