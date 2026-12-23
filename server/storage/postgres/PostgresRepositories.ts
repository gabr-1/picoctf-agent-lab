import { and, desc, eq } from 'drizzle-orm';
import type {
  AssistantConversation,
  AssistantMessage,
  BuilderProjectRecord,
  PublicDualTaskResult,
  PublicSolveResult,
} from '../../../shared/types.js';
import { db, sanitizeDbError } from '../../../src/db/index.ts';
import {
  assistantConversations,
  assistantMessages,
  projects,
  solveRuns,
  taskHistory,
  userPreferences,
  users,
  workspaceMetadata,
} from '../../../src/db/schema.ts';
import type {
  AssistantConversationRepository,
  PersistedSolveRecord,
  PersistedTaskRecord,
  ProjectRepository,
  SolveRunRepository,
  TaskHistoryRepository,
  UserPreferencesRecord,
  UserRecord,
  UserRepository,
  WorkspaceMetadataRecord,
  WorkspaceMetadataRepository,
} from '../../interfaces/repositories.js';

const SECRET_KEY_PATTERN = /(api[_-]?key|password|secret|access[_-]?token|private[_-]?key|bearer)/i;

/**
 * Defense-in-depth sanitizer ensuring secrets/tokens are never persisted in JSONB records.
 */
export function stripPotentialSecrets<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripPotentialSecrets(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key) && key !== 'hasApiKey' && key !== 'hasDefault') {
      continue;
    }
    out[key] = stripPotentialSecrets(val);
  }
  return out as T;
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString();
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

export class PostgresUserRepository implements UserRepository {
  public async upsertUser(input: {
    uid: string;
    email: string;
    displayName?: string | null;
  }): Promise<UserRecord> {
    try {
      const now = new Date();
      const rows = await db
        .insert(users)
        .values({
          uid: input.uid,
          email: input.email,
          displayName: input.displayName ?? null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: users.uid,
          set: {
            email: input.email,
            displayName: input.displayName ?? null,
            updatedAt: now,
          },
        })
        .returning();
      const row = rows[0];
      return {
        id: row.id,
        uid: row.uid,
        email: row.email,
        displayName: row.displayName,
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      };
    } catch (error) {
      throw sanitizeDbError('upsertUser', error);
    }
  }

  public async getByUid(uid: string): Promise<UserRecord | null> {
    try {
      const rows = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.id,
        uid: row.uid,
        email: row.email,
        displayName: row.displayName,
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      };
    } catch (error) {
      throw sanitizeDbError('getByUid', error);
    }
  }

  public async getPreferencesByUid(uid: string): Promise<UserPreferencesRecord | null> {
    try {
      const rows = await db
        .select({
          theme: userPreferences.theme,
          compactMode: userPreferences.compactMode,
          reduceMotion: userPreferences.reduceMotion,
          notifyOnComplete: userPreferences.notifyOnComplete,
          autoExpandTechnicalDetails: userPreferences.autoExpandTechnicalDetails,
          updatedAt: userPreferences.updatedAt,
        })
        .from(userPreferences)
        .innerJoin(users, eq(userPreferences.userId, users.id))
        .where(eq(users.uid, uid))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      const theme: UserPreferencesRecord['theme'] =
        row.theme === 'dark' || row.theme === 'system' || row.theme === 'high-contrast'
          ? row.theme
          : 'dark';
      return {
        theme,
        compactMode: row.compactMode,
        reduceMotion: row.reduceMotion,
        notifyOnComplete: row.notifyOnComplete,
        autoExpandTechnicalDetails: row.autoExpandTechnicalDetails,
        updatedAt: toIso(row.updatedAt),
      };
    } catch (error) {
      throw sanitizeDbError('getPreferencesByUid', error);
    }
  }

  public async savePreferencesByUid(
    uid: string,
    email: string,
    prefs: Omit<UserPreferencesRecord, 'updatedAt'>
  ): Promise<UserPreferencesRecord> {
    try {
      return await db.transaction(async (tx) => {
        const now = new Date();
        const userRows = await tx
          .insert(users)
          .values({ uid, email, updatedAt: now })
          .onConflictDoUpdate({
            target: users.uid,
            set: { email, updatedAt: now },
          })
          .returning();
        const userRow = userRows[0];
        const saved = await tx
          .insert(userPreferences)
          .values({
            userId: userRow.id,
            theme: prefs.theme,
            compactMode: prefs.compactMode,
            reduceMotion: prefs.reduceMotion,
            notifyOnComplete: prefs.notifyOnComplete,
            autoExpandTechnicalDetails: prefs.autoExpandTechnicalDetails,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: {
              theme: prefs.theme,
              compactMode: prefs.compactMode,
              reduceMotion: prefs.reduceMotion,
              notifyOnComplete: prefs.notifyOnComplete,
              autoExpandTechnicalDetails: prefs.autoExpandTechnicalDetails,
              updatedAt: now,
            },
          })
          .returning();
        const row = saved[0];
        return {
          theme: prefs.theme,
          compactMode: row.compactMode,
          reduceMotion: row.reduceMotion,
          notifyOnComplete: row.notifyOnComplete,
          autoExpandTechnicalDetails: row.autoExpandTechnicalDetails,
          updatedAt: toIso(row.updatedAt),
        };
      });
    } catch (error) {
      throw sanitizeDbError('savePreferencesByUid', error);
    }
  }
}

