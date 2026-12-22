import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ArchitectureOverviewResponse,
  Challenge,
  ModelsCatalogueResponse,
  OpenCodeWorkspaceResponse,
} from '../../shared/types.js';
import { ChallengeDetailPanel } from '../../src/components/ChallengeDetailPanel.js';
import { OpenCodePanel } from '../../src/components/OpenCodePanel.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createChallengesRouter } from '../routes/challengesRouter.js';
import { createOpenCodeRouter } from '../routes/openCodeRouter.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { OpenCodeService } from './OpenCodeService.js';

function makeChallengeFixture(): Challenge {
  return {
    id: 'chal_stage6_ui',
    title: 'Stage 6 OpenCode RSA Helper',
    category: 'Cryptography',
    difficulty: 'medium',
    points: 200,
    status: 'in_progress',
    source: 'Authorized Lab',
    description: 'Inspect cipher.txt inside workspace.',
    notes: '',
    flagFormat: 'picoCTF{...}',
    submittedFlag: '',
    files: [],
    createdAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
  };
}

describe('Stage 6 — Optional OpenCode Integration, Confinement, Approval & Cascade Cleanup', () => {
  it('degrades gracefully when OpenCode is unavailable or disabled without impacting Stages 1-5', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage6-fallback-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
    await openCodeStore.init();

    try {
      const challenge = await store.create({
        ownerId: 'alice',
        title: 'Offline Cipher Check',
        category: 'Cryptography',
        difficulty: 'easy',
        points: 100,
        description: 'Decode cipher.txt',
      });

      const unavailableService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: 'http://127.0.0.1:59999',
        cliPath: 'nonexistent-opencode-binary-test',
        cliRunner: async () => ({ stdout: '', stderr: 'not found', exitCode: 127 }),
      });

      const auth = { authenticated: true, ownerId: 'alice', via: 'bearer-token' as const };
      const ws = await unavailableService.getWorkspace(challenge.id, auth, true);
      assert.equal(ws.status.enabled, true);
      assert.equal(ws.status.available, false);
      assert.equal(ws.status.mode, 'unavailable');
      assert.equal(ws.status.aiCommandExecutionEnabled, false);
      assert.equal(ws.status.autoApplyDisabled, true);

      const session = await unavailableService.createSession({
        challengeId: challenge.id,
        auth,
      });
      assert.equal(session.status, 'fallback');
      assert.equal(session.secretsExcluded, true);

      const reply = await unavailableService.sendMessage({
        challengeId: challenge.id,
        sessionId: session.sessionId,
        auth,
        prompt: 'Check workspace artifacts',
      });
      assert.match(reply.assistantMessage.content, /unavailable/i);
      assert.equal(reply.createdProposals.length, 0);

      const disabledService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: false,
      });
      const disabledStatus = await disabledService.getHealthStatus(true);
      assert.equal(disabledStatus.enabled, false);
      assert.equal(disabledStatus.available, false);
      assert.equal(disabledStatus.mode, 'disabled');
      assert.equal(disabledStatus.autoApplyDisabled, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('connects to OpenCode HTTP server, strips secrets, streams responses, confines paths, enforces human patch approval, persists across restart, and enforces 401/403 + cascade deletion', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage6-full-'));
    const capturedPrompts: string[] = [];
    const capturedAuthHeaders: string[] = [];

    const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
    const prevOpenCodePassword = process.env.OPENCODE_PASSWORD;
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-supersecret-openrouter-value';
    process.env.OPENCODE_PASSWORD = 'oc-secret-key-for-server';

    // Mock local OpenCode HTTP daemon
    const mockOpenCodeServer = http.createServer((req, res) => {
      if (req.url === '/global/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ healthy: true, version: '0.9.test' }));
        return;
      }

      if (req.url?.startsWith('/session?') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'remote_oc_sess_1' }));
        return;
      }

      if (req.url?.includes('/message') && req.method === 'POST') {
        capturedAuthHeaders.push(String(req.headers.authorization || ''));
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            parts?: Array<{ text?: string }>;
          };
          const promptText = body.parts?.[0]?.text ?? '';
          capturedPrompts.push(promptText);

          // Simulate OpenCode suggesting unsafe escapes alongside a valid workspace script
          const reply = [
            'Prepared a helper script and inspected cipher.txt.',
            '',
            'FILE: ../../etc/passwd',
            '```text',
            'blocked-escape',
            '```',
            '',
            'FILE: .env.local',
            '```text',
            'blocked-env',
            '```',
            '',
            'FILE: scripts/decode.py',
            '```python',
            'print("decoded preview")',
            '```',
            '',
            'FILE: notes/reject_me.txt',
            '```text',
            'temporary draft',
            '```',
          ].join('\n');

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              model: 'opencode-local-coder',
              parts: [{ type: 'text', text: reply }],
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockOpenCodeServer.listen(0, '127.0.0.1', () => resolve()));
    const ocAddr = mockOpenCodeServer.address();
    assert.ok(ocAddr && typeof ocAddr === 'object');
    const mockOpenCodeUrl = `http://127.0.0.1:${ocAddr.port}`;

    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    const access = new TerminalAccessController({ authRequired: true, nodeEnv: 'test' });
    const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
      authRequired: true,
    });
    await terminalService.init();

    const runManager = new AgentRunManager(tmpDir);
    await runManager.init();
    const usageLedger = new ModelUsageLedger(tmpDir);
    await usageLedger.init();
    const stage5Store = new Stage5WorkspaceStore(tmpDir);
    await stage5Store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
    await openCodeStore.init();

    const openCodeService = new OpenCodeService({
      store,
      openCodeStore,
      stage5Store,
      enabled: true,
      serverUrl: mockOpenCodeUrl,
      password: 'oc-secret-key-for-server',
    });

    const registry = new ProviderRegistry();
    const aliceToken = access.issueScopedBearerToken('alice');
    const bobToken = access.issueScopedBearerToken('bob');

    const app = express();
    app.use(express.json());
    app.use(
      '/api/challenges',
      createChallengesRouter(store, access, {
        stage5Store,
        runManager,
        usageLedger,
        terminalService,
        openCodeStore,
      })
    );
    app.use('/api/opencode', createOpenCodeRouter(openCodeService, access));
    app.use(
      '/api/system',
      createSystemRouter(store, registry, terminalService.getPolicy(), openCodeService)
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Unauthenticated access rejected with 401
      const unauthStatus = await fetch(`${base}/api/opencode/status`);
      assert.equal(unauthStatus.status, 401);

      // 2. Create challenge for Alice with leaked secret string inside description to test secret redaction
      const createRes = await fetch(`${base}/api/challenges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          title: 'OpenCode Workspace Lab',
          category: 'Cryptography',
          difficulty: 'medium',
          points: 200,
          description:
            'Inspect workspace cipher using sk-or-v1-supersecret-openrouter-value (should be redacted).',
        }),
      });
      assert.equal(createRes.status, 201);
      const { challenge } = (await createRes.json()) as { challenge: Challenge };

      // Attach a workspace artifact
      const wsDir = await store.resolveWorkspacePath(challenge.id);
      assert.ok(wsDir);
      await fs.writeFile(path.join(wsDir, 'cipher.txt'), '48656c6c6f', 'utf-8');

      // 3. System architecture includes OpenCode status without secrets
      const archRes = await fetch(`${base}/api/system/architecture`);
      assert.equal(archRes.status, 200);
      const archJson = (await archRes.json()) as ArchitectureOverviewResponse;
      assert.match(archJson.stage, /B345T 44/);
      assert.equal(archJson.sandboxPolicy.commandExecutionEnabled, false);
      assert.equal(archJson.openCode?.available, true);
      assert.equal(archJson.openCode?.mode, 'http-server');
      assert.equal(archJson.openCode?.autoApplyDisabled, true);
      assert.doesNotMatch(JSON.stringify(archJson), /oc-secret-key-for-server/);

      // 4. Create OpenCode session
      const sessRes = await fetch(`${base}/api/opencode/${challenge.id}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({ title: 'Decoder Draft' }),
      });
      assert.equal(sessRes.status, 201);
      const { session } = (await sessRes.json()) as {
        session: { sessionId: string; remoteSessionId?: string; status: string };
      };
      assert.equal(session.remoteSessionId, 'remote_oc_sess_1');
      assert.equal(session.status, 'active');

      // 5. Stream message to OpenCode -> verify redaction, SSE events, path blocking, and pending proposal
      const streamRes = await fetch(
        `${base}/api/opencode/${challenge.id}/sessions/${session.sessionId}/messages/stream`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ prompt: 'Draft scripts/decode.py inside /workspace' }),
        }
      );
      assert.equal(streamRes.status, 200);
      const sseBody = await streamRes.text();
      assert.match(sseBody, /event: chunk/);
      assert.match(sseBody, /event: done/);

      // Secret redaction check on outbound prompt
      assert.equal(capturedPrompts.length, 1);
      assert.doesNotMatch(capturedPrompts[0], /sk-or-v1-supersecret-openrouter-value/);
      assert.match(capturedPrompts[0], /\[REDACTED(?:_SECRET)?\]/);
      assert.equal(
        capturedAuthHeaders[0],
        'Basic ' + Buffer.from('opencode:oc-secret-key-for-server').toString('base64')
      );

      // Verify unsafe paths were blocked and valid files were NOT auto-written yet
      const wsAfterMsg = await fetch(`${base}/api/opencode/${challenge.id}`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(wsAfterMsg.status, 200);
      const wsJson = (await wsAfterMsg.json()) as OpenCodeWorkspaceResponse;
      assert.equal(wsJson.sessions[0].messages.length, 2);
      assert.ok(
        wsJson.sessions[0].messages[1].warnings.some((w) => /traversal|outside|Protected/i.test(w))
      );
      assert.equal(wsJson.sessions[0].proposals.length, 1);
      const proposal = wsJson.sessions[0].proposals[0];
      assert.equal(proposal.status, 'pending');
      assert.equal(proposal.autoApplyDisabled, true);
      assert.equal(proposal.changes.length, 2); // decode.py + reject_me.txt only!

      await assert.rejects(fs.access(path.join(wsDir, 'scripts/decode.py')));

      // 6. Cross-user access denied (Bob 403)
      const bobGet = await fetch(`${base}/api/opencode/${challenge.id}`, {
        headers: { Authorization: `Bearer ${bobToken}` },
      });
      assert.equal(bobGet.status, 403);

      const bobApprove = await fetch(
        `${base}/api/opencode/${challenge.id}/proposals/${proposal.proposalId}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobToken}` },
          body: JSON.stringify({}),
        }
      );
      assert.equal(bobApprove.status, 403);

      // 7. Approve proposal explicitly -> writes files inside confined workspace + records Stage 5 timeline
      const approveRes = await fetch(
        `${base}/api/opencode/${challenge.id}/proposals/${proposal.proposalId}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ decisionNote: 'Reviewed decoder script' }),
        }
      );
      assert.equal(approveRes.status, 200);
      const approveData = (await approveRes.json()) as {
        proposal: { status: string };
        appliedFiles: string[];
      };
      assert.equal(approveData.proposal.status, 'approved');
      assert.deepEqual(approveData.appliedFiles, ['scripts/decode.py', 'notes/reject_me.txt']);

      const writtenPy = await fs.readFile(path.join(wsDir, 'scripts/decode.py'), 'utf-8');
      assert.match(writtenPy, /decoded preview/);

      // Re-approving returns 409 conflict
      const doubleApprove = await fetch(
        `${base}/api/opencode/${challenge.id}/proposals/${proposal.proposalId}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({}),
        }
      );
      assert.equal(doubleApprove.status, 409);

      // 8. Persistence across store/service restart
      const restartedStore = new OpenCodeWorkspaceStore(tmpDir);
      await restartedStore.init();
      const restartedRecord = await restartedStore.getRecord('alice', challenge.id);
      assert.equal(restartedRecord.sessions.length, 1);
      assert.equal(restartedRecord.sessions[0].proposals[0].status, 'approved');

      // 9. Seed Stage 4/5/2 records and verify DELETE /api/challenges/:id cascades cleanly
      await stage5Store.mutateRecord('alice', challenge.id, (rec) => {
        rec.hypotheses.push({
          hypothesisId: 'hyp_del',
          challengeId: challenge.id,
          description: 'Cleanup check',
          supportingEvidenceIds: [],
          contradictingEvidenceIds: [],
          confidence: 'low',
          status: 'proposed',
          createdBy: 'user',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });
      await runManager.createRun({
        runId: 'run_cascade_1',
        ownerId: 'alice',
        challengeId: challenge.id,
        challengeTitle: challenge.title,
        taskCategory: 'cryptography',
        status: 'completed',
        phase: 'completed',
        requestedModel: 'auto',
        includeFiles: true,
        maxOutputTokens: 1000,
        selectedSpecialists: ['challenge_analyst'],
        skippedSpecialists: [],
        tasks: [],
        evidence: [],
        contradictions: [],
        events: [],
        limits: runManager.getDefaultRunLimits(),
        usageSummary: {
          runId: 'run_cascade_1',
          totalCalls: 0,
          maxCallsBudget: 8,
          actualPromptTokens: 0,
          actualCompletionTokens: 0,
          actualTotalTokens: 0,
          estimatedPromptTokensTotal: 0,
          hasProviderReportedCost: false,
          providerReportedCostUsd: null,
          estimatedCostUsd: null,
          undocumentedPricingCalls: 0,
          usdCeiling: null,
          freeOnlyDefault: true,
          modelsUsed: [],
        },
        sandboxInventory: {
          activeDriver: 'preview-sandbox',
          networkMode: 'offline',
          aiCommandExecutionEnabled: false,
          workspaceFileCount: 1,
          analyzedFiles: [],
          terminalHistoryCount: 0,
        },
        report: null,
        warnings: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const delRes = await fetch(`${base}/api/challenges/${challenge.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(delRes.status, 200);

      assert.equal((await openCodeStore.getRecord('alice', challenge.id)).sessions.length, 0);
      assert.equal((await stage5Store.getRecord('alice', challenge.id)).hypotheses.length, 0);
      assert.equal(await runManager.getRun('run_cascade_1'), null);
    } finally {
      if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
      if (prevOpenCodePassword === undefined) delete process.env.OPENCODE_PASSWORD;
      else process.env.OPENCODE_PASSWORD = prevOpenCodePassword;

      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => mockOpenCodeServer.close(() => resolve()));
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports OpenCode CLI fallback with stripped secrets, permission deny env, and proposal rejection', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage6-cli-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
    await openCodeStore.init();

    const capturedEnvs: Array<Record<string, string>> = [];
    const prevKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-cli-must-not-leak';

    try {
      const challenge = await store.create({
        ownerId: 'alice',
        title: 'CLI Mode Test',
        category: 'Reverse Engineering',
        difficulty: 'easy',
        points: 100,
        description: 'Inspect target.c',
      });

      const cliService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: '',
        cliPath: 'opencode',
        cliRunner: async (params) => {
          capturedEnvs.push(params.env);
          if (params.args.includes('--version')) {
            return { stdout: 'opencode 0.8.5\n', stderr: '', exitCode: 0 };
          }
          return {
            stdout: JSON.stringify({
              content: 'Draft script:\n\nFILE: solver.py\n```python\nprint("hi")\n```',
            }),
            stderr: '',
            exitCode: 0,
          };
        },
      });

      const auth = { authenticated: true, ownerId: 'alice', via: 'bearer-token' as const };
      const status = await cliService.getHealthStatus(true);
      assert.equal(status.available, true);
      assert.equal(status.mode, 'cli');
      assert.equal(status.version, 'opencode 0.8.5');

      const session = await cliService.createSession({ challengeId: challenge.id, auth });
      const msg = await cliService.sendMessage({
        challengeId: challenge.id,
        sessionId: session.sessionId,
        auth,
        prompt: 'Write solver.py',
      });
      assert.equal(msg.createdProposals.length, 1);

      // Verify child CLI process env stripped server secrets & denied bash
      assert.ok(capturedEnvs.length >= 2);
      for (const env of capturedEnvs) {
        assert.equal(env.OPENROUTER_API_KEY, undefined);
        assert.equal(env.TERMINAL_ACCESS_TOKEN, undefined);
        assert.equal(env.OPENCODE_PASSWORD, undefined);
        assert.match(env.OPENCODE_PERMISSION || '', /"bash":"deny"/);
      }

      // Explicitly reject proposal -> solver.py must never be written to workspace
      const rej = await cliService.rejectProposal({
        challengeId: challenge.id,
        proposalId: msg.createdProposals[0].proposalId,
        auth,
        decisionNote: 'Not needed',
      });
      assert.equal(rej.proposal.status, 'rejected');

      const wsDir = await store.resolveWorkspacePath(challenge.id);
      assert.ok(wsDir);
      await assert.rejects(fs.access(path.join(wsDir, 'solver.py')));
    } finally {
      if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevKey;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-syncs Stage 4 orchestration findings into Stage 5 EvidenceWorkspaceService on load', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage6-autosync-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();
      const runManager = new AgentRunManager(tmpDir);
      await runManager.init();

      const auth = { authenticated: true, ownerId: 'alice', via: 'bearer-token' as const };
      const challenge = await store.create({
        ownerId: 'alice',
        title: 'Auto Sync Challenge',
        category: 'Forensics',
        difficulty: 'easy',
        points: 100,
        description: 'Inspect artifact header.',
      });

      await runManager.createRun({
        runId: 'run_autosync_1',
        ownerId: 'alice',
        challengeId: challenge.id,
        challengeTitle: challenge.title,
        taskCategory: 'digital_forensics',
        status: 'completed',
        phase: 'completed',
        requestedModel: 'auto',
        includeFiles: true,
        maxOutputTokens: 1200,
        selectedSpecialists: ['challenge_analyst'],
        skippedSpecialists: [],
        tasks: [],
        evidence: [
          {
            id: 'ev_auto_1',
            runId: 'run_autosync_1',
            challengeId: challenge.id,
            specialistRole: 'challenge_analyst',
            taskId: 'task_1',
            kind: 'observation',
            claim: 'ELF header confirmed via workspace metadata.',
            confidence: 'high',
            confidenceBasis: 'Workspace file analysis.',
            sources: [{ sourceType: 'workspace_file', refId: 'sample.elf', label: 'sample.elf' }],
            verifiedByTaskIds: [],
            contradictsIds: [],
            createdAt: new Date().toISOString(),
          },
        ],
        contradictions: [],
        events: [],
        limits: runManager.getDefaultRunLimits(),
        usageSummary: {
          runId: 'run_autosync_1',
          totalCalls: 1,
          maxCallsBudget: 8,
          actualPromptTokens: 20,
          actualCompletionTokens: 10,
          actualTotalTokens: 30,
          estimatedPromptTokensTotal: 20,
          hasProviderReportedCost: false,
          providerReportedCostUsd: null,
          estimatedCostUsd: 0,
          undocumentedPricingCalls: 0,
          usdCeiling: null,
          freeOnlyDefault: true,
          modelsUsed: ['free-model'],
        },
        sandboxInventory: {
          activeDriver: 'preview-sandbox',
          networkMode: 'offline',
          aiCommandExecutionEnabled: false,
          workspaceFileCount: 1,
          analyzedFiles: [],
          terminalHistoryCount: 0,
        },
        report: null,
        warnings: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const evService = new EvidenceWorkspaceService({
        store,
        workspaceStore: wsStore,
        runManager,
      });

      const workspace = await evService.getWorkspace(challenge.id, auth);
      assert.equal(workspace.items.length, 1);
      assert.equal(workspace.items[0].id, 'ev_auto_1');
      assert.match(workspace.items[0].claim, /ELF header confirmed/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders Stage 6 OpenCodePanel and ChallengeDetailPanel OpenCode tab safely across states', () => {
    const challenge = makeChallengeFixture();

    const loadingHtml = renderToStaticMarkup(
      React.createElement(OpenCodePanel, {
        challenge,
        initialLoading: true,
      })
    );
    assert.match(loadingHtml, /Probing optional OpenCode workspace assistant/);

    const fixture: OpenCodeWorkspaceResponse = {
      challengeId: challenge.id,
      status: {
        enabled: true,
        available: true,
        mode: 'http-server',
        serverUrl: 'http://127.0.0.1:4096',
        version: '0.9.1',
        reason: 'Connected to local OpenCode HTTP server.',
        aiCommandExecutionEnabled: false,
        autoApplyDisabled: true,
        checkedAt: '2026-12-12T10:00:00.000Z',
      },
      activeSessionId: 'oc_1',
      sessions: [
        {
          sessionId: 'oc_1',
          challengeId: challenge.id,
          title: 'Decoder Session',
          status: 'active',
          workspaceScope: `/workspace (${challenge.id})`,
          secretsExcluded: true,
          messages: [
            {
              id: 'ocm_1',
              sessionId: 'oc_1',
              challengeId: challenge.id,
              role: 'assistant',
              content: 'Proposed helper script scripts/solve.py.',
              proposalIds: ['prop_1'],
              warnings: [],
              createdAt: '2026-12-12T10:01:00.000Z',
            },
          ],
          proposals: [
            {
              proposalId: 'prop_1',
              sessionId: 'oc_1',
              challengeId: challenge.id,
              messageId: 'ocm_1',
              title: 'Create /workspace/scripts/solve.py',
              summary: 'Helper script',
              status: 'pending',
              autoApplyDisabled: true,
              changes: [
                {
                  changeId: 'chg_1',
                  filePath: 'scripts/solve.py',
                  action: 'create',
                  diffPreview: '--- /dev/null\n+++ b/scripts/solve.py\n+print(42)',
                  newContent: 'print(42)',
                  sizeBytes: 9,
                },
              ],
              createdAt: '2026-12-12T10:01:00.000Z',
            },
          ],
          createdAt: '2026-12-12T10:00:00.000Z',
          updatedAt: '2026-12-12T10:01:00.000Z',
        },
      ],
    };

    const popHtml = renderToStaticMarkup(
      React.createElement(OpenCodePanel, {
        challenge,
        initialData: fixture,
        initialLoading: false,
      })
    );
    assert.match(popHtml, /Connected \(http-server\)/);
    assert.match(popHtml, /Create \/workspace\/scripts\/solve\.py/);
    assert.match(popHtml, /Approve &amp; Apply to \/workspace/);

    const archFixture: ArchitectureOverviewResponse = {
      stage: 'Stage 6',
      persistence: { driver: 'local-json-filesystem', durableAcrossRestarts: true },
      providers: [],
      models: [],
      agentRoles: [],
      sandboxPolicy: {
        stageStatus: 'manual_sandbox_active',
        activeDriver: 'preview-sandbox',
        workspaceIsolated: true,
        networkRestricted: true,
        networkMode: 'offline',
        requireUserApprovalForAI: true,
        maxCommandTimeoutMs: 15000,
        maxOutputBytes: 262144,
        commandExecutionEnabled: false,
        manualTerminalEnabled: true,
      },
      openCode: fixture.status,
    };
    const catFixture: ModelsCatalogueResponse = {
      models: [],
      totalCount: 0,
      filteredCount: 0,
      limit: 50,
      offset: 0,
      freeOnlyDefault: true,
      lastUpdatedAt: null,
      stale: false,
      providers: [],
    };
    const noop = async () => {};
    const detailHtml = renderToStaticMarkup(
      React.createElement(ChallengeDetailPanel, {
        challenge,
        architecture: archFixture,
        modelsCatalogue: catFixture,
        executionMode: 'guided',
        selectedModelId: 'auto',
        initialWorkspaceTab: 'opencode',
        onAnalyze: noop,
        onBack: () => {},
        onEdit: () => {},
        onUpdate: noop,
        onDelete: noop,
        onUploadFile: noop,
        onDeleteFile: noop,
      })
    );
    assert.match(detailHtml, /OpenCode Assistant/);
    assert.match(detailHtml, /Probing optional OpenCode workspace assistant|OpenCode Local Workspace Assistant/);
  });

  it('recovers automatically across sidecar restarts, recreates stale remote sessions on 404, and reports 401 Basic Auth errors safely', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage6-reconnect-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
    await openCodeStore.init();

    const prevKService = process.env.K_SERVICE;
    process.env.K_SERVICE = 'picoctf-agent-lab';

    try {
      const challenge = await store.create({
        ownerId: 'alice',
        title: 'Sidecar Recovery Check',
        category: 'Reverse Engineering',
        difficulty: 'medium',
        points: 200,
        description: 'Test sidecar restart and Basic Auth diagnostics.',
      });
      const auth = { authenticated: true, ownerId: 'alice', via: 'bearer-token' as const };

      // 1. 401 Basic Auth rejection on sidecar reports clear diagnostic without leaking password
      const secretPass = 'super-secret-sidecar-pass-999';
      const authRejectService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: 'http://127.0.0.1:4096',
        password: secretPass,
        retryDelayMs: 0,
        fetchFn: async () => new Response('Unauthorized', { status: 401 }),
      });

      const authErrHealth = await authRejectService.getHealthStatus(true);
      assert.equal(authErrHealth.available, false);
      assert.equal(authErrHealth.runtimeEnvironment, 'cloud-run');
      assert.match(authErrHealth.reason, /OPENCODE_PASSWORD/i);
      assert.match(authErrHealth.reason, /HTTP Basic Authentication/i);
      assert.doesNotMatch(authErrHealth.reason, new RegExp(secretPass));

      // 2. Startup delay / negative cache recovery + 503 transient restart + 404 stale session recreation
      let sidecarHealthy = false;
      let createSessionCount = 0;
      let messageAttempts = 0;
      let capturedBasicHeader = '';

      const recoveringService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: 'http://127.0.0.1:4096',
        password: secretPass,
        retryDelayMs: 0,
        fetchFn: async (input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          capturedBasicHeader = headers.get('Authorization') || capturedBasicHeader;

          if (url.endsWith('/global/health') || url.endsWith('/health')) {
            if (!sidecarHealthy) {
              throw new Error('connect ECONNREFUSED 127.0.0.1:4096');
            }
            return new Response(JSON.stringify({ healthy: true, version: '2.5.1' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/session?') && init?.method === 'POST') {
            createSessionCount += 1;
            return new Response(JSON.stringify({ id: `oc_remote_${createSessionCount}` }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (url.includes('/message') && init?.method === 'POST') {
            messageAttempts += 1;
            // First message call hits transient 503 during sidecar restart, then succeeds
            if (messageAttempts === 1) {
              return new Response('Service Unavailable', { status: 503 });
            }
            // Third message call hits 404 because sidecar restarted and dropped remoteSessionId oc_remote_1
            if (url.includes('/oc_remote_1/message') && messageAttempts === 3) {
              return new Response('Session not found', { status: 404 });
            }
            return new Response(
              JSON.stringify({
                model: 'opencode-sidecar',
                parts: [{ type: 'text', text: `Recovered reply #${messageAttempts}` }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          return new Response('Not Found', { status: 404 });
        },
      });

      // Initially unreachable (caches available: false)
      const initialHealth = await recoveringService.getHealthStatus(true);
      assert.equal(initialHealth.available, false);

      // Sidecar finishes starting: createSession immediately recovers without waiting 15s cache TTL
      sidecarHealthy = true;
      const session = await recoveringService.createSession({
        challengeId: challenge.id,
        auth,
      });
      assert.equal(session.status, 'active');
      assert.equal(session.remoteSessionId, 'oc_remote_1');

      const healthAfterRecovery = await recoveringService.getHealthStatus(false);
      assert.equal(healthAfterRecovery.available, true);
      assert.match(healthAfterRecovery.reason, /Cloud Run OpenCode sidecar/i);
      assert.equal(
        capturedBasicHeader,
        `Basic ${Buffer.from(`opencode:${secretPass}`).toString('base64')}`
      );

      // Message 1: experiences transient 503 and retries automatically
      const msg1 = await recoveringService.sendMessage({
        challengeId: challenge.id,
        sessionId: session.sessionId,
        auth,
        prompt: 'Inspect workspace',
      });
      assert.match(msg1.assistantMessage.content, /Recovered reply #2/);

      // Message 2: stale oc_remote_1 returns 404 after sidecar restart -> recreates oc_remote_2 & succeeds
      const msg2 = await recoveringService.sendMessage({
        challengeId: challenge.id,
        sessionId: session.sessionId,
        auth,
        prompt: 'Continue after restart',
      });
      assert.match(msg2.assistantMessage.content, /Recovered reply #4/);
      assert.equal(msg2.session.remoteSessionId, 'oc_remote_2');
      assert.equal(createSessionCount, 2);
    } finally {
      if (prevKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevKService;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
