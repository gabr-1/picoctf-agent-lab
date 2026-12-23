import crypto from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { AgentRunLimits } from '../../../shared/types.js';
import { db, sanitizeDbError } from '../../../src/db/index.ts';
import { agentRuns } from '../../../src/db/schema.ts';
import type { AgentRun, AgentRunListOptions, AgentRunStore } from '../../interfaces/orchestration.js';
import {
  DEFAULT_MAX_ACTIVE_RUNS_PER_OWNER,
  DEFAULT_MAX_GLOBAL_ACTIVE_RUNS,
  isTerminalRunStatus,
} from '../../services/AgentRunManager.js';
import { stripPotentialSecrets } from './PostgresRepositories.ts';

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Cloud SQL PostgreSQL implementation of AgentRunStore.
 * Preserves concurrency limits, owner scoping, abort controllers, and crash recovery semantics.
 */
export class PostgresAgentRunStore implements AgentRunStore {
  private readonly maxActiveRunsPerOwner: number;
  private readonly maxGlobalActiveRuns: number;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private startupRecoveryWarnings: string[] = [];

  constructor(options?: { maxActiveRunsPerOwner?: number; maxGlobalActiveRuns?: number }) {
    this.maxActiveRunsPerOwner = Math.max(
      1,
      options?.maxActiveRunsPerOwner ?? DEFAULT_MAX_ACTIVE_RUNS_PER_OWNER
    );
    this.maxGlobalActiveRuns = Math.max(
      1,
      options?.maxGlobalActiveRuns ?? DEFAULT_MAX_GLOBAL_ACTIVE_RUNS
    );
  }

  public getDefaultRunLimits(overrides: Partial<AgentRunLimits> = {}): AgentRunLimits {
    const rawUsd = process.env.MAX_USD_BUDGET_PER_RUN?.trim();
    const parsedUsd = rawUsd && Number.isFinite(Number(rawUsd)) && Number(rawUsd) >= 0 ? Number(rawUsd) : null;
    const rawMaxCalls = process.env.MAX_MODEL_CALLS_PER_RUN?.trim();
    const parsedMaxCalls = rawMaxCalls && /^\d+$/.test(rawMaxCalls) ? Math.min(50, Math.max(1, Number(rawMaxCalls))) : 8;
    const envAllowPaid = process.env.ALLOW_PAID_MODEL_EXECUTION?.trim().toLowerCase() === 'true';

    return {
      maxActiveRunsPerOwner: overrides.maxActiveRunsPerOwner ?? this.maxActiveRunsPerOwner,
      maxGlobalActiveRuns: overrides.maxGlobalActiveRuns ?? this.maxGlobalActiveRuns,
      maxConcurrentModelCallsPerRun: overrides.maxConcurrentModelCallsPerRun ?? 2,
      maxModelCallsPerRun: overrides.maxModelCallsPerRun ?? parsedMaxCalls,
      maxSpecialistDurationMs: overrides.maxSpecialistDurationMs ?? 45_000,
      maxRunDurationMs: overrides.maxRunDurationMs ?? 180_000,
      maxUsdBudgetPerRun:
        overrides.maxUsdBudgetPerRun !== undefined ? overrides.maxUsdBudgetPerRun : parsedUsd,
      allowPaidTiers:
        overrides.allowPaidTiers !== undefined ? overrides.allowPaidTiers : envAllowPaid,
    };
  }

  public async init(): Promise<void> {
    // Lazy pool rule: do NOT probe DB on startup; interrupted runs are reconciled lazily on first reserve/list.
    this.startupRecoveryWarnings = [];
  }

  public getStartupWarnings(): string[] {
    return [...this.startupRecoveryWarnings];
  }

  public async createRun(run: AgentRun): Promise<AgentRun> {
    if (!SAFE_RUN_ID_REGEX.test(run.runId)) throw new Error('Invalid run identifier.');
    try {
      const safe = stripPotentialSecrets(run) as unknown as Record<string, unknown>;
      await db
        .insert(agentRuns)
        .values({
          id: run.runId,
          ownerId: run.ownerId,
          challengeId: run.challengeId,
          status: run.status,
          phase: run.phase,
          payload: safe,
          createdAt: new Date(run.createdAt),
          updatedAt: new Date(run.updatedAt),
        })
        .onConflictDoUpdate({
          target: agentRuns.id,
          set: {
            status: run.status,
            phase: run.phase,
            payload: safe,
            updatedAt: new Date(run.updatedAt),
          },
        });
      return run;
    } catch (error) {
      throw sanitizeDbError('agentRuns.createRun', error);
    }
  }