export class PostgresProjectRepository implements ProjectRepository {
  public async listProjects(ownerId?: string): Promise<BuilderProjectRecord[]> {
    try {
      const rows = ownerId
        ? await db
            .select()
            .from(projects)
            .where(eq(projects.ownerId, ownerId))
            .orderBy(desc(projects.updatedAt))
        : await db.select().from(projects).orderBy(desc(projects.updatedAt));
      return rows.map((row) => ({
        ...(row.metadata as Partial<BuilderProjectRecord>),
        id: row.id,
        ownerId: row.ownerId,
        platform: 'builder' as const,
        title: row.title,
        description: row.description,
        category: row.category as BuilderProjectRecord['category'],
        template: row.template as BuilderProjectRecord['template'],
        techStack: row.techStack,
        buildStatus: row.buildStatus as BuilderProjectRecord['buildStatus'],
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      })) as BuilderProjectRecord[];
    } catch (error) {
      throw sanitizeDbError('listProjects', error);
    }
  }

  public async getProjectById(projectId: string): Promise<BuilderProjectRecord | null> {
    try {
      const rows = await db
        .select()
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        ...(row.metadata as Partial<BuilderProjectRecord>),
        id: row.id,
        ownerId: row.ownerId,
        platform: 'builder' as const,
        title: row.title,
        description: row.description,
        category: row.category as BuilderProjectRecord['category'],
        template: row.template as BuilderProjectRecord['template'],
        techStack: row.techStack,
        buildStatus: row.buildStatus as BuilderProjectRecord['buildStatus'],
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      } as BuilderProjectRecord;
    } catch (error) {
      throw sanitizeDbError('getProjectById', error);
    }
  }

  public async upsertProject(project: BuilderProjectRecord): Promise<BuilderProjectRecord> {
    try {
      const safeMeta = stripPotentialSecrets(project) as unknown as Record<string, unknown>;
      const createdAt = project.createdAt ? new Date(project.createdAt) : new Date();
      const updatedAt = project.updatedAt ? new Date(project.updatedAt) : new Date();
      const summary = project.lastTaskStatus ? `Last task: ${project.lastTaskStatus}` : '';
      await db
        .insert(projects)
        .values({
          id: project.id,
          ownerId: project.ownerId,
          title: project.title,
          description: project.description ?? '',
          category: project.category ?? 'NEW_PROJECT',
          template: project.template ?? 'web',
          techStack: Array.isArray(project.techStack) ? project.techStack : [],
          buildStatus: project.buildStatus ?? 'files_generated_untested',
          verificationSummary: summary,
          rootPathLabel: `data/workspaces/projects/${project.id}/`,
          metadata: safeMeta,
          createdAt,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: projects.id,
          set: {
            title: project.title,
            description: project.description ?? '',
            category: project.category ?? 'NEW_PROJECT',
            template: project.template ?? 'web',
            techStack: Array.isArray(project.techStack) ? project.techStack : [],
            buildStatus: project.buildStatus ?? 'files_generated_untested',
            verificationSummary: summary,
            metadata: safeMeta,
            updatedAt,
          },
        });
      return project;
    } catch (error) {
      throw sanitizeDbError('upsertProject', error);
    }
  }

  public async deleteProject(projectId: string): Promise<boolean> {
    try {
      const deleted = await db
        .delete(projects)
        .where(eq(projects.id, projectId))
        .returning({ id: projects.id });
      return deleted.length > 0;
    } catch (error) {
      throw sanitizeDbError('deleteProject', error);
    }
  }
}

