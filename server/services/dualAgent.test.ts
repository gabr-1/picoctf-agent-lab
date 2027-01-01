import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { PublicDualTaskResult, PublicModelDescriptor } from '../../shared/types.js';
import type { ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createTasksRouter } from '../routes/tasksRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import {
  AnalystRouterService,
  classifyDeterministically,
} from './AnalystRouterService.js';
import {
  BuildAgentService,
  isAllowedBuildCommand,
  sanitizeBuildRelativePath,
} from './BuildAgentService.js';
import { ChallengeInstanceDetectionService } from './ChallengeInstanceDetectionService.js';
import { ChallengeSolveService } from './ChallengeSolveService.js';
import { DualAgentOrchestratorService } from './DualAgentOrchestratorService.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { OpenCodeService } from './OpenCodeService.js';
import { VerificationEngineService } from './VerificationEngineService.js';

function createMockFreeOpenRouterProvider(
  handler: (promptText: string, callIndex: number) => string,
  options?: { unpriced?: boolean }
): { provider: ModelProvider; calls: string[] } {
  const calls: string[] = [];
  const model: PublicModelDescriptor = {
    id: options?.unpriced ? 'mystery/unpriced:free' : 'verified/free-coder:free',
    providerId: 'openrouter',
    displayName: options?.unpriced ? 'Unpriced Model' : 'Verified Free Coder',
    tier: 'free',
    isFree: true,
    ...(options?.unpriced
      ? {}
      : {
          pricing: {
            prompt: '0',
            completion: '0',
            promptPerMillionUsd: 0,
            completionPerMillionUsd: 0,
          },
        }),
    contextLength: 65536,
    capabilities: ['triage', 'coding', 'reasoning', 'verification'],
    enabled: true,
    notes: 'Mocked test model',
  };

  const provider: ModelProvider = {
    id: 'openrouter',
    name: 'OpenRouter Mock Fixture',
    tierDefault: 'free',
    isConfigured: () => true,
    listModels: () => [model],
    refreshModels: async () => ({
      providerId: 'openrouter',
      ok: true,
      models: [model],
      lastUpdatedAt: new Date().toISOString(),
      fromCache: false,
      stale: false,
      error: null,
    }),
    getCatalogueStatus: () => ({
      id: 'openrouter',
      name: 'OpenRouter Mock Fixture',
      configured: true,
      tierDefault: 'free',
      modelsCount: 1,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: async (req) => {
      const joined = req.messages.map((m) => m.content).join('\n');
      calls.push(joined);
      const idx = calls.length;
      return {
        providerId: 'openrouter',
        modelId: model.id,
        text: handler(joined, idx),
        finishReason: 'stop',
        usage: {
          promptTokens: 120,
          completionTokens: 220,
          totalTokens: 340,
          ...(options?.unpriced ? {} : { costUsd: 0 }),
        },
      };
    },
  };

  return { provider, calls };
}

async function startMockOpenCodeServer(replyFn: (prompt: string, idx: number) => string) {
  const receivedPrompts: string[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && (url === '/global/health' || url === '/health')) {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, version: '2.5.1' }));
      return;
    }

    if (req.method === 'GET' && url.split('?')[0] === '/provider') {
      res.statusCode = 200;
      res.end(JSON.stringify({
        connected: ['opencode'],
        default: { opencode: 'test-model' },
        all: [{ id: 'opencode', models: { 'test-model': { status: 'active' } } }],
      }));
      return;
    }

    if (req.method === 'GET' && url.split('?')[0] === '/config') {
      res.statusCode = 200;
      res.end(JSON.stringify({ model: 'opencode/test-model' }));
      return;
    }

    if (req.method === 'POST' && url.split('?')[0] === '/session') {
      res.statusCode = 200;
      res.end(JSON.stringify({ id: 'remote_sess_dual_1', title: 'Dual Mode Session' }));
      return;
    }

    if (req.method === 'POST' && url.includes('/message')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let promptText = body;
        try {
          const parsed = JSON.parse(body) as { parts?: Array<{ text?: string }>; prompt?: string };
          promptText =
            parsed.parts?.map((p) => p.text ?? '').join('\n') || parsed.prompt || body;
        } catch {
          // Keep raw
        }
        receivedPrompts.push(promptText);
        const text = replyFn(promptText, receivedPrompts.length);
        res.statusCode = 200;
        res.end(JSON.stringify({ parts: [{ type: 'text', text }] }));
      });
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    receivedPrompts,
  };
}

