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
  AssistantConversation,
  Challenge,
  ProjectWorkspaceSummary,
  PublicDualTaskResult,
  PublicModelDescriptor,
} from '../../shared/types.js';
import {
  buildAssistantRoute,
  buildBuilderRoute,
  buildChallengeLabRoute,
  parseAppRoute,
  resolveTaskHandoff,
} from '../../shared/workspaceRoutes.js';
import { App } from '../../src/App.js';
import type { ModelProvider } from '../interfaces/models.js';
import { ProviderExecutionError } from '../providers/OpenRouterProvider.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createAssistantRouter } from '../routes/assistantRouter.js';
import { createChallengesRouter } from '../routes/challengesRouter.js';
import { createProjectsRouter } from '../routes/projectsRouter.js';
import { createTasksRouter } from '../routes/tasksRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { AssistantConversationStore } from '../storage/AssistantConversationStore.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { AnalystRouterService } from './AnalystRouterService.js';
import { AssistantContextService } from './AssistantContextService.js';
import { AssistantModelSelector } from './AssistantModelSelector.js';
import { AssistantService } from './AssistantService.js';
import { BuildAgentService } from './BuildAgentService.js';
import { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';
import { ChallengeInstanceDetectionService } from './ChallengeInstanceDetectionService.js';
import { ChallengeSolveService } from './ChallengeSolveService.js';
import { CtfWorkspaceManager } from './CtfWorkspaceManager.js';
import { DualAgentOrchestratorService } from './DualAgentOrchestratorService.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { OpenCodeService } from './OpenCodeService.js';
import { ProjectPreviewService } from './ProjectPreviewService.js';
import { VerificationEngineService } from './VerificationEngineService.js';

function createFreeModelDescriptor(): PublicModelDescriptor {
  return {
    id: 'verified/free-handoff-model:free',
    providerId: 'openrouter',
    displayName: 'Verified Free Handoff Model',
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
    notes: 'Acceptance fixture',
  };
}

function createConfigurableOpenRouterProvider(
  responder: (promptText: string, systemPrompt: string) => Promise<string> | string
): ModelProvider {
  const model = createFreeModelDescriptor();
  return {
    id: 'openrouter',
    name: 'OpenRouter Acceptance Fixture',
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
      name: 'OpenRouter Acceptance Fixture',
      configured: true,
      tierDefault: 'free',
      modelsCount: 1,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: async (req) => {
      const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      const user = req.messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n');
      const text = await responder(user, system);
      return {
        providerId: 'openrouter',
        modelId: model.id,
        text,
        finishReason: 'stop',
        usage: {
          promptTokens: 80,
          completionTokens: 160,
          totalTokens: 240,
          costUsd: 0,
        },
      };
    },
  };
}

async function createAcceptanceHarness(options?: {
  failExecution?: boolean;
  delayMs?: number;
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-handoff-acceptance-'));
  const prevEnv = {
    ALLOW_PAID_MODEL_EXECUTION: process.env.ALLOW_PAID_MODEL_EXECUTION,
    MAX_USD_BUDGET_PER_RUN: process.env.MAX_USD_BUDGET_PER_RUN,
    OPENCODE_ENABLED: process.env.OPENCODE_ENABLED,
    TERMINAL_DRIVER: process.env.TERMINAL_DRIVER,
  };
  process.env.ALLOW_PAID_MODEL_EXECUTION = 'false';
  process.env.MAX_USD_BUDGET_PER_RUN = '0';
  process.env.OPENCODE_ENABLED = 'false';
  process.env.TERMINAL_DRIVER = process.platform === 'linux' ? 'linux-process' : 'preview-sandbox';

  const store = new JsonFileChallengeStore(tmpDir, { workspacesSubdir: 'challenges' });
  await store.init();

  const builderManager = new BuilderWorkspaceManager(tmpDir);
  await builderManager.init();

  const ctfManager = new CtfWorkspaceManager({ store, dataDir: tmpDir });
  await ctfManager.init();

  const registry = new ProviderRegistry();
  const provider = createConfigurableOpenRouterProvider(async (userPrompt, systemPrompt) => {
    if (options?.delayMs) {
      await new Promise((r) => setTimeout(r, options.delayMs));
    }

    const joined = `${systemPrompt}\n${userPrompt}`;
    if (joined.includes('central Analyst Team')) {
      if (/picoctf|ctf|decode|cipher|flag/i.test(userPrompt)) {
        return JSON.stringify({
          mode: 'SOLVE',
          confidence: 'high',
          rationale: 'Detected PicoCTF challenge analysis request.',
          objective: 'Analyze challenge input and recover the verified flag.',
          detectedDomain: 'Cryptography',
          requiredTools: ['workspace_inspector', 'flag_verifier'],
          executionPlan: ['Inspect challenge artifacts', 'Verify flag'],
          signals: ['CTF keywords'],
        });
      }
      if (/what is the difference between xss and csrf|difference between|how do i prevent/i.test(userPrompt)) {
        return JSON.stringify({
          mode: 'ASSISTANT',
          confidence: 'high',
          rationale: 'General informational security question.',
          objective: 'Explain XSS vs CSRF clearly.',
          detectedDomain: 'Product & Technical Assistance',
          requiredTools: [],
          executionPlan: ['Answer in Assistant'],
          signals: ['Informational question'],
        });
      }
      return JSON.stringify({
        mode: 'BUILD',
        confidence: 'high',
        rationale: 'Software / website development request.',
        objective: 'Build and test requested web application.',
        detectedDomain: 'Web Application',
        suggestedStack: ['HTML', 'JavaScript'],
        requiredTools: ['workspace_filesystem', 'sandbox_terminal'],
        executionPlan: ['Generate application files', 'Verify script syntax'],
        signals: ['Software build intent'],
      });
    }

    if (options?.failExecution) {
      throw new ProviderExecutionError(
        'OpenRouter authentication failed (401 User not found).',
        401,
        'auth',
        false
      );
    }

    if (joined.includes('Lead Software Architect')) {
      const darkMode = /dark mode/i.test(userPrompt);
      return JSON.stringify({
        projectSummary: darkMode
          ? 'SaaS pricing landing page updated with interactive dark mode toggle.'
          : 'Responsive SaaS pricing landing page with interactive tier toggle.',
        techStack: ['HTML', 'CSS', 'JavaScript'],
        files: [
          {
            path: 'index.html',
            content: darkMode
              ? '<!doctype html><html><body><h1>SaaS Pricing</h1><button id="theme-toggle">Dark Mode</button><script src="app.js"></script></body></html>\n'
              : '<!doctype html><html><body><h1>SaaS Pricing</h1><script src="app.js"></script></body></html>\n',
          },
          {
            path: 'app.js',
            content: darkMode
              ? "console.log('pricing ready with dark mode toggle');\n"
              : "console.log('pricing ready');\n",
          },
        ],
        verificationCommands: [{ command: 'node --check app.js', purpose: 'Syntax check app.js' }],
      });
    }

    if (joined.includes('B345T 44 Assistant')) {
      return 'XSS injects malicious scripts into trusted pages, whereas CSRF tricks an authenticated browser into submitting unintended requests. Mitigate XSS with context-aware encoding and CSP, and mitigate CSRF with SameSite cookies and CSRF tokens.';
    }

    return JSON.stringify({
      summary: 'Decoded challenge content and prepared verification.',
      commands: [],
    });
  });
  registry.registerProvider(provider);

  const terminalService = new SandboxTerminalService(
    store,
    tmpDir,
    path.join(tmpDir, 'workspaces', 'challenges'),
    { authRequired: false }
  );
  await terminalService.init();

  const runManager = new AgentRunManager(tmpDir);
  await runManager.init();
  const usageLedger = new ModelUsageLedger(tmpDir);
  await usageLedger.init();
  const stage5Store = new Stage5WorkspaceStore(tmpDir);
  await stage5Store.init();
  const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
  await openCodeStore.init();
  const openCodeService = new OpenCodeService({ store, openCodeStore, stage5Store, builderManager });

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

  const mockExecutionService = {
    handoffValidatedPlan: async (params: {
      plan: { taskId: string; workspaceId: string; workspaceType: 'builder' | 'ctf'; originalRequest: string };
      validation: { planHash: string };
      autoApplySafeFiles: boolean;
    }) => {
      if (options?.failExecution) {
        return {
          used: false,
          health: {
            enabled: true,
            available: false,
            mode: 'managed' as const,
            connectionMode: 'internal' as const,
            reason: 'Simulated execution failure.',
            checkedAt: new Date().toISOString(),
          },
          handoff: {
            taskId: params.plan.taskId,
            workspaceId: params.plan.workspaceId,
            planHash: params.validation.planHash,
            initialMessageDelivered: false,
            duplicatePrevented: false,
            error: 'Simulated execution failure.',
          },
          responseText: '',
          proposals: [],
          proposedFilesCount: 0,
          appliedFiles: [],
          error: 'Simulated execution failure.',
          warnings: ['Simulated execution failure.'],
        };
      }
      const appliedFiles: string[] = [];
      if (params.plan.workspaceType === 'builder' && params.autoApplySafeFiles) {
        const wsDir = builderManager.isBuilderProjectId(params.plan.workspaceId)
          ? await builderManager.resolveWorkspacePath(params.plan.workspaceId)
          : await store.resolveWorkspacePath(params.plan.workspaceId);
        if (wsDir) {
          await fs.mkdir(wsDir, { recursive: true });
          const darkMode = /dark mode/i.test(params.plan.originalRequest);
          await fs.writeFile(
            path.join(wsDir, 'index.html'),
            darkMode
              ? '<!doctype html><html><body><h1>SaaS Pricing</h1><button id="theme-toggle">Dark Mode</button><script src="app.js"></script></body></html>\n'
              : '<!doctype html><html><body><h1>SaaS Pricing</h1><script src="app.js"></script></body></html>\n',
            'utf-8'
          );
          await fs.writeFile(
            path.join(wsDir, 'app.js'),
            darkMode
              ? "console.log('pricing ready with dark mode toggle');\n"
              : "console.log('pricing ready');\n",
            'utf-8'
          );
          appliedFiles.push('index.html', 'app.js');
        }
      }
      return {
        used: true,
        health: {
          enabled: true,
          available: true,
          mode: 'managed' as const,
          connectionMode: 'internal' as const,
          reason: 'Mocked OpenCode ready.',
          checkedAt: new Date().toISOString(),
        },
        sessionId: `oc_${params.plan.taskId}`,
        handoff: {
          taskId: params.plan.taskId,
          workspaceId: params.plan.workspaceId,
          sessionId: `oc_${params.plan.taskId}`,
          planHash: params.validation.planHash,
          initialMessageDelivered: true,
          duplicatePrevented: false,
          deliveredAt: new Date().toISOString(),
        },
        responseText: 'OpenCode executed validated plan.',
        proposals: [],
        proposedFilesCount: appliedFiles.length,
        appliedFiles,
        warnings: [],
      };
    },
    sendCorrectionMessage: async () => ({
      used: true,
      health: null,
      handoff: {
        taskId: 'corr',
        workspaceId: 'ws',
        planHash: 'corr',
        initialMessageDelivered: true,
        duplicatePrevented: false,
      },
      responseText: 'No corrections needed.',
      proposals: [],
      proposedFilesCount: 0,
      appliedFiles: [],
      warnings: [],
    }),
  } as unknown as import('./OpenCodeExecutionService.js').OpenCodeExecutionService;

  const analystRouter = new AnalystRouterService({ store, registry, usageLedger });
  const buildAgent = new BuildAgentService({
    store,
    stage5Store,
    registry,
    openCodeService,
    executionService: mockExecutionService,
    terminalService,
    usageLedger,
    builderManager,
  });
  const previewService = new ProjectPreviewService(store, { builderManager });

  const assistantStore = new AssistantConversationStore(tmpDir);
  await assistantStore.init();
  const assistantModelSelector = new AssistantModelSelector(registry, process.env);

  const dualOrchestratorRef: { current?: DualAgentOrchestratorService } = {};
  const assistantContextService = new AssistantContextService({
    store,
    registry,
    get dualOrchestrator() {
      return dualOrchestratorRef.current;
    },
    openCodeService,
    terminalService,
    env: process.env,
  });
  const assistantService = new AssistantService({
    store: assistantStore,
    selector: assistantModelSelector,
    contextService: assistantContextService,
    registry,
    usageLedger,
  });

  const dualOrchestrator = new DualAgentOrchestratorService({
    store,
    analystRouter,
    buildAgent,
    solveService,
    providerRegistry: registry,
    executionService: mockExecutionService,
    terminalService,
    previewService,
    builderManager,
    ctfManager,
    assistantService,
    dataDir: tmpDir,
  });
  dualOrchestratorRef.current = dualOrchestrator;
  await dualOrchestrator.init();

  const accessController = new TerminalAccessController({ authRequired: false });
  const app = express();
  app.use(express.json());
  app.use('/api/tasks', createTasksRouter(dualOrchestrator, accessController));
  app.use(
    '/api/projects',
    createProjectsRouter(dualOrchestrator, previewService, accessController, { builderManager })
  );
  app.use(
    '/api/challenges',
    createChallengesRouter(store, accessController, {
      stage5Store,
      runManager,
      usageLedger,
      terminalService,
      openCodeStore,
      detectionService,
      solveService,
      ctfManager,
    })
  );
  app.use('/api/assistant', createAssistantRouter(assistantService, assistantModelSelector, accessController));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    tmpDir,
    baseUrl,
    store,
    builderManager,
    ctfManager,
    analystRouter,
    buildAgent,
    solveService,
    previewService,
    assistantService,
    providerRegistry: registry,
    terminalService,
    dualOrchestrator,
    async cleanup() {
      await previewService.shutdownAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await terminalService.shutdown();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe('Automatic Workspace Opening & Task Handoff Acceptance Suite', () => {
  it('covers scenarios 1-8 and 10: auto routing, existing vs ambiguous match, assistant non-workspace, refresh persistence, concurrency, completion & strict isolation', async () => {
    const h = await createAcceptanceHarness();
    try {
      // Scenario 1: New website request -> opens Builder with new project & files
      const s1Res = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Build a responsive SaaS pricing landing page in HTML and JS',
        }),
      });
      assert.equal(s1Res.status, 202);
      const { task: s1Started } = (await s1Res.json()) as { task: PublicDualTaskResult };
      assert.equal(s1Started.mode, 'BUILD');
      assert.ok(s1Started.handoff);
      assert.equal(s1Started.handoff.workspaceType, 'builder');
      assert.equal(s1Started.handoff.createdWorkspace, true);
      assert.equal(s1Started.handoff.matchedExisting, false);
      assert.match(s1Started.handoff.route, /^\/builder\/projects\/prj_/);
      const prj1Id = s1Started.handoff.projectId!;
      assert.ok(prj1Id.startsWith('prj_'));

      const s1Done = await h.dualOrchestrator.waitForTask(s1Started.taskId);
      assert.ok(s1Done);
      assert.equal(s1Done.status, 'completed');
      assert.equal(s1Done.handoff?.status, 'completed');
      if (process.platform === 'linux') {
        assert.equal(s1Done.buildResult?.buildStatus, 'verified_passing');
      }

      const prj1Res = await fetch(`${h.baseUrl}/api/projects/${prj1Id}`);
      assert.equal(prj1Res.status, 200);
      const prj1Detail = (await prj1Res.json()) as {
        project: {
          summary: ProjectWorkspaceSummary;
          files: Array<{ path: string }>;
          tasks: PublicDualTaskResult[];
        };
      };
      assert.ok(prj1Detail.project.files.some((f) => f.path === 'index.html'));
      assert.ok(prj1Detail.project.files.some((f) => f.path === 'app.js'));

      // Scenario 2a: Modify existing project -> opens exact existing project without duplicating
      const s2Res = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Add a dark mode toggle to the SaaS pricing landing page',
        }),
      });
      assert.equal(s2Res.status, 202);
      const { task: s2Started } = (await s2Res.json()) as { task: PublicDualTaskResult };
      assert.equal(s2Started.handoff?.projectId, prj1Id);
      assert.equal(s2Started.handoff?.matchedExisting, true);
      assert.equal(s2Started.handoff?.createdWorkspace, false);
      const s2Done = await h.dualOrchestrator.waitForTask(s2Started.taskId);
      assert.equal(s2Done?.status, 'completed');
      const projectsAfterS2 = await h.builderManager.listProjects('local-dev');
      assert.equal(projectsAfterS2.length, 1);

      // Scenario 2b: Create second project, then submit ambiguous edit -> single clarification -> auto-opens selected project
      const p2Res = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Create a new personal budget dashboard web app',
        }),
      });
      const { task: p2Started } = (await p2Res.json()) as { task: PublicDualTaskResult };
      await h.dualOrchestrator.waitForTask(p2Started.taskId);
      assert.equal((await h.builderManager.listProjects('local-dev')).length, 2);

      const ambRes = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Update the layout styling on my existing project',
        }),
      });
      const { task: ambStarted } = (await ambRes.json()) as { task: PublicDualTaskResult };
      const ambDone = await h.dualOrchestrator.waitForTask(ambStarted.taskId);
      assert.ok(ambDone);
      assert.equal(ambDone.status, 'needs_clarification');
      assert.ok((ambDone.clarificationCandidates?.length ?? 0) >= 2);
      assert.equal(ambDone.handoff ?? null, null);

      const clarifyRes = await fetch(`${h.baseUrl}/api/tasks/${ambDone.taskId}/clarify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          answer: `Open SaaS Pricing (${prj1Id})`,
        }),
      });
      assert.equal(clarifyRes.status, 202);
      const { task: clarified } = (await clarifyRes.json()) as { task: PublicDualTaskResult };
      assert.ok(clarified.handoff);
      assert.equal(clarified.handoff.projectId, prj1Id);
      assert.equal(clarified.handoff.route, buildBuilderRoute(prj1Id));
      await h.dualOrchestrator.waitForTask(clarified.taskId);

      // Scenario 3: New CTF challenge -> opens Challenge Lab & verifies flag
      const challengeCountBeforeS3 = (await h.store.list()).length;
      const flagPlain = 'picoCTF{handoff_verified_99}';
      const flagB64 = Buffer.from(flagPlain, 'utf-8').toString('base64');
      const s3Res = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: `Decode this PicoCTF base64 challenge and recover the flag: ${flagB64}`,
        }),
      });
      assert.equal(s3Res.status, 202);
      const { task: s3Started } = (await s3Res.json()) as { task: PublicDualTaskResult };
      assert.equal(s3Started.mode, 'SOLVE');
      assert.ok(s3Started.handoff);
      assert.equal(s3Started.handoff.workspaceType, 'ctf');
      assert.equal(s3Started.handoff.createdWorkspace, true);
      assert.match(s3Started.handoff.route, /^\/challenge-lab\/challenges\/chal_/);
      const chalId = s3Started.handoff.challengeId!;

      const s3Done = await h.dualOrchestrator.waitForTask(s3Started.taskId);
      assert.ok(s3Done);
      assert.equal(s3Done.status, 'completed');
      assert.equal(s3Done.handoff?.status, 'completed');
      assert.equal(s3Done.solveResult?.verified, true);
      assert.equal(s3Done.solveResult?.verifiedFlag, flagPlain);
      const challengeCountAfterS3 = (await h.store.list()).length;
      assert.equal(challengeCountAfterS3, challengeCountBeforeS3 + 1);

      const chalRes = await fetch(`${h.baseUrl}/api/challenges/${chalId}`);
      assert.equal(chalRes.status, 200);
      const chalDetail = (await chalRes.json()) as { challenge: Challenge };
      assert.equal(chalDetail.challenge.id, chalId);

      // Scenario 4: Continue existing challenge -> matches existing chal_* without duplicating
      const s4Res = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: `Continue analyzing challenge ${chalId} and verify the PicoCTF flag`,
        }),
      });
      assert.equal(s4Res.status, 202);
      const { task: s4Started } = (await s4Res.json()) as { task: PublicDualTaskResult };
      assert.equal(s4Started.handoff?.challengeId, chalId);
      assert.equal(s4Started.handoff?.matchedExisting, true);
      assert.equal(s4Started.handoff?.createdWorkspace, false);
      await h.dualOrchestrator.waitForTask(s4Started.taskId);
      assert.equal((await h.store.list()).length, challengeCountAfterS3);

      // Scenario 5: Ordinary question -> routes to Assistant, creates ZERO projects & ZERO challenges
      const projectCountBeforeS5 = (await h.builderManager.listProjects('local-dev')).length;
      const challengeCountBeforeS5 = (await h.store.list()).length;

      const s5Res = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'What is the difference between XSS and CSRF and how do I prevent them?',
        }),
      });
      assert.equal(s5Res.status, 202);
      const { task: s5Started } = (await s5Res.json()) as { task: PublicDualTaskResult };
      assert.equal(s5Started.mode, 'ASSISTANT');
      assert.ok(s5Started.handoff);
      assert.equal(s5Started.handoff.workspaceType, 'assistant');
      assert.match(s5Started.handoff.route, /^\/assistant\/conversations\/chat_/);
      const convId = s5Started.handoff.conversationId!;

      const s5Done = await h.dualOrchestrator.waitForTask(s5Started.taskId);
      assert.ok(s5Done);
      assert.equal(s5Done.status, 'completed');
      assert.equal(s5Done.assistantConversationId, convId);
      assert.match(s5Done.assistantResponse ?? '', /CSRF/i);

      assert.equal((await h.builderManager.listProjects('local-dev')).length, projectCountBeforeS5);
      assert.equal((await h.store.list()).length, challengeCountBeforeS5);

      const convRes = await fetch(`${h.baseUrl}/api/assistant/conversations/${convId}`);
      assert.equal(convRes.status, 200);
      const convDetail = (await convRes.json()) as { conversation: AssistantConversation };
      assert.ok(
        convDetail.conversation.messages.some((m) => m.role === 'assistant' && /CSRF/i.test(m.content))
      );

      // Scenario 6: Refresh simulation (URL route parsing + persisted task/handoff restoration across restart)
      const parsedBuilder = parseAppRoute(buildBuilderRoute(prj1Id));
      assert.equal(parsedBuilder.nav, 'cli');

      const parsedLab = parseAppRoute(buildChallengeLabRoute(chalId));
      assert.equal(parsedLab.nav, 'cli');
      assert.equal(parsedLab.challengeId, chalId);

      const parsedAssistant = parseAppRoute(buildAssistantRoute(convId));
      assert.equal(parsedAssistant.nav, 'assistant');
      assert.equal(parsedAssistant.conversationId, convId);

      const restoredOrchestrator = new DualAgentOrchestratorService({
        store: h.store,
        analystRouter: h.analystRouter,
        buildAgent: h.buildAgent,
        solveService: h.solveService,
        providerRegistry: h.providerRegistry,
        terminalService: h.terminalService,
        previewService: h.previewService,
        builderManager: h.builderManager,
        ctfManager: h.ctfManager,
        assistantService: h.assistantService,
        dataDir: h.tmpDir,
      });
      await restoredOrchestrator.init();
      const restoredBuilderTasks = await restoredOrchestrator.listTasksForOwner('local-dev', 10, prj1Id);
      assert.ok(restoredBuilderTasks.length >= 1);
      assert.equal(restoredBuilderTasks[0].handoff?.projectId, prj1Id);
      assert.deepEqual(resolveTaskHandoff(restoredBuilderTasks[0]), restoredBuilderTasks[0].handoff);

      const filteredTaskRes = await fetch(`${h.baseUrl}/api/tasks?workspaceId=${chalId}`);
      assert.equal(filteredTaskRes.status, 200);
      const { tasks: chalTasks } = (await filteredTaskRes.json()) as { tasks: PublicDualTaskResult[] };
      assert.ok(chalTasks.length >= 2);
      assert.ok(chalTasks.every((t) => t.workspaceId === chalId));

      // Scenario 10: Strict Builder vs CTF vs Assistant isolation
      const crossBuilderRes = await fetch(`${h.baseUrl}/api/projects/${chalId}`);
      assert.equal(crossBuilderRes.status, 403);

      const crossCtfRes = await fetch(`${h.baseUrl}/api/challenges/${prj1Id}/workspace/tree`);
      assert.ok(crossCtfRes.status === 403 || crossCtfRes.status === 404);

      const assistantArtRes = await fetch(
        `${h.baseUrl}/api/tasks/${s5Done.taskId}/artifact?path=package.json`
      );
      assert.equal(assistantArtRes.status, 400);

      // App SSR check
      const appHtml = renderToStaticMarkup(React.createElement(App));
      assert.match(appHtml, /CTF Agent/);
      assert.match(appHtml, />Challenges</);
      assert.match(appHtml, />Assistant</);
      assert.doesNotMatch(appHtml, /OpenRouter Chat/);
      assert.doesNotMatch(appHtml, />Projects</);
    } finally {
      await h.cleanup();
    }
  });

  it('covers scenario 7: navigating away does not interrupt background execution across concurrent workspaces', async () => {
    const h = await createAcceptanceHarness({ delayMs: 80 });
    try {
      const [resA, resB] = await Promise.all([
        fetch(`${h.baseUrl}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: 'Build a clean static SaaS pricing webpage' }),
        }),
        fetch(`${h.baseUrl}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            description: `Decode PicoCTF flag ${Buffer.from('picoCTF{concurrent_bg_1}', 'utf-8').toString('base64')}`,
          }),
        }),
      ]);

      assert.equal(resA.status, 202);
      assert.equal(resB.status, 202);
      const { task: taskA } = (await resA.json()) as { task: PublicDualTaskResult };
      const { task: taskB } = (await resB.json()) as { task: PublicDualTaskResult };

      // Both tasks remain running immediately after navigation would happen
      assert.equal(taskA.status, 'running');
      assert.equal(taskB.status, 'running');
      assert.equal(taskA.handoff?.workspaceType, 'builder');
      assert.equal(taskB.handoff?.workspaceType, 'ctf');

      const [doneA, doneB] = await Promise.all([
        h.dualOrchestrator.waitForTask(taskA.taskId),
        h.dualOrchestrator.waitForTask(taskB.taskId),
      ]);
      assert.equal(doneA?.status, 'completed');
      assert.equal(doneB?.status, 'completed');
      assert.equal(doneB?.solveResult?.verifiedFlag, 'picoCTF{concurrent_bg_1}');
    } finally {
      await h.cleanup();
    }
  });

  it('covers scenario 9: failed execution leaves workspace accessible and reports honest failed status', async () => {
    const h = await createAcceptanceHarness({ failExecution: true });
    try {
      // 1. Builder failure keeps project workspace created & accessible
      const buildRes = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Build a Next-gen portfolio site with dark cards' }),
      });
      assert.equal(buildRes.status, 202);
      const { task: startedBuild } = (await buildRes.json()) as { task: PublicDualTaskResult };
      const prjId = startedBuild.handoff?.projectId ?? '';
      assert.ok(prjId.startsWith('prj_'));

      const failedBuild = await h.dualOrchestrator.waitForTask(startedBuild.taskId);
      assert.ok(failedBuild);
      assert.equal(failedBuild.status, 'failed');
      assert.equal(failedBuild.handoff?.status, 'failed');

      const wsRes = await fetch(`${h.baseUrl}/api/projects/${prjId}`);
      assert.equal(wsRes.status, 200);

      // 2. Assistant failure MUST report status === 'failed' (never 'completed')
      const asstRes = await fetch(`${h.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'What is the difference between XSS and CSRF in web apps?',
        }),
      });
      assert.equal(asstRes.status, 202);
      const { task: startedAsst } = (await asstRes.json()) as { task: PublicDualTaskResult };
      const failedAsst = await h.dualOrchestrator.waitForTask(startedAsst.taskId);
      assert.ok(failedAsst);
      assert.equal(failedAsst.status, 'failed');
      assert.equal(failedAsst.handoff?.status, 'failed');
      assert.match(failedAsst.summary, /failed|401/i);
    } finally {
      await h.cleanup();
    }
  });
});
