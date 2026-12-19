import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ModelTier,
  PublicModelDescriptor,
  PublicModelUsageSummary,
} from '../../shared/types.js';
import type {
  ModelUsageRecord,
  ModelUsageStore,
} from '../interfaces/orchestration.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from '../storage/jsonFilePersistence.js';

const MAX_USAGE_RECORDS = 1_500;

export interface CostEstimationInput {
  model: PublicModelDescriptor;
  pricingClass: ModelTier;
  promptTokens?: number;
  completionTokens?: number;
  estimatedPromptTokens: number;
  providerReportedCostUsd?: number | null;
}

export interface CostEstimationResult {
  providerReportedCostUsd: number | null;
  estimatedCostUsd: number | null;
  pricingDocumented: boolean;
}

export function hasDocumentedZeroPricing(model: PublicModelDescriptor): boolean {
  const promptRate = model.pricing?.promptPerMillionUsd;
  const completionRate = model.pricing?.completionPerMillionUsd;
  return (
    typeof promptRate === 'number' &&
    Number.isFinite(promptRate) &&
    promptRate === 0 &&
    typeof completionRate === 'number' &&
    Number.isFinite(completionRate) &&
    completionRate === 0
  );
}

export function calculateUsageCosts(input: CostEstimationInput): CostEstimationResult {
  const providerReportedCostUsd =
    typeof input.providerReportedCostUsd === 'number' &&
    Number.isFinite(input.providerReportedCostUsd) &&
    input.providerReportedCostUsd >= 0
      ? Number(input.providerReportedCostUsd.toFixed(8))
      : null;

  if (hasDocumentedZeroPricing(input.model)) {
    return {
      providerReportedCostUsd,
      estimatedCostUsd: 0,
      pricingDocumented: true,
    };
  }

  const promptRate = input.model.pricing?.promptPerMillionUsd;
  const completionRate = input.model.pricing?.completionPerMillionUsd;

  if (
    typeof promptRate !== 'number' ||
    !Number.isFinite(promptRate) ||
    typeof completionRate !== 'number' ||
    !Number.isFinite(completionRate)
  ) {
    // Never fabricate pricing when provider metadata omits rates
    return {
      providerReportedCostUsd,
      estimatedCostUsd: null,
      pricingDocumented: false,
    };
  }

  if (input.promptTokens !== undefined || input.completionTokens !== undefined) {
    const promptUsd = ((input.promptTokens ?? 0) / 1_000_000) * promptRate;
    const completionUsd = ((input.completionTokens ?? 0) / 1_000_000) * completionRate;
    return {
      providerReportedCostUsd,
      estimatedCostUsd: Number((promptUsd + completionUsd).toFixed(8)),
      pricingDocumented: true,
    };
  }

  const fallbackUsd = (input.estimatedPromptTokens / 1_000_000) * promptRate;
  return {
    providerReportedCostUsd,
    estimatedCostUsd: Number(fallbackUsd.toFixed(8)),
    pricingDocumented: true,
  };
}

function isValidUsageRecord(value: unknown): value is ModelUsageRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const r = value as Partial<ModelUsageRecord>;
  return (
    typeof r.eventId === 'string' &&
    typeof r.runId === 'string' &&
    typeof r.taskId === 'string' &&
    typeof r.ownerId === 'string' &&
    typeof r.modelId === 'string' &&
    typeof r.recordedAt === 'string'
  );
}

/**
 * Single-process persistent ModelUsageLedger with idempotent event recording,
 * actual vs estimated token separation, and provider-reported vs estimated cost separation.
 */
