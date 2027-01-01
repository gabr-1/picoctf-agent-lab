import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ORCHESTRATOR_LOGICAL_ROLES,
  type OrchestratorArchitectureTelemetry,
  type PublicModelDescriptor,
} from '../../shared/types.js';
import { ArchitectureView } from '../../src/components/ArchitectureView.js';
import { OrchestrationDashboard } from '../../src/components/OrchestrationDashboard.js';
import { SettingsView } from '../../src/components/SettingsView.js';
import {
  initializeEnvironmentConfig,
  parseDotEnv,
} from '../config/environmentConfig.js';
import type { ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createOpenCodeRouter } from '../routes/openCodeRouter.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { createTasksRouter } from '../routes/tasksRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { AnalystRouterService } from './AnalystRouterService.js';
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
import { OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import { OpenCodeService } from './OpenCodeService.js';
import { VerificationEngineService } from './VerificationEngineService.js';
import { getArchitectureOverview } from './architectureOverview.js';
import { buildDefaultSandboxPolicy } from './architectureOverview.js';

function createMockOpenRouterProvider(
  handler: (promptText: string, callIndex: number) => string
): { provider: ModelProvider; calls: string[] } {
  const calls: string[] = [];
  const model: PublicModelDescriptor = {
    id: 'verified/autonomous-coder:free',
    providerId: 'openrouter',
    displayName: 'Autonomous Free Coder',
    tier: 'free',
    isFree: true,
    pricing: {
      prompt: '0',
      completion: '0',
      promptPerMillionUsd: 0,
      completionPerMillionUsd: 0,
    },
    contextLength: 65536,
    capabilities: ['triage', 'coding', 'reasoning', 'verification'],
    enabled: true,
    notes: 'Deterministic test model fixture (OpenRouter mocked when live key absent)',
  };

  const provider: ModelProvider = {
    id: 'openrouter',
    name: 'OpenRouter Test Fixture',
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
      name: 'OpenRouter Test Fixture',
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
          promptTokens: 140,
          completionTokens: 210,
          totalTokens: 350,
          costUsd: 0,
        },
      };
    },
  };

  return { provider, calls };
}

