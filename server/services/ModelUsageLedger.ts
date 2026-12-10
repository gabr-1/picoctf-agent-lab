import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ModelUsageEvent } from '../interfaces/orchestration.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';

const LEDGER_SCHEMA_VERSION = 1;
interface LedgerFile { schemaVersion: number; events: ModelUsageEvent[] }

export class ModelUsageLedger {
  private readonly filePath: string;
  private readonly registry: ProviderRegistry;
  private readonly budgetUsd?: number;
  private events = new Map<string, ModelUsageEvent>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, registry: ProviderRegistry, budgetUsd?: number) {
    this.filePath = path.join(path.resolve(dataDir), 'model-usage.json');
    this.registry = registry;
    this.budgetUsd = budgetUsd;
  }

  public async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as LedgerFile;
      if (parsed.schemaVersion !== LEDGER_SCHEMA_VERSION || !Array.isArray(parsed.events)) throw new Error('Usage ledger has unsupported or malformed schema; refusing to overwrite it.');
      for (const event of parsed.events) if (event && typeof event.id === 'string') this.events.set(event.id, event);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      await this.persist();
    }
  }

  private async persist(): Promise<void> {
    const next = this.writeQueue.then(async () => {
      const tmp = `${this.filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ schemaVersion: LEDGER_SCHEMA_VERSION, events: [...this.events.values()] }, null, 2), { flag: 'wx', mode: 0o600 });
      await fs.rename(tmp, this.filePath);
    });
    this.writeQueue = next.catch(() => {});
    await next;
  }

  public async recordAttempt(input: { runId: string; attemptNumber: number; providerId: string; modelId: string; inputTokens?: number; outputTokens?: number; providerReportedCostUsd?: number }): Promise<ModelUsageEvent> {
    const id = `${input.runId}:attempt:${input.attemptNumber}`;
    const existing = this.events.get(id);
    if (existing) return structuredClone(existing);
    const model = this.registry.listPublicModels({ includeDisabled: true }).find((item) => item.id === input.modelId && item.providerId === input.providerId);
    const inputTokens = Math.max(0, Math.floor(input.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens ?? 0));
    const promptPrice = model?.pricing?.promptPerMillionUsd;
    const completionPrice = model?.pricing?.completionPerMillionUsd;
    const estimatedCostUsd = promptPrice !== undefined && completionPrice !== undefined
      ? Number(((inputTokens * promptPrice + outputTokens * completionPrice) / 1_000_000).toFixed(8))
      : undefined;
    const event: ModelUsageEvent = {
      id,
      runId: input.runId,
      providerId: input.providerId,
      modelId: input.modelId,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      ...(typeof input.providerReportedCostUsd === 'number' ? { providerReportedCostUsd: input.providerReportedCostUsd } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      ...(promptPrice !== undefined || completionPrice !== undefined ? { pricingMetadata: { promptPerMillionUsd: promptPrice, completionPerMillionUsd: completionPrice } } : {}),
      timestamp: new Date().toISOString(),
    };
    this.events.set(id, event);
    await this.persist();
    return structuredClone(event);
  }

  public listForRun(runId: string): ModelUsageEvent[] {
    return [...this.events.values()].filter((e) => e.runId === runId).map((e) => structuredClone(e));
  }

  public getEstimatedTotalUsd(runId: string): number {
    return this.listForRun(runId).reduce((sum, event) => sum + (event.estimatedCostUsd ?? 0), 0);
  }

  public isOverBudget(runId: string): boolean {
    return this.budgetUsd !== undefined && this.getEstimatedTotalUsd(runId) > this.budgetUsd;
  }

  public assertCallWithinBudget(runId: string, providerId: string, modelId: string, maxInputTokens = 16_000, maxOutputTokens = 2_048): void {
    if (this.budgetUsd === undefined) return;
    const model = this.registry.listPublicModels({ includeDisabled: true }).find((item) => item.id === modelId && item.providerId === providerId);
    const prompt = model?.pricing?.promptPerMillionUsd;
    const completion = model?.pricing?.completionPerMillionUsd;
    if (prompt === undefined || completion === undefined) throw new Error('Run budget is enabled but pricing metadata is unavailable for the selected model.');
    const worstCase = (maxInputTokens * prompt + maxOutputTokens * completion) / 1_000_000;
    if (this.getEstimatedTotalUsd(runId) + worstCase > this.budgetUsd) throw new Error('Run stopped before model call because its estimated maximum cost would exceed the configured budget.');
  }

  public getBudgetUsd(): number | undefined { return this.budgetUsd; }
}