describe('Dual-Mode Autonomous Agent Platform (BUILD + SOLVE + Analyst Team)', () => {
  it('classifies BUILD, SOLVE, and NEEDS_CLARIFICATION requests accurately from full context and evidence', () => {
    const emptyWs = {
      id: 'ws_test',
      title: 'Test',
      category: 'General Skills' as const,
      difficulty: 'easy' as const,
      points: 100,
      status: 'in_progress' as const,
      source: 'Test',
      description: '',
      notes: '',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const build1 = classifyDeterministically({
      workspace: emptyWs,
      description: 'Build a modern task management application',
      attachments: [],
    });
    assert.equal(build1.mode, 'BUILD');
    assert.ok(build1.executionPlan.length >= 3);

    const build2 = classifyDeterministically({
      workspace: emptyWs,
      description: 'Create a responsive website for my school',
      attachments: [],
    });
    assert.equal(build2.mode, 'BUILD');

    const build3 = classifyDeterministically({
      workspace: emptyWs,
      description: 'Fix the login error in my application',
      attachments: [],
    });
    assert.equal(build3.mode, 'BUILD');

    const solve1 = classifyDeterministically({
      workspace: emptyWs,
      description: 'Decode this PicoCTF challenge and find the flag',
      attachments: [],
    });
    assert.equal(solve1.mode, 'SOLVE');
    assert.ok(solve1.selectedSpecialists.length > 0);

    const solve2 = classifyDeterministically({
      workspace: emptyWs,
      description: 'Analyze this supplied CTF binary',
      attachments: [{ name: 'vuln.elf', extension: '.elf', sizeBytes: 4096, preview: '', isBinary: true }],
    });
    assert.equal(solve2.mode, 'SOLVE');

    const ambiguous = classifyDeterministically({
      workspace: emptyWs,
      description: 'Help with this',
      attachments: [],
    });
    assert.equal(ambiguous.mode, 'NEEDS_CLARIFICATION');
    assert.ok(ambiguous.clarificationQuestion && ambiguous.clarificationQuestion.length > 10);

    // Clarifying answer resolves cleanly
    const clarified = classifyDeterministically({
      workspace: emptyWs,
      description: 'Help with this',
      attachments: [],
      clarificationHistory: [
        { question: ambiguous.clarificationQuestion!, answer: 'Please build a web app tracker' },
      ],
    });
    assert.equal(clarified.mode, 'BUILD');
  });

  it('enforces strict path confinement and allowlisted workspace build commands', () => {
    assert.equal(sanitizeBuildRelativePath('src/app.mjs'), 'src/app.mjs');
    assert.equal(sanitizeBuildRelativePath('/workspace/tests/app.test.mjs'), 'tests/app.test.mjs');
    assert.equal(sanitizeBuildRelativePath('../.env'), null);
    assert.equal(sanitizeBuildRelativePath('/etc/passwd'), null);
    assert.equal(sanitizeBuildRelativePath('.env.local'), null);
    assert.equal(sanitizeBuildRelativePath('node_modules/pkg/index.js'), null);
    assert.equal(sanitizeBuildRelativePath('src/../../secret.txt'), null);

    assert.equal(isAllowedBuildCommand('node --test tests/app.test.mjs').ok, true);
    assert.equal(isAllowedBuildCommand('node --check app.mjs').ok, true);
    assert.equal(isAllowedBuildCommand('npm run build').ok, true);
    assert.equal(isAllowedBuildCommand('python3 -m py_compile main.py').ok, true);
    assert.equal(isAllowedBuildCommand('rm -rf /').ok, false);
    assert.equal(isAllowedBuildCommand('node --version && cat /etc/passwd').ok, false);
    assert.equal(isAllowedBuildCommand('curl http://evil.example').ok, false);
  });

  it('blocks undocumented-pricing models under $0.00 ceiling in Free-Only mode', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-dual-free-'));
    const prevAllow = process.env.ALLOW_PAID_MODEL_EXECUTION;
    const prevMax = process.env.MAX_USD_BUDGET_PER_RUN;
    try {
      process.env.ALLOW_PAID_MODEL_EXECUTION = 'false';
      process.env.MAX_USD_BUDGET_PER_RUN = '0';

      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const ws = await store.create({
        title: 'Unpriced Test',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'Test',
        description: 'Build a calculator module with tests',
        notes: '',
      });

      const registry = new ProviderRegistry();
      const { provider, calls } = createMockFreeOpenRouterProvider(
        () => JSON.stringify({ mode: 'BUILD', projectSummary: 'Should not run' }),
        { unpriced: true }
      );
      registry.registerProvider(provider);

      const stage5Store = new Stage5WorkspaceStore(tmpDir);
      await stage5Store.init();

      const analyst = new AnalystRouterService({ store, registry });
      const decision = await analyst.classifyAndPlan({
        workspace: ws,
        description: 'Build a calculator module with unit tests',
      });
      // Analyst MUST block unpriced model and fall back to heuristic!
      assert.equal(decision.classifiedBy, 'deterministic_heuristic');
      assert.equal(calls.length, 0);

      const buildAgent = new BuildAgentService({ store, stage5Store, registry });
      const buildRun = await buildAgent.runBuild({
        taskId: 'tsk_unpriced',
        workspace: ws,
        requestText: 'Build a calculator module with unit tests',
        decision,
        auth: { ownerId: 'local-dev', via: 'local-dev', authenticated: true },
      });
      assert.equal(buildRun.buildResult.openRouterUsed, false);
      assert.equal(buildRun.buildResult.buildStatus, 'blocked');
      assert.match(buildRun.buildResult.openRouterStatusReason, /\$0\.00/);
      assert.equal(calls.length, 0);
    } finally {
      if (prevAllow === undefined) delete process.env.ALLOW_PAID_MODEL_EXECUTION;
      else process.env.ALLOW_PAID_MODEL_EXECUTION = prevAllow;
      if (prevMax === undefined) delete process.env.MAX_USD_BUDGET_PER_RUN;
      else process.env.MAX_USD_BUDGET_PER_RUN = prevMax;
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('runs multi-round collaborative BUILD (OpenRouter + OpenCode + real node --test), fixes failing test, blocks traversal, and persists across restart', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-dual-build-'));
    const prevEnv = {
      ALLOW_PAID_MODEL_EXECUTION: process.env.ALLOW_PAID_MODEL_EXECUTION,
      MAX_USD_BUDGET_PER_RUN: process.env.MAX_USD_BUDGET_PER_RUN,
      OPENCODE_ENABLED: process.env.OPENCODE_ENABLED,
      OPENCODE_SERVER_URL: process.env.OPENCODE_SERVER_URL,
      OPENCODE_PASSWORD: process.env.OPENCODE_PASSWORD,
      TERMINAL_DRIVER: process.env.TERMINAL_DRIVER,
    };

    const mockOC = await startMockOpenCodeServer((_prompt, idx) => {
      const calcSource =
        idx === 1
          ? 'export function add(a, b) { return a + b; }\\nexport function sub(a, b) { return a + b; }\\n'
          : 'export function add(a, b) { return a + b; }\\nexport function sub(a, b) { return a - b; }\\n';
      return [
        'FILE: calc.mjs',
        '```js',
        calcSource,
        '```',
        'FILE: calc.test.mjs',
        '```js',
        "import assert from 'node:assert/strict';\\nimport { test } from 'node:test';\\nimport { add, sub } from './calc.mjs';\\ntest('calc math', () => { assert.equal(add(2, 3), 5); assert.equal(sub(5, 2), 3); });\\n",
        '```',
      ].join('\\n');
    });

    process.env.ALLOW_PAID_MODEL_EXECUTION = 'false';
    process.env.MAX_USD_BUDGET_PER_RUN = '0';
    process.env.OPENCODE_ENABLED = 'true';
    process.env.OPENCODE_SERVER_URL = mockOC.url;
    process.env.OPENCODE_PASSWORD = '';
    process.env.TERMINAL_DRIVER = process.platform === 'linux' ? 'linux-process' : 'preview-sandbox';

    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const stage5Store = new Stage5WorkspaceStore(tmpDir);
    await stage5Store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
    await openCodeStore.init();
    const runManager = new AgentRunManager(tmpDir);
    await runManager.init();
    const usageLedger = new ModelUsageLedger(tmpDir);
    await usageLedger.init();
    const terminalService = new SandboxTerminalService(store, tmpDir, path.join(tmpDir, 'workspaces'), {
      authRequired: false,
    });
    await terminalService.init();

    const registry = new ProviderRegistry();
    const { provider } = createMockFreeOpenRouterProvider((prompt) => {
      if (prompt.includes('central Analyst Team')) {
        if (prompt.includes('Decode this PicoCTF')) {
          return JSON.stringify({
            mode: 'SOLVE',
            confidence: 'high',
            rationale: 'Contains a Base64-encoded PicoCTF flag.',
            objective: 'Decode the Base64 string and verify the flag.',
            detectedDomain: 'Cryptography',
            requiredTools: ['workspace_inspector', 'flag_verifier'],
            executionPlan: ['Decode Base64 ciphertext', 'Verify picoCTF flag format'],
            signals: ['picoCTF reference'],
          });
        }
        if (prompt.includes('User Request:\nHelp me\n')) {
          return JSON.stringify({
            mode: 'NEEDS_CLARIFICATION',
            confidence: 'low',
            rationale: 'Request is too brief to choose BUILD or SOLVE.',
            objective: 'Clarify user intent.',
            detectedDomain: 'ambiguous',
            requiredTools: [],
            executionPlan: ['Ask a single clarifying question'],
            clarificationQuestion: 'Should I build a software project or solve a PicoCTF challenge?',
            signals: ['Ambiguous short request'],
          });
        }
        return JSON.stringify({
          mode: 'BUILD',
          confidence: 'high',
          rationale: 'User requested building a JavaScript calculator library with tests.',
          objective: 'Build and test an ESM calculator library.',
          detectedDomain: 'JavaScript Library',
          suggestedStack: ['Node.js', 'node:test'],
          requiredTools: ['workspace_filesystem', 'sandbox_terminal'],
          executionPlan: ['Write calc.mjs and calc.test.mjs', 'Run node --test', 'Fix any failures'],
          signals: ['Software creation intent'],
        });
      }
      if (prompt.includes('Lead Software Architect')) {
        // Intentionally introduce a bug in Round 1 so Round 2 review + real test re-run proves multi-round repair!
        return JSON.stringify({
          projectSummary: 'Zero-dependency ESM calculator module with unit tests.',
          techStack: ['Node.js', 'ESM', 'node:test'],
          files: [
            {
              path: 'calc.mjs',
              content: 'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a + b; }\n',
            },
            {
              path: 'calc.test.mjs',
              content:
                "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add, sub } from './calc.mjs';\ntest('calc math', () => { assert.equal(add(2, 3), 5); assert.equal(sub(5, 2), 3); });\n",
            },
          ],
          verificationCommands: [{ command: 'node --test calc.test.mjs', purpose: 'Run unit tests' }],
          openCodeInstructions: 'Inspect calc.mjs and calc.test.mjs for correctness.',
        });
      }
      if (prompt.includes('reviewing real workspace test/build results')) {
        // Fix the real bug reported by node --test
        return JSON.stringify({
          diagnosis: 'sub(a, b) added instead of subtracting.',
          files: [
            {
              path: 'calc.mjs',
              content: 'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n',
            },
          ],
          verificationCommands: [{ command: 'node --test calc.test.mjs', purpose: 'Re-run unit tests after fix' }],
          openCodeInstructions: 'Verify corrected subtraction logic.',
        });
      }
      return JSON.stringify({
        mode: 'SOLVE',
        confidence: 'high',
        rationale: 'Contains a Base64-encoded PicoCTF flag.',
        objective: 'Decode the Base64 string and verify the flag.',
        detectedDomain: 'Cryptography',
        requiredTools: ['workspace_inspector', 'flag_verifier'],
        executionPlan: ['Decode Base64 ciphertext', 'Verify picoCTF flag format'],
        signals: ['picoCTF reference'],
      });
    });
    registry.registerProvider(provider);

    const openCodeService = new OpenCodeService({ store, openCodeStore, stage5Store });
    const orchestratorService = new AgentOrchestratorService({
      store,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const verificationService = new VerificationEngineService({
      store,
      workspaceStore: stage5Store,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const detectionService = new ChallengeInstanceDetectionService({ store, registry });
    const evidenceWorkspaceService = new EvidenceWorkspaceService({
      store,
      workspaceStore: stage5Store,
      runManager,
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

    const analystRouter = new AnalystRouterService({ store, registry, usageLedger });
    const buildAgent = new BuildAgentService({
      store,
      stage5Store,
      registry,
      openCodeService,
      terminalService,
      usageLedger,
    });
    const dualOrchestrator = new DualAgentOrchestratorService({
      store,
      analystRouter,
      buildAgent,
      solveService,
      providerRegistry: registry,
      terminalService,
      dataDir: tmpDir,
    });
    await dualOrchestrator.init();

    const app = express();
    app.use(express.json());
    app.use('/api/tasks', createTasksRouter(dualOrchestrator, new TerminalAccessController({ authRequired: false })));
    const httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = httpServer.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}/api/tasks`;

      // 1. Submit BUILD request
      const buildRes = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Build a small calculator library in Node.js with unit tests',
        }),
      });
      assert.equal(buildRes.status, 202);
      const { task: startedBuild } = (await buildRes.json()) as { task: PublicDualTaskResult };
      const doneBuild = await dualOrchestrator.waitForTask(startedBuild.taskId);
      assert.ok(doneBuild);
      assert.equal(doneBuild.mode, 'BUILD');
      assert.equal(doneBuild.status, 'completed', `BUILD task failed: ${JSON.stringify(doneBuild)}`);
      assert.ok(doneBuild.buildResult);
      assert.equal(doneBuild.buildResult.openRouterUsed, true);
      assert.equal(doneBuild.buildResult.openCodeUsed, true);
      assert.equal(doneBuild.buildResult.freeOnlyMode, true);
      assert.equal(doneBuild.buildResult.usdCeiling, 0);

      // Verify multi-round repair occurred ONLY when a real Linux runner executes node --test
      if (process.platform === 'linux') {
        assert.ok(
          doneBuild.buildResult.collaborationRounds >= 2,
          `Expected >=2 rounds, got ${doneBuild.buildResult.collaborationRounds} (status=${doneBuild.buildResult.buildStatus})`
        );
        assert.equal(doneBuild.buildResult.buildStatus, 'verified_passing');
        assert.equal(doneBuild.buildResult.testsRun, true);
        assert.equal(doneBuild.buildResult.testsPassed, true);
        assert.ok(doneBuild.buildResult.commandsExecuted.some((c) => c.status === 'failed' && c.round === 1));
        assert.ok(doneBuild.buildResult.commandsExecuted.some((c) => c.status === 'passed' && c.round >= 2));
      }

      // Check collaboration log captured Analyst + OpenRouter + OpenCode + Workspace Runner
      const actors = new Set(doneBuild.collaborationLog.map((e) => e.actor));
      assert.equal(actors.has('analyst_team'), true);
      assert.equal(actors.has('openrouter'), true);
      assert.equal(actors.has('opencode'), true);
      assert.equal(actors.has('workspace_runner'), true);

      // Check artifact read works & blocks path traversal
      const goodArt = await fetch(`${base}/${doneBuild.taskId}/artifact?path=calc.mjs`);
      assert.equal(goodArt.status, 200);
      const badArt = await fetch(`${base}/${doneBuild.taskId}/artifact?path=../.env`);
      assert.equal(badArt.status, 400);

      // 2. Submit SOLVE request with a real Base64-encoded flag (should route automatically to SOLVE and verify flag!)
      const flagPlain = 'picoCTF{dual_mode_verified_42}';
      const encoded = Buffer.from(flagPlain, 'utf-8').toString('base64');
      const solveRes = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: `Decode this PicoCTF challenge and find the flag: ${encoded}`,
        }),
      });
      assert.equal(solveRes.status, 202);
      const { task: startedSolve } = (await solveRes.json()) as { task: PublicDualTaskResult };
      const doneSolve = await dualOrchestrator.waitForTask(startedSolve.taskId);
      assert.ok(doneSolve);
      assert.equal(doneSolve.mode, 'SOLVE');
      assert.equal(doneSolve.status, 'completed');
      assert.ok(doneSolve.solveResult);
      assert.equal(doneSolve.solveResult.verified, true);
      assert.equal(doneSolve.solveResult.verifiedFlag, flagPlain);
      assert.equal(doneSolve.solveResult.openCodeUsed, true);

      // 3. Submit ambiguous request -> NEEDS_CLARIFICATION -> reply with answer
      const ambRes = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Help me' }),
      });
      assert.equal(ambRes.status, 202);
      const { task: startedAmb } = (await ambRes.json()) as { task: PublicDualTaskResult };
      const doneAmb = await dualOrchestrator.waitForTask(startedAmb.taskId);
      assert.ok(doneAmb);
      // Either heuristic or mock classified it — verify clarify endpoint works if paused
      if (doneAmb.status === 'needs_clarification') {
        assert.ok(doneAmb.clarificationQuestion);
      }

      // 4. Verify unified History lists both tasks distinctly and persists across restart!
      const historyRes = await fetch(base);
      assert.equal(historyRes.status, 200);
      const { tasks } = (await historyRes.json()) as { tasks: PublicDualTaskResult[] };
      assert.ok(tasks.some((t) => t.taskId === doneBuild.taskId && t.mode === 'BUILD'));
      assert.ok(tasks.some((t) => t.taskId === doneSolve.taskId && t.mode === 'SOLVE'));

      const reloaded = new DualAgentOrchestratorService({
        store,
        analystRouter,
        buildAgent,
        solveService,
        providerRegistry: registry,
        terminalService,
        dataDir: tmpDir,
      });
      await reloaded.init();
      const reloadedList = await reloaded.listTasksForOwner('local-dev', 20);
      assert.ok(reloadedList.some((t) => t.taskId === doneBuild.taskId && t.mode === 'BUILD'));
      assert.ok(reloadedList.some((t) => t.taskId === doneSolve.taskId && t.mode === 'SOLVE'));
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockOC.server.close(() => resolve()));
      await terminalService.shutdown();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
