import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeUpdateInput,
} from '../../shared/types.js';
import type { ChallengeStore, StoredFileInput } from '../interfaces/storage.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from './jsonFilePersistence.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName).replace(/\0/g, '').trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!cleaned) {
    return 'attachment.bin';
  }
  return cleaned.slice(0, 120);
}

function createInitialStarterChallenges(now: string): Challenge[] {
  return [
    {
      id: 'starter-caesar-warmup',
      title: 'Caesar Shift Warmup',
      category: 'Cryptography',
      difficulty: 'easy',
      points: 50,
      status: 'unsolved',
      source: 'picoCTF Educational Starter',
      description:
        'Analyze a classical substitution ciphertext file and recover the hidden educational flag format.',
      notes: 'Upload the challenge ciphertext file here to organize artifacts for analysis.',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'starter-cookie-inspector',
      title: 'Cookie Jar Inspection',
      category: 'Web Exploitation',
      difficulty: 'easy',
      points: 100,
      status: 'in_progress',
      source: 'picoCTF Educational Starter',
      description:
        'Inspect captured HTTP response headers and encoded session payloads from a local training lab.',
      notes: 'Store captured request/response traces and notes in this challenge workspace.',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'starter-pcap-beacon',
      title: 'Packet Capture Triage',
      category: 'Forensics',
      difficulty: 'medium',
      points: 200,
      status: 'unsolved',
      source: 'picoCTF Educational Starter',
      description:
        'Examine an authorized training packet capture to trace protocol metadata and extract an embedded artifact.',
      notes: '',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: now,
      updatedAt: now,
    },
  ];
}

function isValidChallengeRecord(value: unknown): value is Challenge {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Partial<Challenge>;
  return (
    typeof obj.id === 'string' &&
    SAFE_ID_REGEX.test(obj.id) &&
    typeof obj.title === 'string' &&
    typeof obj.category === 'string' &&
    Array.isArray(obj.files)
  );
}

