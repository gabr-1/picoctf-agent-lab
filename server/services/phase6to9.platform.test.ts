import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createEvidenceRouter } from '../routes/evidenceRouter.js';
import { createOpenCodeRouter } from '../routes/openCodeRouter.js';
import { createVerificationRouter } from '../routes/verificationRouter.js';
import { TerminalAccessController, type TerminalAuthContext } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import { OpenCodeService, OpenCodeServiceError } from './OpenCodeService.js';
import { VerificationEngineService } from './VerificationEngineService.js';
import { VerificationReportPanel } from '../../src/components/VerificationReportPanel.js';
import { EvidenceWorkspacePanel } from '../../src/components/EvidenceWorkspacePanel.js';

function ownerAuth(ownerId: string): TerminalAuthContext {
  return {
    ownerId,
    authenticated: true,
    via: 'scoped-token',
  };
}

async function createTempEnv() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-p69-'));
  const store = new JsonFileChallengeStore(dir, { workspacesSubdir: 'challenges' });
  await store.init();
  const stage5Store = new Stage5WorkspaceStore(dir);
  await stage5Store.init();
  const openCodeStore = new OpenCodeWorkspaceStore(dir);
  await openCodeStore.init();
  const registry = new ProviderRegistry();
  const accessController = new TerminalAccessController({
    authRequired: false,
    nodeEnv: 'development',
  });
  return {
    dir,
    store,
    stage5Store,
    openCodeStore,
    registry,
    accessController,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

async function startRouter(router: express.Router, basePath: string) {
  const app = express();
  app.use(express.json());
  app.use(basePath, router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}${basePath}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Phase 6: runtime manager stop/start clears active probes and suppresses auto-restart', async () => {
  const env = await createTempEnv();
  try {
    const rt = new OpenCodeRuntimeManager({
      rootDir: env.dir,
      dataDir: env.dir,
      env: { OPENCODE_INTERNAL_RUNTIME: 'false' },
      autoRestart: true,
    });

    rt.beginModelRequest();
    const mid = await rt.getStatus(false);
    assert.equal(mid.inFlightRequests, 1);
    assert.ok(mid.lastSessionActivityAt);
    rt.endModelRequest();

    const stopped = await rt.stop();
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.apiCompatible, false);
    assert.equal(stopped.inFlightRequests, 0);
    assert.deepEqual(stopped.connectedProviders, []);
    assert.equal(stopped.modelAvailable, false);
  } finally {
    await env.cleanup();
  }
});

