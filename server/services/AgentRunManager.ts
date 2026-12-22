import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AgentRunLimits,
  PublicAgentRun,
} from '../../shared/types.js';
import type {
  AgentRun,
  AgentRunListOptions,
  AgentRunStore,
} from '../interfaces/orchestration.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from '../storage/jsonFilePersistence.js';

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_MAX_STORED_RUNS = 100;
export const DEFAULT_MAX_ACTIVE_RUNS_PER_OWNER = 2;
export const DEFAULT_MAX_GLOBAL_ACTIVE_RUNS = 5;

export interface AgentRunManagerOptions {
  maxStoredRuns?: number;
  maxActiveRunsPerOwner?: number;
  maxGlobalActiveRuns?: number;
}

export function isTerminalRunStatus(status: AgentRun['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function toPublicAgentRun(run: AgentRun): PublicAgentRun {
  return {
    runId: run.runId,
    challengeId: run.challengeId,
    challengeTitle: run.challengeTitle,
    taskCategory: run.taskCategory,
    status: run.status,
    phase: run.phase,
    requestedModel: run.requestedModel,
    ...(run.userPrompt !== undefined ? { userPrompt: run.userPrompt } : {}),
    includeFiles: run.includeFiles,
    selectedSpecialists: run.selectedSpecialists,
    skippedSpecialists: run.skippedSpecialists,
    tasks: run.tasks.map((task) => ({
      taskId: task.taskId,
      role: task.role,
      displayName: task.displayName,
      status: task.status,
      selectionReason: task.selectionReason,
      requestedModel: task.requestedModel,
      ...(task.selectedModel ? { selectedModel: task.selectedModel } : {}),
      ...(task.providerId ? { providerId: task.providerId } : {}),
      ...(task.modelPricingClass ? { modelPricingClass: task.modelPricingClass } : {}),
      ...(task.routingReason ? { routingReason: task.routingReason } : {}),
      fallbackUsed: task.fallbackUsed,
      attempts: task.attempts,
      ...(task.promptTokens !== undefined ? { promptTokens: task.promptTokens } : {}),
      ...(task.completionTokens !== undefined ? { completionTokens: task.completionTokens } : {}),
      ...(task.totalTokens !== undefined ? { totalTokens: task.totalTokens } : {}),
      ...(task.estimatedPromptTokens !== undefined
        ? { estimatedPromptTokens: task.estimatedPromptTokens }
        : {}),
      ...(task.providerReportedCostUsd !== undefined
        ? { providerReportedCostUsd: task.providerReportedCostUsd }
        : {}),
      ...(task.estimatedCostUsd !== undefined ? { estimatedCostUsd: task.estimatedCostUsd } : {}),
      ...(task.durationMs !== undefined ? { durationMs: task.durationMs } : {}),
      ...(task.summary ? { summary: task.summary } : {}),
      findingsCount: task.findingsCount,
      ...(task.error ? { error: task.error } : {}),
      ...(task.startedAt ? { startedAt: task.startedAt } : {}),
      ...(task.completedAt ? { completedAt: task.completedAt } : {}),
    })),
    evidence: run.evidence,
    contradictions: run.contradictions,
    events: run.events,
    limits: run.limits,
    usageSummary: run.usageSummary,
    sandboxInventory: run.sandboxInventory,
    report: run.report,
    warnings: run.warnings,
    ...(run.error ? { error: run.error } : {}),
    createdAt: run.createdAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    updatedAt: run.updatedAt,
  };
}

function isValidStoredRun(value: unknown): value is AgentRun {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AgentRun>;
  return (
    typeof candidate.runId === 'string' &&
    SAFE_RUN_ID_REGEX.test(candidate.runId) &&
    typeof candidate.ownerId === 'string' &&
    typeof candidate.challengeId === 'string' &&
    typeof candidate.status === 'string' &&
    Array.isArray(candidate.tasks) &&
    Array.isArray(candidate.events)
  );
}

/**
 * Single-process persistent AgentRunStore backed by atomic JSON writes.
 *
 * Architectural boundary: Designed explicitly for local single-process installation.
 * Concurrency caps, serialized write queues, and AbortController tracking operate
 * within this single Node.js process; cross-process or multi-instance locking is
 * intentionally out of scope.
 */
export class AgentRunManager implements AgentRunStore {
  private readonly runsDir: string;
  private readonly dbFilePath: string;
  private readonly maxStoredRuns: number;
  private readonly maxActiveRunsPerOwner: number;
  private readonly maxGlobalActiveRuns: number;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private writeQueue: Promise<void> = Promise.resolve();
  private startupRecoveryWarnings: string[] = [];

  constructor(dataDir: string, options: AgentRunManagerOptions = {}) {
    this.runsDir = path.resolve(dataDir, 'agent-runs');
    this.dbFilePath = path.join(this.runsDir, 'runs.json');
    this.maxStoredRuns = Math.max(10, options.maxStoredRuns ?? DEFAULT_MAX_STORED_RUNS);
    this.maxActiveRunsPerOwner = Math.max(
      1,
      options.maxActiveRunsPerOwner ?? DEFAULT_MAX_ACTIVE_RUNS_PER_OWNER
    );
    this.maxGlobalActiveRuns = Math.max(
      1,
      options.maxGlobalActiveRuns ?? DEFAULT_MAX_GLOBAL_ACTIVE_RUNS
    );
  }

  public getDefaultRunLimits(overrides: Partial<AgentRunLimits> = {}): AgentRunLimits {
    const rawUsd = process.env.MAX_USD_BUDGET_PER_RUN?.trim();
    let parsedUsd: number | null = null;
    if (rawUsd) {
      const n = Number(rawUsd);
      if (Number.isFinite(n) && n >= 0) {
        parsedUsd = n;
      }
    }

    const rawMaxCalls = process.env.MAX_MODEL_CALLS_PER_RUN?.trim();
    let parsedMaxCalls = 8;
    if (rawMaxCalls && /^\d+$/.test(rawMaxCalls)) {
      const n = Number.parseInt(rawMaxCalls, 10);
      if (Number.isSafeInteger(n) && n >= 1 && n <= 50) {
        parsedMaxCalls = n;
      }
    }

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
    await fs.mkdir(this.runsDir, { recursive: true });
    await cleanupOrphanedTempFiles(this.runsDir, 'runs.json.');
    this.startupRecoveryWarnings = [];

    await this.enqueueWrite(async () => {
      const { runs, exists, corrupted, backupPath } = await this.readAllSafe();
      if (corrupted) {
        this.startupRecoveryWarnings.push(
          `Recovered agent run store from corrupted JSON file${backupPath ? ` (backup: ${path.basename(backupPath)})` : ''}; previous unreadable entries could not be parsed.`
        );
        await this.writeAll(runs);
        return;
      }
      if (!exists) {
        await this.writeAll([]);
        return;
      }

      const now = new Date().toISOString();
      let modified = false;

      const recovered = runs.map((run) => {
        if (run.status !== 'queued' && run.status !== 'running') {
          return run;
        }
        modified = true;
        return {
          ...run,
          status: 'failed' as const,
          phase: 'interrupted',
          error: 'Run interrupted by server restart before completion.',
          completedAt: now,
          updatedAt: now,
          tasks: run.tasks.map((task) =>
            task.status === 'queued' || task.status === 'pending' || task.status === 'running'
              ? {
                  ...task,
                  status: 'failed' as const,
                  error: 'Task interrupted by server restart before completion.',
                  completedAt: now,
                }
              : task
          ),
          events: [
            ...run.events,
            {
              id: `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              timestamp: now,
              phase: 'recovery',
              type: 'run_failed' as const,
              message: 'Run interrupted by server restart before completion and marked failed.',
            },
          ],
        };
      });

      if (modified) {
        await this.writeAll(this.enforceRetention(recovered));
      } else {
        try {
          await fs.access(this.dbFilePath);
        } catch {
          await this.writeAll([]);
        }
      }
    });
  }

  public getStartupWarnings(): string[] {
    return [...this.startupRecoveryWarnings];
  }

  public async createRun(run: AgentRun): Promise<AgentRun> {
    if (!SAFE_RUN_ID_REGEX.test(run.runId)) {
      throw new Error('Invalid run identifier.');
    }

    await this.enqueueWrite(async () => {
      const { runs } = await this.readAllSafe();
      const next = this.enforceRetention([run, ...runs.filter((r) => r.runId !== run.runId)]);
      await this.writeAll(next);
    });

    return run;
  }

  public async reserveRun(params: {
    run: AgentRun;
    allowDuplicate?: boolean;
  }): Promise<{ ok: true; run: AgentRun } | { ok: false; statusCode: number; error: string }> {
    let outcome:
      | { ok: true; run: AgentRun }
      | { ok: false; statusCode: number; error: string } = {
      ok: true,
      run: params.run,
    };

    await this.enqueueWrite(async () => {
      const { runs } = await this.readAllSafe();
      const activeRuns = runs.filter(
        (r) => r.status === 'queued' || r.status === 'running'
      );

      if (activeRuns.length >= this.maxGlobalActiveRuns) {
        outcome = {
          ok: false,
          statusCode: 429,
          error: `Global active investigation limit reached (${this.maxGlobalActiveRuns}). Wait for an active run to finish or cancel one.`,
        };
        return;
      }

      const ownerActiveRuns = activeRuns.filter((r) => r.ownerId === params.run.ownerId);
      if (ownerActiveRuns.length >= this.maxActiveRunsPerOwner) {
        outcome = {
          ok: false,
          statusCode: 429,
          error: `Per-operator active investigation limit reached (${this.maxActiveRunsPerOwner}). Wait for an active run to complete or cancel one.`,
        };
        return;
      }

      if (!params.allowDuplicate) {
        const duplicate = ownerActiveRuns.find((r) => r.challengeId === params.run.challengeId);
        if (duplicate) {
          outcome = {
            ok: false,
            statusCode: 409,
            error: `An active investigation (${duplicate.runId}) is already running for this challenge. Cancel it or set allowDuplicate=true.`,
          };
          return;
        }
      }

      const next = this.enforceRetention([params.run, ...runs]);
      await this.writeAll(next);
      outcome = { ok: true, run: params.run };
    });

    return outcome;
  }

  public async getRun(runId: string): Promise<AgentRun | null> {
    if (!SAFE_RUN_ID_REGEX.test(runId)) {
      return null;
    }
    const { runs } = await this.readAllSafe();
    return runs.find((r) => r.runId === runId) ?? null;
  }

  public async listRuns(
    options: AgentRunListOptions = {}
  ): Promise<{ runs: AgentRun[]; totalCount: number; filteredCount: number }> {
    const { runs } = await this.readAllSafe();
    const ownerScoped = options.ownerId
      ? runs.filter((r) => r.ownerId === options.ownerId)
      : runs;
    const totalCount = ownerScoped.length;

    const filtered = ownerScoped.filter((r) => {
      if (options.challengeId && r.challengeId !== options.challengeId) return false;
      if (options.status && r.status !== options.status) return false;
      return true;
    });

    filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const limit = Math.max(1, Math.min(100, options.limit ?? 20));
    const offset = Math.max(0, options.offset ?? 0);
    const paged = filtered.slice(offset, offset + limit);

    return {
      runs: paged,
      totalCount,
      filteredCount: filtered.length,
    };
  }

  public async updateRun(
    runId: string,
    updater: (current: AgentRun) => AgentRun
  ): Promise<AgentRun | null> {
    if (!SAFE_RUN_ID_REGEX.test(runId)) {
      return null;
    }

    let updated: AgentRun | null = null;
    await this.enqueueWrite(async () => {
      const { runs } = await this.readAllSafe();
      const index = runs.findIndex((r) => r.runId === runId);
      if (index === -1) {
        return;
      }
      const nextRun = updater(runs[index]);
      runs[index] = {
        ...nextRun,
        updatedAt: new Date().toISOString(),
      };
      updated = runs[index];
      await this.writeAll(runs);
    });

    return updated;
  }

  public async countActiveRuns(
    ownerId?: string
  ): Promise<{ globalActive: number; ownerActive: number }> {
    const { runs } = await this.readAllSafe();
    const active = runs.filter((r) => r.status === 'queued' || r.status === 'running');
    return {
      globalActive: active.length,
      ownerActive: ownerId ? active.filter((r) => r.ownerId === ownerId).length : active.length,
    };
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
    if (!existing) {
      return { ok: false, statusCode: 404, error: 'Agent run not found.' };
    }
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
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }

    const now = new Date().toISOString();
    const updated = await this.updateRun(runId, (current) => {
      if (isTerminalRunStatus(current.status)) {
        return current;
      }
      return {
        ...current,
        status: 'cancelled',
        phase: 'cancelled',
        error: 'Investigation cancelled by operator.',
        completedAt: now,
        tasks: current.tasks.map((task) =>
          task.status === 'queued' || task.status === 'pending' || task.status === 'running'
            ? {
                ...task,
                status: 'cancelled',
                error: 'Cancelled by operator.',
                completedAt: now,
              }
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

    if (!updated) {
      return { ok: false, statusCode: 404, error: 'Agent run not found.' };
    }
    return { ok: true, run: updated };
  }

  public async deleteByChallenge(challengeId: string, ownerId?: string): Promise<string[]> {
    const deletedRunIds: string[] = [];
    await this.enqueueWrite(async () => {
      const { runs } = await this.readAllSafe();
      const remaining: AgentRun[] = [];
      for (const run of runs) {
        const matchesChallenge = run.challengeId === challengeId;
        const matchesOwner = !ownerId || run.ownerId === ownerId;
        if (matchesChallenge && matchesOwner) {
          deletedRunIds.push(run.runId);
          const controller = this.activeAbortControllers.get(run.runId);
          if (controller && !controller.signal.aborted) {
            controller.abort();
          }
          this.activeAbortControllers.delete(run.runId);
        } else {
          remaining.push(run);
        }
      }
      if (deletedRunIds.length > 0) {
        await this.writeAll(remaining);
      }
    });
    return deletedRunIds;
  }

  private enforceRetention(runs: AgentRun[]): AgentRun[] {
    if (runs.length <= this.maxStoredRuns) {
      return runs;
    }
    const active = runs.filter((r) => !isTerminalRunStatus(r.status));
    const terminal = runs
      .filter((r) => isTerminalRunStatus(r.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const terminalLimit = Math.max(0, this.maxStoredRuns - active.length);
    return [...active, ...terminal.slice(0, terminalLimit)].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
  }

  private async readAllSafe(): Promise<{
    runs: AgentRun[];
    exists: boolean;
    corrupted: boolean;
    backupPath?: string;
  }> {
    const result = await readJsonArraySafe<AgentRun>(this.dbFilePath, isValidStoredRun);
    return {
      runs: result.items,
      exists: result.exists,
      corrupted: result.corrupted,
      backupPath: result.backupPath,
    };
  }

  private async writeAll(runs: AgentRun[]): Promise<void> {
    await writeJsonFileSafe(this.dbFilePath, runs);
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task);
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
