import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TerminalHistoryEntry } from '../../shared/types.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_HISTORY_ENTRIES = 200;

export class TerminalHistoryStore {
  private readonly historyDir: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.historyDir = path.resolve(dataDir, 'terminal-history');
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.historyDir, { recursive: true });
  }

  public async list(challengeId: string): Promise<TerminalHistoryEntry[]> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      return [];
    }
    const filePath = this.resolveHistoryPath(challengeId);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as TerminalHistoryEntry[]) : [];
    } catch {
      return [];
    }
  }

  public async append(entry: Omit<TerminalHistoryEntry, 'id' | 'executedAt'>): Promise<TerminalHistoryEntry> {
    if (!SAFE_ID_REGEX.test(entry.challengeId)) {
      throw new Error('Invalid challenge identifier');
    }

    const record: TerminalHistoryEntry = {
      ...entry,
      id: `hist_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      executedAt: new Date().toISOString(),
    };

    const next = this.writeQueue.then(async () => {
      const current = await this.list(entry.challengeId);
      const updated = [...current, record].slice(-MAX_HISTORY_ENTRIES);
      const filePath = this.resolveHistoryPath(entry.challengeId);
      const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(updated, null, 2), 'utf-8');
      await fs.rename(tmpPath, filePath);
    });
    this.writeQueue = next.catch(() => {});
    await next;

    return record;
  }

  private resolveHistoryPath(challengeId: string): string {
    const resolved = path.resolve(this.historyDir, `${challengeId}.json`);
    if (!resolved.startsWith(this.historyDir + path.sep)) {
      throw new Error('Terminal history path escapes base directory');
    }
    return resolved;
  }
}