  public async reserveRun(params: {
    run: AgentRun;
    allowDuplicate?: boolean;
  }): Promise<{ ok: true; run: AgentRun } | { ok: false; statusCode: number; error: string }> {
    try {
      return await db.transaction(async (tx) => {
        const activeRows = await tx
          .select()
          .from(agentRuns)
          .where(inArray(agentRuns.status, ['queued', 'running']));

        if (activeRows.length >= this.maxGlobalActiveRuns) {
          return {
            ok: false as const,
            statusCode: 429,
            error: `Global active investigation limit reached (${this.maxGlobalActiveRuns}). Wait for an active run to finish or cancel one.`,
          };
        }

        const ownerActive = activeRows.filter((r) => r.ownerId === params.run.ownerId);
        if (ownerActive.length >= this.maxActiveRunsPerOwner) {
          return {
            ok: false as const,
            statusCode: 429,
            error: `Per-operator active investigation limit reached (${this.maxActiveRunsPerOwner}). Wait for an active run to complete or cancel one.`,
          };
        }

        if (!params.allowDuplicate) {
          const dup = ownerActive.find((r) => r.challengeId === params.run.challengeId);
          if (dup) {
            return {
              ok: false as const,
              statusCode: 409,
              error: `An active investigation (${dup.id}) is already running for this challenge. Cancel it or set allowDuplicate=true.`,
            };
          }
        }

        const safe = stripPotentialSecrets(params.run) as unknown as Record<string, unknown>;
        await tx.insert(agentRuns).values({
          id: params.run.runId,
          ownerId: params.run.ownerId,
          challengeId: params.run.challengeId,
          status: params.run.status,
          phase: params.run.phase,
          payload: safe,
          createdAt: new Date(params.run.createdAt),
          updatedAt: new Date(params.run.updatedAt),
        });
        return { ok: true as const, run: params.run };
      });
    } catch (error) {
      throw sanitizeDbError('agentRuns.reserveRun', error);
    }
  }

  public async getRun(runId: string): Promise<AgentRun | null> {
    if (!SAFE_RUN_ID_REGEX.test(runId)) return null;
    try {
      const rows = await db.select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
      return rows[0] ? (rows[0].payload as unknown as AgentRun) : null;
    } catch (error) {
      throw sanitizeDbError('agentRuns.getRun', error);
    }
  }

  public async listRuns(
    options: AgentRunListOptions = {}
  ): Promise<{ runs: AgentRun[]; totalCount: number; filteredCount: number }> {
    try {
      const rows = options.ownerId
        ? await db
            .select()
            .from(agentRuns)
            .where(eq(agentRuns.ownerId, options.ownerId))
            .orderBy(desc(agentRuns.createdAt))
        : await db.select().from(agentRuns).orderBy(desc(agentRuns.createdAt));

      const totalCount = rows.length;
      const filtered = rows.filter((r) => {
        if (options.challengeId && r.challengeId !== options.challengeId) return false;
        if (options.status && r.status !== options.status) return false;
        return true;
      });
      const limit = Math.max(1, Math.min(100, options.limit ?? 20));
      const offset = Math.max(0, options.offset ?? 0);
      return {
        runs: filtered.slice(offset, offset + limit).map((r) => r.payload as unknown as AgentRun),
        totalCount,
        filteredCount: filtered.length,
      };
    } catch (error) {
      throw sanitizeDbError('agentRuns.listRuns', error);
    }
  }

