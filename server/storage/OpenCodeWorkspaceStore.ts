import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { OpenCodeSession } from '../../shared/types.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SESSIONS_PER_CHALLENGE = 12;

export interface OpenCodeWorkspaceRecord {
  ownerId: string;
  challengeId: string;
  sessions: OpenCodeSession[];
  activeSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

function createEmptyRecord(ownerId: string, challengeId: string): OpenCodeWorkspaceRecord {
  const now = new Date().toISOString();
  return {
    ownerId,
    challengeId,
    sessions: [],
    activeSessionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function isValidRecord(value: unknown): value is OpenCodeWorkspaceRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Partial<OpenCodeWorkspaceRecord>;
  return (
    typeof obj.ownerId === 'string' &&
    obj.ownerId.trim().length > 0 &&
    typeof obj.challengeId === 'string' &&
    SAFE_ID_REGEX.test(obj.challengeId) &&
    Array.isArray(obj.sessions)
  );
}

/**
 * Single-process persistent JSON store for Stage 6 OpenCode sessions and diff proposals.
 * Strictly isolated by (ownerId, challengeId) with serialized atomic writes.
 */
export class OpenCodeWorkspaceStore {
  private readonly dirPath: string;
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private startupWarnings: string[] = [];

  constructor(dataDir: string) {
    this.dirPath = path.resolve(dataDir, 'opencode');
    this.filePath = path.join(this.dirPath, 'sessions.json');
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.dirPath, { recursive: true });
    this.startupWarnings = [];
    await this.enqueueWrite(async () => {
      const { records, corrupted } = await this.readAllSafe();
      if (corrupted) {
        this.startupWarnings.push(
          'Recovered OpenCode session store from corrupted JSON; unreadable entries were discarded.'
        );
        await this.writeAll(records);
        return;
      }
      try {
        await fs.access(this.filePath);
      } catch {
        await this.writeAll([]);
      }
    });
  }

  public getStartupWarnings(): string[] {
    return [...this.startupWarnings];
  }

  public async getRecord(
    ownerId: string,
    challengeId: string
  ): Promise<OpenCodeWorkspaceRecord> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new Error('Invalid challenge identifier.');
    }
    const { records } = await this.readAllSafe();
    const match = records.find(
      (r) => r.ownerId === ownerId && r.challengeId === challengeId
    );
    return match ? structuredClone(match) : createEmptyRecord(ownerId, challengeId);
  }

  public async mutateRecord(
    ownerId: string,
    challengeId: string,
    mutator: (record: OpenCodeWorkspaceRecord) => OpenCodeWorkspaceRecord | void
  ): Promise<OpenCodeWorkspaceRecord> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new Error('Invalid challenge identifier.');
    }

    let saved: OpenCodeWorkspaceRecord = createEmptyRecord(ownerId, challengeId);

    await this.enqueueWrite(async () => {
      const { records } = await this.readAllSafe();
      const idx = records.findIndex(
        (r) => r.ownerId === ownerId && r.challengeId === challengeId
      );
      const existing =
        idx >= 0 ? structuredClone(records[idx]) : createEmptyRecord(ownerId, challengeId);

      const maybeNext = mutator(existing);
      const next = maybeNext ?? existing;
      next.ownerId = ownerId;
      next.challengeId = challengeId;
      next.sessions = next.sessions.slice(-MAX_SESSIONS_PER_CHALLENGE);
      next.updatedAt = new Date().toISOString();

      if (idx >= 0) {
        records[idx] = next;
      } else {
        records.push(next);
      }
      await this.writeAll(records);
      saved = structuredClone(next);
    });

    return saved;
  }

  public async deleteChallengeData(challengeId: string, ownerId?: string): Promise<void> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      return;
    }
    await this.enqueueWrite(async () => {
      const { records } = await this.readAllSafe();
      const next = records.filter((r) => {
        if (r.challengeId !== challengeId) return true;
        if (ownerId && r.ownerId !== ownerId) return true;
        return false;
      });
      if (next.length !== records.length) {
        await this.writeAll(next);
      }
    });
  }

  private async enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async readAllSafe(): Promise<{
    records: OpenCodeWorkspaceRecord[];
    corrupted: boolean;
  }> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { records: [], corrupted: true };
      }
      const valid = parsed.filter(isValidRecord);
      return {
        records: valid,
        corrupted: valid.length !== parsed.length,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { records: [], corrupted: false };
      }
      return { records: [], corrupted: true };
    }
  }

  private async writeAll(records: OpenCodeWorkspaceRecord[]): Promise<void> {
    await fs.mkdir(this.dirPath, { recursive: true });
    const tmpFile = path.join(
      this.dirPath,
      `sessions.${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}.tmp`
    );
    await fs.writeFile(tmpFile, JSON.stringify(records, null, 2), 'utf-8');
    await fs.rename(tmpFile, this.filePath);
  }
}
