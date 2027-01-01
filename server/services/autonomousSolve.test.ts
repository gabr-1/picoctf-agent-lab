import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PublicSolveResult } from '../../shared/types.js';
import { SolveResultPanel } from '../../src/components/SolveResultPanel.js';
import type { ModelDescriptor, ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { ChallengeInstanceDetectionService } from './ChallengeInstanceDetectionService.js';
import { ChallengeSolveService } from './ChallengeSolveService.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { IntelligentModelRouter } from './IntelligentModelRouter.js';
import { hasDocumentedZeroPricing, ModelUsageLedger } from './ModelUsageLedger.js';
import { OpenCodeService } from './OpenCodeService.js';
import { VerificationEngineService } from './VerificationEngineService.js';

function makeAuth(ownerId = 'local-owner') {
  return {
    authenticated: true,
    ownerId,
    via: 'local-dev' as const,
  };
}

function createFakeOpenRouterProvider(models: ModelDescriptor[], opts?: {
  onCall?: (modelId: string, prompt: string) => Promise<string> | string;
  shouldFail?: boolean;
  failMessage?: string;
}): ModelProvider {
  let calls = 0;
  return {
    id: 'openrouter',
    name: 'OpenRouter Test Fixture',
    tierDefault: 'free',
    isConfigured: () => true,
    listModels: () => models,
    refreshModels: async () => ({
      providerId: 'openrouter',
      ok: true,
      models,
      lastUpdatedAt: new Date().toISOString(),
      fromCache: false,
      stale: false,
      error: null,
    }),
    getCatalogueStatus: () => ({
      id: 'openrouter',
      name: 'OpenRouter Test Fixture',
      configured: true,
      tierDefault: 'free',
      modelsCount: models.length,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: async (req) => {
      calls += 1;
      if (opts?.shouldFail) {
        throw new Error(opts.failMessage ?? 'Simulated OpenRouter outage');
      }
      const promptText = req.messages.map((m) => m.content).join('\n');
      const text = opts?.onCall
        ? await opts.onCall(req.modelId, promptText)
        : JSON.stringify({
            summary: `Analyzed challenge with ${req.modelId} (call ${calls}).`,
            findings: [
              {
                claim: 'Observed candidate base64 encoding inside attached artifact.',
                confidence: 'medium',
                classification: 'supported_hypothesis',
              },
            ],
            unresolvedQuestions: ['Confirm decoded plaintext matches workspace artifact.'],
            recommendedCommands: [],
          });
      return {
        providerId: 'openrouter',
        modelId: req.modelId,
        rawModelId: req.modelId,
        text,
        finishReason: 'stop',
        usage: {
          promptTokens: 120,
          completionTokens: 45,
          totalTokens: 165,
          costUsd: 0,
        },
      };
    },
  };
}

function makeFreeZeroPricedModel(id = 'google/gemma-test:free'): ModelDescriptor {
  return {
    id,
    providerId: 'openrouter',
    displayName: 'Gemma Zero Priced Free',
    tier: 'free',
    isFree: true,
    pricing: {
      prompt: '0',
      completion: '0',
      promptPerMillionUsd: 0,
      completionPerMillionUsd: 0,
    },
    contextLength: 32768,
    capabilities: ['triage', 'reasoning'],
    enabled: true,
    notes: 'Documented $0.00 pricing',
  };
}

function makePaidModel(id = 'openai/gpt-paid'): ModelDescriptor {
  return {
    id,
    providerId: 'openrouter',
    displayName: 'Paid Test Model',
    tier: 'paid',
    isFree: false,
    pricing: {
      prompt: '0.0000025',
      completion: '0.00001',
      promptPerMillionUsd: 2.5,
      completionPerMillionUsd: 10.0,
    },
    contextLength: 128000,
    capabilities: ['triage', 'reasoning'],
    enabled: true,
    notes: 'Paid model',
  };
}

function makeUnpricedFreeSuffixModel(id = 'vendor/missing-pricing:free'): ModelDescriptor {
  return {
    id,
    providerId: 'openrouter',
    displayName: 'Missing Pricing Model',
    tier: 'free',
    isFree: true,
    contextLength: 32768,
    capabilities: ['triage'],
    enabled: true,
    notes: 'Missing pricing metadata',
  };
}

async function createMockOpenCodeServer(opts?: {
  shouldFailMessage?: boolean;
  responseText?: string;
}): Promise<{ url: string; close: () => Promise<void>; getMessageCount: () => number; getLastPrompt: () => string }> {
  let msgCount = 0;
  let lastPrompt = '';
  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && url.includes('/global/health')) {
      res.writeHead(200);
      res.end(JSON.stringify({ healthy: true, version: '2.5.1' }));
      return;
    }

    if (req.method === 'GET' && url.includes('/provider')) {
      res.writeHead(200);
      res.end(JSON.stringify({
        connected: ['opencode'],
        default: { opencode: 'opencode-test-model' },
        all: [{ id: 'opencode', models: { 'opencode-test-model': { status: 'active' } } }],
      }));
      return;
    }

    if (req.method === 'GET' && url.includes('/config')) {
      res.writeHead(200);
      res.end(JSON.stringify({ model: 'opencode-test-model' }));
      return;
    }

    if (req.method === 'POST' && url.split('?')[0].endsWith('/session')) {
      res.writeHead(200);
      res.end(JSON.stringify({ id: 'oc_remote_sess_1', title: 'Solve session' }));
      return;
    }

    if (req.method === 'POST' && url.includes('/session/') && url.includes('/message')) {
      msgCount += 1;
      let raw = '';
      for await (const chunk of req) {
        raw += String(chunk);
      }
      try {
        const parsed = JSON.parse(raw) as { parts?: Array<{ text?: string }> };
        lastPrompt = parsed.parts?.map((p) => p.text ?? '').join('\n') ?? raw;
      } catch {
        lastPrompt = raw;
      }

      if (opts?.shouldFailMessage) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: 'OpenCode execution failure' }));
        return;
      }

      res.writeHead(200);
      res.end(
        JSON.stringify({
          info: { id: `msg_${msgCount}`, modelID: 'opencode-test-model' },
          parts: [
            {
              type: 'text',
              text:
                opts?.responseText ??
                'Inspected workspace ciphertext. Looks like base64 encoded text; also checking picoCTF{unverified_ai_guess_999}.',
            },
          ],
        })
      );
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    getMessageCount: () => msgCount,
    getLastPrompt: () => lastPrompt,
  };
}

