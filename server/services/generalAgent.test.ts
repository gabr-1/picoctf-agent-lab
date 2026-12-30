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
  GENERAL_TASK_CATEGORIES,
  type ProjectWorkspaceSummary,
  type PublicDualTaskResult,
  type PublicModelDescriptor,
} from '../../shared/types.js';
import { App } from '../../src/App.js';
import { HeroComposer } from '../../src/components/HeroComposer.js';
import { ProjectPreviewPanel } from '../../src/components/ProjectPreviewPanel.js';
import { ProjectsView } from '../../src/components/ProjectsView.js';
import { TaskResultPanel } from '../../src/components/TaskResultPanel.js';
import type { ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createProjectsRouter } from '../routes/projectsRouter.js';
import { createTasksRouter } from '../routes/tasksRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { AnalystRouterService } from './AnalystRouterService.js';
import { BuildAgentService, isAllowedBuildCommand } from './BuildAgentService.js';
import { ChallengeInstanceDetectionService } from './ChallengeInstanceDetectionService.js';
import { ChallengeSolveService } from './ChallengeSolveService.js';
import { DualAgentOrchestratorService } from './DualAgentOrchestratorService.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import type { OpenCodeExecutionService } from './OpenCodeExecutionService.js';
import { ProjectPreviewService } from './ProjectPreviewService.js';
import { selectGeneralSpecialists } from './specialists/GeneralSpecialists.js';
import { VerificationEngineService } from './VerificationEngineService.js';