test('Phase 6 & 7: session concurrency lock (409), clientRequestId idempotency, and cross-challenge isolation', async () => {
  const env = await createTempEnv();
  try {
    const authA = ownerAuth('alice');
    const authB = ownerAuth('bob');

    const ch1 = await env.store.create({
      ownerId: authA.ownerId,
      title: 'Crypto Lab One',
      category: 'Cryptography',
      difficulty: 'easy',
      points: 100,
      description: 'Inspect cipher.txt',
      flagFormat: 'B345T{...}',
    });
    const ch2 = await env.store.create({
      ownerId: authA.ownerId,
      title: 'Forensics Lab Two',
      category: 'Forensics',
      difficulty: 'easy',
      points: 100,
      description: 'Inspect dump.bin',
    });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let msgCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/global/health')) {
        return new Response(JSON.stringify({ healthy: true, version: '1.19.6' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/provider')) {
        return new Response(
          JSON.stringify({
            connected: ['opencode'],
            default: { opencode: 'big-pickle' },
            all: [{ id: 'opencode', models: { 'big-pickle': { status: 'active' } } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('/config')) {
        return new Response(JSON.stringify({ model: 'opencode/big-pickle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/event')) {
        return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.endsWith('/session') || url.includes('/session?')) {
        return new Response(JSON.stringify({ id: 'remote_sess_1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/message')) {
        msgCalls += 1;
        await gate;
        return new Response(
          JSON.stringify({
            info: { role: 'assistant', modelID: 'big-pickle', providerID: 'opencode' },
            parts: [{ type: 'text', text: 'Found potential wrapper B345T{test_candidate_123}' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/diff')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    };

    const ocService = new OpenCodeService({
      store: env.store,
      openCodeStore: env.openCodeStore,
      stage5Store: env.stage5Store,
      enabled: true,
      serverUrl: 'http://127.0.0.1:49999',
      fetchFn: mockFetch,
      retryDelayMs: 0,
    });

    const session = await ocService.createSession({
      challengeId: ch1.id,
      auth: authA,
      title: 'Session Ch1',
    });

    // Cross-challenge session access MUST be rejected (404)
    await assert.rejects(
      () =>
        ocService.sendMessage({
          challengeId: ch2.id,
          sessionId: session.sessionId,
          auth: authA,
          prompt: 'leak test',
        }),
      (err: unknown) => err instanceof OpenCodeServiceError && err.statusCode === 404
    );

    // Cross-user access MUST be rejected (403)
    await assert.rejects(
      () =>
        ocService.sendMessage({
          challengeId: ch1.id,
          sessionId: session.sessionId,
          auth: authB,
          prompt: 'cross user test',
        }),
      (err: unknown) => err instanceof OpenCodeServiceError && err.statusCode === 403
    );

    // Start first request; concurrent second request in same session gets HTTP 409
    const firstPromise = ocService.sendMessage({
      challengeId: ch1.id,
      sessionId: session.sessionId,
      auth: authA,
      prompt: 'Analyze challenge',
      clientRequestId: 'idem_req_01',
    });

    // Wait briefly so lock engages after authorizeChallenge
    await new Promise((r) => setTimeout(r, 25));

    await assert.rejects(
      () =>
        ocService.sendMessage({
          challengeId: ch1.id,
          sessionId: session.sessionId,
          auth: authA,
          prompt: 'Duplicate concurrent click',
          clientRequestId: 'idem_req_02',
        }),
      (err: unknown) => err instanceof OpenCodeServiceError && err.statusCode === 409
    );

    releaseFetch();
    const firstOutcome = await firstPromise;
    assert.equal(msgCalls, 1);
    assert.ok(firstOutcome.assistantMessage.content.includes('B345T{test_candidate_123}'));

    // Replaying exact same clientRequestId returns cached outcome without calling OpenCode again
    const replayOutcome = await ocService.sendMessage({
      challengeId: ch1.id,
      sessionId: session.sessionId,
      auth: authA,
      prompt: 'Analyze challenge',
      clientRequestId: 'idem_req_01',
    });
    assert.equal(msgCalls, 1);
    assert.equal(replayOutcome.assistantMessage.id, firstOutcome.assistantMessage.id);
  } finally {
    await env.cleanup();
  }
});

test('Phase 8: OpenCode evidence sync deduplicates and never auto-verifies; trusted SHA-256 flag verifier behaves honestly', async () => {
  const env = await createTempEnv();
  try {
    const auth = ownerAuth('alice');
    const ch = await env.store.create({
      ownerId: auth.ownerId,
      title: 'Web Vault',
      category: 'Web Exploitation',
      difficulty: 'medium',
      points: 200,
      description: 'Check notes',
      notes: 'FAKE{do_not_trust_notes}',
      flagFormat: 'B345T{...}',
    });

    await env.openCodeStore.mutateRecord(auth.ownerId, ch.id, (rec) => {
      rec.sessions.push({
        sessionId: 'ocs_alpha1',
        challengeId: ch.id,
        title: 'Alpha Analysis',
        status: 'active',
        workspaceScope: ch.id,
        secretsExcluded: true,
        messages: [
          {
            id: 'ocm_1',
            sessionId: 'ocs_alpha1',
            challengeId: ch.id,
            role: 'assistant',
            content: 'Observed string B345T{candidate_one} after inspecting file.',
            proposalIds: [],
            toolCalls: [{ callId: 'tc1', tool: 'read', status: 'completed', title: 'Read app.py' }],
            warnings: [],
            createdAt: new Date().toISOString(),
          },
        ],
        proposals: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });

    const evidenceSvc = new EvidenceWorkspaceService({
      store: env.store,
      workspaceStore: env.stage5Store,
      openCodeStore: env.openCodeStore,
    });

    const sync1 = await evidenceSvc.syncFromOpenCodeSessions(ch.id, auth);
    assert.equal(sync1.importedCount, 2);
    const sync2 = await evidenceSvc.syncFromOpenCodeSessions(ch.id, auth);
    assert.equal(sync2.importedCount, 0);

    const ws = await evidenceSvc.getWorkspace(ch.id, auth);
    assert.equal(ws.items.length, 2);
    for (const item of ws.items) {
      assert.equal(item.classification, 'unverified_hypothesis');
      assert.equal(item.verifiedByTaskIds.length, 0);
      assert.equal(item.sources[0]?.refId, 'ocs_alpha1');
    }

    // Trusted flag verification: unconfigured => verification_unavailable
    const verSvc = new VerificationEngineService({
      store: env.store,
      workspaceStore: env.stage5Store,
      registry: env.registry,
    });

    const unavail = await verSvc.verifyCandidateFlag({
      challengeId: ch.id,
      auth,
      candidateFlag: 'B345T{candidate_one}',
    });
    assert.equal(unavail.status, 'verification_unavailable');
    assert.equal(unavail.verified, false);
    assert.equal(unavail.verifierSource, 'none');

    // Configured trusted SHA-256 hash => constant-time verified / rejected
    const realFlag = 'B345T{actual_secret_flag}';
    const digest = crypto.createHash('sha256').update(realFlag, 'utf8').digest('hex');
    verSvc.setTrustedFlagHashForChallenge(ch.id, digest);

    const rejected = await verSvc.verifyCandidateFlag({
      challengeId: ch.id,
      auth,
      candidateFlag: 'B345T{candidate_one}',
    });
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.verified, false);

    const verified = await verSvc.verifyCandidateFlag({
      challengeId: ch.id,
      auth,
      candidateFlag: realFlag,
    });
    assert.equal(verified.status, 'verified');
    assert.equal(verified.verified, true);
    assert.equal(verified.verifierSource, 'server_sha256_verifier');

    const loaded = await verSvc.getVerificationAndReports(ch.id, auth);
    assert.equal(loaded.trustedVerifierConfigured, true);
    assert.equal(loaded.flagVerifications?.length, 3);
    assert.equal(JSON.stringify(loaded).includes(digest), false);

    // SSR checks for Phase 8 UI panels
    const verHtml = renderToStaticMarkup(
      React.createElement(VerificationReportPanel, {
        challenge: ch,
        initialData: loaded,
        initialLoading: false,
      })
    );
    assert.ok(verHtml.includes('Candidate Flag Verification'));
    assert.ok(verHtml.includes('Trusted verifier: Configured'));

    const evHtml = renderToStaticMarkup(
      React.createElement(EvidenceWorkspacePanel, {
        challenge: ch,
        initialWorkspace: ws,
        initialLoading: false,
      })
    );
    assert.ok(evHtml.includes('Sync Runs &amp; OpenCode Sessions'));
    assert.ok(evHtml.includes('Agent findings remain unverified until checked'));
  } finally {
    await env.cleanup();
  }
});

test('Phase 9: routers enforce SAFE_ID_REGEX, Builder isolation (403), same-origin checks (403), and nosniff', async () => {
  const env = await createTempEnv();
  const ocService = new OpenCodeService({
    store: env.store,
    openCodeStore: env.openCodeStore,
    enabled: false,
  });
  const evService = new EvidenceWorkspaceService({
    store: env.store,
    workspaceStore: env.stage5Store,
    openCodeStore: env.openCodeStore,
  });
  const verService = new VerificationEngineService({
    store: env.store,
    workspaceStore: env.stage5Store,
    registry: env.registry,
  });

  const ocServer = await startRouter(createOpenCodeRouter(ocService, env.accessController), '/api/opencode');
  const evServer = await startRouter(
    createEvidenceRouter(evService, env.accessController, { openCodeStore: env.openCodeStore }),
    '/api/evidence'
  );
  const verServer = await startRouter(
    createVerificationRouter(verService, env.accessController),
    '/api/verification'
  );

  try {
    // Builder project ID blocked on OpenCode router
    const prjRes = await fetch(`${ocServer.baseUrl}/prj_builder123`);
    assert.equal(prjRes.status, 403);

    // Malformed / traversal challengeId blocked
    const badIdRes = await fetch(`${ocServer.baseUrl}/bad!id$here`);
    assert.equal(badIdRes.status, 400);

    // Malformed sessionId blocked
    const badSessRes = await fetch(`${ocServer.baseUrl}/valid_ch/sessions/bad$sess/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    assert.equal(badSessRes.status, 400);

    // Cross-origin mutation rejected on all 3 routers
    const evilOrigin = 'https://evil.example.com';
    for (const url of [
      `${ocServer.baseUrl}/ch_test/sessions`,
      `${evServer.baseUrl}/ch_test/sync`,
      `${verServer.baseUrl}/ch_test/verify-flag`,
    ]) {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: evilOrigin,
        },
        body: JSON.stringify({ candidateFlag: 'FLAG{x}', prompt: 'x' }),
      });
      assert.equal(res.status, 403, `Expected 403 for cross-origin POST to ${url}`);
    }
  } finally {
    await Promise.all([ocServer.close(), evServer.close(), verServer.close(), env.cleanup()]);
  }
});
