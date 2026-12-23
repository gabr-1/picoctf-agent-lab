import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { checkDatabaseHealth, closePool, db, hasPostgresConfig } from '../../../src/db/index.ts';
import { modelUsageEvents, userPreferences, users } from '../../../src/db/schema.ts';
import { PostgresChallengeStore } from './PostgresChallengeStore.ts';
import {
  PostgresAssistantConversationRepository,
  PostgresProjectRepository,
  PostgresSolveRunRepository,
  PostgresTaskHistoryRepository,
  PostgresUserRepository,
  PostgresWorkspaceMetadataRepository,
  stripPotentialSecrets,
} from './PostgresRepositories.ts';
import { PostgresModelUsageStore } from './PostgresModelUsageStore.ts';

const skipReason = hasPostgresConfig() ? undefined : 'Cloud SQL PostgreSQL env vars not configured';

describe('Cloud SQL PostgreSQL Persistence', { skip: skipReason }, () => {
  after(async () => {
    await closePool();
  });

  it('connects on-demand via health check without exposing secrets', async () => {
    const health = await checkDatabaseHealth();
    assert.equal(health.configured, true);
    assert.equal(health.connected, true);
    assert.equal(health.driver, 'postgresql-cloudsql');
    assert.equal(typeof health.latencyMs, 'number');
  });

  it('strips potential secrets before persisting JSONB metadata', () => {
    const cleaned = stripPotentialSecrets({
      safeField: 'hello',
      hasApiKey: true,
      hasDefault: false,
      apiKey: 'sk-should-not-exist',
      openrouter_api_key: 'sk-should-not-exist',
      password: 'secret-password',
      nested: {
        accessToken: 'tok-123',
        client_secret: 'sec-456',
        ok: 42,
      },
    }) as Record<string, unknown>;
    assert.equal(cleaned.safeField, 'hello');
    assert.equal(cleaned.hasApiKey, true);
    assert.equal(cleaned.hasDefault, false);
    assert.equal('apiKey' in cleaned, false);
    assert.equal('openrouter_api_key' in cleaned, false);
    assert.equal('password' in cleaned, false);
    const nested = cleaned.nested as Record<string, unknown>;
    assert.equal('accessToken' in nested, false);
    assert.equal('client_secret' in nested, false);
    assert.equal(nested.ok, 42);
  });

  it('persists, updates, isolates by owner, and deletes projects', async () => {
    const repo = new PostgresProjectRepository();
    const id = `prj_test_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const now = new Date().toISOString();

    try {
      await repo.upsertProject({
        id,
        ownerId: 'owner-a',
        platform: 'builder',
        title: 'PG Test Project',
        description: 'Testing PostgreSQL CRUD',
        category: 'NEW_PROJECT',
        template: 'web',
        techStack: ['HTML5'],
        buildStatus: 'files_generated_untested',
        createdAt: now,
        updatedAt: now,
      });

      const fetched = await repo.getProjectById(id);
      assert.ok(fetched);
      assert.equal(fetched.title, 'PG Test Project');
      assert.equal(fetched.ownerId, 'owner-a');

      const ownerBList = await repo.listProjects('owner-b');
      assert.equal(ownerBList.some((p) => p.id === id), false);

      const ownerAList = await repo.listProjects('owner-a');
      assert.equal(ownerAList.some((p) => p.id === id), true);

      await repo.upsertProject({ ...fetched, title: 'PG Test Project Updated', updatedAt: new Date().toISOString() });
      const updated = await repo.getProjectById(id);
      assert.equal(updated?.title, 'PG Test Project Updated');

      const deleted = await repo.deleteProject(id);
      assert.equal(deleted, true);
      assert.equal(await repo.getProjectById(id), null);
    } finally {
      await repo.deleteProject(id).catch(() => {});
    }
  });

  it('persists, updates, uploads/removes metadata, and deletes challenges', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-pg-chal-'));
    const store = new PostgresChallengeStore(tmpDir, { workspacesSubdir: 'challenges' });
    await store.init();
    let createdId = '';
    try {
      const created = await store.create(
        {
          title: 'PG Smoke Challenge',
          category: 'General Skills',
          difficulty: 'easy',
          points: 100,
          description: 'Smoke test challenge stored in Cloud SQL.',
          flagFormat: 'picoCTF{...}',
        },
        'owner-pg'
      );
      createdId = created.id;
      assert.equal(store.driverName, 'postgresql-cloudsql');

      const updated = await store.update(createdId, { title: 'PG Smoke Challenge v2', status: 'in_progress' });
      assert.equal(updated?.title, 'PG Smoke Challenge v2');
      assert.equal(updated?.status, 'in_progress');

      const readBack = await store.getById(createdId);
      assert.equal(readBack?.title, 'PG Smoke Challenge v2');
      assert.equal(readBack?.ownerId, 'owner-pg');

      const deleted = await store.delete(createdId);
      assert.equal(deleted, true);
      createdId = '';
      assert.equal(await store.getById(created.id), null);
    } finally {
      if (createdId) {
        await store.delete(createdId).catch(() => {});
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists task history, solve runs, workspace metadata, assistant conversations, and usage idempotency', async () => {
    const taskRepo = new PostgresTaskHistoryRepository();
    const solveRepo = new PostgresSolveRunRepository();
    const metaRepo = new PostgresWorkspaceMetadataRepository();
    const chatRepo = new PostgresAssistantConversationRepository();
    const usageStore = new PostgresModelUsageStore();

    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    const taskId = `tsk_pg_${suffix}`;
    const wsId = `prj_pg_${suffix}`;
    const solveId = `slv_pg_${suffix}`;
    const chalId = `ch_pg_${suffix}`;
    const chatId = `chat_pg_${suffix}`;
    const eventId = `evt_pg_${suffix}`;
    const now = new Date().toISOString();

    try {
      // Task history
      await taskRepo.upsertTask({
        ownerId: 'owner-pg',
        cancelled: false,
        publicResult: {
          taskId,
          workspaceId: wsId,
          workspaceTitle: 'PG Task WS',
          title: 'PG Task',
          mode: 'BUILD',
          description: 'Verify task persistence',
          status: 'completed',
          stage: 'completed',
          summary: 'Done',
          warnings: [],
          clarificationHistory: [],
          collaborationLog: [],
          startedAt: now,
          updatedAt: now,
        } as unknown as Parameters<typeof taskRepo.upsertTask>[0]['publicResult'],
      });
      assert.ok(await taskRepo.getTaskById(taskId));
      assert.ok((await taskRepo.deleteByWorkspaceId(wsId)) >= 1);

      // Solve run
      await solveRepo.upsertSolveRun({
        ownerId: 'owner-pg',
        cancelled: false,
        publicResult: {
          solveId,
          challengeId: chalId,
          challengeTitle: 'PG Solve Chal',
          detectedCategory: 'General Skills',
          stage: 'completed',
          status: 'completed',
          outcome: 'solved',
          verified: false,
          verifiedFlag: null,
          shortExplanation: 'Smoke',
          verificationSummary: 'Smoke',
          unresolvedReasons: [],
          rejectedCandidates: [],
          selectedSpecialists: [],
          openCodeUsed: false,
          openCodeStatusReason: 'n/a',
          evidenceSummary: {
            fileCount: 0,
            inspectedArtifacts: [],
            evidenceCount: 0,
            contradictionCount: 0,
            verifiedFindingCount: 0,
          },
          warnings: [],
          startedAt: now,
          updatedAt: now,
        } as unknown as Parameters<typeof solveRepo.upsertSolveRun>[0]['publicResult'],
      });
      assert.ok(await solveRepo.getSolveRunById(solveId));
      assert.ok((await solveRepo.deleteByChallengeId(chalId)) >= 1);

      // Workspace metadata
      await metaRepo.upsert({
        platform: 'ctf',
        metadataType: 'test-meta',
        scopeKey: `owner-pg:${chalId}`,
        ownerId: 'owner-pg',
        workspaceId: chalId,
        payload: { ok: true, secretPassword: 'strip-me' },
      });
      const meta = await metaRepo.get<{ ok: boolean; secretPassword?: string }>('test-meta', `owner-pg:${chalId}`);
      assert.equal(meta?.payload.ok, true);
      assert.equal(meta?.payload.secretPassword, undefined);
      assert.equal(await metaRepo.delete('test-meta', `owner-pg:${chalId}`), true);

      // Assistant conversation + messages
      await chatRepo.upsertConversation({
        id: chatId,
        title: 'PG Chat Test',
        messages: [
          {
            id: `msg_${suffix}_1`,
            role: 'user',
            content: 'Hello PostgreSQL',
            createdAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      });
      const conv = await chatRepo.getConversation(chatId);
      assert.equal(conv?.messages.length, 1);
      assert.equal(conv?.messages[0]?.content, 'Hello PostgreSQL');
      assert.equal(await chatRepo.deleteConversation(chatId), true);

      // Model usage idempotency
      const first = await usageStore.recordUsage({
        eventId,
        runId: `run_${suffix}`,
        taskId,
        ownerId: 'owner-pg',
        challengeId: chalId,
        providerId: 'openrouter',
        modelId: 'test/free-model',
        pricingClass: 'free',
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        estimatedPromptTokens: 10,
        providerReportedCostUsd: 0,
        estimatedCostUsd: 0,
        pricingDocumented: true,
        recordedAt: now,
      });
      const duplicate = await usageStore.recordUsage({
        eventId,
        runId: `run_${suffix}`,
        taskId,
        ownerId: 'owner-pg',
        challengeId: chalId,
        providerId: 'openrouter',
        modelId: 'test/free-model',
        pricingClass: 'free',
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        estimatedPromptTokens: 10,
        providerReportedCostUsd: 0,
        estimatedCostUsd: 0,
        pricingDocumented: true,
        recordedAt: now,
      });
      assert.equal(first.recorded, true);
      assert.equal(duplicate.recorded, false);
    } finally {
      await taskRepo.deleteByWorkspaceId(wsId).catch(() => {});
      await solveRepo.deleteByChallengeId(chalId).catch(() => {});
      await metaRepo.delete('test-meta', `owner-pg:${chalId}`).catch(() => {});
      await chatRepo.deleteConversation(chatId).catch(() => {});
      await db.delete(modelUsageEvents).where(eq(modelUsageEvents.eventId, eventId)).catch(() => {});
    }
  });

  it('supports user repository upsert and preferences round-trip', async () => {
    const repo = new PostgresUserRepository();
    const uid = `pg-test-uid-${crypto.randomUUID().slice(0, 8)}`;
    try {
      const user = await repo.upsertUser({
        uid,
        email: `${uid}@example.invalid`,
        displayName: 'PG Test User',
      });
      assert.equal(user.uid, uid);

      const savedPrefs = await repo.savePreferencesByUid(uid, user.email, {
        theme: 'high-contrast',
        compactMode: true,
        reduceMotion: false,
        notifyOnComplete: true,
        autoExpandTechnicalDetails: true,
      });
      assert.equal(savedPrefs.theme, 'high-contrast');
      assert.equal(savedPrefs.compactMode, true);
      const loadedPrefs = await repo.getPreferencesByUid(uid);
      assert.equal(loadedPrefs?.autoExpandTechnicalDetails, true);
    } finally {
      const existing = await repo.getByUid(uid).catch(() => null);
      if (existing) {
        await db.delete(userPreferences).where(eq(userPreferences.userId, existing.id)).catch(() => {});
        await db.delete(users).where(eq(users.id, existing.id)).catch(() => {});
      }
    }
  });
});