function createMockFreeProvider(
  responder: (system: string, user: string) => string
): ModelProvider {
  const model: PublicModelDescriptor = {
    id: 'mock/general-dev:free',
    providerId: 'openrouter',
    displayName: 'Mock General Dev Free',
    tier: 'free',
    isFree: true,
    pricing: {
      prompt: '0',
      completion: '0',
      promptPerMillionUsd: 0,
      completionPerMillionUsd: 0,
    },
    contextLength: 64000,
    capabilities: ['triage', 'reasoning', 'coding'],
    enabled: true,
    notes: 'Test fixture',
  };

  return {
    id: 'openrouter',
    name: 'Mock OpenRouter',
    tierDefault: 'free',
    isConfigured: () => true,
    listModels: () => [model],
    refreshModels: async () => ({
      providerId: 'openrouter',
      ok: true,
      models: [model],
      fetchedAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
      fromCache: false,
      stale: false,
      error: null,
    }),
    getCatalogueStatus: () => ({
      id: 'openrouter',
      name: 'Mock OpenRouter',
      configured: true,
      tierDefault: 'free',
      modelsCount: 1,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: async (req) => {
      const sys = req.messages.find((m) => m.role === 'system')?.content ?? '';
      const usr = req.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n');
      return {
        text: responder(sys, usr),
        modelId: model.id,
        providerId: 'openrouter',
        finishReason: 'stop',
        usage: { promptTokens: 40, completionTokens: 60, totalTokens: 100 },
        costUsd: 0,
        latencyMs: 5,
      };
    },
  };
}

async function createTestHarness(
  tmpDir: string,
  responder?: (system: string, user: string) => string
) {
  const store = new JsonFileChallengeStore(tmpDir);
  await store.init();
  const stage5Store = new Stage5WorkspaceStore(tmpDir);
  await stage5Store.init();
  const runManager = new AgentRunManager(tmpDir);
  await runManager.init();
  const usageLedger = new ModelUsageLedger(tmpDir);
  await usageLedger.init();
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  const access = new TerminalAccessController({ authRequired: false, nodeEnv: 'test' });
  const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
    authRequired: false,
  });
  await terminalService.init();

  const registry = new ProviderRegistry();
  if (responder) {
    registry.registerProvider(createMockFreeProvider(responder));
  }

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
    terminalService,
    providerRegistry: registry,
    dataDir: tmpDir,
  });
  await solveService.init();

  const mockExecutionService = {
    handoffValidatedPlan: async (params: {
      plan: { taskId: string; workspaceId: string; originalRequest: string };
      validation: { planHash: string };
      autoApplySafeFiles: boolean;
    }) => {
      const wsDir = await store.resolveWorkspacePath(params.plan.workspaceId);
      const appliedFiles: string[] = [];
      if (wsDir && params.autoApplySafeFiles) {
        await fs.mkdir(wsDir, { recursive: true });
        if (/dark mode/i.test(params.plan.originalRequest)) {
          await fs.writeFile(
            path.join(wsDir, 'styles.css'),
            'body.dark { background: #050811; color: #f8fafc; }\n',
            'utf-8'
          );
          appliedFiles.push('styles.css');
        } else {
          await fs.writeFile(
            path.join(wsDir, 'index.html'),
            '<!doctype html><html><body><h1>School Hub</h1></body></html>\n',
            'utf-8'
          );
          await fs.writeFile(
            path.join(wsDir, 'app.test.mjs'),
            "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\ntest('index exists', () => { assert.match(fs.readFileSync('index.html','utf8'), /School Hub/); });\n",
            'utf-8'
          );
          appliedFiles.push('index.html', 'app.test.mjs');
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
        sessionId: 'oc_mock_gen',
        handoff: {
          taskId: params.plan.taskId,
          workspaceId: params.plan.workspaceId,
          sessionId: 'oc_mock_gen',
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
  } as unknown as OpenCodeExecutionService;

  const previewService = new ProjectPreviewService(store);
  const analystRouter = new AnalystRouterService({ store, registry, usageLedger });
  const buildAgent = new BuildAgentService({
    store,
    stage5Store,
    registry,
    executionService: mockExecutionService,
    terminalService,
    usageLedger,
  });
  const orchestrator = new DualAgentOrchestratorService({
    store,
    analystRouter,
    buildAgent,
    solveService,
    previewService,
    providerRegistry: registry,
    terminalService,
    dataDir: tmpDir,
  });
  await orchestrator.init();

  return {
    store,
    access,
    terminalService,
    previewService,
    analystRouter,
    orchestrator,
  };
}

describe('B345T 44 General-Purpose Autonomous AI Development Platform', () => {
  it('classifies all 8 general task categories and selects appropriate specialists', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-classify-test-'));
    const harness = await createTestHarness(tmpDir);
    try {
      const workspace = await harness.store.create({
        title: 'Classifier Test Workspace',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44',
        description: 'Classification test workspace',
        notes: '',
      });

      const cases: Array<{
        desc: string;
        expected: (typeof GENERAL_TASK_CATEGORIES)[number];
        isIteration?: boolean;
      }> = [
        { desc: 'Build a modern school management web application with dashboard', expected: 'NEW_PROJECT' },
        { desc: 'Add dark mode toggle and student search bar to the app', expected: 'MODIFY_PROJECT', isIteration: true },
        { desc: 'Fix the TypeError crash when submitting the login form', expected: 'DEBUG_PROJECT' },
        { desc: 'Explain how the routing and state management work in this repo', expected: 'EXPLAIN_CODE' },
        { desc: 'Write a Python automation script to batch rename CSV exports', expected: 'AUTOMATE_TASK' },
        { desc: 'Analyze this dataset of monthly sales metrics and summarize trends', expected: 'DATA_ANALYSIS' },
        { desc: 'Solve this PicoCTF forensics challenge and recover the flag', expected: 'SECURITY_CTF' },
        { desc: 'Help me', expected: 'OTHER' },
      ];

      for (const c of cases) {
        const decision = await harness.analystRouter.classifyAndPlan({
          workspace,
          description: c.desc,
          isIteration: c.isIteration,
        });
        assert.equal(decision.taskCategory, c.expected, `Failed for: "${c.desc}"`);
        assert.ok(Array.isArray(decision.generalSpecialists));
      }

      const webSpecs = selectGeneralSpecialists({
        taskCategory: 'NEW_PROJECT',
        description: 'Build a React e-commerce dashboard with SQLite database',
      });
      assert.ok(webSpecs.includes('software_architect'));
      assert.ok(webSpecs.includes('frontend_developer'));
      assert.ok(webSpecs.includes('database_engineer'));

      const secSpecs = selectGeneralSpecialists({
        taskCategory: 'SECURITY_CTF',
        description: 'Inspect binary for buffer overflow and login auth',
      });
      assert.ok(secSpecs.includes('security_reviewer'));
    } finally {
      await harness.previewService.shutdownAll();
      await harness.terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('blocks npm install by default when ALLOW_WORKSPACE_NPM_INSTALL is unset', () => {
    const prev = process.env.ALLOW_WORKSPACE_NPM_INSTALL;
    delete process.env.ALLOW_WORKSPACE_NPM_INSTALL;
    try {
      const blocked = isAllowedBuildCommand('npm install lodash');
      assert.equal(blocked.ok, false);
      assert.match(blocked.reason ?? '', /ALLOW_WORKSPACE_NPM_INSTALL/);

      assert.equal(isAllowedBuildCommand('node --test app.test.mjs').ok, true);
      assert.equal(isAllowedBuildCommand('node --check server.mjs').ok, true);
      assert.equal(isAllowedBuildCommand('node --test a.test.mjs && rm -rf /').ok, false);
    } finally {
      if (prev === undefined) delete process.env.ALLOW_WORKSPACE_NPM_INSTALL;
      else process.env.ALLOW_WORKSPACE_NPM_INSTALL = prev;
    }
  });

  it('runs real static & Node.js HTTP live preview servers safely and strips secrets', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-preview-test-'));
    const harness = await createTestHarness(tmpDir);
    const ownerId = 'local-dev';

    const app = express();
    app.use(express.json());
    app.use(
      '/api/projects',
      createProjectsRouter(harness.orchestrator, harness.previewService, harness.access)
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Static web app preview (index.html)
      const staticWs = await harness.store.create({
        title: 'Static Demo',
        category: 'Web Exploitation',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44 Project',
        description: 'Static HTML app',
        notes: '',
      });
      const staticDir = await harness.store.resolveWorkspacePath(staticWs.id);
      assert.ok(staticDir);
      await fs.mkdir(staticDir, { recursive: true });
      await fs.writeFile(
        path.join(staticDir, 'index.html'),
        '<!doctype html><html><body><h1>B345T 44 Static App</h1></body></html>',
        'utf-8'
      );

      const startedStatic = await harness.previewService.startPreview(staticWs.id, ownerId);
      assert.equal(startedStatic.status, 'running');
      assert.equal(startedStatic.kind, 'static');
      assert.ok(startedStatic.previewPath?.includes(`/api/projects/${staticWs.id}/preview/live/`));

      const proxyRes = await fetch(`${base}/api/projects/${staticWs.id}/preview/live/`);
      assert.equal(proxyRes.status, 200);
      assert.match(await proxyRes.text(), /B345T 44 Static App/);

      const stopRes = await fetch(`${base}/api/projects/${staticWs.id}/preview/stop`, {
        method: 'POST',
      });
      assert.equal(stopRes.status, 200);
      const stoppedJson = (await stopRes.json()) as { preview: { status: string } };
      assert.equal(stoppedJson.preview.status, 'stopped');

      // 2. Dynamic Node.js HTTP server preview (server.mjs) stripping secrets
      const nodeWs = await harness.store.create({
        title: 'Node Demo',
        category: 'Web Exploitation',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44 Project',
        description: 'Dynamic Node HTTP server',
        notes: '',
      });
      const nodeDir = await harness.store.resolveWorkspacePath(nodeWs.id);
      assert.ok(nodeDir);
      await fs.mkdir(nodeDir, { recursive: true });
      await fs.writeFile(
        path.join(nodeDir, 'server.mjs'),
        [
          "import http from 'node:http';",
          'const port = Number(process.env.PORT || 0);',
          'const srv = http.createServer((req, res) => {',
          "  res.writeHead(200, { 'Content-Type': 'application/json' });",
          '  res.end(JSON.stringify({ ok: true, secretLeak: Boolean(process.env.OPENROUTER_API_KEY) }));',
          '});',
          "srv.listen(port, '127.0.0.1');",
        ].join('\n'),
        'utf-8'
      );

      const prevKey = process.env.OPENROUTER_API_KEY;
      process.env.OPENROUTER_API_KEY = 'must-never-leak-to-preview';
      try {
        const startedNode = await harness.previewService.startPreview(nodeWs.id, ownerId);
        assert.equal(startedNode.status, 'running');
        assert.equal(startedNode.kind, 'node-server');

        const nodeProxyRes = await fetch(`${base}/api/projects/${nodeWs.id}/preview/live/`);
        assert.equal(nodeProxyRes.status, 200);
        const payload = (await nodeProxyRes.json()) as { ok: boolean; secretLeak: boolean };
        assert.equal(payload.ok, true);
        assert.equal(payload.secretLeak, false);
      } finally {
        if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = prevKey;
        await harness.previewService.stopPreview(nodeWs.id, ownerId);
      }

      // 3. Unsupported workspace (no web entrypoint)
      const cliWs = await harness.store.create({
        title: 'CLI Demo',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44 Project',
        description: 'CLI script only',
        notes: '',
      });
      const cliDir = await harness.store.resolveWorkspacePath(cliWs.id);
      assert.ok(cliDir);
      await fs.mkdir(cliDir, { recursive: true });
      await fs.writeFile(path.join(cliDir, 'helper.py'), 'print("hi")\n', 'utf-8');
      const unsupported = await harness.previewService.startPreview(cliWs.id, ownerId);
      assert.equal(unsupported.status, 'unsupported');
    } finally {
      await harness.previewService.shutdownAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await harness.terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('supports conversational follow-up iteration preserving existing workspace files and /api/projects CRUD', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-iterate-test-'));
    const harness = await createTestHarness(tmpDir, (system, user) => {
      if (system.includes('central Analyst Team')) {
        const isFollowUp = user.includes('dark mode');
        return JSON.stringify({
          mode: 'BUILD',
          taskCategory: isFollowUp ? 'MODIFY_PROJECT' : 'NEW_PROJECT',
          generalSpecialists: ['software_architect', 'frontend_developer'],
          confidence: 'high',
          rationale: isFollowUp ? 'Modify existing app with dark mode.' : 'Create new web app.',
          objective: isFollowUp ? 'Add dark mode stylesheet' : 'Create landing page app',
          detectedDomain: 'Web Application',
          suggestedStack: ['HTML5', 'CSS3', 'JavaScript'],
          requiredTools: ['workspace_filesystem'],
          executionPlan: ['Write files', 'Verify HTML and tests'],
          signals: ['web app'],
        });
      }

      if (user.includes('dark mode')) {
        return JSON.stringify({
          projectSummary: 'Added dark mode stylesheet while preserving index.html.',
          techStack: ['HTML5', 'CSS3', 'JavaScript'],
          files: [
            {
              path: 'styles.css',
              content: 'body.dark { background: #050811; color: #f8fafc; }\n',
            },
          ],
          verificationCommands: [{ command: 'node --test app.test.mjs', purpose: 'Re-run unit test' }],
          openCodeInstructions: '',
        });
      }

      return JSON.stringify({
        projectSummary: 'Created starter web app with index.html and unit test.',
        techStack: ['HTML5', 'JavaScript'],
        files: [
          {
            path: 'index.html',
            content: '<!doctype html><html><body><h1>School Hub</h1></body></html>\n',
          },
          {
            path: 'app.test.mjs',
            content:
              "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\ntest('index exists', () => { assert.match(fs.readFileSync('index.html','utf8'), /School Hub/); });\n",
          },
        ],
        verificationCommands: [{ command: 'node --test app.test.mjs', purpose: 'Run unit test' }],
        openCodeInstructions: '',
      });
    });

    const app = express();
    app.use(express.json());
    app.use('/api/tasks', createTasksRouter(harness.orchestrator, harness.access));
    app.use(
      '/api/projects',
      createProjectsRouter(harness.orchestrator, harness.previewService, harness.access)
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Initial project creation
      const createRes = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Build a school management web app' }),
      });
      assert.equal(createRes.status, 202);
      const { task: initialTask } = (await createRes.json()) as { task: PublicDualTaskResult };
      const done1 = await harness.orchestrator.waitForTask(initialTask.taskId);
      assert.ok(done1);
      assert.equal(done1.mode, 'BUILD');
      assert.equal(done1.buildResult?.buildStatus, 'verified_passing');

      // 2. Conversational follow-up iteration in the SAME workspace
      const iterRes = await fetch(`${base}/api/tasks/${done1.taskId}/iterate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: 'Add dark mode CSS support' }),
      });
      assert.equal(iterRes.status, 202);
      const { task: iterTask } = (await iterRes.json()) as { task: PublicDualTaskResult };
      const done2 = await harness.orchestrator.waitForTask(iterTask.taskId);
      assert.ok(done2);
      assert.equal(done2.workspaceId, done1.workspaceId);
      assert.equal(done2.iterationNumber, 2);
      assert.ok((done2.conversationTurns?.length ?? 0) >= 2);
      assert.equal(done2.buildResult?.buildStatus, 'verified_passing');

      // 3. Projects REST endpoints reflect both files and block traversal
      const listRes = await fetch(`${base}/api/projects`);
      assert.equal(listRes.status, 200);
      const { projects } = (await listRes.json()) as { projects: ProjectWorkspaceSummary[] };
      assert.ok(projects.some((p) => p.workspaceId === done1.workspaceId));

      const fileRes = await fetch(
        `${base}/api/projects/${done1.workspaceId}/file?path=styles.css`
      );
      assert.equal(fileRes.status, 200);
      const { file } = (await fileRes.json()) as { file: { content: string } };
      assert.match(file.content, /body\.dark/);

      const origFileRes = await fetch(
        `${base}/api/projects/${done1.workspaceId}/file?path=index.html`
      );
      assert.equal(origFileRes.status, 200);

      const badTraversal = await fetch(
        `${base}/api/projects/${done1.workspaceId}/file?path=../../package.json`
      );
      assert.equal(badTraversal.status, 400);

      const writeRes = await fetch(`${base}/api/projects/${done1.workspaceId}/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'README.md', content: '# School Hub\n' }),
      });
      assert.equal(writeRes.status, 201);

      const delRes = await fetch(`${base}/api/projects/${done1.workspaceId}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const listAfter = await fetch(`${base}/api/projects`);
      const afterJson = (await listAfter.json()) as { projects: ProjectWorkspaceSummary[] };
      assert.equal(
        afterJson.projects.some((p) => p.workspaceId === done1.workspaceId),
        false
      );
    } finally {
      await harness.previewService.shutdownAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await harness.terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('renders B345T 44 general-purpose UI components without mode dropdowns', () => {
    const appHtml = renderToStaticMarkup(React.createElement(App));
    assert.match(appHtml, /B345T 44/);
    assert.match(appHtml, />CLI Workspace</);
    assert.match(appHtml, />Auto Task</);
    assert.match(appHtml, />Projects</);
    assert.match(appHtml, />History</);
    assert.match(appHtml, />Settings</);
    assert.match(appHtml, />Diagnostics</);
    assert.match(appHtml, />New Task</);

    const composerHtml = renderToStaticMarkup(
      React.createElement(HeroComposer, { submitting: false, error: null, onSubmit: async () => {} })
    );
    assert.doesNotMatch(composerHtml, /<select/);
    assert.match(composerHtml, /What do you want to build today\?/);

    const projectsHtml = renderToStaticMarkup(
      React.createElement(ProjectsView, {
        projects: [
          {
            workspaceId: 'ws_1',
            title: 'School Portal',
            description: 'Student registration dashboard',
            category: 'NEW_PROJECT',
            techStack: ['HTML5', 'JavaScript'],
            fileCount: 4,
            taskCount: 2,
            lastTaskStatus: 'completed',
            buildStatus: 'verified_passing',
            previewStatus: 'stopped',
            createdAt: '2026-12-22T00:00:00.000Z',
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        ],
        loading: false,
        error: null,
        onRefresh: () => {},
        onOpenProject: () => {},
        onNewProject: () => {},
        onDeleteProject: () => {},
      })
    );
    assert.match(projectsHtml, /School Portal/);
    assert.match(projectsHtml, /New Project/);

    const previewHtml = renderToStaticMarkup(
      React.createElement(ProjectPreviewPanel, {
        workspaceId: 'ws_1',
        initialPreview: {
          workspaceId: 'ws_1',
          status: 'stopped',
          kind: 'static',
          entrypoint: 'index.html',
          logs: [],
        },
      })
    );
    assert.match(previewHtml, /Live Preview/);
    assert.match(previewHtml, /Start Preview/);

    const panelHtml = renderToStaticMarkup(
      React.createElement(TaskResultPanel, {
        task: {
          taskId: 't_1',
          workspaceId: 'ws_1',
          title: 'School Portal',
          requestText: 'Build portal',
          mode: 'BUILD',
          taskCategory: 'NEW_PROJECT',
          status: 'completed',
          stage: 'completed',
          summary: 'Ready',
          clarificationHistory: [],
          startedAt: '2026-12-22T00:00:00.000Z',
          completedAt: '2026-12-22T00:01:00.000Z',
          updatedAt: '2026-12-22T00:01:00.000Z',
          collaborationLog: [],
          warnings: [],
          buildResult: {
            workspaceId: 'ws_1',
            buildStatus: 'verified_passing',
            projectSummary: 'Created school portal',
            techStack: ['HTML5', 'JavaScript'],
            artifacts: [
              { path: 'index.html', sizeBytes: 120, action: 'created', appliedBy: 'openrouter' },
            ],
            commandsExecuted: [],
            testsRun: true,
            testsPassed: true,
            buildRun: false,
            buildPassed: false,
            unresolvedIssues: [],
            openRouterNotes: [],
            openCodeNotes: [],
            collaborationRounds: 1,
            openRouterUsed: true,
            openRouterStatusReason: 'Completed',
            openCodeUsed: false,
            openCodeStatusReason: 'Disabled',
            modelsUsed: ['mock/general-dev:free'],
            totalModelCalls: 1,
            actualTotalTokens: 100,
            providerReportedCostUsd: 0,
            estimatedCostUsd: 0,
            freeOnlyMode: true,
            usdCeiling: 0,
          },
        },
        onIterate: () => {},
      })
    );
    assert.match(panelHtml, /Update Project/);
    assert.match(panelHtml, /Live Preview/);
  });
});
