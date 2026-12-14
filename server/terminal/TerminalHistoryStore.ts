import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TerminalHistoryEntry } from '../../shared/types.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_HISTORY_ENTRIES = 200;

interface StoredHistoryEntry extends TerminalHistoryEntry {
  ownerId?: string;
}

function toPublicEntry(entry: StoredHistoryEntry): TerminalHistoryEntry {
  return {
    id: entry.id,
    challengeId: entry.challengeId,
    command: entry.command,
    cwd: entry.cwd,
    driver: entry.driver,
    exitCode: entry.exitCode,
    durationMs: entry.durationMs,
    outputPreview: entry.outputPreview,
    truncated: entry.truncated,
    executedAt: entry.executedAt,
  };
}

export class TerminalHistoryStore {
  private readonly historyDir: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.historyDir = path.resolve(dataDir, 'terminal-history');
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.historyDir, { recursive: true });
  }

  public async list(challengeId: string, ownerId?: string): Promise<TerminalHistoryEntry[]> {
    const raw = await this.readRaw(challengeId);
    const filtered = ownerId
      ? raw.filter((entry) => !entry.ownerId || entry.ownerId === ownerId)
      : raw;
    return filtered.map(toPublicEntry);
  }

  public async append(
    entry: Omit<TerminalHistoryEntry, 'id' | 'executedAt'> & { ownerId?: string }
  ): Promise<TerminalHistoryEntry> {
    if (!SAFE_ID_REGEX.test(entry.challengeId)) {
      throw new Error('Invalid challenge identifier');
    }

    const record: StoredHistoryEntry = {
      ...entry,
      id: `hist_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      executedAt: new Date().toISOString(),
    };

    const next = this.writeQueue.then(async () => {
      const current = await this.readRaw(entry.challengeId);
      const updated = [...current, record].slice(-MAX_HISTORY_ENTRIES);
      const filePath = this.resolveHistoryPath(entry.challengeId);
      const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(updated, null, 2), 'utf-8');
      await fs.rename(tmpPath, filePath);
    });
    this.writeQueue = next.catch(() => {});
    await next;

    return toPublicEntry(record);
  }

  public async deleteChallengeHistory(challengeId: string): Promise<void> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      return;
    }
    const next = this.writeQueue.then(async () => {
      const filePath = this.resolveHistoryPath(challengeId);
      await fs.rm(filePath, { force: true });
    });
    this.writeQueue = next.catch(() => {});
    await next;
  }

  private async readRaw(challengeId: string): Promise<StoredHistoryEntry[]> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      return [];
    }
    const filePath = this.resolveHistoryPath(challengeId);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as StoredHistoryEntry[]) : [];
    } catch {
      return [];
    }
  }

  private resolveHistoryPath(challengeId: string): string {
    const resolved = path.resolve(this.historyDir, `${challengeId}.json`);
    if (!resolved.startsWith(this.historyDir + path.sep)) {
      throw new Error('Terminal history path escapes base directory');
    }
    return resolved;
  }
}
