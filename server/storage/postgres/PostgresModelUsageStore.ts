import { and, eq, inArray } from 'drizzle-orm';
import type { PublicModelUsageSummary } from '../../../shared/types.js';
import { db, sanitizeDbError } from '../../../src/db/index.ts';
import { modelUsageEvents } from '../../../src/db/schema.ts';
import type { ModelUsageRecord, ModelUsageStore } from '../../interfaces/orchestration.js';
import { stripPotentialSecrets } from './PostgresRepositories.ts';

/**
 * Cloud SQL PostgreSQL implementation of ModelUsageStore with idempotent event recording.
 */
export class PostgresModelUsageStore implements ModelUsageStore {
  public async init(): Promise<void> {
    // Lazy pool rule: no eager DB probe on startup.
  }

  public async recordUsage(
    record: ModelUsageRecord
  ): Promise<{ recorded: boolean; record: ModelUsageRecord }> {
    try {
      const inserted = await db
        .insert(modelUsageEvents)
        .values({
          eventId: record.eventId,
          runId: record.runId,
          taskId: record.taskId,
          ownerId: record.ownerId,
          modelId: record.modelId,
          providerId: record.providerId ?? null,
          promptTokens: record.promptTokens ?? null,
          completionTokens: record.completionTokens ?? null,
          totalTokens: record.totalTokens ?? null,
          estimatedPromptTokens: record.estimatedPromptTokens ?? 0,
          providerReportedCostUsd: record.providerReportedCostUsd ?? null,
          estimatedCostUsd: record.estimatedCostUsd ?? null,
          pricingDocumented: Boolean(record.pricingDocumented),
          recordedAt: new Date(record.recordedAt),
          payload: stripPotentialSecrets(record) as unknown as Record<string, unknown>,
        })
        .onConflictDoNothing({ target: modelUsageEvents.eventId })
        .returning({ eventId: modelUsageEvents.eventId });

      if (inserted.length > 0) {
        return { recorded: true, record };
      }
      const existing = await db
        .select()
        .from(modelUsageEvents)
        .where(eq(modelUsageEvents.eventId, record.eventId))
        .limit(1);
      return {
        recorded: false,
        record: existing[0] ? (existing[0].payload as unknown as ModelUsageRecord) : record,
      };
    } catch (error) {
      throw sanitizeDbError('modelUsage.recordUsage', error);
    }
  }

  public async listRunRecords(runId: string): Promise<ModelUsageRecord[]> {
    try {
      const rows = await db
        .select()
        .from(modelUsageEvents)
        .where(eq(modelUsageEvents.runId, runId));
      return rows.map((r) => r.payload as unknown as ModelUsageRecord);
    } catch (error) {
      throw sanitizeDbError('modelUsage.listRunRecords', error);
    }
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
      if (!row.pricingDocumented) undocumentedPricingCalls += 1;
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
    try {
      const dbRows = await db
        .select()
        .from(modelUsageEvents)
        .where(eq(modelUsageEvents.ownerId, ownerId));
      const rows = dbRows.map((r) => r.payload as unknown as ModelUsageRecord);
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
    } catch (error) {
      throw sanitizeDbError('modelUsage.getOwnerUsageSummary', error);
    }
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
      const currentUsd = rows.reduce(
        (sum, r) => sum + (r.providerReportedCostUsd ?? r.estimatedCostUsd ?? 0),
        0
      );
      if (params.maxUsdBudgetPerRun === 0) {
        if (currentUsd > 0) {
          return {
            ok: false,
            reason: `Configured run spending ceiling ($0.0000 USD) exceeded (recorded $${currentUsd.toFixed(4)} USD).`,
          };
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
      } else if (currentUsd >= params.maxUsdBudgetPerRun) {
        return {
          ok: false,
          reason: `Configured run spending ceiling ($${params.maxUsdBudgetPerRun.toFixed(4)} USD) reached (recorded $${currentUsd.toFixed(4)} USD).`,
        };
      }
    }
    return { ok: true };
  }

  public async deleteByRunIds(runIds: string[], ownerId?: string): Promise<number> {
    if (runIds.length === 0) return 0;
    try {
      const cond = ownerId
        ? and(inArray(modelUsageEvents.runId, runIds), eq(modelUsageEvents.ownerId, ownerId))
        : inArray(modelUsageEvents.runId, runIds);
      const deleted = await db
        .delete(modelUsageEvents)
        .where(cond)
        .returning({ eventId: modelUsageEvents.eventId });
      return deleted.length;
    } catch (error) {
      throw sanitizeDbError('modelUsage.deleteByRunIds', error);
    }
  }
}