async function setupEnv(tmpDir: string, provider: ModelProvider, openCodeUrl?: string) {
  const store = new JsonFileChallengeStore(tmpDir);
  await store.init();
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
    authRequired: false,
  });
  await terminalService.init();

  const registry = new ProviderRegistry();
  registry.registerProvider(provider);

  const runManager = new AgentRunManager(tmpDir);
  await runManager.init();
  const usageLedger = new ModelUsageLedger(tmpDir);
  await usageLedger.init();
  const stage5Store = new Stage5WorkspaceStore(tmpDir);
  await stage5Store.init();
  const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
  await openCodeStore.init();

  const openCodeService = openCodeUrl
    ? new OpenCodeService({
        store,
        openCodeStore,
        stage5Store,
        enabled: true,
        serverUrl: openCodeUrl,
        password: 'test-password',
      })
    : undefined;

  const evidenceWorkspaceService = new EvidenceWorkspaceService({
    store,
    workspaceStore: stage5Store,
    runManager,
  });

  const verificationService = new VerificationEngineService({
    store,
    workspaceStore: stage5Store,
    registry,
    runManager,
    usageLedger,
    terminalService,
  });

  const detectionService = new ChallengeInstanceDetectionService({
    store,
    registry,
  });

  const orchestratorService = new AgentOrchestratorService({
    store,
    registry,
    runManager,
    usageLedger,
    terminalService,
  });

  const solveService = new ChallengeSolveService({
    store,
    stage5Store,
    orchestratorService,
    verificationService,
    detectionService,
    evidenceWorkspaceService,
    openCodeService,
    terminalService,
    providerRegistry: registry,
    dataDir: tmpDir,
  });
  await solveService.init();

  return {
    store,
    terminalService,
    stage5Store,
    usageLedger,
    orchestratorService,
    solveService,
    openCodeService,
    access: new TerminalAccessController({ authRequired: false, nodeEnv: 'test' }),
  };
}