export class ModelUsageLedger implements ModelUsageStore {
  private readonly usageDir: string;
  private readonly dbFilePath: string;
  private readonly maxRecords: number;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, maxRecords = MAX_USAGE_RECORDS) {
    this.usageDir = path.resolve(dataDir, 'agent-usage');
    this.dbFilePath = path.join(this.usageDir, 'usage.json');
    this.maxRecords = Math.max(50, maxRecords);
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.usageDir, { recursive: true });
    await cleanupOrphanedTempFiles(this.usageDir, 'usage.json.');
    await this.enqueueWrite(async () => {
      const { records, exists, corrupted } = await this.readAllSafe();
      if (corrupted) {
        await this.writeAll(records);
        return;
      }
      if (!exists) {
        await this.writeAll([]);
      }
    });
  }

  public async recordUsage(
    record: ModelUsageRecord
  ): Promise<{ recorded: boolean; record: ModelUsageRecord }> {
    let result: { recorded: boolean; record: ModelUsageRecord } = {
      recorded: true,
      record,
    };

    await this.enqueueWrite(async () => {
      const { records } = await this.readAllSafe();
      const existing = records.find((r) => r.eventId === record.eventId);
      if (existing) {
        result = { recorded: false, record: existing };
        return;
      }

      const next = [...records, record].slice(-this.maxRecords);
      await this.writeAll(next);
      result = { recorded: true, record };
    });

    return result;
  }

  public async listRunRecords(runId: string): Promise<ModelUsageRecord[]> {
    const { records } = await this.readAllSafe();
    return records.filter((r) => r.runId === runId);
  }

  public async getRunUsageSummary(
    runId: string,
    maxCallsBudget: number,
    usdCeiling: number | null,
    freeOnlyDefault: boolean
  ): Promise<PublicModelUsageSummary> {
    const rows = await this.listRunRecords(runId);

    let actualPromptTokens = 0;
    let actualCompletionTokens = 0;
    let actualTotalTokens = 0;
    let estimatedPromptTokensTotal = 0;
    let providerReportedCostSum = 0;
    let hasProviderReportedCost = false;
    let estimatedCostSum = 0;
    let hasEstimatedCost = false;
    let undocumentedPricingCalls = 0;
    const modelsUsedSet = new Set<string>();

    for (const row of rows) {
      modelsUsedSet.add(row.modelId);
      actualPromptTokens += row.promptTokens ?? 0;
      actualCompletionTokens += row.completionTokens ?? 0;
      actualTotalTokens +=
        row.totalTokens ??
        (row.promptTokens !== null || row.completionTokens !== null
          ? (row.promptTokens ?? 0) + (row.completionTokens ?? 0)
          : 0);
      estimatedPromptTokensTotal += row.estimatedPromptTokens;

      if (row.providerReportedCostUsd !== null) {
        hasProviderReportedCost = true;
        providerReportedCostSum += row.providerReportedCostUsd;
      }
      if (row.estimatedCostUsd !== null) {
        hasEstimatedCost = true;
        estimatedCostSum += row.estimatedCostUsd;
      }
      if (!row.pricingDocumented) {
        undocumentedPricingCalls += 1;
      }
    }

    return {
      runId,
      totalCalls: rows.length,
      maxCallsBudget,
      actualPromptTokens,
      actualCompletionTokens,
      actualTotalTokens,
      estimatedPromptTokensTotal,
      hasProviderReportedCost,
      providerReportedCostUsd: hasProviderReportedCost
        ? Number(providerReportedCostSum.toFixed(8))
        : null,
      estimatedCostUsd: hasEstimatedCost ? Number(estimatedCostSum.toFixed(8)) : null,
      undocumentedPricingCalls,
      usdCeiling,
      freeOnlyDefault,
      modelsUsed: Array.from(modelsUsedSet),
    };
  }

  public async getOwnerUsageSummary(ownerId: string): Promise<{
    totalCalls: number;
    actualTotalTokens: number;
    estimatedPromptTokensTotal: number;
    providerReportedCostUsd: number | null;
    estimatedCostUsd: number | null;
  }> {
    const { records } = await this.readAllSafe();
    const rows = records.filter((r) => r.ownerId === ownerId);

    let actualTotalTokens = 0;
    let estimatedPromptTokensTotal = 0;
    let providerSum = 0;
    let hasProvider = false;
    let estimatedSum = 0;
    let hasEstimated = false;

    for (const row of rows) {
      actualTotalTokens += row.totalTokens ?? 0;
      estimatedPromptTokensTotal += row.estimatedPromptTokens;
      if (row.providerReportedCostUsd !== null) {
        hasProvider = true;
        providerSum += row.providerReportedCostUsd;
      }
      if (row.estimatedCostUsd !== null) {
        hasEstimated = true;
        estimatedSum += row.estimatedCostUsd;
      }
    }

    return {
      totalCalls: rows.length,
      actualTotalTokens,
      estimatedPromptTokensTotal,
      providerReportedCostUsd: hasProvider ? Number(providerSum.toFixed(8)) : null,
      estimatedCostUsd: hasEstimated ? Number(estimatedSum.toFixed(8)) : null,
    };
  }

  public async checkBudgetBeforeCall(params: {
    runId: string;
    maxModelCallsPerRun: number;
    maxUsdBudgetPerRun: number | null;
    isZeroCostCall?: boolean;
    allowPaidTiers?: boolean;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const rows = await this.listRunRecords(params.runId);
    if (rows.length >= params.maxModelCallsPerRun) {
      return {
        ok: false,
        reason: `Model call budget exhausted (${rows.length}/${params.maxModelCallsPerRun} calls recorded for this run).`,
      };
    }

    if (params.maxUsdBudgetPerRun !== null) {
      const currentUsd = rows.reduce((sum, r) => {
        const val = r.providerReportedCostUsd ?? r.estimatedCostUsd ?? 0;
        return sum + val;
      }, 0);

      if (params.maxUsdBudgetPerRun === 0) {
        if (currentUsd > 0) {
          return {
            ok: false,
            reason: `Configured run spending ceiling ($0.0000 USD) exceeded (recorded $${currentUsd.toFixed(4)} USD).`,
          };
        }
        if (params.isZeroCostCall === true) {
          return { ok: true };
        }
        if (params.isZeroCostCall === false) {
          return {
            ok: false,
            reason:
              'Configured run spending ceiling ($0.0000 USD) only permits verified free models with documented $0.00 input and output pricing.',
          };
        }
        if (params.allowPaidTiers === true) {
          return {
            ok: false,
            reason:
              'Configured run spending ceiling ($0.0000 USD) blocks paid-tier model execution. Increase MAX_USD_BUDGET_PER_RUN or use Free-Only mode.',
          };
        }
        return { ok: true };
      }

      if (currentUsd >= params.maxUsdBudgetPerRun) {
        return {
          ok: false,
          reason: `Configured run spending ceiling ($${params.maxUsdBudgetPerRun.toFixed(4)} USD) reached (recorded $${currentUsd.toFixed(4)} USD).`,
        };
      }
    }

    return { ok: true };
  }

  public async deleteByRunIds(runIds: string[], ownerId?: string): Promise<number> {
    if (runIds.length === 0) {
      return 0;
    }
    const targetIds = new Set(runIds);
    let removed = 0;
    await this.enqueueWrite(async () => {
      const { records } = await this.readAllSafe();
      const kept = records.filter((r) => {
        const match = targetIds.has(r.runId) && (!ownerId || r.ownerId === ownerId);
        if (match) {
          removed += 1;
          return false;
        }
        return true;
      });
      if (removed > 0) {
        await this.writeAll(kept);
      }
    });
    return removed;
  }

  private async readAllSafe(): Promise<{
    records: ModelUsageRecord[];
    exists: boolean;
    corrupted: boolean;
  }> {
    const result = await readJsonArraySafe<ModelUsageRecord>(this.dbFilePath, isValidUsageRecord);
    return {
      records: result.items,
      exists: result.exists,
      corrupted: result.corrupted,
    };
  }

  private async writeAll(records: ModelUsageRecord[]): Promise<void> {
    await writeJsonFileSafe(this.dbFilePath, records);
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task);
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