export class JsonFileChallengeStore implements ChallengeStore {
  public readonly driverName = 'local-json-filesystem';
  private readonly dataDir: string;
  private readonly dbFilePath: string;
  private readonly workspacesDir: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options?: { workspacesSubdir?: string }) {
    this.dataDir = path.resolve(dataDir);
    this.dbFilePath = path.join(this.dataDir, 'challenges.json');
    this.workspacesDir = options?.workspacesSubdir
      ? path.resolve(this.dataDir, 'workspaces', options.workspacesSubdir)
      : path.resolve(this.dataDir, 'workspaces');
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.workspacesDir, { recursive: true });
    await cleanupOrphanedTempFiles(this.dataDir, 'challenges.json.');

    await this.enqueueWrite(async () => {
      const { items, exists, corrupted } = await readJsonArraySafe<Challenge>(
        this.dbFilePath,
        isValidChallengeRecord
      );
      if (!exists) {
        const now = new Date().toISOString();
        const starter = createInitialStarterChallenges(now);
        await this.writeAll(starter);
        return;
      }
      if (corrupted) {
        await this.writeAll(items);
      }
    });
  }

  public async list(): Promise<Challenge[]> {
    const items = await this.readAll();
    return [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public async getById(id: string): Promise<Challenge | null> {
    if (!SAFE_ID_REGEX.test(id)) {
      return null;
    }
    const items = await this.readAll();
    return items.find((item) => item.id === id) ?? null;
  }

  public async create(input: ChallengeCreateInput): Promise<Challenge> {
    const now = new Date().toISOString();
    const id = `chal_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const instanceConfig =
      input.instance && input.instance.host && input.instance.port
        ? {
            host: input.instance.host.trim().toLowerCase(),
            port: input.instance.port,
            protocol: input.instance.protocol ?? 'nc',
            ...(input.instance.connectionCommand
              ? { connectionCommand: input.instance.connectionCommand.trim() }
              : {}),
            active: input.instance.active ?? true,
            status: input.instance.status ?? 'unknown',
            expiresAt: input.instance.expiresAt ?? null,
            lastProbedAt: input.instance.lastProbedAt ?? null,
            probeLatencyMs: input.instance.probeLatencyMs ?? null,
            probeMessage: input.instance.probeMessage ?? null,
            allowedInNetworkPolicy: false,
          }
        : undefined;

    const challenge: Challenge = {
      id,
      ...(input.ownerId ? { ownerId: input.ownerId } : {}),
      title: input.title.trim(),
      category: input.category,
      difficulty: input.difficulty,
      points: input.points,
      status: input.status ?? 'unsolved',
      source: input.source?.trim() || 'Authorized Lab',
      description: input.description.trim(),
      notes: input.notes?.trim() ?? '',
      flagFormat: input.flagFormat?.trim() || 'picoCTF{...}',
      submittedFlag: input.submittedFlag?.trim() ?? '',
      files: [],
      ...(instanceConfig ? { instance: instanceConfig } : {}),
      ...(input.instanceDetection ? { instanceDetection: input.instanceDetection } : {}),
      createdAt: now,
      updatedAt: now,
    };

    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      items.push(challenge);
      await this.writeAll(items);
    });

    await this.ensureChallengeWorkspace(id);
    return challenge;
  }

  public async update(id: string, patch: ChallengeUpdateInput): Promise<Challenge | null> {
    if (!SAFE_ID_REGEX.test(id)) {
      return null;
    }

    let updated: Challenge | null = null;
    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      const index = items.findIndex((item) => item.id === id);
      if (index === -1) {
        return;
      }

      const current = items[index];
      let nextInstance = current.instance;
      if (patch.instance === null) {
        nextInstance = undefined;
      } else if (patch.instance !== undefined) {
        const nextHost = (patch.instance.host ?? current.instance?.host ?? '').trim().toLowerCase();
        const nextPort = patch.instance.port ?? current.instance?.port ?? 0;
        const nextProtocol = patch.instance.protocol ?? current.instance?.protocol ?? 'nc';
        if (nextHost && nextPort > 0) {
          const targetChanged =
            !current.instance ||
            current.instance.host !== nextHost ||
            current.instance.port !== nextPort ||
            current.instance.protocol !== nextProtocol;
          nextInstance = {
            host: nextHost,
            port: nextPort,
            protocol: nextProtocol,
            connectionCommand:
              patch.instance.connectionCommand !== undefined
                ? patch.instance.connectionCommand
                : current.instance?.connectionCommand,
            active: patch.instance.active ?? current.instance?.active ?? true,
            status: patch.instance.status ?? (targetChanged ? 'unknown' : current.instance?.status ?? 'unknown'),
            expiresAt:
              patch.instance.expiresAt !== undefined
                ? patch.instance.expiresAt
                : (current.instance?.expiresAt ?? null),
            lastProbedAt:
              patch.instance.lastProbedAt !== undefined
                ? patch.instance.lastProbedAt
                : (targetChanged ? null : (current.instance?.lastProbedAt ?? null)),
            probeLatencyMs:
              patch.instance.probeLatencyMs !== undefined
                ? patch.instance.probeLatencyMs
                : (targetChanged ? null : (current.instance?.probeLatencyMs ?? null)),
            probeMessage:
              patch.instance.probeMessage !== undefined
                ? patch.instance.probeMessage
                : (targetChanged ? null : (current.instance?.probeMessage ?? null)),
            allowedInNetworkPolicy: targetChanged
              ? false
              : (patch.instance.allowedInNetworkPolicy ?? current.instance?.allowedInNetworkPolicy ?? false),
          };
        }
      }

      let nextDetection = current.instanceDetection;
      if (patch.instanceDetection === null) {
        nextDetection = undefined;
      } else if (patch.instanceDetection !== undefined) {
        nextDetection = patch.instanceDetection;
      }

      updated = {
        ...current,
        title: patch.title !== undefined ? patch.title.trim() : current.title,
        category: patch.category ?? current.category,
        difficulty: patch.difficulty ?? current.difficulty,
        points: patch.points ?? current.points,
        status: patch.status ?? current.status,
        source: patch.source !== undefined ? patch.source.trim() : current.source,
        description:
          patch.description !== undefined ? patch.description.trim() : current.description,
        notes: patch.notes !== undefined ? patch.notes.trim() : current.notes,
        flagFormat:
          patch.flagFormat !== undefined ? patch.flagFormat.trim() : current.flagFormat,
        submittedFlag:
          patch.submittedFlag !== undefined
            ? patch.submittedFlag.trim()
            : current.submittedFlag,
        updatedAt: new Date().toISOString(),
      };
      if (nextInstance) {
        updated.instance = nextInstance;
      } else {
        delete updated.instance;
      }
      if (nextDetection) {
        updated.instanceDetection = nextDetection;
      } else {
        delete updated.instanceDetection;
      }

      items[index] = updated;
      await this.writeAll(items);
    });

    return updated;
  }

  public async adoptLegacyChallenge(
    challengeId: string,
    localOwnerId: string
  ): Promise<Challenge | null> {
    if (!SAFE_ID_REGEX.test(challengeId) || !localOwnerId.trim()) {
      return null;
    }

    let adopted: Challenge | null = null;
    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      const index = items.findIndex((item) => item.id === challengeId);
      if (index === -1) {
        return;
      }
      const current = items[index];
      // Never silently reassign a challenge that already has an owner
      if (current.ownerId) {
        adopted = current;
        return;
      }
      adopted = {
        ...current,
        ownerId: localOwnerId.trim(),
        updatedAt: new Date().toISOString(),
      };
      items[index] = adopted;
      await this.writeAll(items);
    });

    return adopted;
  }

  public async adoptLegacyChallengesForLocalOwner(localOwnerId: string): Promise<number> {
    const cleanOwner = localOwnerId.trim();
    if (!cleanOwner) return 0;

    let adoptedCount = 0;
    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      const now = new Date().toISOString();
      const next = items.map((item) => {
        if (item.ownerId) {
          return item;
        }
        adoptedCount += 1;
        return {
          ...item,
          ownerId: cleanOwner,
          updatedAt: now,
        };
      });
      if (adoptedCount > 0) {
        await this.writeAll(next);
      }
    });
    return adoptedCount;
  }

  public async delete(id: string): Promise<boolean> {
    if (!SAFE_ID_REGEX.test(id)) {
      return false;
    }

    let removed = false;
    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      const next = items.filter((item) => item.id !== id);
      if (next.length !== items.length) {
        removed = true;
        await this.writeAll(next);
      }
    });

    if (removed) {
      const workspaceDir = this.resolveWorkspaceDir(id);
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }

    return removed;
  }

  public async attachFile(challengeId: string, file: StoredFileInput): Promise<ChallengeFile> {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new Error('Invalid challenge identifier');
    }
    if (file.buffer.byteLength === 0) {
      throw new Error('Uploaded file cannot be empty');
    }
    if (file.buffer.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error('Uploaded file exceeds the 25 MB limit');
    }

    const existing = await this.getById(challengeId);
    if (!existing) {
      throw new Error('Challenge not found');
    }

    const workspaceDir = await this.ensureChallengeWorkspace(challengeId);
    const fileId = `file_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const safeOriginal = sanitizeFilename(file.originalName);
    const storedName = `${fileId}_${safeOriginal}`;
    const targetPath = this.resolveSafeFilePath(workspaceDir, storedName);

    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
    await fs.writeFile(targetPath, file.buffer);

    const record: ChallengeFile = {
      id: fileId,
      originalName: safeOriginal,
      storedName,
      sizeBytes: file.buffer.byteLength,
      mimeType: file.mimeType || 'application/octet-stream',
      sha256,
      uploadedAt: new Date().toISOString(),
    };

    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      const index = items.findIndex((item) => item.id === challengeId);
      if (index === -1) {
        await fs.rm(targetPath, { force: true });
        throw new Error('Challenge not found');
      }
      items[index] = {
        ...items[index],
        files: [...items[index].files, record],
        updatedAt: new Date().toISOString(),
      };
      await this.writeAll(items);
    });

    return record;
  }

  public async removeFile(challengeId: string, fileId: string): Promise<boolean> {
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(fileId)) {
      return false;
    }

    let removedRecord: ChallengeFile | null = null;
    await this.enqueueWrite(async () => {
      const items = await this.readAll();
      const index = items.findIndex((item) => item.id === challengeId);
      if (index === -1) {
        return;
      }
      const target = items[index].files.find((f) => f.id === fileId);
      if (!target) {
        return;
      }
      removedRecord = target;
      items[index] = {
        ...items[index],
        files: items[index].files.filter((f) => f.id !== fileId),
        updatedAt: new Date().toISOString(),
      };
      await this.writeAll(items);
    });

    if (!removedRecord) {
      return false;
    }

    const workspaceDir = this.resolveWorkspaceDir(challengeId);
    const filePath = this.resolveSafeFilePath(workspaceDir, (removedRecord as ChallengeFile).storedName);
    await fs.rm(filePath, { force: true });
    return true;
  }

  public async resolveFileDownload(
    challengeId: string,
    fileId: string
  ): Promise<{ file: ChallengeFile; absolutePath: string } | null> {
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(fileId)) {
      return null;
    }

    const challenge = await this.getById(challengeId);
    if (!challenge) {
      return null;
    }

    const file = challenge.files.find((f) => f.id === fileId);
    if (!file) {
      return null;
    }

    const workspaceDir = this.resolveWorkspaceDir(challengeId);
    const absolutePath = this.resolveSafeFilePath(workspaceDir, file.storedName);

    try {
      await fs.access(absolutePath);
      return { file, absolutePath };
    } catch {
      return null;
    }
  }

  public async resolveWorkspacePath(challengeId: string): Promise<string | null> {
    const challenge = await this.getById(challengeId);
    if (!challenge) {
      return null;
    }
    return this.ensureChallengeWorkspace(challengeId);
  }

  private resolveWorkspaceDir(challengeId: string): string {
    if (!SAFE_ID_REGEX.test(challengeId)) {
      throw new Error('Invalid challenge identifier');
    }
    const resolved = path.resolve(this.workspacesDir, challengeId);
    if (!resolved.startsWith(this.workspacesDir + path.sep)) {
      throw new Error('Workspace path escapes base directory');
    }
    return resolved;
  }

  private resolveSafeFilePath(workspaceDir: string, storedName: string): string {
    const resolved = path.resolve(workspaceDir, path.basename(storedName));
    if (!resolved.startsWith(workspaceDir + path.sep)) {
      throw new Error('File path escapes workspace directory');
    }
    return resolved;
  }

  private async ensureChallengeWorkspace(challengeId: string): Promise<string> {
    const workspaceDir = this.resolveWorkspaceDir(challengeId);
    await fs.mkdir(workspaceDir, { recursive: true });
    return workspaceDir;
  }

  private async readAll(): Promise<Challenge[]> {
    const { items } = await readJsonArraySafe<Challenge>(
      this.dbFilePath,
      isValidChallengeRecord
    );
    return items;
  }

  private async writeAll(items: Challenge[]): Promise<void> {
    await writeJsonFileSafe(this.dbFilePath, items);
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task);
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