export class PostgresTaskHistoryRepository implements TaskHistoryRepository {
  public async listTasks(): Promise<PersistedTaskRecord[]> {
    try {
      const rows = await db
        .select()
        .from(taskHistory)
        .orderBy(desc(taskHistory.createdAt));
      return rows.map((row) => ({
        ownerId: row.ownerId,
        cancelled: row.cancelled,
        publicResult: row.publicResult as unknown as PublicDualTaskResult,
      }));
    } catch (error) {
      throw sanitizeDbError('listTasks', error);
    }
  }

  public async getTaskById(taskId: string): Promise<PersistedTaskRecord | null> {
    try {
      const rows = await db
        .select()
        .from(taskHistory)
        .where(eq(taskHistory.id, taskId))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        ownerId: row.ownerId,
        cancelled: row.cancelled,
        publicResult: row.publicResult as unknown as PublicDualTaskResult,
      };
    } catch (error) {
      throw sanitizeDbError('getTaskById', error);
    }
  }

  public async upsertTask(record: PersistedTaskRecord): Promise<void> {
    try {
      const pr = stripPotentialSecrets(record.publicResult);
      const mode = pr.mode ?? 'BUILD';
      const platform =
        mode === 'BUILD' ? 'builder' : mode === 'SOLVE' ? 'ctf' : 'shared';
      await db
        .insert(taskHistory)
        .values({
          id: pr.taskId,
          ownerId: record.ownerId,
          mode,
          platform,
          workspaceId: pr.workspaceId ?? null,
          title: pr.title,
          status: pr.status,
          cancelled: Boolean(record.cancelled),
          publicResult: pr as unknown as Record<string, unknown>,
          createdAt: pr.startedAt ? new Date(pr.startedAt) : new Date(),
          updatedAt: pr.updatedAt ? new Date(pr.updatedAt) : new Date(),
        })
        .onConflictDoUpdate({
          target: taskHistory.id,
          set: {
            mode,
            platform,
            workspaceId: pr.workspaceId ?? null,
            title: pr.title,
            status: pr.status,
            cancelled: Boolean(record.cancelled),
            publicResult: pr as unknown as Record<string, unknown>,
            updatedAt: pr.updatedAt ? new Date(pr.updatedAt) : new Date(),
          },
        });
    } catch (error) {
      throw sanitizeDbError('upsertTask', error);
    }
  }

  public async deleteByWorkspaceId(workspaceId: string): Promise<number> {
    try {
      const deleted = await db
        .delete(taskHistory)
        .where(eq(taskHistory.workspaceId, workspaceId))
        .returning({ id: taskHistory.id });
      return deleted.length;
    } catch (error) {
      throw sanitizeDbError('deleteByWorkspaceId', error);
    }
  }
}

