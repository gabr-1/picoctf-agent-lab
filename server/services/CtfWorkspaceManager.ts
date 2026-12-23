import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CtfAcquiredResource,
  CtfAcquisitionStatus,
  CtfAcquisitionSummary,
  CtfWorkspaceFileEntry,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { WorkspaceMetadataRepository } from '../interfaces/repositories.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from '../storage/jsonFilePersistence.js';
import type { RemoteChallengeAccessService } from './RemoteChallengeAccessService.js';
import type { DnsLookupFn } from '../terminal/networkPolicy.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const URL_REGEX = /https?:\/\/[^\s<>"'`)\]]+/gi;
const DOWNLOAD_EXT_REGEX = /\.(?:zip|tar|gz|tgz|bz2|7z|pcap|pcapng|cap|bin|elf|exe|pyc|enc|pem|key|img|dd|iso|wav|mp3|png|jpg|jpeg|bmp|gif|txt|csv|json|py|c|cpp|asm|s|pdf|doc|docx|sql|db|sqlite)(?:$|[?#])/i;

function isValidAcquisitionRecord(value: unknown): value is CtfAcquisitionSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Partial<CtfAcquisitionSummary>;
  return typeof rec.challengeId === 'string' && SAFE_ID_REGEX.test(rec.challengeId);
}

export function detectChallengeLinks(textParts: string[]): {
  downloadUrls: string[];
  resourcePages: string[];
  instanceLinks: string[];
} {
  const seen = new Set<string>();
  const downloadUrls: string[] = [];
  const resourcePages: string[] = [];
  const instanceLinks: string[] = [];

  for (const part of textParts) {
    if (!part) continue;
    const matches = part.match(URL_REGEX) ?? [];
    for (const raw of matches) {
      const url = raw.replace(/[.,;:]+$/, '');
      if (seen.has(url)) continue;
      seen.add(url);

      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;

      const hasExplicitPort =
        Boolean(parsed.port) && parsed.port !== '80' && parsed.port !== '443';
      if (
        hasExplicitPort ||
        /\b(?:picoctf\.net|mercury\.picoctf|saturn\.picoctf|titan\.picoctf|chals\.io)\b/i.test(
          parsed.hostname
        )
      ) {
        instanceLinks.push(url);
      } else if (
        DOWNLOAD_EXT_REGEX.test(parsed.pathname) ||
        /\b(?:download|static|artifact|attachment|files)\b/i.test(parsed.pathname)
      ) {
        downloadUrls.push(url);
      } else {
        resourcePages.push(url);
      }
    }
  }

  return {
    downloadUrls: downloadUrls.slice(0, 12),
    resourcePages: resourcePages.slice(0, 12),
    instanceLinks: instanceLinks.slice(0, 8),
  };
}

export class CtfWorkspaceManager {
  public readonly platform = 'ctf' as const;
  private readonly store: ChallengeStore;
  private readonly acquisitionFilePath: string;
  private readonly metadataRepo?: WorkspaceMetadataRepository;
  private readonly remoteAccessService?: RemoteChallengeAccessService;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(deps: {
    store: ChallengeStore;
    dataDir: string;
    remoteAccessService?: RemoteChallengeAccessService;
    metadataRepo?: WorkspaceMetadataRepository;
    dnsLookup?: DnsLookupFn;
  }) {
    this.store = deps.store;
    this.acquisitionFilePath = path.join(path.resolve(deps.dataDir), 'ctf', 'acquisitions.json');
    this.metadataRepo = deps.metadataRepo;
    this.remoteAccessService = deps.remoteAccessService;
    void deps.dnsLookup;
  }

  public getRootPathLabel(): string {
    return 'data/workspaces/challenges/{challengeId}/';
  }

  public isCtfChallengeId(id: string): boolean {
    return SAFE_ID_REGEX.test(id) && !id.startsWith('prj_');
  }

  public async init(): Promise<void> {
    if (this.metadataRepo) {
      // Lazy pool rule: do NOT probe PostgreSQL during server startup.
      return;
    }
    await fs.mkdir(path.dirname(this.acquisitionFilePath), { recursive: true });
    await cleanupOrphanedTempFiles(path.dirname(this.acquisitionFilePath), 'acquisitions.json.');
    await this.enqueueWrite(async () => {
      const { exists, corrupted, items } = await readJsonArraySafe<CtfAcquisitionSummary>(
        this.acquisitionFilePath,
        isValidAcquisitionRecord
      );
      if (!exists || corrupted) {
        await writeJsonFileSafe(this.acquisitionFilePath, items);
      }
    });
  }

  public async getAcquisitionSummary(challengeId: string): Promise<CtfAcquisitionSummary | null> {
    if (!this.isCtfChallengeId(challengeId)) return null;
    if (this.metadataRepo) {
      const row = await this.metadataRepo.get<CtfAcquisitionSummary>('ctf-acquisition', challengeId);
      return row ? row.payload : null;
    }
    const { items } = await readJsonArraySafe<CtfAcquisitionSummary>(
      this.acquisitionFilePath,
      isValidAcquisitionRecord
    );
    return items.find((a) => a.challengeId === challengeId) ?? null;
  }

  public async countAcquiredResources(): Promise<number> {
    if (this.metadataRepo) {
      const rows = await this.metadataRepo.listByType<CtfAcquisitionSummary>('ctf-acquisition');
      return rows.reduce(
        (sum, rec) => sum + (Array.isArray(rec.payload?.resources) ? rec.payload.resources.filter((r) => r.status === 'downloaded').length : 0),
        0
      );
    }
    const { items } = await readJsonArraySafe<CtfAcquisitionSummary>(
      this.acquisitionFilePath,
      isValidAcquisitionRecord
    );
    return items.reduce(
      (sum, rec) => sum + rec.resources.filter((r) => r.status === 'downloaded').length,
      0
    );
  }

  private async saveAcquisitionSummary(summary: CtfAcquisitionSummary): Promise<void> {
    if (this.metadataRepo) {
      await this.metadataRepo.upsert<CtfAcquisitionSummary>({
        platform: 'ctf',
        metadataType: 'ctf-acquisition',
        scopeKey: summary.challengeId,
        workspaceId: summary.challengeId,
        payload: summary,
      });
      return;
    }
    await this.enqueueWrite(async () => {
      const { items } = await readJsonArraySafe<CtfAcquisitionSummary>(
        this.acquisitionFilePath,
        isValidAcquisitionRecord
      );
      const next = items.filter((a) => a.challengeId !== summary.challengeId);
      next.push(summary);
      await writeJsonFileSafe(this.acquisitionFilePath, next);
    });
  }

  public async acquireResources(params: {
    challengeId: string;
    officialLinks?: string[];
    extraText?: string[];
    ownerId?: string;
  }): Promise<CtfAcquisitionSummary> {
    if (!this.isCtfChallengeId(params.challengeId)) {
      throw new Error('Cross-platform access blocked: ID is not a CTF challenge workspace.');
    }
    const challenge = await this.store.getById(params.challengeId);
    if (!challenge) {
      throw new Error('CTF challenge workspace not found.');
    }

    const detected = detectChallengeLinks([
      challenge.description,
      challenge.notes,
      ...(params.officialLinks ?? []),
      ...(params.extraText ?? []),
    ]);

    const candidateDownloadUrls = Array.from(
      new Set([...detected.downloadUrls, ...(params.officialLinks ?? [])])
    ).filter((u) => {
      try {
        const parsed = new URL(u);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          !detected.instanceLinks.includes(u)
        );
      } catch {
        return false;
      }
    });

    const now = new Date().toISOString();
    if (
      candidateDownloadUrls.length === 0 &&
      detected.resourcePages.length === 0 &&
      detected.instanceLinks.length === 0
    ) {
      const emptySummary: CtfAcquisitionSummary = {
        challengeId: params.challengeId,
        status: 'no_resources',
        detectedDownloadUrls: [],
        detectedResourcePages: [],
        detectedInstanceLinks: [],
        resources: [],
        warnings: [],
        lastRunAt: now,
      };
      await this.saveAcquisitionSummary(emptySummary);
      return emptySummary;
    }

    if (!this.remoteAccessService || candidateDownloadUrls.length === 0) {
      const summary: CtfAcquisitionSummary = {
        challengeId: params.challengeId,
        status: detected.instanceLinks.length > 0 ? 'completed' : 'idle',
        detectedDownloadUrls: detected.downloadUrls,
        detectedResourcePages: detected.resourcePages,
        detectedInstanceLinks: detected.instanceLinks,
        resources: [],
        warnings:
          candidateDownloadUrls.length > 0 && !this.remoteAccessService
            ? ['CTF remote resource gateway is not attached.']
            : [],
        lastRunAt: now,
      };
      await this.saveAcquisitionSummary(summary);
      return summary;
    }

    const batch = await this.remoteAccessService.downloadArtifactsToWorkspace({
      challenge,
      downloadUrls: candidateDownloadUrls.slice(0, 6),
      store: this.store,
      ownerId: params.ownerId ?? challenge.ownerId ?? 'local-dev',
    });

    const resources: CtfAcquiredResource[] = [
      ...batch.downloaded.map((d) => ({
        url: d.url,
        fileId: d.fileId,
        fileName: d.fileName,
        sizeBytes: d.sizeBytes,
        sha256: d.sha256,
        status: 'downloaded' as const,
        downloadedAt: now,
      })),
      ...batch.skipped.map((msg) => {
        const urlMatch = msg.match(/https?:\/\/[^\s:]+/i);
        const isFailure = /fail|error|blocked|timeout|exceed|4\d\d|5\d\d/i.test(msg);
        return {
          url: urlMatch ? urlMatch[0] : 'resource',
          status: (isFailure ? 'failed' : 'skipped') as 'failed' | 'skipped',
          error: msg.slice(0, 300),
          downloadedAt: now,
        };
      }),
    ];

    let status: CtfAcquisitionStatus;
    if (batch.downloaded.length > 0 && batch.skipped.length === 0) {
      status = 'completed';
    } else if (batch.downloaded.length > 0) {
      status = 'partial';
    } else if (candidateDownloadUrls.length > 0) {
      status = 'failed';
    } else {
      status = 'no_resources';
    }

    const summary: CtfAcquisitionSummary = {
      challengeId: params.challengeId,
      status,
      detectedDownloadUrls: detected.downloadUrls,
      detectedResourcePages: detected.resourcePages,
      detectedInstanceLinks: detected.instanceLinks,
      resources,
      warnings: batch.warnings,
      lastRunAt: now,
    };

    await this.saveAcquisitionSummary(summary);
    return summary;
  }

  public async listWorkspaceEntries(challengeId: string): Promise<CtfWorkspaceFileEntry[]> {
    if (!this.isCtfChallengeId(challengeId)) {
      throw new Error('Cross-platform access blocked: ID is not a CTF challenge workspace.');
    }
    const challenge = await this.store.getById(challengeId);
    if (!challenge) throw new Error('CTF challenge not found.');
    const workspaceDir = await this.store.resolveWorkspacePath(challengeId);
    if (!workspaceDir) throw new Error('CTF workspace directory not found.');

    const attachmentByStored = new Map(challenge.files.map((f) => [f.storedName, f]));
    const resolvedBase = path.resolve(workspaceDir);
    const out: CtfWorkspaceFileEntry[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4 || out.length >= 160) return;
      const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of dirents) {
        if (out.length >= 160 || entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.env') || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        const stat = await fs.lstat(full).catch(() => null);
        if (!stat || stat.isSymbolicLink()) continue;
        const rel = path.relative(resolvedBase, full).split(path.sep).join('/');
        if (stat.isDirectory()) {
          out.push({
            path: rel,
            name: entry.name,
            kind: 'folder',
            sizeBytes: 0,
            extension: '',
            updatedAt: stat.mtime.toISOString(),
            isAttachment: false,
          });
          await walk(full, depth + 1);
        } else if (stat.isFile()) {
          const att = attachmentByStored.get(entry.name);
          out.push({
            path: rel,
            name: att ? att.originalName : entry.name,
            kind: 'file',
            sizeBytes: stat.size,
            extension: path.posix.extname(att ? att.originalName : entry.name).toLowerCase(),
            updatedAt: stat.mtime.toISOString(),
            isAttachment: Boolean(att),
            ...(att ? { fileId: att.id, sha256: att.sha256 } : {}),
          });
        }
      }
    };

    await walk(resolvedBase, 0);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  public async readFilePreview(
    challengeId: string,
    rawRelPath: string
  ): Promise<{ path: string; content: string; sizeBytes: number; truncated: boolean }> {
    if (!this.isCtfChallengeId(challengeId)) {
      throw new Error('Cross-platform access blocked.');
    }
    const workspaceDir = await this.store.resolveWorkspacePath(challengeId);
    if (!workspaceDir) throw new Error('CTF workspace not found.');
    const cleaned = rawRelPath.trim().replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('\0') || cleaned.includes('..') || cleaned.includes('\\')) {
      throw new Error('Invalid file path.');
    }
    const base = path.resolve(workspaceDir);
    const target = path.resolve(base, cleaned);
    if (!target.startsWith(base + path.sep)) {
      throw new Error('Path escapes CTF workspace.');
    }
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('File not found.');
    }
    const cap = 128 * 1024;
    const handle = await fs.open(target, 'r');
    try {
      const buf = Buffer.alloc(Math.min(stat.size, cap));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const slice = buf.subarray(0, bytesRead);
      const hasNull = slice.includes(0);
      const content = hasNull
        ? `[Binary file · ${stat.size} bytes]\nHex preview:\n${slice
            .subarray(0, 256)
            .toString('hex')
            .replace(/(.{32})/g, '$1\n')}`
        : slice.toString('utf-8');
      return {
        path: cleaned,
        content,
        sizeBytes: stat.size,
        truncated: stat.size > cap,
      };
    } finally {
      await handle.close();
    }
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task);
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