  public async updateRun(
    runId: string,
    updater: (current: AgentRun) => AgentRun
  ): Promise<AgentRun | null> {
    if (!SAFE_RUN_ID_REGEX.test(runId)) return null;
    try {
      return await db.transaction(async (tx) => {
        const rows = await tx.select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
        if (!rows[0]) return null;
        const current = rows[0].payload as unknown as AgentRun;
        const next: AgentRun = {
          ...updater(current),
          updatedAt: new Date().toISOString(),
        };
        const safe = stripPotentialSecrets(next) as unknown as Record<string, unknown>;
        await tx
          .update(agentRuns)
          .set({
            status: next.status,
            phase: next.phase,
            payload: safe,
            updatedAt: new Date(next.updatedAt),
          })
          .where(eq(agentRuns.id, runId));
        return next;
      });
    } catch (error) {
      throw sanitizeDbError('agentRuns.updateRun', error);
    }
  }

  public async countActiveRuns(
    ownerId?: string
  ): Promise<{ globalActive: number; ownerActive: number }> {
    try {
      const rows = await db
        .select({ ownerId: agentRuns.ownerId })
        .from(agentRuns)
        .where(inArray(agentRuns.status, ['queued', 'running']));
      return {
        globalActive: rows.length,
        ownerActive: ownerId ? rows.filter((r) => r.ownerId === ownerId).length : rows.length,
      };
    } catch (error) {
      throw sanitizeDbError('agentRuns.countActiveRuns', error);
    }
  }

  public registerAbortController(runId: string, controller: AbortController): void {
    this.activeAbortControllers.set(runId, controller);
  }

  public unregisterAbortController(runId: string): void {
    this.activeAbortControllers.delete(runId);
  }

  public isAbortRequested(runId: string): boolean {
    return this.activeAbortControllers.get(runId)?.signal.aborted === true;
  }

  public async cancelRun(
    runId: string,
    actorOwnerId: string
  ): Promise<{ ok: true; run: AgentRun } | { ok: false; statusCode: number; error: string }> {
    if (!SAFE_RUN_ID_REGEX.test(runId)) {
      return { ok: false, statusCode: 404, error: 'Agent run not found.' };
    }
    const existing = await this.getRun(runId);
    if (!existing) return { ok: false, statusCode: 404, error: 'Agent run not found.' };
    if (existing.ownerId !== actorOwnerId) {
      return { ok: false, statusCode: 403, error: 'Cross-user agent run access denied.' };
    }
    if (isTerminalRunStatus(existing.status)) {
      return {
        ok: false,
        statusCode: 409,
        error: `Agent run is already in terminal state "${existing.status}".`,
      };
    }
    const controller = this.activeAbortControllers.get(runId);
    if (controller && !controller.signal.aborted) controller.abort();

    const now = new Date().toISOString();
    const updated = await this.updateRun(runId, (current) => {
      if (isTerminalRunStatus(current.status)) return current;
      return {
        ...current,
        status: 'cancelled',
        phase: 'cancelled',
        error: 'Investigation cancelled by operator.',
        completedAt: now,
        tasks: current.tasks.map((task) =>
          task.status === 'queued' || task.status === 'pending' || task.status === 'running'
            ? { ...task, status: 'cancelled', error: 'Cancelled by operator.', completedAt: now }
            : task
        ),
        events: [
          ...current.events,
          {
            id: `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            timestamp: now,
            phase: 'cancelled',
            type: 'run_cancelled',
            message: 'Investigation run cancelled; abort signal propagated to active model requests.',
          },
        ],
      };
    });
    return updated ? { ok: true, run: updated } : { ok: false, statusCode: 404, error: 'Agent run not found.' };
  }

  public async deleteByChallenge(challengeId: string, ownerId?: string): Promise<string[]> {
    try {
      const cond = ownerId
        ? and(eq(agentRuns.challengeId, challengeId), eq(agentRuns.ownerId, ownerId))
        : eq(agentRuns.challengeId, challengeId);
      const deleted = await db
        .delete(agentRuns)
        .where(cond)
        .returning({ id: agentRuns.id });
      for (const row of deleted) {
        const controller = this.activeAbortControllers.get(row.id);
        if (controller && !controller.signal.aborted) controller.abort();
        this.activeAbortControllers.delete(row.id);
      }
      return deleted.map((r) => r.id);
    } catch (error) {
      throw sanitizeDbError('agentRuns.deleteByChallenge', error);
    }
  }
}
