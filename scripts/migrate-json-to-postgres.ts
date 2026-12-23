import fs from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { closePool, db, hasPostgresConfig } from '../src/db/index.ts';
import {
  agentRuns,
  assistantConversations,
  assistantMessages,
  challengeFiles,
  challenges,
  modelUsageEvents,
  projects,
  solveRuns,
  taskHistory,
  workspaceMetadata,
} from '../src/db/schema.ts';
import { stripPotentialSecrets } from '../server/storage/postgres/PostgresRepositories.ts';
import type {
  AssistantConversation,
  BuilderProjectRecord,
  Challenge,
  CtfAcquisitionSummary,
} from '../shared/types.js';
import type { AgentRun, ModelUsageRecord } from '../server/interfaces/orchestration.js';
import type { PersistedSolveRecord, PersistedTaskRecord } from '../server/interfaces/repositories.js';
import type { Stage5WorkspaceRecord } from '../server/storage/Stage5WorkspaceStore.js';
import type { OpenCodeWorkspaceRecord } from '../server/storage/OpenCodeWorkspaceStore.js';

async function readJsonArrayIfExists<T>(filePath: string): Promise<{ exists: boolean; items: T[] }> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    return { exists: true, items: Array.isArray(parsed) ? (parsed as T[]) : [] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, items: [] };
    }
    throw err;
  }
}