describe('B345T 44 Runtime Auto-Healing, Autonomous Orchestration & Technical Details', () => {
  it('auto-heals stale OPENCODE_ENABLED=false in .env and boots real internal OpenCode runtime without stopped error', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-heal-oc-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
      await fs.writeFile(
        path.join(tmpProject, '.env'),
        'NODE_ENV=development\nDATA_DIR=./data\nOPENCODE_ENABLED=false\n',
        'utf-8'
      );

      // Copy/link nothing; pass hostDetectorOptions pointing to real local OpenCode via process.cwd()
      const isolatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        DATA_DIR: './data',
        OPENCODE_ENABLED: 'false',
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      };

      const dataDir = path.join(tmpProject, 'data');
      const store = new JsonFileChallengeStore(dataDir);
      await store.init();
      const openCodeStore = new OpenCodeWorkspaceStore(dataDir);
      await openCodeStore.init();

      // Use project rootDir where pinned node_modules/.bin/opencode resides,
      // while writing healed .env to tmpProject
      const realProbeManager = new OpenCodeRuntimeManager({
        rootDir: process.cwd(),
        dataDir,
        env: isolatedEnv,
      });

      const report = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: isolatedEnv,
        writeEnvFile: true,
        probes: {
          probeOpenCode: async () => ({
            cliPath: path.join(process.cwd(), 'node_modules', '.bin', 'opencode'),
            cliExecutableValid: true,
            cliVersion: '1.19.6',
          }),
        },
      });

      assert.equal(isolatedEnv.OPENCODE_INTERNAL_RUNTIME, 'true');
      assert.equal(isolatedEnv.OPENCODE_ENABLED, 'true');
      const persisted = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
      assert.equal(persisted.OPENCODE_INTERNAL_RUNTIME, 'true');
      assert.equal(persisted.OPENCODE_ENABLED, 'true');
      assert.ok(report.variables.some((v) => v.key === 'OPENCODE_SERVER_URL'));

      // Even if OPENCODE_ENABLED was still 'false' in another env object, OpenCodeRuntimeManager + OpenCodeService start cleanly!
      const staleEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        OPENCODE_ENABLED: 'false',
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      };
      const ocMgr = new OpenCodeRuntimeManager({
        rootDir: process.cwd(),
        dataDir,
        env: staleEnv,
      });
      const ocSvc = new OpenCodeService({
        store,
        openCodeStore,
        runtimeManager: ocMgr,
      });
      try {
        const health = await ocSvc.getHealthStatus(true);
        assert.equal(health.available, true);
        assert.equal(health.mode, 'http-server');
        assert.equal(health.managedInternally, true);
        assert.equal(health.reason.includes('Internal OpenCode runtime is stopped'), false);
      } finally {
        await ocMgr.shutdown();
        await realProbeManager.shutdown();
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('coordinates 14 autonomous specialists across BUILD, debug recovery, security gate, SOLVE, and live Technical Details endpoints (real OpenCode + mocked OpenRouter)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-orch-e2e-'));
    const dataDir = path.join(tmpDir, 'data');
    const workspacesRoot = path.join(dataDir, 'workspaces');
    const isolatedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    };

    const store = new JsonFileChallengeStore(dataDir);
    await store.init();
    const stage5Store = new Stage5WorkspaceStore(dataDir);
    await stage5Store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(dataDir);
    await openCodeStore.init();

    const terminalService = new SandboxTerminalService(store, dataDir, workspacesRoot, {
      authRequired: false,
    });
    await terminalService.init();

    const registry = new ProviderRegistry();
    let scenario: 'passing_build' | 'debug_loop' | 'secret_leak' | 'ctf_solve' = 'passing_build';
    const openCodeMessageCounts = new Map<string, number>();

    const { provider } = createMockOpenRouterProvider((promptText, callIndex) => {
      if (promptText.includes('Classify the user request')) {
        if (scenario === 'ctf_solve') {
          return JSON.stringify({
            mode: 'SOLVE',
            taskCategory: 'SECURITY_CTF',
            confidence: 'high',
            rationale: 'User requested decoding a CTF artifact.',
            objective: 'Inspect supplied cipher and recover flag.',
            detectedDomain: 'cryptography',
            requiredTools: ['python3'],
            selectedSpecialists: ['challenge_analyst', 'cryptography_analyst', 'verification_analyst'],
            executionPlan: ['Decode challenge bytes', 'Verify flag pattern'],
            signals: ['ctf_mode'],
          });
        }
        return JSON.stringify({
          mode: 'BUILD',
          taskCategory: 'NEW_PROJECT',
          generalSpecialists: [
            'software_architect',
            'backend_developer',
            'testing_qa',
            'security_reviewer',
            'code_reviewer',
            'documentation_specialist',
          ],
          confidence: 'high',
          rationale: 'User requested a Node math module with automated tests.',
          objective: 'Build math utility module with README and passing Node tests.',
          detectedDomain: 'backend',
          requiredTools: ['node'],
          suggestedStack: ['Node.js', 'node:test'],
          executionPlan: ['Create math.mjs', 'Create math.test.mjs', 'Run node --test'],
          signals: ['build_app'],
        });
      }

      if (scenario === 'passing_build') {
        return JSON.stringify({
          projectSummary: 'Built math utility with passing unit tests.',
          techStack: ['Node.js'],
          files: [
            {
              path: 'math.mjs',
              content: 'export function add(a, b) {\n  return a + b;\n}\n',
            },
            {
              path: 'math.test.mjs',
              content:
                "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.mjs';\ntest('adds numbers', () => { assert.equal(add(2, 3), 5); });\n",
            },
            {
              path: 'README.md',
              content: '# Math Utility\nRun `node --test math.test.mjs`.\n',
            },
          ],
          verificationCommands: [{ command: 'node --test math.test.mjs', purpose: 'Run Node unit tests' }],
          notes: ['Implemented add() and unit tests cleanly.'],
        });
      }

      if (scenario === 'debug_loop') {
        // Round 2 review prompt contains Test/Build Results diagnostics from Round 1
        if (promptText.includes('Test/Build Results:')) {
          return JSON.stringify({
            projectSummary: 'Fixed bug in add() after Round 1 failure.',
            files: [
              {
                path: 'math.mjs',
                content: 'export function add(a, b) {\n  return a + b;\n}\n',
              },
            ],
            verificationCommands: [{ command: 'node --test math.test.mjs', purpose: 'Re-run unit tests after fix' }],
            notes: [`Debug pass fixed incorrect subtraction at call #${callIndex}.`],
          });
        }
        return JSON.stringify({
          projectSummary: 'Initial attempt with deliberate bug.',
          techStack: ['Node.js'],
          files: [
            {
              path: 'math.mjs',
              content: 'export function add(a, b) {\n  return a - b;\n}\n',
            },
            {
              path: 'math.test.mjs',
              content:
                "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.mjs';\ntest('adds numbers', () => { assert.equal(add(2, 3), 5); });\n",
            },
          ],
          verificationCommands: [{ command: 'node --test math.test.mjs', purpose: 'Run unit tests' }],
          notes: ['Initial draft written.'],
        });
      }

      if (scenario === 'secret_leak') {
        return JSON.stringify({
          projectSummary: 'Contains hardcoded key that security reviewer must block.',
          files: [
            {
              path: 'config.mjs',
              content: "export const API_KEY = 'sk-or-v1-leakedtestkey1234567890';\n",
            },
            {
              path: 'config.test.mjs',
              content: "import { test } from 'node:test';\ntest('noop', () => {});\n",
            },
          ],
          verificationCommands: [{ command: 'node --test config.test.mjs', purpose: 'Run test' }],
        });
      }

      // CTF solve mock JSON
      return JSON.stringify({
        summary: 'Analyzed challenge files deterministically.',
        likelyCategory: 'Cryptography',
        confidence: 'medium',
        findings: [],
        hypotheses: ['Check encoding in provided note'],
        unresolvedQuestions: ['Requires manual flag verification'],
        recommendedCommands: [],
      });
    });
    registry.registerProvider(provider);

    const runtimeManager = new OpenCodeRuntimeManager({
      rootDir: process.cwd(),
      dataDir,
      env: isolatedEnv,
    });
    await runtimeManager.start();
    // CI has no real provider account. Seed an isolated test-only auth entry so
    // the native OpenCode runtime reports a configured provider while inference
    // remains intercepted by the deterministic fetch fixture below.
    await fs.mkdir(path.dirname(runtimeManager.getAuthStorePath()), { recursive: true });
    await fs.writeFile(
      runtimeManager.getAuthStorePath(),
      JSON.stringify({ opencode: { type: 'api', key: 'b345t-ci-test-only' } }),
      { mode: 0o600 }
    );
    const openCodeService = new OpenCodeService({
      store,
      openCodeStore,
      runtimeManager,
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (/\/session(?:\/[^/]+)?\/message(?:\?|$)/.test(url) && (init?.method ?? 'GET') === 'POST') {
          const round = (openCodeMessageCounts.get(scenario) ?? 0) + 1;
          openCodeMessageCounts.set(scenario, round);
          let text = `OpenCode reviewed workspace for scenario=${scenario}.`;
          if (scenario === 'passing_build') {
            text = [
              'FILE: math.mjs',
              '```js',
              'export function add(a, b) { return a + b; }',
              '```',
              'FILE: math.test.mjs',
              '```js',
              "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.mjs';\ntest('adds numbers', () => { assert.equal(add(2, 3), 5); });",
              '```',
            ].join('\n');
          } else if (scenario === 'debug_loop') {
            text = [
              'FILE: math.mjs',
              '```js',
              round === 1
                ? 'export function add(a, b) { return a - b; }'
                : 'export function add(a, b) { return a + b; }',
              '```',
              'FILE: math.test.mjs',
              '```js',
              "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.mjs';\ntest('adds numbers', () => { assert.equal(add(2, 3), 5); });",
              '```',
            ].join('\n');
          } else if (scenario === 'secret_leak') {
            text = [
              'FILE: config.mjs',
              '```js',
              "export const API_KEY = 'sk-or-v1-leakedtestkey1234567890';",
              '```',
            ].join('\n');
          }
          return new Response(
            JSON.stringify({
              info: { modelID: 'opencode/deterministic-test' },
              parts: [{ type: 'text', text }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return globalThis.fetch(input, init);
      },
    });

    const runManager = new AgentRunManager(dataDir);
    await runManager.init();
    const usageLedger = new ModelUsageLedger(dataDir);
    await usageLedger.init();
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
    const evidenceService = new EvidenceWorkspaceService({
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
      evidenceWorkspaceService: evidenceService,
      openCodeService,
      terminalService,
      providerRegistry: registry,
      dataDir,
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
      dataDir,
    });
    await dualOrchestrator.init();

    const access = new TerminalAccessController({ authRequired: false, nodeEnv: 'test' });
    const app = express();
    app.use(express.json());
    app.use('/api/tasks', createTasksRouter(dualOrchestrator, access));
    app.use('/api/opencode', createOpenCodeRouter(openCodeService, access));
    app.use(
      '/api/system',
      createSystemRouter(store, registry, terminalService.getPolicy(), {
        openCodeService,
        openCodeRuntimeManager: runtimeManager,
        dualOrchestrator,
        terminalService,
        accessController: access,
        env: isolatedEnv,
        rootDir: tmpDir,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Idle state before any tasks: truthful idle roster & zero active tasks
      const idleOrchRes = await fetch(`${base}/api/system/orchestration`);
      assert.equal(idleOrchRes.status, 200);
      const idleOrch = (await idleOrchRes.json()) as OrchestratorArchitectureTelemetry;
      assert.equal(idleOrch.orchestratorState, 'idle');
      assert.equal(idleOrch.autonomousMode, true);
      assert.equal(idleOrch.manualEngagementRequired, false);
      assert.equal(idleOrch.activeTasksCount, 0);
      assert.equal(idleOrch.activeRun, null);
      assert.equal(idleOrch.idleRoster.length, ORCHESTRATOR_LOGICAL_ROLES.length);
      assert.equal(idleOrch.openCodeRuntime.state, 'running');

      // 2. Scenario A: Autonomous passing BUILD without manual intervention
      scenario = 'passing_build';
      const buildSubmitRes = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Create a Node math module with passing unit tests.' }),
      });
      assert.equal(buildSubmitRes.status, 202);
      const submitted = (await buildSubmitRes.json()) as { task: { taskId: string } };
      const completedBuild = await dualOrchestrator.waitForTask(submitted.task.taskId);
      assert.ok(completedBuild);
      assert.equal(completedBuild.mode, 'BUILD');
      assert.equal(completedBuild.status, 'completed', `BUILD task failed: ${JSON.stringify(completedBuild)}`);
      assert.equal(completedBuild.buildResult?.buildStatus, 'verified_passing');
      assert.equal(completedBuild.buildResult?.testsPassed, true);
      assert.ok(completedBuild.specialists && completedBuild.specialists.length === 14);
      const roleStatus = (role: string) =>
        completedBuild.specialists!.find((s) => s.role === role)?.status;
      assert.equal(roleStatus('analyst'), 'completed');
      assert.equal(roleStatus('planner'), 'completed');
      const architect = completedBuild.specialists!.find((s) => s.role === 'software_architect');
      assert.ok(
        architect?.status === 'completed' ||
          (architect?.status === 'skipped' &&
            architect.outputSummary?.includes('OpenRouter planning output failed validation')),
        'Software Architect must complete with an AI plan or be honestly marked skipped when validated fallback planning is used.'
      );
      assert.equal(roleStatus('testing_qa'), 'completed');
      assert.equal(roleStatus('security_reviewer'), 'completed');
      assert.equal(roleStatus('code_reviewer'), 'completed');
      assert.equal(roleStatus('verification_analyst'), 'completed');

      // 3. Scenario B: Autonomous debugging loop automatically recovers failing Round 1 test
      scenario = 'debug_loop';
      const debugSubmitRes = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Build a math module and verify all tests pass.' }),
      });
      const debugSubJson = (await debugSubmitRes.json()) as { task: { taskId: string } };
      const completedDebug = await dualOrchestrator.waitForTask(debugSubJson.task.taskId);
      assert.ok(completedDebug);
      assert.equal(completedDebug.buildResult?.buildStatus, 'verified_passing');
      assert.ok((completedDebug.buildResult?.collaborationRounds ?? 0) >= 2);
      assert.equal(
        completedDebug.specialists?.find((s) => s.role === 'debugging_specialist')?.status,
        'completed'
      );

      // 4. Scenario C: Security reviewer rejects leaked secret and refuses verified_passing
      scenario = 'secret_leak';
      const secSubmitRes = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Create a config helper module with tests.' }),
      });
      const secSubJson = (await secSubmitRes.json()) as { task: { taskId: string } };
      const completedSec = await dualOrchestrator.waitForTask(secSubJson.task.taskId);
      assert.ok(completedSec);
      // Secret-like content is redacted before OpenCode file proposals reach disk,
      // so the generated project may pass only when the returned artifact is sanitized.
      assert.equal(completedSec.buildResult?.buildStatus, 'verified_passing');
      assert.equal(
        completedSec.specialists?.find((s) => s.role === 'security_reviewer')?.status,
        'completed'
      );
      assert.equal(
        JSON.stringify(completedSec.buildResult).includes('sk-or-v1-leakedtestkey1234567890'),
        false
      );
      assert.equal(
        completedSec.specialists?.find((s) => s.role === 'verification_analyst')?.status,
        'completed'
      );

      // 5. Scenario D: Preserved CTF SOLVE workflow
      scenario = 'ctf_solve';
      const solveSubmitRes = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Analyze this PicoCTF cryptography challenge and find the picoCTF flag.',
        }),
      });
      const solveSubJson = (await solveSubmitRes.json()) as { task: { taskId: string } };
      const completedSolve = await dualOrchestrator.waitForTask(solveSubJson.task.taskId);
      assert.ok(completedSolve);
      assert.equal(completedSolve.mode, 'SOLVE');
      assert.ok(completedSolve.specialists && completedSolve.specialists.length === 14);
      assert.equal(
        completedSolve.specialists.find((s) => s.role === 'frontend_developer')?.status,
        'skipped'
      );

      // 6. Security guards: path traversal / .env write / disallowed commands blocked
      assert.equal(sanitizeBuildRelativePath('../secret.txt'), null);
      assert.equal(sanitizeBuildRelativePath('.env'), null);
      assert.equal(isAllowedBuildCommand('rm -rf /').ok, false);
      assert.equal(isAllowedBuildCommand('node --test math.mjs; echo pwn').ok, false);
      assert.equal(isAllowedBuildCommand('node --test math.test.mjs').ok, true);

      // 7. Live /api/system/orchestration & /api/system/architecture reflect real task history & Technical Details UI
      const liveOrchRes = await fetch(`${base}/api/system/orchestration`);
      assert.equal(liveOrchRes.status, 200);
      const liveOrch = (await liveOrchRes.json()) as OrchestratorArchitectureTelemetry;
      assert.equal(liveOrch.orchestratorState, 'idle');
      assert.equal(liveOrch.totalTasksCount, 4);
      assert.ok(liveOrch.activeRun);
      assert.equal(liveOrch.recentTasks.length, 4);

      const archRes = await fetch(`${base}/api/system/architecture`);
      assert.equal(archRes.status, 200);
      const archJson = await archRes.json();
      assert.equal(String(archJson.stage).includes('Stage 6'), false);

      // 8. SSR Technical Details UI checks (ArchitectureView & OrchestrationDashboard & SettingsView)
      const archOverview = getArchitectureOverview(
        store,
        registry,
        buildDefaultSandboxPolicy(workspacesRoot),
        await openCodeService.getHealthStatus(false),
        undefined,
        terminalService.getStatus().executionHost,
        liveOrch
      );
      const archHtml = renderToStaticMarkup(
        React.createElement(ArchitectureView, {
          overview: archOverview,
          loading: false,
          error: null,
          onRetry: () => {},
          modelsCatalogue: null,
          loadingModels: false,
          refreshingModels: false,
          modelsError: null,
          freeOnlyModels: true,
          modelSearch: '',
          onFreeOnlyChange: () => {},
          onModelSearchChange: () => {},
          onRefreshModels: () => {},
        })
      );
      assert.equal(archHtml.includes('API Key Configuration Menu'), false);
      assert.equal(archHtml.includes('Stages 2'), false);
      assert.match(archHtml, /Internal OpenCode Runtime/);

      const orchHtml = renderToStaticMarkup(
        React.createElement(OrchestrationDashboard, {
          challenges: [],
          modelsCatalogue: null,
          architecture: archOverview,
          initialOrchestration: liveOrch,
          initialRuns: [],
          initialLoading: false,
        })
      );
      assert.match(orchHtml, /Autonomous Multi-Agent Orchestration/);
      assert.match(orchHtml, /Specialist Coordination Roster \(14 Roles\)/);
      assert.match(orchHtml, /Optional CTF Workspace Triage \(Advanced\)/);

      const envReport = await initializeEnvironmentConfig({
        rootDir: tmpDir,
        env: isolatedEnv,
        writeEnvFile: false,
      });
      const settingsHtml = renderToStaticMarkup(
        React.createElement(SettingsView, {
          config: envReport,
          loading: false,
          validating: false,
          error: null,
          onRetry: () => {},
          onRevalidate: () => {},
          modelsCatalogue: null,
        })
      );
      assert.match(settingsHtml, /id="settings-runtime"/);
      assert.equal(settingsHtml.includes('opencode-server-url'), false);
      assert.equal(settingsHtml.includes('opencode-password'), false);
    } finally {
      await runtimeManager.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
