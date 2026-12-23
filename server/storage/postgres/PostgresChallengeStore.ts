import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type {
  Challenge,
  ChallengeCreateInput,
  ChallengeFile,
  ChallengeInstanceConfig,
  ChallengeInstanceDetection,
  ChallengeUpdateInput,
} from '../../../shared/types.js';
import { db, sanitizeDbError } from '../../../src/db/index.ts';
import { challengeFiles, challenges } from '../../../src/db/schema.ts';
import type { ChallengeStore, StoredFileInput } from '../../interfaces/storage.js';
import { stripPotentialSecrets } from './PostgresRepositories.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName).replace(/\0/g, '').trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned ? cleaned.slice(0, 120) : 'attachment.bin';
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString();
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

function mapChallengeRow(
  row: typeof challenges.$inferSelect,
  files: Array<typeof challengeFiles.$inferSelect>
): Challenge {
  return {
    id: row.id,
    ...(row.ownerId ? { ownerId: row.ownerId } : {}),
    title: row.title,
    category: row.category as Challenge['category'],
    difficulty: row.difficulty as Challenge['difficulty'],
    points: row.points,
    status: row.status as Challenge['status'],
    source: row.source,
    description: row.description,
    notes: row.notes,
    flagFormat: row.flagFormat,
    submittedFlag: row.submittedFlag,
    ...(row.instance ? { instance: row.instance as unknown as ChallengeInstanceConfig } : {}),
    ...(row.instanceDetection
      ? { instanceDetection: row.instanceDetection as unknown as ChallengeInstanceDetection }
      : {}),
    files: files.map((f) => ({
      id: f.id,
      originalName: f.originalName,
      storedName: f.storedName,
      sizeBytes: f.sizeBytes,
      mimeType: f.mimeType,
      sha256: f.sha256,
      uploadedAt: toIso(f.uploadedAt),
    })),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

/**
 * Cloud SQL PostgreSQL implementation of ChallengeStore.
 * Stores relational challenge & file metadata in PostgreSQL while keeping
 * uploaded artifact binaries strictly confined inside data/workspaces/challenges/{id}/.
 */
export class PostgresChallengeStore implements ChallengeStore {
  public readonly driverName = 'postgresql-cloudsql';
  private readonly workspacesDir: string;

  constructor(dataDir: string, options?: { workspacesSubdir?: string }) {
    const resolved = path.resolve(dataDir);
    this.workspacesDir = options?.workspacesSubdir
      ? path.resolve(resolved, 'workspaces', options.workspacesSubdir)
      : path.resolve(resolved, 'workspaces');
  }

  public async init(): Promise<void> {
    // Only ensure the confined local artifact directory exists; do NOT probe PostgreSQL on startup.
    await fs.mkdir(this.workspacesDir, { recursive: true });
  }

  public async list(): Promise<Challenge[]> {
    try {
      const [rows, fileRows] = await Promise.all([
        db.select().from(challenges).orderBy(desc(challenges.updatedAt)),
        db.select().from(challengeFiles).orderBy(challengeFiles.uploadedAt),
      ]);
      const filesByChallenge = new Map<string, Array<typeof challengeFiles.$inferSelect>>();
      for (const f of fileRows) {
        const list = filesByChallenge.get(f.challengeId) ?? [];
        list.push(f);
        filesByChallenge.set(f.challengeId, list);
      }
      return rows.map((row) => mapChallengeRow(row, filesByChallenge.get(row.id) ?? []));
    } catch (error) {
      throw sanitizeDbError('challenges.list', error);
    }
  }

  public async getById(id: string): Promise<Challenge | null> {
    if (!SAFE_ID_REGEX.test(id)) return null;
    try {
      const rows = await db.select().from(challenges).where(eq(challenges.id, id)).limit(1);
      const row = rows[0];
      if (!row) return null;
      const files = await db
        .select()
        .from(challengeFiles)
        .where(eq(challengeFiles.challengeId, id))
        .orderBy(challengeFiles.uploadedAt);
      return mapChallengeRow(row, files);
    } catch (error) {
      throw sanitizeDbError('challenges.getById', error);
    }
  }

  public async create(input: ChallengeCreateInput, ownerId?: string): Promise<Challenge> {
    const now = new Date();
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
        : null;

    try {
      const inserted = await db
        .insert(challenges)
        .values({
          id,
          ownerId: input.ownerId ?? ownerId ?? null,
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
          instance: instanceConfig ? stripPotentialSecrets(instanceConfig) : null,
          instanceDetection: input.instanceDetection
            ? (stripPotentialSecrets(input.instanceDetection) as unknown as Record<string, unknown>)
            : null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await this.ensureChallengeWorkspace(id);
      return mapChallengeRow(inserted[0], []);
    } catch (error) {
      throw sanitizeDbError('challenges.create', error);
    }
  }

  public async update(id: string, patch: ChallengeUpdateInput): Promise<Challenge | null> {
    if (!SAFE_ID_REGEX.test(id)) return null;
    try {
      const existing = await this.getById(id);
      if (!existing) return null;

      let nextInstance = existing.instance ?? null;
      if (patch.instance === null) {
        nextInstance = null;
      } else if (patch.instance !== undefined) {
        const nextHost = (patch.instance.host ?? existing.instance?.host ?? '').trim().toLowerCase();
        const nextPort = patch.instance.port ?? existing.instance?.port ?? 0;
        const nextProtocol = patch.instance.protocol ?? existing.instance?.protocol ?? 'nc';
        if (nextHost && nextPort > 0) {
          const targetChanged =
            !existing.instance ||
            existing.instance.host !== nextHost ||
            existing.instance.port !== nextPort ||
            existing.instance.protocol !== nextProtocol;
          nextInstance = {
            host: nextHost,
            port: nextPort,
            protocol: nextProtocol,
            connectionCommand:
              patch.instance.connectionCommand !== undefined
                ? patch.instance.connectionCommand
                : existing.instance?.connectionCommand,
            active: patch.instance.active ?? existing.instance?.active ?? true,
            status:
              patch.instance.status ??
              (targetChanged ? 'unknown' : (existing.instance?.status ?? 'unknown')),
            expiresAt:
              patch.instance.expiresAt !== undefined
                ? patch.instance.expiresAt
                : (existing.instance?.expiresAt ?? null),
            lastProbedAt:
              patch.instance.lastProbedAt !== undefined
                ? patch.instance.lastProbedAt
                : (targetChanged ? null : (existing.instance?.lastProbedAt ?? null)),
            probeLatencyMs:
              patch.instance.probeLatencyMs !== undefined
                ? patch.instance.probeLatencyMs
                : (targetChanged ? null : (existing.instance?.probeLatencyMs ?? null)),
            probeMessage:
              patch.instance.probeMessage !== undefined
                ? patch.instance.probeMessage
                : (targetChanged ? null : (existing.instance?.probeMessage ?? null)),
            allowedInNetworkPolicy: targetChanged
              ? false
              : (patch.instance.allowedInNetworkPolicy ??
                existing.instance?.allowedInNetworkPolicy ??
                false),
          };
        }
      }

      const nextDetection =
        patch.instanceDetection === null
          ? null
          : patch.instanceDetection !== undefined
            ? patch.instanceDetection
            : (existing.instanceDetection ?? null);

      const updatedRows = await db
        .update(challenges)
        .set({
          title: patch.title !== undefined ? patch.title.trim() : existing.title,
          category: patch.category ?? existing.category,
          difficulty: patch.difficulty ?? existing.difficulty,
          points: patch.points ?? existing.points,
          status: patch.status ?? existing.status,
          source: patch.source !== undefined ? patch.source.trim() : existing.source,
          description:
            patch.description !== undefined ? patch.description.trim() : existing.description,
          notes: patch.notes !== undefined ? patch.notes.trim() : existing.notes,
          flagFormat:
            patch.flagFormat !== undefined ? patch.flagFormat.trim() : existing.flagFormat,
          submittedFlag:
            patch.submittedFlag !== undefined
              ? patch.submittedFlag.trim()
              : existing.submittedFlag,
          instance: nextInstance
            ? (stripPotentialSecrets(nextInstance) as unknown as Record<string, unknown>)
            : null,
          instanceDetection: nextDetection
            ? (stripPotentialSecrets(nextDetection) as unknown as Record<string, unknown>)
            : null,
          updatedAt: new Date(),
        })
        .where(eq(challenges.id, id))
        .returning();

      const files = await db
        .select()
        .from(challengeFiles)
        .where(eq(challengeFiles.challengeId, id))
        .orderBy(challengeFiles.uploadedAt);

      return mapChallengeRow(updatedRows[0], files);
    } catch (error) {
      throw sanitizeDbError('challenges.update', error);
    }
  }

  public async adoptLegacyChallenge(
    challengeId: string,
    localOwnerId: string
  ): Promise<Challenge | null> {
    if (!SAFE_ID_REGEX.test(challengeId) || !localOwnerId.trim()) return null;
    try {
      await db
        .update(challenges)
        .set({ ownerId: localOwnerId.trim(), updatedAt: new Date() })
        .where(and(eq(challenges.id, challengeId), isNull(challenges.ownerId)));
      return this.getById(challengeId);
    } catch (error) {
      throw sanitizeDbError('challenges.adoptLegacyChallenge', error);
    }
  }

  public async adoptLegacyChallengesForLocalOwner(localOwnerId: string): Promise<number> {
    const clean = localOwnerId.trim();
    if (!clean) return 0;
    try {
      const updated = await db
        .update(challenges)
        .set({ ownerId: clean, updatedAt: new Date() })
        .where(isNull(challenges.ownerId))
        .returning({ id: challenges.id });
      return updated.length;
    } catch (error) {
      throw sanitizeDbError('challenges.adoptLegacyChallengesForLocalOwner', error);
    }
  }

  public async delete(id: string): Promise<boolean> {
    if (!SAFE_ID_REGEX.test(id)) return false;
    try {
      const deleted = await db
        .delete(challenges)
        .where(eq(challenges.id, id))
        .returning({ id: challenges.id });
      if (deleted.length === 0) return false;
      const workspaceDir = this.resolveWorkspaceDir(id);
      await fs.rm(workspaceDir, { recursive: true, force: true });
      return true;
    } catch (error) {
      throw sanitizeDbError('challenges.delete', error);
    }
  }

  public async attachFile(challengeId: string, file: StoredFileInput): Promise<ChallengeFile> {
    if (!SAFE_ID_REGEX.test(challengeId)) throw new Error('Invalid challenge identifier');
    if (file.buffer.byteLength === 0) throw new Error('Uploaded file cannot be empty');
    if (file.buffer.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error('Uploaded file exceeds the 25 MB limit');
    }

    const existing = await this.getById(challengeId);
    if (!existing) throw new Error('Challenge not found');

    const workspaceDir = await this.ensureChallengeWorkspace(challengeId);
    const fileId = `file_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const safeOriginal = sanitizeFilename(file.originalName);
    const storedName = `${fileId}_${safeOriginal}`;
    const targetPath = this.resolveSafeFilePath(workspaceDir, storedName);
    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');

    await fs.writeFile(targetPath, file.buffer);
    const now = new Date();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(challengeFiles).values({
          id: fileId,
          challengeId,
          originalName: safeOriginal,
          storedName,
          sizeBytes: file.buffer.byteLength,
          mimeType: file.mimeType || 'application/octet-stream',
          sha256,
          uploadedAt: now,
        });
        await tx.update(challenges).set({ updatedAt: now }).where(eq(challenges.id, challengeId));
      });
    } catch (error) {
      await fs.rm(targetPath, { force: true });
      throw sanitizeDbError('challenges.attachFile', error);
    }

    return {
      id: fileId,
      originalName: safeOriginal,
      storedName,
      sizeBytes: file.buffer.byteLength,
      mimeType: file.mimeType || 'application/octet-stream',
      sha256,
      uploadedAt: now.toISOString(),
    };
  }

  public async removeFile(challengeId: string, fileId: string): Promise<boolean> {
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(fileId)) return false;
    try {
      const removed = await db.transaction(async (tx) => {
        const deleted = await tx
          .delete(challengeFiles)
          .where(and(eq(challengeFiles.challengeId, challengeId), eq(challengeFiles.id, fileId)))
          .returning();
        if (deleted.length === 0) return null;
        await tx
          .update(challenges)
          .set({ updatedAt: new Date() })
          .where(eq(challenges.id, challengeId));
        return deleted[0];
      });
      if (!removed) return false;
      const workspaceDir = this.resolveWorkspaceDir(challengeId);
      const filePath = this.resolveSafeFilePath(workspaceDir, removed.storedName);
      await fs.rm(filePath, { force: true });
      return true;
    } catch (error) {
      throw sanitizeDbError('challenges.removeFile', error);
    }
  }

  public async resolveFileDownload(
    challengeId: string,
    fileId: string
  ): Promise<{ file: ChallengeFile; absolutePath: string } | null> {
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(fileId)) return null;
    const challenge = await this.getById(challengeId);
    if (!challenge) return null;
    const file = challenge.files.find((f) => f.id === fileId);
    if (!file) return null;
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
    if (!challenge) return null;
    return this.ensureChallengeWorkspace(challengeId);
  }

  private resolveWorkspaceDir(challengeId: string): string {
    if (!SAFE_ID_REGEX.test(challengeId)) throw new Error('Invalid challenge identifier');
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
}