export class PostgresSolveRunRepository implements SolveRunRepository {
  public async listSolveRuns(): Promise<PersistedSolveRecord[]> {
    try {
      const rows = await db
        .select()
        .from(solveRuns)
        .orderBy(desc(solveRuns.createdAt));
      return rows.map((row) => ({
        ownerId: row.ownerId,
        cancelled: row.cancelled,
        publicResult: row.publicResult as unknown as PublicSolveResult,
      }));
    } catch (error) {
      throw sanitizeDbError('listSolveRuns', error);
    }
  }

  public async getSolveRunById(solveId: string): Promise<PersistedSolveRecord | null> {
    try {
      const rows = await db
        .select()
        .from(solveRuns)
        .where(eq(solveRuns.id, solveId))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        ownerId: row.ownerId,
        cancelled: row.cancelled,
        publicResult: row.publicResult as unknown as PublicSolveResult,
      };
    } catch (error) {
      throw sanitizeDbError('getSolveRunById', error);
    }
  }

  public async upsertSolveRun(record: PersistedSolveRecord): Promise<void> {
    try {
      const pr = stripPotentialSecrets(record.publicResult);
      await db
        .insert(solveRuns)
        .values({
          id: pr.solveId,
          ownerId: record.ownerId,
          challengeId: pr.challengeId,
          status: pr.status,
          outcome: pr.outcome,
          cancelled: Boolean(record.cancelled),
          publicResult: pr as unknown as Record<string, unknown>,
          createdAt: pr.startedAt ? new Date(pr.startedAt) : new Date(),
          updatedAt: pr.updatedAt ? new Date(pr.updatedAt) : new Date(),
        })
        .onConflictDoUpdate({
          target: solveRuns.id,
          set: {
            status: pr.status,
            outcome: pr.outcome,
            cancelled: Boolean(record.cancelled),
            publicResult: pr as unknown as Record<string, unknown>,
            updatedAt: pr.updatedAt ? new Date(pr.updatedAt) : new Date(),
          },
        });
    } catch (error) {
      throw sanitizeDbError('upsertSolveRun', error);
    }
  }

  public async deleteByChallengeId(challengeId: string): Promise<number> {
    try {
      const deleted = await db
        .delete(solveRuns)
        .where(eq(solveRuns.challengeId, challengeId))
        .returning({ id: solveRuns.id });
      return deleted.length;
    } catch (error) {
      throw sanitizeDbError('deleteByChallengeId', error);
    }
  }
}

