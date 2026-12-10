import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentRunPage, AgentRunRecord, CreateAgentRunInput } from '../interfaces/orchestration.js';
import type { AgentAnalyzeResponse, RoutingAttemptRecord } from '../../shared/types.js';

const RUNS_SCHEMA_VERSION = 1;
const MAX_HISTORY = 500;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_RUNS_PER_INSTALLATION = 2;
export const MAX_ACTIVE_RUNS_GLOBAL = 5;
export const MAX_CONCURRENT_MODEL_CALLS_PER_RUN = 2;
export const MAX_MODEL_CALLS_PER_RUN = 8;

interface RunFile { schemaVersion: number; runs: AgentRunRecord[] }

export class AgentRunManager {
  private static readonly processActive = new Set<string>();
  private static readonly processRuns = new Set<string>();
  private readonly filePath: string;
  private readonly ownerId: string;
  private readonly runs = new Map<string, AgentRunRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly idempotency = new Map<string, string>();
  private readonly calls = new Map<string, number>();
  private readonly activeCalls = new Map<string, number>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, ownerId: string) {
    this.filePath = path.join(path.resolve(dataDir), 'agent-runs.json');
    this.ownerId = ownerId;
  }

  public async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let doc: RunFile;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || (parsed as RunFile).schemaVersion !== RUNS_SCHEMA_VERSION || !Array.isArray((parsed as RunFile).runs)) {
        throw new Error('Agent run storage has an unsupported or malformed schema; refusing to overwrite it.');
      }
      doc = parsed as RunFile;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      doc = { schemaVersion: RUNS_SCHEMA_VERSION, runs: [] };
    }
    for (const record of doc.runs) {
      if (!record || typeof record.id !== 'string' || typeof record.ownerId !== 'string') continue;
      if (record.state === 'running' || record.state === 'queued') {
        record.state = 'failed';
        record.error = 'Run was interrupted by a server restart.';
        record.recoveryNote = 'Interrupted work was not resumed automatically.';
        record.completedAt = new Date().toISOString();
        record.task = { stage: 'error', message: record.error, progress: 100, updatedAt: record.completedAt };
      }
      this.runs.set(record.id, record);
      if (record.idempotencyKey) this.idempotency.set(`${record.ownerId}:${record.idempotencyKey}`, record.id);
    }
    await this.cleanup();
    await this.persist();
  }

  private async persist(): Promise<void> {
    const next = this.writeQueue.then(async () => {
      const tmp = `${this.filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ schemaVersion: RUNS_SCHEMA_VERSION, runs: [...this.runs.values()] }, null, 2), { flag: 'wx', mode: 0o600 });
      await fs.rename(tmp, this.filePath);
    });
    this.writeQueue = next.catch(() => {});
    await next;
  }

  private async cleanup(): Promise<void> {
    const cutoff = Date.now() - RETENTION_MS;
    const all = [...this.runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const keep = new Set(all.filter((r) => r.state === 'queued' || r.state === 'running' || Date.parse(r.createdAt) >= cutoff).slice(0, MAX_HISTORY).map((r) => r.id));
    for (const r of all) if (!keep.has(r.id)) this.runs.delete(r.id);
  }

  public async create(input: CreateAgentRunInput): Promise<{ run: AgentRunRecord; duplicate: boolean }> {
    if (input.ownerId !== this.ownerId) throw new Error('Local owner mismatch.');
    const idem = input.idempotencyKey ? `${this.ownerId}:${input.idempotencyKey}` : undefined;
    if (idem) {
      const existingId = this.idempotency.get(idem);
      const existing = existingId ? this.runs.get(existingId) : undefined;
      if (existing) return { run: structuredClone(existing), duplicate: true };
    }
    const now = new Date().toISOString();
    const run: AgentRunRecord = {
      id: `run_${crypto.randomUUID().replace(/-/g, '')}`,
      schemaVersion: 1,
      ownerId: this.ownerId,
      challengeId: input.challengeId,
      state: 'queued',
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      request: { modelChoice: input.modelChoice ?? 'auto', userPrompt: input.userPrompt, includeFiles: input.includeFiles !== false, maxOutputTokens: input.maxOutputTokens },
      task: { stage: 'queued', message: 'Waiting to start analysis.', progress: 0, updatedAt: now },
      createdAt: now,
      updatedAt: now,
      attempts: [],
    };
    this.runs.set(run.id, run);
    if (idem) this.idempotency.set(idem, run.id);
    this.controllers.set(run.id, new AbortController());
    this.calls.set(run.id, 0);
    await this.persist();
    return { run: structuredClone(run), duplicate: false };
  }

  public get(runId: string): AgentRunRecord | null {
    const run = this.runs.get(runId);
    return run?.ownerId === this.ownerId ? structuredClone(run) : null;
  }

  public list(limit = 20, offset = 0): AgentRunPage {
    const all = [...this.runs.values()].filter((r) => r.ownerId === this.ownerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { runs: all.slice(offset, offset + limit).map((r) => structuredClone(r)), limit, offset, total: all.length };
  }

  public getSignal(runId: string): AbortSignal | undefined { return this.controllers.get(runId)?.signal; }

  public async update(runId: string, patch: Partial<Pick<AgentRunRecord, 'state' | 'task' | 'result' | 'error' | 'attempts'>>): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.ownerId !== this.ownerId) return;
    Object.assign(run, patch, { updatedAt: new Date().toISOString() });
    if (patch.state === 'running' && !run.startedAt) run.startedAt = run.updatedAt;
    if (patch.state && ['completed', 'failed', 'cancelled'].includes(patch.state)) run.completedAt = run.updatedAt;
    run.task = patch.task ?? { ...run.task, updatedAt: run.updatedAt };
    await this.persist();
  }

  public beginModelCall(runId: string): void {
    const calls = this.calls.get(runId) ?? 0;
    const active = this.activeCalls.get(runId) ?? 0;
    const globalActive = AgentRunManager.processActive.size;
    if (calls >= MAX_MODEL_CALLS_PER_RUN) throw new Error('Run model-call limit reached.');
    if (active >= MAX_CONCURRENT_MODEL_CALLS_PER_RUN) throw new Error('Run model-call concurrency limit reached.');
    if (globalActive >= MAX_ACTIVE_RUNS_GLOBAL) throw new Error('Local model-call capacity is full.');
    this.calls.set(runId, calls + 1);
    this.activeCalls.set(runId, active + 1);
    AgentRunManager.processActive.add(`${runId}:${calls}`);
  }

  public endModelCall(runId: string): void {
    const active = Math.max(0, (this.activeCalls.get(runId) ?? 1) - 1);
    this.activeCalls.set(runId, active);
    const prefix = `${runId}:`;
    const key = [...AgentRunManager.processActive].find((entry) => entry.startsWith(prefix));
    if (key) AgentRunManager.processActive.delete(key);
  }

  public getModelCallCount(runId: string): number { return this.calls.get(runId) ?? 0; }

  public async cancel(runId: string): Promise<AgentRunRecord | null> {
    const run = this.runs.get(runId);
    if (!run || run.ownerId !== this.ownerId) return null;
    if (run.state === 'queued') {
      this.controllers.get(runId)?.abort();
      await this.update(runId, { state: 'cancelled', error: 'Run cancelled.' , task: { stage: 'cancelled', message: 'Run cancelled.', progress: run.task.progress, updatedAt: new Date().toISOString() } });
    } else if (run.state === 'running') {
      this.controllers.get(runId)?.abort();
    }
    return this.get(runId);
  }

  public async claimRun(runId: string): Promise<boolean> {
    const activeRuns = [...this.runs.values()].filter((r) => r.state === 'running').length;
    if (activeRuns >= MAX_ACTIVE_RUNS_PER_INSTALLATION || AgentRunManager.processRuns.size >= MAX_ACTIVE_RUNS_GLOBAL) return false;
    AgentRunManager.processRuns.add(runId);
    await this.update(runId, { state: 'running', task: { stage: 'loading_evidence', message: 'Loading authorized challenge evidence.', progress: 10, updatedAt: new Date().toISOString() } });
    return true;
  }

  public releaseRun(runId: string): void { AgentRunManager.processRuns.delete(runId); }

  public destroyController(runId: string): void { this.controllers.delete(runId); this.calls.delete(runId); this.activeCalls.delete(runId); }
  public async flush(): Promise<void> { await this.writeQueue; }
}