async function migrate(): Promise<void> {
  if (!hasPostgresConfig()) {
    throw new Error('Cloud SQL SQL_* environment variables must be set before running migration.');
  }

  const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR || './data');
  const summary: Record<string, { source: number; migrated: number }> = {};

  await db.transaction(async (tx) => {
    // 1. Challenges + challenge_files
    const chalFile = await readJsonArrayIfExists<Challenge>(path.join(dataDir, 'challenges.json'));
    let chalCount = 0;
    let fileCount = 0;
    let totalSourceFiles = 0;
    for (const c of chalFile.items) {
      if (!c?.id || !c?.title) continue;
      await tx
        .insert(challenges)
        .values({
          id: c.id,
          ownerId: c.ownerId ?? null,
          title: c.title,
          category: c.category,
          difficulty: c.difficulty,
          points: c.points ?? 0,
          status: c.status ?? 'unsolved',
          source: c.source ?? 'Authorized Lab',
          description: c.description ?? '',
          notes: c.notes ?? '',
          flagFormat: c.flagFormat ?? 'picoCTF{...}',
          submittedFlag: c.submittedFlag ?? '',
          instance: c.instance ? (stripPotentialSecrets(c.instance) as unknown as Record<string, unknown>) : null,
          instanceDetection: c.instanceDetection
            ? (stripPotentialSecrets(c.instanceDetection) as unknown as Record<string, unknown>)
            : null,
          createdAt: c.createdAt ? new Date(c.createdAt) : new Date(),
          updatedAt: c.updatedAt ? new Date(c.updatedAt) : new Date(),
        })
        .onConflictDoNothing({ target: challenges.id });
      chalCount += 1;

      for (const f of c.files ?? []) {
        totalSourceFiles += 1;
        await tx
          .insert(challengeFiles)
          .values({
            id: f.id,
            challengeId: c.id,
            originalName: f.originalName,
            storedName: f.storedName,
            sizeBytes: f.sizeBytes,
            mimeType: f.mimeType || 'application/octet-stream',
            sha256: f.sha256,
            uploadedAt: f.uploadedAt ? new Date(f.uploadedAt) : new Date(),
          })
          .onConflictDoNothing({ target: challengeFiles.id });
        fileCount += 1;
      }
    }
    summary.challenges = { source: chalFile.items.length, migrated: chalCount };
    summary.challenge_files = { source: totalSourceFiles, migrated: fileCount };

    // 2. Projects (Builder platform)
    const projFile = await readJsonArrayIfExists<BuilderProjectRecord>(
      path.join(dataDir, 'projects', 'projects.json')
    );
    let projCount = 0;
    for (const p of projFile.items) {
      if (!p?.id || !p?.ownerId) continue;
      await tx
        .insert(projects)
        .values({
          id: p.id,
          ownerId: p.ownerId,
          title: p.title,
          description: p.description ?? '',
          category: p.category ?? 'NEW_PROJECT',
          template: p.template ?? 'web',
          techStack: Array.isArray(p.techStack) ? p.techStack : [],
          buildStatus: p.buildStatus ?? 'ready',
          verificationSummary: p.verificationSummary ?? '',
          rootPathLabel: `data/workspaces/projects/${p.id}/`,
          metadata: stripPotentialSecrets(p) as unknown as Record<string, unknown>,
          createdAt: p.createdAt ? new Date(p.createdAt) : new Date(),
          updatedAt: p.updatedAt ? new Date(p.updatedAt) : new Date(),
        })
        .onConflictDoNothing({ target: projects.id });
      projCount += 1;
    }
    summary.projects = { source: projFile.items.length, migrated: projCount };

    // 3. Dual Task History
    const taskFile = await readJsonArrayIfExists<PersistedTaskRecord>(
      path.join(dataDir, 'dual-tasks', 'tasks.json')
    );
    let taskCount = 0;
    for (const t of taskFile.items) {
      const pr = t?.publicResult;
      if (!pr?.taskId) continue;
      const safePr = stripPotentialSecrets(pr);
      const platform = safePr.mode === 'BUILD' ? 'builder' : safePr.mode === 'SOLVE' ? 'ctf' : 'shared';
      await tx
        .insert(taskHistory)
        .values({
          id: safePr.taskId,
          ownerId: t.ownerId ?? 'local-dev',
          mode: safePr.mode,
          platform,
          workspaceId: safePr.workspaceId ?? null,
          title: safePr.title,
          status: safePr.status,
          cancelled: Boolean(t.cancelled),
          publicResult: safePr as unknown as Record<string, unknown>,
          createdAt: safePr.startedAt ? new Date(safePr.startedAt) : new Date(),
          updatedAt: safePr.updatedAt ? new Date(safePr.updatedAt) : new Date(),
        })
        .onConflictDoNothing({ target: taskHistory.id });
      taskCount += 1;
    }
    summary.task_history = { source: taskFile.items.length, migrated: taskCount };

    // 4. Solve Runs
    const solveFile = await readJsonArrayIfExists<PersistedSolveRecord>(
      path.join(dataDir, 'solve-runs', 'solves.json')
    );
    let solveCount = 0;
    for (const s of solveFile.items) {
      const pr = s?.publicResult;
      if (!pr?.solveId) continue;
      const safePr = stripPotentialSecrets(pr);
      await tx
        .insert(solveRuns)
        .values({
          id: safePr.solveId,
          ownerId: s.ownerId ?? 'local-dev',
          challengeId: safePr.challengeId,
          status: safePr.status,
          outcome: safePr.outcome,
          cancelled: Boolean(s.cancelled),
          publicResult: safePr as unknown as Record<string, unknown>,
          createdAt: safePr.startedAt ? new Date(safePr.startedAt) : new Date(),
          updatedAt: safePr.updatedAt ? new Date(safePr.updatedAt) : new Date(),
        })
        .onConflictDoNothing({ target: solveRuns.id });
      solveCount += 1;
    }
    summary.solve_runs = { source: solveFile.items.length, migrated: solveCount };

    // 5. Agent Runs
    const runFile = await readJsonArrayIfExists<AgentRun>(
      path.join(dataDir, 'agent-runs', 'runs.json')
    );
    let runCount = 0;
    for (const r of runFile.items) {
      if (!r?.runId) continue;
      await tx
        .insert(agentRuns)
        .values({
          id: r.runId,
          ownerId: r.ownerId,
          challengeId: r.challengeId,
          status: r.status,
          phase: r.phase,
          payload: stripPotentialSecrets(r) as unknown as Record<string, unknown>,
          createdAt: r.createdAt ? new Date(r.createdAt) : new Date(),
          updatedAt: r.updatedAt ? new Date(r.updatedAt) : new Date(),
        })
        .onConflictDoNothing({ target: agentRuns.id });
      runCount += 1;
    }
    summary.agent_runs = { source: runFile.items.length, migrated: runCount };

    // 6. Model Usage Events
    const usageFile = await readJsonArrayIfExists<ModelUsageRecord>(
      path.join(dataDir, 'agent-usage', 'usage.json')
    );
    let usageCount = 0;
    for (const u of usageFile.items) {
      if (!u?.eventId) continue;
      await tx
        .insert(modelUsageEvents)
        .values({
          eventId: u.eventId,
          runId: u.runId,
          taskId: u.taskId,
          ownerId: u.ownerId,
          modelId: u.modelId,
          providerId: u.providerId ?? null,
          promptTokens: u.promptTokens ?? null,
          completionTokens: u.completionTokens ?? null,
          totalTokens: u.totalTokens ?? null,
          estimatedPromptTokens: u.estimatedPromptTokens ?? 0,
          providerReportedCostUsd: u.providerReportedCostUsd ?? null,
          estimatedCostUsd: u.estimatedCostUsd ?? null,
          pricingDocumented: Boolean(u.pricingDocumented),
          recordedAt: u.recordedAt ? new Date(u.recordedAt) : new Date(),
          payload: stripPotentialSecrets(u) as unknown as Record<string, unknown>,
        })
        .onConflictDoNothing({ target: modelUsageEvents.eventId });
      usageCount += 1;
    }
    summary.model_usage_events = { source: usageFile.items.length, migrated: usageCount };

    // 7. Workspace Metadata (Stage 5, OpenCode, CTF acquisitions)
    const stage5File = await readJsonArrayIfExists<Stage5WorkspaceRecord>(
      path.join(dataDir, 'stage5', 'workspaces.json')
    );
    const ocFile = await readJsonArrayIfExists<OpenCodeWorkspaceRecord>(
      path.join(dataDir, 'opencode', 'sessions.json')
    );
    const acqFile = await readJsonArrayIfExists<CtfAcquisitionSummary>(
      path.join(dataDir, 'ctf', 'acquisitions.json')
    );
    let metaCount = 0;
    for (const rec of stage5File.items) {
      if (!rec?.challengeId || !rec?.ownerId) continue;
      await tx
        .insert(workspaceMetadata)
        .values({
          platform: 'ctf',
          metadataType: 'stage5_workspace',
          scopeKey: `${rec.ownerId}:${rec.challengeId}`,
          ownerId: rec.ownerId,
          workspaceId: rec.challengeId,
          payload: stripPotentialSecrets(rec) as unknown as Record<string, unknown>,
          createdAt: rec.createdAt ? new Date(rec.createdAt) : new Date(),
          updatedAt: rec.updatedAt ? new Date(rec.updatedAt) : new Date(),
        })
        .onConflictDoNothing({
          target: [workspaceMetadata.metadataType, workspaceMetadata.scopeKey],
        });
      metaCount += 1;
    }
    for (const rec of ocFile.items) {
      if (!rec?.challengeId || !rec?.ownerId) continue;
      await tx
        .insert(workspaceMetadata)
        .values({
          platform: 'opencode',
          metadataType: 'opencode_workspace',
          scopeKey: `${rec.ownerId}:${rec.challengeId}`,
          ownerId: rec.ownerId,
          workspaceId: rec.challengeId,
          payload: stripPotentialSecrets(rec) as unknown as Record<string, unknown>,
          createdAt: rec.createdAt ? new Date(rec.createdAt) : new Date(),
          updatedAt: rec.updatedAt ? new Date(rec.updatedAt) : new Date(),
        })
        .onConflictDoNothing({
          target: [workspaceMetadata.metadataType, workspaceMetadata.scopeKey],
        });
      metaCount += 1;
    }
    for (const rec of acqFile.items) {
      if (!rec?.challengeId) continue;
      await tx
        .insert(workspaceMetadata)
        .values({
          platform: 'ctf',
          metadataType: 'ctf_acquisition',
          scopeKey: rec.challengeId,
          ownerId: null,
          workspaceId: rec.challengeId,
          payload: stripPotentialSecrets(rec) as unknown as Record<string, unknown>,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing({
          target: [workspaceMetadata.metadataType, workspaceMetadata.scopeKey],
        });
      metaCount += 1;
    }
    summary.workspace_metadata = {
      source: stage5File.items.length + ocFile.items.length + acqFile.items.length,
      migrated: metaCount,
    };

    // 8. Assistant Conversations + Messages
    const convFile = await readJsonArrayIfExists<AssistantConversation>(
      path.join(dataDir, 'assistant-conversations.json')
    );
    let convCount = 0;
    let msgCount = 0;
    let totalSourceMsgs = 0;
    for (const c of convFile.items) {
      if (!c?.id) continue;
      await tx
        .insert(assistantConversations)
        .values({
          id: c.id,
          ownerId: 'local-dev',
          title: c.title || 'New conversation',
          createdAt: c.createdAt ? new Date(c.createdAt) : new Date(),
          updatedAt: c.updatedAt ? new Date(c.updatedAt) : new Date(),
        })
        .onConflictDoNothing({ target: assistantConversations.id });
      convCount += 1;

      for (const m of c.messages ?? []) {
        totalSourceMsgs += 1;
        await tx
          .insert(assistantMessages)
          .values({
            id: m.id,
            conversationId: c.id,
            role: m.role,
            content: m.content,
            modelLabel: m.modelLabel ?? null,
            modelId: m.modelId ?? null,
            providerId: m.providerId ?? null,
            fallbackUsed: m.fallbackUsed ?? null,
            streamed: m.streamed ?? null,
            error: m.error ?? null,
            status: m.status ?? null,
            createdAt: m.createdAt ? new Date(m.createdAt) : new Date(),
          })
          .onConflictDoNothing({ target: assistantMessages.id });
        msgCount += 1;
      }
    }
    summary.assistant_conversations = { source: convFile.items.length, migrated: convCount };
    summary.assistant_messages = { source: totalSourceMsgs, migrated: msgCount };
  });

  // Verify live DB row counts after transactional commit (original JSON files remain untouched)
  const counts = await db.execute(sql`
    SELECT 'challenges' AS tbl, count(*)::int AS cnt FROM challenges
    UNION ALL SELECT 'challenge_files', count(*)::int FROM challenge_files
    UNION ALL SELECT 'projects', count(*)::int FROM projects
    UNION ALL SELECT 'task_history', count(*)::int FROM task_history
    UNION ALL SELECT 'solve_runs', count(*)::int FROM solve_runs
    UNION ALL SELECT 'agent_runs', count(*)::int FROM agent_runs
    UNION ALL SELECT 'model_usage_events', count(*)::int FROM model_usage_events
    UNION ALL SELECT 'workspace_metadata', count(*)::int FROM workspace_metadata
    UNION ALL SELECT 'assistant_conversations', count(*)::int FROM assistant_conversations
    UNION ALL SELECT 'assistant_messages', count(*)::int FROM assistant_messages
    UNION ALL SELECT 'users', count(*)::int FROM users
    UNION ALL SELECT 'user_preferences', count(*)::int FROM user_preferences
    ORDER BY tbl;
  `);

  console.log('MIGRATION_SUMMARY:', JSON.stringify(summary, null, 2));
  console.log('DB_COUNTS:', JSON.stringify(counts.rows, null, 2));
  console.log('ORIGINAL_JSON_FILES_PRESERVED: true');
}

migrate()
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