export class PostgresWorkspaceMetadataRepository implements WorkspaceMetadataRepository {
  public async get<T = Record<string, unknown>>(
    metadataType: string,
    scopeKey: string
  ): Promise<WorkspaceMetadataRecord<T> | null> {
    try {
      const rows = await db
        .select()
        .from(workspaceMetadata)
        .where(
          and(
            eq(workspaceMetadata.metadataType, metadataType),
            eq(workspaceMetadata.scopeKey, scopeKey)
          )
        )
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        platform: row.platform as WorkspaceMetadataRecord['platform'],
        metadataType: row.metadataType,
        scopeKey: row.scopeKey,
        ownerId: row.ownerId,
        workspaceId: row.workspaceId,
        payload: row.payload as T,
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      };
    } catch (error) {
      throw sanitizeDbError('workspaceMetadata.get', error);
    }
  }

  public async listByType<T = Record<string, unknown>>(
    metadataType: string
  ): Promise<WorkspaceMetadataRecord<T>[]> {
    try {
      const rows = await db
        .select()
        .from(workspaceMetadata)
        .where(eq(workspaceMetadata.metadataType, metadataType))
        .orderBy(desc(workspaceMetadata.updatedAt));
      return rows.map((row) => ({
        platform: row.platform as WorkspaceMetadataRecord['platform'],
        metadataType: row.metadataType,
        scopeKey: row.scopeKey,
        ownerId: row.ownerId,
        workspaceId: row.workspaceId,
        payload: row.payload as T,
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      }));
    } catch (error) {
      throw sanitizeDbError('workspaceMetadata.listByType', error);
    }
  }

  public async upsert<T = Record<string, unknown>>(input: {
    platform: 'builder' | 'ctf' | 'opencode' | 'shared';
    metadataType: string;
    scopeKey: string;
    ownerId?: string | null;
    workspaceId: string;
    payload: T;
  }): Promise<void> {
    try {
      const now = new Date();
      const safePayload = stripPotentialSecrets(input.payload) as Record<string, unknown>;
      await db
        .insert(workspaceMetadata)
        .values({
          platform: input.platform,
          metadataType: input.metadataType,
          scopeKey: input.scopeKey,
          ownerId: input.ownerId ?? null,
          workspaceId: input.workspaceId,
          payload: safePayload,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [workspaceMetadata.metadataType, workspaceMetadata.scopeKey],
          set: {
            platform: input.platform,
            ownerId: input.ownerId ?? null,
            workspaceId: input.workspaceId,
            payload: safePayload,
            updatedAt: now,
          },
        });
    } catch (error) {
      throw sanitizeDbError('workspaceMetadata.upsert', error);
    }
  }

  public async delete(metadataType: string, scopeKey: string): Promise<boolean> {
    try {
      const deleted = await db
        .delete(workspaceMetadata)
        .where(
          and(
            eq(workspaceMetadata.metadataType, metadataType),
            eq(workspaceMetadata.scopeKey, scopeKey)
          )
        )
        .returning({ id: workspaceMetadata.id });
      return deleted.length > 0;
    } catch (error) {
      throw sanitizeDbError('workspaceMetadata.delete', error);
    }
  }

  public async deleteByWorkspace(
    metadataType: string,
    workspaceId: string,
    ownerId?: string
  ): Promise<number> {
    try {
      const condition = ownerId
        ? and(
            eq(workspaceMetadata.metadataType, metadataType),
            eq(workspaceMetadata.workspaceId, workspaceId),
            eq(workspaceMetadata.ownerId, ownerId)
          )
        : and(
            eq(workspaceMetadata.metadataType, metadataType),
            eq(workspaceMetadata.workspaceId, workspaceId)
          );
      const deleted = await db
        .delete(workspaceMetadata)
        .where(condition)
        .returning({ id: workspaceMetadata.id });
      return deleted.length;
    } catch (error) {
      throw sanitizeDbError('workspaceMetadata.deleteByWorkspace', error);
    }
  }
}

export class PostgresAssistantConversationRepository implements AssistantConversationRepository {
  public async listConversations(ownerId?: string): Promise<AssistantConversation[]> {
    try {
      const convRows = ownerId
        ? await db
            .select()
            .from(assistantConversations)
            .where(eq(assistantConversations.ownerId, ownerId))
            .orderBy(desc(assistantConversations.updatedAt))
        : await db
            .select()
            .from(assistantConversations)
            .orderBy(desc(assistantConversations.updatedAt));
      if (convRows.length === 0) return [];
      const allMsgs = await db.select().from(assistantMessages).orderBy(assistantMessages.createdAt);
      const msgMap = new Map<string, AssistantMessage[]>();
      for (const m of allMsgs) {
        const list = msgMap.get(m.conversationId) ?? [];
        list.push({
          id: m.id,
          role: m.role as AssistantMessage['role'],
          content: m.content,
          createdAt: toIso(m.createdAt),
          ...(m.modelLabel ? { modelLabel: m.modelLabel } : {}),
          ...(m.modelId ? { modelId: m.modelId } : {}),
          ...(m.providerId ? { providerId: m.providerId } : {}),
          ...(m.fallbackUsed !== null ? { fallbackUsed: m.fallbackUsed } : {}),
          ...(m.streamed !== null ? { streamed: m.streamed } : {}),
          ...(m.error ? { error: m.error } : {}),
          ...(m.status ? { status: m.status as AssistantMessage['status'] } : {}),
        });
        msgMap.set(m.conversationId, list);
      }
      return convRows.map((c) => ({
        id: c.id,
        title: c.title,
        messages: msgMap.get(c.id) ?? [],
        createdAt: toIso(c.createdAt),
        updatedAt: toIso(c.updatedAt),
      }));
    } catch (error) {
      throw sanitizeDbError('listConversations', error);
    }
  }