describe('Autonomous Challenge Solving & Zero-Dollar Ceiling', () => {
  it('allows documented $0.00 free models and blocks paid or unpriced models under $0.00 ceiling', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-budget-zero-'));
    try {
      const zeroModel = makeFreeZeroPricedModel();
      const paidModel = makePaidModel();
      const unpricedModel = makeUnpricedFreeSuffixModel();

      assert.equal(hasDocumentedZeroPricing(zeroModel), true);
      assert.equal(hasDocumentedZeroPricing(paidModel), false);
      assert.equal(hasDocumentedZeroPricing(unpricedModel), false);

      const ledger = new ModelUsageLedger(tmpDir);
      await ledger.init();

      // Verified zero-cost call passes under $0.00 ceiling
      const zeroCheck = await ledger.checkBudgetBeforeCall({
        runId: 'run_zero',
        maxModelCallsPerRun: 6,
        maxUsdBudgetPerRun: 0,
        isZeroCostCall: true,
        allowPaidTiers: false,
      });
      assert.equal(zeroCheck.ok, true);

      // Paid call is blocked under $0.00 ceiling
      const paidCheck = await ledger.checkBudgetBeforeCall({
        runId: 'run_zero',
        maxModelCallsPerRun: 6,
        maxUsdBudgetPerRun: 0,
        isZeroCostCall: false,
        allowPaidTiers: false,
      });
      assert.equal(paidCheck.ok, false);
      assert.match(paidCheck.reason, /spending ceiling/i);

      // Router requires documented zero pricing under $0.00 ceiling
      const registry = new ProviderRegistry();
      registry.registerProvider(createFakeOpenRouterProvider([unpricedModel, paidModel]));
      const router = new IntelligentModelRouter(registry);

      const dummyChallenge = {
        id: 'chal_budget',
        title: 'Budget Test',
        category: 'Cryptography' as const,
        difficulty: 'easy' as const,
        points: 50,
        status: 'in_progress' as const,
        source: 'Test',
        description: 'Decode ciphertext.',
        notes: '',
        flagFormat: 'picoCTF{...}',
        submittedFlag: '',
        files: [],
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      };

      assert.throws(
        () =>
          router.planRoute({
            challenge: dummyChallenge,
            messages: [{ role: 'user', content: 'Analyze challenge' }],
            maxOutputTokens: 256,
            modelChoice: 'auto',
            allowPaidTiers: false,
            requireVerifiedZeroPricing: true,
          }),
        /\$0\.00/
      );

      // Adding a documented zero-price model succeeds and selects it
      registry.registerModel(zeroModel);
      const plan = router.planRoute({
        challenge: dummyChallenge,
        messages: [{ role: 'user', content: 'Analyze challenge' }],
        maxOutputTokens: 256,
        modelChoice: 'auto',
        allowPaidTiers: false,
        requireVerifiedZeroPricing: true,
      });
      assert.equal(plan.primary.model.id, zeroModel.id);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('coordinates OpenRouter + OpenCode with zero-dollar free model, bounded iteration, shared evidence, and strict flag verification', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-auto-coord-'));
    const mockOC = await createMockOpenCodeServer();
    try {
      const provider = createFakeOpenRouterProvider([makeFreeZeroPricedModel()], {
        onCall: () =>
          JSON.stringify({
            summary: 'Specialist suggests checking base64. Also mentions picoCTF{hallucinated_flag_123}.',
            findings: [
              {
                claim: 'Possible flag picoCTF{hallucinated_flag_123} without artifact proof.',
                confidence: 'low',
                classification: 'unverified_hypothesis',
              },
            ],
            unresolvedQuestions: ['Check if file decodes to a verified picoCTF flag.'],
            recommendedCommands: [],
          }),
      });

      const env = await setupEnv(tmpDir, provider, mockOC.url);
      const auth = makeAuth();

      const challenge = await env.store.create({
        title: 'Base64 Unverified Test',
        category: 'Cryptography',
        difficulty: 'easy',
        points: 50,
        status: 'in_progress',
        source: 'PicoCTF Agent Lab',
        description: 'Inspect the challenge and verify any candidate flag.',
        notes: '',
        ownerId: auth.ownerId,
      });

      const started = await env.solveService.startSolve(
        { challengeId: challenge.id, modelChoice: 'auto' },
        auth
      );

      // Duplicate submission protection returns existing active solve
      const duplicate = await env.solveService.startSolve(
        { challengeId: challenge.id, modelChoice: 'auto' },
        auth
      );
      assert.equal(duplicate.solveId, started.solveId);

      const final = await env.solveService.waitForSolve(started.solveId);
      assert.ok(final);
      assert.equal(final.status, 'completed');
      assert.equal(final.verified, false);
      assert.equal(final.verifiedFlag, null);
      assert.equal(final.outcome, 'not_verified');
      assert.equal(final.openCodeUsed, true);
      assert.ok(mockOC.getMessageCount() >= 1);
      assert.match(mockOC.getLastPrompt(), /Base64 Unverified Test/);

      // Unverified AI flags from both OpenRouter and OpenCode were explicitly rejected
      const rejectedFlags = final.rejectedCandidates.map((c) => c.flag);
      assert.ok(rejectedFlags.includes('picoCTF{hallucinated_flag_123}'));
      assert.ok(rejectedFlags.includes('picoCTF{unverified_ai_guess_999}'));

      // Shared evidence recorded OpenCode lead
      const s5 = await env.stage5Store.getRecord(auth.ownerId, challenge.id);
      assert.ok(s5.evidenceItems.some((e) => e.claim.includes('OpenCode lead')));

      // Bounded follow-up iteration executed (2 iterations max)
      assert.equal(final.technicalDetails?.iterationsCompleted, 2);
      assert.equal(final.technicalDetails?.openRouter.configured, true);
      assert.ok((final.technicalDetails?.openRouter.totalCalls ?? 0) > 0);
      assert.equal(final.technicalDetails?.openCode.available, true);
      assert.equal(final.technicalDetails?.workspace.ready, true);

      // Now attach a real encoded file and retry — should verify real flag!
      const realFlag = 'picoCTF{real_verified_decode_42}';
      const encoded = Buffer.from(realFlag, 'utf-8').toString('base64');
      await env.store.attachFile(challenge.id, {
        originalName: 'cipher.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(encoded, 'utf-8'),
      });

      const retried = await env.solveService.retrySolveForOwner(started.solveId, auth);
      assert.notEqual(retried.solveId, started.solveId);
      const retryFinal = await env.solveService.waitForSolve(retried.solveId);
      assert.ok(retryFinal);
      assert.equal(retryFinal.verified, true);
      assert.equal(retryFinal.outcome, 'flag_found');
      assert.equal(retryFinal.verifiedFlag, realFlag);

      await env.terminalService.shutdown();
    } finally {
      await mockOC.close();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('maintains mutual fault isolation when OpenCode fails or OpenRouter fails', async () => {
    const tmpDirA = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-fault-oc-'));
    const tmpDirB = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-fault-or-'));
    const failingOC = await createMockOpenCodeServer({ shouldFailMessage: true });
    const workingOC = await createMockOpenCodeServer({
      responseText: 'Workspace checked while OpenRouter was offline.',
    });

    try {
      // A: OpenCode fails, OpenRouter succeeds
      const envA = await setupEnv(
        tmpDirA,
        createFakeOpenRouterProvider([makeFreeZeroPricedModel()]),
        failingOC.url
      );
      const auth = makeAuth();
      const chA = await envA.store.create({
        title: 'Fault Isolation OC',
        category: 'General Skills',
        difficulty: 'easy',
        points: 20,
        status: 'in_progress',
        source: 'Test',
        description: 'OpenCode fails mid-consultation.',
        notes: '',
        ownerId: auth.ownerId,
      });
      const startA = await envA.solveService.startSolve({ challengeId: chA.id }, auth);
      const doneA = await envA.solveService.waitForSolve(startA.solveId);
      assert.ok(doneA);
      assert.equal(doneA.status, 'completed');
      assert.equal(doneA.openCodeUsed, false);
      assert.ok((doneA.technicalDetails?.openRouter.totalCalls ?? 0) > 0);
      assert.ok(doneA.technicalDetails?.openCode.error);
      await envA.terminalService.shutdown();

      // B: OpenRouter fails, OpenCode still runs and deterministic verification succeeds
      const envB = await setupEnv(
        tmpDirB,
        createFakeOpenRouterProvider([makeFreeZeroPricedModel()], {
          shouldFail: true,
          failMessage: 'Simulated OpenRouter 503 outage',
        }),
        workingOC.url
      );
      const flag = 'picoCTF{deterministic_survives_outage}';
      const chB = await envB.store.create({
        title: 'Fault Isolation OR',
        category: 'Forensics',
        difficulty: 'easy',
        points: 20,
        status: 'in_progress',
        source: 'Test',
        description: 'OpenRouter fails but file contains flag.',
        notes: '',
        ownerId: auth.ownerId,
      });
      await envB.store.attachFile(chB.id, {
        originalName: 'note.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(`Found flag: ${flag}\n`, 'utf-8'),
      });
      const startB = await envB.solveService.startSolve({ challengeId: chB.id }, auth);
      const doneB = await envB.solveService.waitForSolve(startB.solveId);
      assert.ok(doneB);
      assert.equal(doneB.openCodeUsed, true);
      assert.equal(doneB.verified, true);
      assert.equal(doneB.verifiedFlag, flag);
      await envB.terminalService.shutdown();
    } finally {
      await failingOC.close();
      await workingOC.close();
      await fs.rm(tmpDirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await fs.rm(tmpDirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('persists solve runs across restarts and recovers stuck running records cleanly', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-solve-persist-'));
    try {
      const solvesDir = path.join(tmpDir, 'solve-runs');
      await fs.mkdir(solvesDir, { recursive: true });
      const stuckRecord = [
        {
          ownerId: 'local-owner',
          cancelled: false,
          publicResult: {
            solveId: 'slv_stuck_001',
            challengeId: 'chal_stuck_001',
            challengeTitle: 'Interrupted Challenge',
            detectedCategory: 'Cryptography',
            stage: 'specialists_working',
            status: 'running',
            outcome: 'pending',
            verified: false,
            verifiedFlag: null,
            shortExplanation: '',
            verificationSummary: 'Still running before crash',
            unresolvedReasons: [],
            rejectedCandidates: [],
            selectedSpecialists: ['challenge_analyst'],
            openCodeUsed: false,
            openCodeStatusReason: 'Pending',
            evidenceSummary: {
              fileCount: 1,
              inspectedArtifacts: [],
              evidenceCount: 0,
              contradictionCount: 0,
              verifiedFindingCount: 0,
            },
            warnings: [],
            startedAt: '2026-12-18T10:00:00.000Z',
            updatedAt: '2026-12-18T10:00:05.000Z',
          },
        },
      ];
      await fs.writeFile(
        path.join(solvesDir, 'solves.json'),
        JSON.stringify(stuckRecord, null, 2),
        'utf-8'
      );

      const env = await setupEnv(tmpDir, createFakeOpenRouterProvider([makeFreeZeroPricedModel()]));
      const recovered = await env.solveService.getSolveForOwner('slv_stuck_001', 'local-owner');
      assert.equal(recovered.status, 'failed');
      assert.equal(recovered.outcome, 'failed');
      assert.match(recovered.shortExplanation, /restarted/i);

      await env.terminalService.shutdown();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('renders SolveResultPanel with Verified Flag, Retry on blocker, and Technical Details', () => {
    const verifiedRun: PublicSolveResult = {
      solveId: 'slv_win',
      challengeId: 'chal_win',
      challengeTitle: 'Caesar Win',
      detectedCategory: 'Cryptography',
      stage: 'flag_found',
      status: 'completed',
      outcome: 'flag_found',
      verified: true,
      verifiedFlag: 'picoCTF{verified_winner}',
      shortExplanation: 'Recovered via ROT13.',
      verificationSummary: 'Verified against cipher.txt.',
      unresolvedReasons: [],
      rejectedCandidates: [],
      selectedSpecialists: ['challenge_analyst', 'cryptography_analyst'],
      openCodeUsed: true,
      openCodeStatusReason: 'Connected',
      evidenceSummary: {
        fileCount: 1,
        inspectedArtifacts: ['cipher.txt'],
        evidenceCount: 2,
        contradictionCount: 0,
        verifiedFindingCount: 1,
      },
      warnings: [],
      startedAt: '2026-12-18T10:00:00.000Z',
      completedAt: '2026-12-18T10:00:03.000Z',
      updatedAt: '2026-12-18T10:00:03.000Z',
    };

    const winHtml = renderToStaticMarkup(
      React.createElement(SolveResultPanel, { solveRun: verifiedRun, onRetry: () => {} })
    );
    assert.match(winHtml, /Verified Flag/);
    assert.match(winHtml, /picoCTF\{verified_winner\}/);
    assert.match(winHtml, /Copy Flag/);
    assert.match(winHtml, /Show technical details/);

    const blockedRun: PublicSolveResult = {
      ...verifiedRun,
      stage: 'not_verified',
      outcome: 'not_verified',
      verified: false,
      verifiedFlag: null,
      shortExplanation: 'Live competition instance required.',
    };

    const blockedHtml = renderToStaticMarkup(
      React.createElement(SolveResultPanel, { solveRun: blockedRun, onRetry: () => {} })
    );
    assert.match(blockedHtml, /No Verified Flag Found/);
    assert.match(blockedHtml, /Retry/);
    assert.match(blockedHtml, /1 file preserved/);
  });
});