  public async getConversation(id: string): Promise<AssistantConversation | null> {
    try {
      const rows = await db
        .select()
        .from(assistantConversations)
        .where(eq(assistantConversations.id, id))
        .limit(1);
      const c = rows[0];
      if (!c) return null;
      const msgs = await db
        .select()
        .from(assistantMessages)
        .where(eq(assistantMessages.conversationId, c.id))
        .orderBy(assistantMessages.createdAt);
      return {
        id: c.id,
        title: c.title,
        messages: msgs.map((m) => ({
          id: m.id,
          role: m.role as AssistantMessage['role'],
          content: m.content,
          createdAt: toIso(m.createdAt),
          ...(m.modelLabel ? { modelLabel: m.modelLabel } : {}),
          ...(m.modelId ? { modelId: m.modelId } : {}),
          ...(m.providerId ? { providerId: m.providerId } : {}),
          ...(m.fallbackUsed !== null ? { fallbackUsed: m.fallbackUsed } : {}),
          ...(m.streamed !== null ? { streamed: m.streamed } : {}),
          ...(m.error ? { error: m.error } : {}),
          ...(m.status ? { status: m.status as AssistantMessage['status'] } : {}),
        })),
        createdAt: toIso(c.createdAt),
        updatedAt: toIso(c.updatedAt),
      };
    } catch (error) {
      throw sanitizeDbError('getConversation', error);
    }
  }

  public async upsertConversation(
    conv: AssistantConversation,
    ownerId = 'local-dev'
  ): Promise<void> {
    try {
      await db.transaction(async (tx) => {
        await tx
          .insert(assistantConversations)
          .values({
            id: conv.id,
            ownerId,
            title: conv.title,
            createdAt: conv.createdAt ? new Date(conv.createdAt) : new Date(),
            updatedAt: conv.updatedAt ? new Date(conv.updatedAt) : new Date(),
          })
          .onConflictDoUpdate({
            target: assistantConversations.id,
            set: {
              title: conv.title,
              updatedAt: conv.updatedAt ? new Date(conv.updatedAt) : new Date(),
            },
          });

        for (const msg of conv.messages) {
          await tx
            .insert(assistantMessages)
            .values({
              id: msg.id,
              conversationId: conv.id,
              role: msg.role,
              content: msg.content,
              modelLabel: msg.modelLabel ?? null,
              modelId: msg.modelId ?? null,
              providerId: msg.providerId ?? null,
              fallbackUsed: msg.fallbackUsed ?? null,
              streamed: msg.streamed ?? null,
              error: msg.error ?? null,
              status: msg.status ?? null,
              createdAt: msg.createdAt ? new Date(msg.createdAt) : new Date(),
            })
            .onConflictDoUpdate({
              target: assistantMessages.id,
              set: {
                content: msg.content,
                modelLabel: msg.modelLabel ?? null,
                modelId: msg.modelId ?? null,
                providerId: msg.providerId ?? null,
                fallbackUsed: msg.fallbackUsed ?? null,
                streamed: msg.streamed ?? null,
                error: msg.error ?? null,
                status: msg.status ?? null,
              },
            });
        }
      });
    } catch (error) {
      throw sanitizeDbError('upsertConversation', error);
    }
  }

  public async deleteConversation(id: string): Promise<boolean> {
    try {
      const deleted = await db
        .delete(assistantConversations)
        .where(eq(assistantConversations.id, id))
        .returning({ id: assistantConversations.id });
      return deleted.length > 0;
    } catch (error) {
      throw sanitizeDbError('deleteConversation', error);
    }
  }
}
