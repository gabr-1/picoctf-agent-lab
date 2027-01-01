import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  AnalystClassificationDecision,
  Challenge,
  OpenCodeHealthStatus,
  OpenCodeProposal,
  OpenCodeSession,
  PublicModelDescriptor,
} from '../../shared/types.js';
import type { ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { OpenCodeExecutionService } from './OpenCodeExecutionService.js';
import { OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import { buildSessionPermissionRuleset, OpenCodeService } from './OpenCodeService.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildCliRoute, parseAppRoute } from '../../shared/workspaceRoutes.js';
import { OpenCodeCliWorkspace } from '../../src/components/OpenCodeCliWorkspace.js';
import {
  buildDeterministicBaselinePlan,
  OpenRouterPlanningService,
  selectPlanningSpecialists,
  validateImplementationPlan,
} from './OpenRouterPlanningService.js';

function makeWorkspace(id = 'prj_testarch01'): Challenge {
  const now = new Date().toISOString();
  return {
    id,
    ownerId: 'local-dev',
    title: 'Student Task Manager',
    category: 'General Skills',
    difficulty: 'easy',
    points: 0,
    status: 'in_progress',
    source: 'B345T 44',
    description: 'Build a responsive student task manager with CRUD and persistence.',
    notes: '',
    flagFormat: '',
    submittedFlag: '',
    files: [],
    createdAt: now,
    updatedAt: now,
  };
}

function makeDecision(mode: 'BUILD' | 'SOLVE'): AnalystClassificationDecision {
  return {
    mode,
    taskCategory: mode === 'BUILD' ? 'NEW_PROJECT' : 'SECURITY_CTF',
    generalSpecialists: mode === 'BUILD' ? ['frontend_developer', 'ui_ux_specialist'] : [],
    confidence: 'high',
    rationale: 'Automated test classification.',
    detectedDomain: mode === 'BUILD' ? 'web_app' : 'encoding',
    objective: mode === 'BUILD' ? 'Build task manager' : 'Decode placeholder challenge',
    requiredTools: [],
    executionPlan: ['Analyze request', 'Implement', 'Verify'],
    suggestedStack: mode === 'BUILD' ? ['HTML', 'CSS', 'JavaScript'] : [],
    selectedSpecialists:
      mode === 'SOLVE' ? ['digital_forensics_analyst', 'verification_analyst'] : [],
    classifiedBy: 'deterministic_heuristic',
    signals: ['test'],
  };
}

class MockOpenRouterProvider implements ModelProvider {
  public readonly id = 'openrouter';
  public readonly name = 'Mock OpenRouter';
  public readonly tierDefault = 'free' as const;
  public calls = 0;
  public readonly model: PublicModelDescriptor = {
    id: 'meta-llama/llama-3.3-70b-instruct:free',
    providerId: 'openrouter',
    displayName: 'Llama 3.3 70B Free',
    tier: 'free',
    isFree: true,
    pricing: {
      prompt: '0',
      completion: '0',
      promptPerMillionUsd: 0,
      completionPerMillionUsd: 0,
    },
    contextLength: 131072,
    capabilities: ['triage', 'reasoning', 'coding'],
    enabled: true,
    notes: 'Mock test model',
  };
  private readonly responder: (callIndex: number, req: { messages: Array<{ role: string; content: string }> }) => string;

  constructor(responder: (callIndex: number, req: { messages: Array<{ role: string; content: string }> }) => string) {
    this.responder = responder;
  }

  public isConfigured(): boolean {
    return true;
  }

  public listModels(): PublicModelDescriptor[] {
    return [this.model];
  }

  public async refreshModels() {
    const now = new Date().toISOString();
    return {
      providerId: 'openrouter',
      ok: true,
      models: [this.model],
      fetchedAt: now,
      lastUpdatedAt: now,
      fromCache: false,
      stale: false,
      error: null,
    };
  }

  public getCatalogueStatus() {
    return {
      id: 'openrouter',
      name: this.name,
      configured: true,
      tierDefault: this.tierDefault,
      modelsCount: 1,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    };
  }

  public async generateCompletion(req: { messages: Array<{ role: string; content: string }>; modelId: string }) {
    this.calls += 1;
    const text = this.responder(this.calls, req);
    return {
      providerId: 'openrouter',
      modelId: req.modelId,
      text,
      finishReason: 'stop' as const,
      usage: {
        promptTokens: 120,
        completionTokens: 200,
        totalTokens: 320,
      },
      costUsd: 0,
      latencyMs: 50,
    };
  }
}

function createFakeOpenCodeService(opts?: { proposals?: OpenCodeProposal[] }) {
  const sessions: OpenCodeSession[] = [];
  const sentPrompts: string[] = [];
  let approveCalls = 0;

  const health: OpenCodeHealthStatus = {
    enabled: true,
    available: true,
    mode: 'http-server',
    connectionMode: 'local',
    version: '1.19.6',
    reason: 'Internal OpenCode runtime ready (mocked for test).',
    aiCommandExecutionEnabled: false,
    autoApplyDisabled: true,
    checkedAt: new Date().toISOString(),
  };

  const service = {
    getRuntimeManager: () => undefined,
    getCachedHealthStatus: () => health,
    getHealthStatus: async () => health,
    getWorkspace: async (challengeId: string) => ({
      challengeId,
      sessions,
      proposals: opts?.proposals ?? [],
    }),
    createSession: async (params: {
      challengeId: string;
      title: string;
      model?: string;
      taskId?: string;
    }) => {
      const sess: OpenCodeSession = {
        sessionId: `oc_${sessions.length + 1}`,
        remoteSessionId: `rem_${sessions.length + 1}`,
        challengeId: params.challengeId,
        title: params.title,
        status: 'active',
        workspaceScope: params.challengeId,
        secretsExcluded: true,
        model: params.model,
        taskId: params.taskId,
        initialPlanSent: false,
        messages: [],
        proposals: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      sessions.push(sess);
      return sess;
    },
    sendMessage: async (params: { sessionId: string; prompt: string }) => {
      sentPrompts.push(params.prompt);
      const sess = sessions.find((s) => s.sessionId === params.sessionId)!;
      const createdProposals = opts?.proposals ?? [];
      return {
        session: { ...sess, status: 'ready' as const },
        userMessage: {
          messageId: 'u1',
          role: 'user' as const,
          content: params.prompt,
          warnings: [],
          createdAt: new Date().toISOString(),
        },
        assistantMessage: {
          messageId: 'a1',
          role: 'assistant' as const,
          content: 'Applied plan and created workspace files.',
          warnings: [],
          createdAt: new Date().toISOString(),
        },
        createdProposals,
      };
    },
    markSessionInitialPlanSent: async (params: {
      sessionId: string;
      taskId?: string;
      planHash: string;
    }) => {
      const sess = sessions.find((s) => s.sessionId === params.sessionId);
      if (sess) {
        sess.initialPlanSent = true;
        sess.initialPlanHash = params.planHash;
        sess.taskId = params.taskId ?? sess.taskId;
        sess.initialPlanSentAt = new Date().toISOString();
      }
      return sess;
    },
    approveProposal: async (params: { proposalId: string }) => {
      approveCalls += 1;
      const prop = (opts?.proposals ?? []).find((p) => p.proposalId === params.proposalId);
      return {
        proposal: prop,
        appliedFiles: prop ? prop.changes.map((c) => c.filePath) : [],
      };
    },
  } as unknown as OpenCodeService;

  return {
    service,
    sentPrompts,
    sessions,
    getApproveCalls: () => approveCalls,
  };
}

describe('OpenRouter Intelligence Team + OpenCode CLI Architecture', () => {
  it('dispatches task-specific specialists instead of enabling all specialists', () => {
    const uiSpecialists = selectPlanningSpecialists({
      workspaceType: 'builder',
      requestText: 'Build a clean responsive landing page button component',
      decision: {
        ...makeDecision('BUILD'),
        taskCategory: 'NEW_PROJECT',
        generalSpecialists: ['frontend_developer'],
      },
    });
    assert.ok(uiSpecialists.includes('requirements_analyst'));
    assert.ok(uiSpecialists.includes('software_architect'));
    assert.ok(uiSpecialists.includes('frontend_planner'));
    assert.ok(!uiSpecialists.includes('database_planner'));

    const ctfSpecialists = selectPlanningSpecialists({
      workspaceType: 'ctf',
      requestText: 'Analyze this authorized educational encoding challenge',
      decision: makeDecision('SOLVE'),
    });
    assert.ok(ctfSpecialists.includes('challenge_classifier'));
    assert.ok(ctfSpecialists.includes('verification_planner'));
    assert.ok(!ctfSpecialists.includes('frontend_planner'));
  });

  it('validates complete implementation plans and rejects incomplete ones', () => {
    const baseline = buildDeterministicBaselinePlan({
      taskId: 'task_val1',
      workspace: makeWorkspace(),
      workspaceType: 'builder',
      workspacePathLabel: 'workspaces/projects/prj_testarch01',
      requestText: 'Build a task manager app',
      decision: makeDecision('BUILD'),
      existingFiles: [],
    });
    const ok = validateImplementationPlan(baseline, false);
    assert.equal(ok.valid, true);
    assert.ok(ok.planHash.length >= 12);

    const broken = {
      ...baseline,
      implementationPlan: [],
      acceptanceCriteria: [],
    };
    const bad = validateImplementationPlan(broken, false);
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.length >= 2);
  });

  it('reports unconfigured honestly when OPENROUTER_API_KEY is missing', async () => {
    const registry = new ProviderRegistry();
    const planning = new OpenRouterPlanningService({ registry });
    const res = await planning.createValidatedPlan({
      taskId: 'task_unconf',
      workspace: makeWorkspace(),
      workspaceType: 'builder',
      workspacePathLabel: 'workspaces/projects/prj_testarch01',
      requestText: 'Build a student task manager',
      decision: makeDecision('BUILD'),
      existingFiles: [],
      ownerId: 'local-dev',
    });
    assert.equal(res.status, 'unconfigured');
    assert.equal(res.source, 'deterministic_fallback');
    assert.equal(res.validation.valid, true);
    assert.equal(res.totalModelCalls, 0);
  });

  it('refines an invalid AI plan once and accepts the validated plan (mocked OpenRouter)', async () => {
    const registry = new ProviderRegistry();
    const mockProvider = new MockOpenRouterProvider((callIndex) => {
      if (callIndex === 1) {
        return JSON.stringify({
          analysis: { requirements: ['CRUD tasks'] },
          implementationPlan: [],
          acceptanceCriteria: [],
        });
      }
      return JSON.stringify({
        projectContext: {
          existingProject: false,
          projectName: 'Student Task Manager',
          workspacePath: 'workspaces/projects/prj_testarch01',
        },
        analysis: {
          requirements: ['Add, edit, complete, delete tasks', 'Persist tasks'],
          assumptions: ['Use localStorage persistence'],
          technicalDecisions: ['Zero-dependency HTML/CSS/JS'],
          risks: ['XSS if innerHTML is used'],
        },
        architecture: {
          frontend: ['index.html', 'app.js', 'styles.css'],
          backend: [],
          database: ['localStorage'],
          integrations: [],
        },
        implementationPlan: [
          { step: 1, description: 'Create UI shell', expectedResult: 'Responsive HTML/CSS layout' },
          { step: 2, description: 'Implement task CRUD + tests', expectedResult: 'All tests pass' },
        ],
        dependencies: [],
        acceptanceCriteria: ['Tasks persist across reloads', 'CRUD operations work'],
        testingPlan: ['node --test tests/tasks.test.mjs'],
        securityRequirements: ['Use textContent instead of innerHTML'],
        completionRequirements: ['Unit tests pass'],
      });
    });
    registry.registerProvider(mockProvider);
    registry.registerModel(mockProvider.model);

    const planning = new OpenRouterPlanningService({ registry });
    const res = await planning.createValidatedPlan({
      taskId: 'task_refine',
      workspace: makeWorkspace(),
      workspaceType: 'builder',
      workspacePathLabel: 'workspaces/projects/prj_testarch01',
      requestText: 'Build a responsive student task manager',
      decision: makeDecision('BUILD'),
      existingFiles: [],
      ownerId: 'local-dev',
    });

    assert.equal(mockProvider.calls, 2);
    assert.equal(res.source, 'openrouter_ai');
    assert.equal(res.validation.valid, true);
    assert.equal(res.validation.refined, true);
    assert.equal(res.totalModelCalls, 2);
  });

  it('delivers the full validated plan as OpenCode initial message and prevents duplicate send on retry', async () => {
    const plan = buildDeterministicBaselinePlan({
      taskId: 'task_handoff1',
      workspace: makeWorkspace(),
      workspaceType: 'builder',
      workspacePathLabel: 'workspaces/projects/prj_testarch01',
      requestText: 'Build a student task manager',
      decision: makeDecision('BUILD'),
      existingFiles: [],
    });
    const validation = validateImplementationPlan(plan, false);

    const fake = createFakeOpenCodeService({
      proposals: [
        {
          proposalId: 'prop_1',
          sessionId: 'oc_1',
          challengeId: 'prj_testarch01',
          messageId: 'a1',
          title: 'Create task manager files',
          summary: 'Adds index.html',
          status: 'pending',
          autoApplyDisabled: true,
          changes: [
            {
              changeId: 'chg_1',
              filePath: 'index.html',
              action: 'create',
              newContent: '<!doctype html><html><body></body></html>',
              diffPreview: '+<!doctype html>',
              sizeBytes: 41,
            },
          ],
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const exec = new OpenCodeExecutionService({ openCodeService: fake.service });
    const auth = { ownerId: 'local-dev', via: 'local-dev' as const, authenticated: true };

    const first = await exec.handoffValidatedPlan({
      plan,
      validation,
      auth,
      title: 'Build · Student Task Manager',
      autoApplySafeFiles: true,
      sanitizeFilePath: (p) => p,
    });
    assert.equal(first.used, true);
    assert.equal(first.handoff.initialMessageDelivered, true);
    assert.equal(first.handoff.duplicatePrevented, false);
    assert.equal(fake.sentPrompts.length, 1);
    assert.ok(fake.sentPrompts[0].includes('VALIDATED STRUCTURED IMPLEMENTATION PLAN'));
    assert.ok(fake.sentPrompts[0].includes(validation.planHash));
    assert.equal(fake.getApproveCalls(), 1);

    // Retry with same taskId + planHash must NOT re-send the initial message
    const second = await exec.handoffValidatedPlan({
      plan,
      validation,
      auth,
      title: 'Build · Student Task Manager',
      autoApplySafeFiles: true,
      sanitizeFilePath: (p) => p,
    });
    assert.equal(second.handoff.initialMessageDelivered, true);
    assert.equal(second.handoff.duplicatePrevented, true);
    assert.equal(fake.sentPrompts.length, 1);
  });

  it('keeps CTF handoffs strictly manual-approval (no auto-apply)', async () => {
    const plan = buildDeterministicBaselinePlan({
      taskId: 'task_ctf1',
      workspace: makeWorkspace('chal_ctf01'),
      workspaceType: 'ctf',
      workspacePathLabel: 'workspaces/challenges/chal_ctf01',
      requestText: 'Decode base64 placeholder text',
      decision: makeDecision('SOLVE'),
      existingFiles: ['hint.txt'],
    });
    const validation = validateImplementationPlan(plan, false);

    const fake = createFakeOpenCodeService({
      proposals: [
        {
          proposalId: 'prop_ctf',
          sessionId: 'oc_1',
          challengeId: 'chal_ctf01',
          messageId: 'a1',
          title: 'Write analysis note',
          summary: 'Notes',
          status: 'pending',
          autoApplyDisabled: true,
          changes: [
            {
              changeId: 'chg_ctf',
              filePath: 'notes.txt',
              action: 'create',
              newContent: 'analysis',
              diffPreview: '+analysis',
              sizeBytes: 8,
            },
          ],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const exec = new OpenCodeExecutionService({ openCodeService: fake.service });
    const res = await exec.handoffValidatedPlan({
      plan,
      validation,
      auth: { ownerId: 'local-dev', via: 'local-dev', authenticated: true },
      title: 'CTF · Base64 Warmup',
      autoApplySafeFiles: false,
    });
    assert.equal(res.handoff.initialMessageDelivered, true);
    assert.equal(res.appliedFiles.length, 0);
    assert.equal(fake.getApproveCalls(), 0);
  });

  it('enforces strict provider separation: never injects Assistant OPENROUTER_API_KEY and preserves existing opencode.jsonc', async () => {
    assert.equal(
      OpenCodeRuntimeManager.formatOpenCodeModelId('anthropic/claude-sonnet-4'),
      'anthropic/claude-sonnet-4'
    );
    assert.equal(
      OpenCodeRuntimeManager.formatOpenCodeModelId('openrouter/meta-llama/llama-3.3-70b-instruct:free'),
      'openrouter/meta-llama/llama-3.3-70b-instruct:free'
    );
    assert.equal(
      OpenCodeRuntimeManager.formatOpenCodeModelId('sk-or-v1-should-never-be-accepted'),
      undefined
    );

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-oc-cfg-'));
    const secret = 'sk-or-v1-SUPERSECRETTOKEN1234567890';
    try {
      const rt = new OpenCodeRuntimeManager({
        rootDir: tmpDir,
        dataDir: tmpDir,
        env: { OPENROUTER_API_KEY: secret, PATH: process.env.PATH } as NodeJS.ProcessEnv,
      });

      const spawnEnv = (
        rt as unknown as { buildSanitizedSpawnEnv: () => NodeJS.ProcessEnv }
      ).buildSanitizedSpawnEnv();
      assert.equal(spawnEnv.OPENROUTER_API_KEY, undefined);

      const cfgPath = path.join(tmpDir, 'opencode-runtime', 'config', 'opencode', 'opencode.jsonc');
      await (
        rt as unknown as { writeManagedOpenCodeConfig: () => Promise<void> }
      ).writeManagedOpenCodeConfig();
      const initialRaw = await fs.readFile(cfgPath, 'utf-8');
      assert.ok(!initialRaw.includes('{env:OPENROUTER_API_KEY}'));
      assert.ok(!initialRaw.includes(secret));
      assert.ok(!initialRaw.includes('"openrouter"'));

      const userNativeConfig = JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          model: 'anthropic/claude-sonnet-4',
          provider: { anthropic: { options: { baseURL: 'https://api.anthropic.com' } } },
        },
        null,
        2
      );
      await fs.writeFile(cfgPath, userNativeConfig, 'utf-8');
      await rt.configureOpenRouterModel('openrouter/meta-llama/llama-3.3-70b-instruct:free', {
        restartIfRunning: false,
      });
      await (
        rt as unknown as { writeManagedOpenCodeConfig: () => Promise<void> }
      ).writeManagedOpenCodeConfig();
      const preservedRaw = await fs.readFile(cfgPath, 'utf-8');
      assert.equal(preservedRaw, userNativeConfig);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('splits native model refs for any provider and selects only verified zero-cost tool-calling models from OpenCode /provider', async () => {
    assert.deepEqual(
      OpenCodeRuntimeManager.splitOpenCodeModelRef('anthropic/claude-sonnet-4'),
      { providerID: 'anthropic', modelID: 'claude-sonnet-4' }
    );
    assert.deepEqual(
      OpenCodeRuntimeManager.splitOpenCodeModelRef('nvidia/nemotron-3.5-super-vl:free'),
      { providerID: 'nvidia', modelID: 'nemotron-3.5-super-vl:free' }
    );
    assert.deepEqual(
      OpenCodeRuntimeManager.splitOpenCodeModelRef('openrouter/meta-llama/llama-3.3-70b-instruct:free'),
      { providerID: 'openrouter', modelID: 'meta-llama/llama-3.3-70b-instruct:free' }
    );
    assert.equal(OpenCodeRuntimeManager.splitOpenCodeModelRef('bare-model-id'), undefined);
    assert.equal(OpenCodeRuntimeManager.formatOpenCodeModelId('openrouter/auto'), undefined);
    assert.equal(OpenCodeRuntimeManager.splitOpenCodeModelRef('auto'), undefined);
    assert.equal(OpenCodeRuntimeManager.splitOpenCodeModelRef('openrouter/auto'), undefined);
    assert.equal(
      OpenCodeRuntimeManager.splitOpenCodeModelRef('sk-or-v1-secret-must-not-pass'),
      undefined
    );

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-oc-cat-'));
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/global/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ healthy: true, version: '1.19.6' }));
        return;
      }
      if (req.url === '/provider') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            all: [
              {
                id: 'openrouter',
                models: {
                  'google/gemini-3-pro-image-preview': {
                    id: 'google/gemini-3-pro-image-preview',
                    status: 'active',
                    cost: { input: 2.0, output: 12.0 },
                    capabilities: { toolcall: true },
                    limit: { context: 1000000 },
                  },
                  'openrouter/auto': {
                    id: 'openrouter/auto',
                    status: 'active',
                    cost: { input: 0, output: 0 },
                    capabilities: { toolcall: true },
                    limit: { context: 2000000 },
                  },
                  'free/no-tools-model:free': {
                    id: 'free/no-tools-model:free',
                    status: 'active',
                    cost: { input: 0, output: 0 },
                    capabilities: { toolcall: false },
                    limit: { context: 2000000 },
                  },
                  'free/deprecated-tool-model:free': {
                    id: 'free/deprecated-tool-model:free',
                    status: 'deprecated',
                    cost: { input: 0, output: 0 },
                    capabilities: { toolcall: true },
                    limit: { context: 2000000 },
                  },
                  'nvidia/nemotron-3.5-super-vl:free': {
                    id: 'nvidia/nemotron-3.5-super-vl:free',
                    status: 'active',
                    cost: { input: 0, output: 0 },
                    capabilities: { toolcall: true },
                    limit: { context: 1000000 },
                  },
                },
              },
            ],
            default: { openrouter: 'google/gemini-3-pro-image-preview' },
            connected: [],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      const rt = new OpenCodeRuntimeManager({ rootDir: tmpDir, dataDir: tmpDir });
      // Inject runtime URL via verifyRuntimeApi by hitting /provider directly
      const resp = await fetch(`${url}/provider`);
      const catalog = (await resp.json()) as {
        all: Array<{ id: string; models: Record<string, unknown> }>;
      };
      assert.equal(catalog.all[0].id, 'openrouter');

      // Exercise the real /provider parser inside probeRunningServer()
      const internal = rt as unknown as {
        activeServerUrl: string;
        probeRunningServer: () => Promise<unknown>;
      };
      internal.activeServerUrl = url;
      await internal.probeRunningServer();

      const status = await rt.getStatus();
      assert.equal(status.nativeCatalogFreeCount, 2);
      assert.equal(status.nativeCatalogToolcallFreeCount, 1);
      assert.equal(
        rt.selectVerifiedFreeOpenRouterModel(),
        'openrouter/nvidia/nemotron-3.5-super-vl:free'
      );
      assert.notEqual(
        rt.selectVerifiedFreeOpenRouterModel(),
        'openrouter/google/gemini-3-pro-image-preview'
      );
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds isolated OpenCode v1.19.6 PermissionRule sets for Builder vs CTF workspaces', () => {
    const builderRules = buildSessionPermissionRuleset(true);
    const ctfRules = buildSessionPermissionRuleset(false);

    const findAction = (rules: typeof builderRules, perm: string) =>
      rules.find((r) => r.permission === perm)?.action;

    // Builder allows native file/search/edit tools but denies shell, network, and external paths
    assert.equal(findAction(builderRules, 'read'), 'allow');
    assert.equal(findAction(builderRules, 'edit'), 'allow');
    assert.equal(findAction(builderRules, 'write'), 'allow');
    assert.equal(findAction(builderRules, 'patch'), 'allow');
    assert.equal(findAction(builderRules, 'bash'), 'deny');
    assert.equal(findAction(builderRules, 'webfetch'), 'deny');
    assert.equal(findAction(builderRules, 'external_directory'), 'deny');

    // CTF allows inspection tools, requires manual approval for edits, and denies shell/network/external
    assert.equal(findAction(ctfRules, 'read'), 'allow');
    assert.equal(findAction(ctfRules, 'glob'), 'allow');
    assert.equal(findAction(ctfRules, 'edit'), 'ask');
    assert.equal(findAction(ctfRules, 'write'), 'ask');
    assert.equal(findAction(ctfRules, 'patch'), 'ask');
    assert.equal(findAction(ctfRules, 'bash'), 'deny');
    assert.equal(findAction(ctfRules, 'webfetch'), 'deny');
    assert.equal(findAction(ctfRules, 'external_directory'), 'deny');
  });

  it('sends OpenCode v1.19.6 structured model payloads, extracts toolCalls/errors, and records session diffs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-oc-v1196-'));
    const capturedSessionBody: Array<Record<string, unknown>> = [];
    const capturedMessageBody: Array<Record<string, unknown>> = [];
    let shouldReturnAssistantError = false;

    const mockServer = http.createServer((req, res) => {
      if (req.url === '/global/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ healthy: true, version: '1.19.6' }));
        return;
      }
      if (req.url?.startsWith('/session?') && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          capturedSessionBody.push(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'ses_v1196_test' }));
        });
        return;
      }
      if (req.url?.includes('/message?') && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          capturedMessageBody.push(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (shouldReturnAssistantError) {
            res.end(
              JSON.stringify({
                info: {
                  error: {
                    name: 'ProviderAuthError',
                    data: { message: 'OpenRouter API key rejected (401)' },
                  },
                },
                parts: [],
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              info: { modelID: 'nvidia/nemotron-3.5-super-vl:free', providerID: 'openrouter' },
              parts: [
                {
                  type: 'tool',
                  tool: 'write',
                  callID: 'call_write_1',
                  state: { status: 'completed', title: 'write index.html', input: { filePath: 'index.html' }, output: 'ok' },
                },
                { type: 'text', text: 'Created index.html using native write tool.' },
              ],
            })
          );
        });
        return;
      }
      if (req.url?.includes('/diff?') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ file: 'index.html', additions: 12, deletions: 0 }]));
        return;
      }
      if (req.url?.startsWith('/event?')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Keep open briefly; aborted by client
        const timer = setTimeout(() => res.end(), 2000);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
      await openCodeStore.init();

      const project = await store.create({
        ownerId: 'alice',
        title: 'Task App',
        category: 'General Skills',
        difficulty: 'easy',
        points: 0,
        source: 'B345T 44 AI Studio Builder',
        description: 'Build a task app',
      });

      const oc = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: url,
      });
      const auth = { authenticated: true, ownerId: 'alice', via: 'local-dev' as const };
      const sess = await oc.createSession({
        challengeId: project.id,
        auth,
        model: 'openrouter/nvidia/nemotron-3.5-super-vl:free',
      });

      assert.equal(capturedSessionBody.length, 1);
      assert.deepEqual(capturedSessionBody[0].model, {
        id: 'nvidia/nemotron-3.5-super-vl:free',
        providerID: 'openrouter',
      });
      assert.equal(capturedSessionBody[0].agent, 'build');
      assert.ok(Array.isArray(capturedSessionBody[0].permission));

      const reply = await oc.sendMessage({
        challengeId: project.id,
        sessionId: sess.sessionId,
        auth,
        prompt: 'Create index.html',
      });

      assert.equal(capturedMessageBody.length, 1);
      assert.deepEqual(capturedMessageBody[0].model, {
        providerID: 'openrouter',
        modelID: 'nvidia/nemotron-3.5-super-vl:free',
      });
      assert.equal(capturedMessageBody[0].agent, 'build');
      assert.equal(reply.assistantMessage.toolCalls?.length, 1);
      assert.equal(reply.assistantMessage.toolCalls?.[0].tool, 'write');
      assert.deepEqual(reply.assistantMessage.modifiedFiles, ['index.html']);
      assert.equal(reply.assistantMessage.nativeDiffCount, 1);

      // Verify AssistantMessage.error is surfaced honestly as a warning
      shouldReturnAssistantError = true;
      const errReply = await oc.sendMessage({
        challengeId: project.id,
        sessionId: sess.sessionId,
        auth,
        prompt: 'Trigger provider error',
      });
      assert.ok(
        errReply.assistantMessage.warnings.some((w) => /provider\/agent error/i.test(w)),
        `Expected provider/agent error warning, got: ${JSON.stringify(errReply.assistantMessage.warnings)}`
      );
      assert.ok(
        errReply.assistantMessage.warnings.some((w) => /OpenRouter API key rejected/i.test(w))
      );
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds and parses /cli workspace routes cleanly', () => {
    assert.equal(buildCliRoute(), '/cli');
    assert.equal(buildCliRoute('chal_123'), '/cli/chal_123');

    const rootCli = parseAppRoute('/cli');
    assert.equal(rootCli.nav, 'cli');
    assert.equal(rootCli.challengeId, null);

    const chalCli = parseAppRoute('/cli/chal_123');
    assert.equal(chalCli.nav, 'cli');
    assert.equal(chalCli.challengeId, 'chal_123');
  });

  it('forwards explicit agent modes (build/plan) and deletes sessions remotely + locally', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-oc-agent-del-'));
    const capturedSessionAgents: unknown[] = [];
    const capturedMessageAgents: unknown[] = [];
    const deletedRemotePaths: string[] = [];

    const mockServer = http.createServer((req, res) => {
      if (req.url === '/global/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ healthy: true, version: '1.19.6' }));
        return;
      }
      if (req.url?.startsWith('/session?') && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
          capturedSessionAgents.push(parsed.agent);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'ses_agent_del_1' }));
        });
        return;
      }
      if (req.url?.includes('/message?') && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
          capturedMessageAgents.push(parsed.agent);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              info: { modelID: 'nvidia/nemotron-3.5-super-vl:free', providerID: 'openrouter' },
              parts: [{ type: 'text', text: 'Plan ready.' }],
            })
          );
        });
        return;
      }
      if (req.url?.includes('/diff?') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.url?.startsWith('/session/ses_agent_del_1') && req.method === 'DELETE') {
        deletedRemotePaths.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(true));
        return;
      }
      if (req.url?.startsWith('/event?')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const timer = setTimeout(() => res.end(), 2000);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
      await openCodeStore.init();

      const ctf = await store.create({
        ownerId: 'alice',
        title: 'Base64 Warmup',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        source: 'picoCTF',
        description: 'Decode the educational sample file.',
      });

      const oc = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: url,
      });
      const auth = { authenticated: true, ownerId: 'alice', via: 'local-dev' as const };

      const sess = await oc.createSession({
        challengeId: ctf.id,
        auth,
        agent: 'build',
        model: 'openrouter/nvidia/nemotron-3.5-super-vl:free',
      });
      assert.deepEqual(capturedSessionAgents, ['build']);

      await oc.sendMessage({
        challengeId: ctf.id,
        sessionId: sess.sessionId,
        auth,
        agent: 'plan',
        prompt: 'Inspect the challenge files.',
      });
      assert.deepEqual(capturedMessageAgents, ['plan']);

      const deleted = await oc.deleteSession({
        challengeId: ctf.id,
        sessionId: sess.sessionId,
        auth,
      });
      assert.equal(deleted.deleted, true);
      assert.equal(deleted.sessionId, sess.sessionId);
      assert.equal(deleted.remoteDeleted, true);
      assert.equal(deletedRemotePaths.length, 1);
      assert.ok(deletedRemotePaths[0].startsWith('/session/ses_agent_del_1'));

      const ws = await oc.getWorkspace(ctf.id, auth);
      assert.equal(ws.sessions.length, 0);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders OpenCodeCliWorkspace as dedicated CTF Agent workspace with Terminal, Files, and Evidence tabs', () => {
    const html = renderToStaticMarkup(
      React.createElement(OpenCodeCliWorkspace, {
        challenges: [
          {
            ...makeWorkspace('chal_ssr_1'),
            title: 'Forensics Header Warmup',
            category: 'Forensics',
            source: 'picoCTF',
            flagFormat: 'picoCTF{...}',
          },
        ],
        selectedChallengeId: 'chal_ssr_1',
        onSelectChallenge: () => {},
        onCreateNewChallenge: () => {},
        onUploadChallengeFile: async () => {},
      })
    );

    assert.match(html, /CTF Agent/);
    assert.match(html, /Disconnect &amp; delete/);
    assert.match(html, /Sync files/);
    assert.match(html, /Terminal/);
    assert.match(html, /Files \(0\)/);
    assert.match(html, /Evidence/);
    assert.match(html, /shift\+tab/);
    assert.match(html, /ctrl\+p/);
    assert.doesNotMatch(html, /OpenRouter Chat/);
    assert.doesNotMatch(html, /Start Preview/);
    assert.doesNotMatch(html, /Visual Edit/);
    assert.doesNotMatch(html, /Application Problems/);
  });

  it('reports setup-required when OpenCode has no native provider and routes natively when configured (without OPENROUTER_API_KEY)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-oc-native-sep-'));
    let connectedProviders: string[] = [];
    let messageRequests = 0;
    let lastCapturedModel: unknown = null;

    const mockServer = http.createServer((req, res) => {
      if (req.url === '/global/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ healthy: true, version: '1.19.6' }));
        return;
      }
      if (req.url === '/config' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            connectedProviders.length > 0 ? { model: 'anthropic/claude-sonnet-4' } : {}
          )
        );
        return;
      }
      if (req.url === '/provider' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            all: [
              {
                id: 'anthropic',
                models: {
                  'claude-sonnet-4': { id: 'claude-sonnet-4', status: 'active' },
                },
              },
            ],
            default: { anthropic: 'claude-sonnet-4' },
            connected: connectedProviders,
          })
        );
        return;
      }
      if (req.url?.startsWith('/session?') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'ses_native_1' }));
        return;
      }
      if (req.url?.includes('/message?') && req.method === 'POST') {
        messageRequests += 1;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { model?: unknown };
          lastCapturedModel = parsed.model;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              info: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
              parts: [{ type: 'text', text: 'Native Anthropic response.' }],
            })
          );
        });
        return;
      }
      if (req.url?.includes('/diff?') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.url?.startsWith('/event?')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const timer = setTimeout(() => res.end(), 1000);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
      await openCodeStore.init();

      const ctf = await store.create({
        ownerId: 'alice',
        title: 'Provider Separation Test',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        source: 'CTF',
        description: 'Verify native provider routing.',
      });

      const oc = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: url,
      });
      const auth = { authenticated: true, ownerId: 'alice', via: 'local-dev' as const };

      const h1 = await oc.getHealthStatus(true);
      assert.equal(h1.available, true);
      assert.equal(h1.providerConfigured, false);
      assert.equal(h1.modelAvailable, false);
      assert.equal(h1.setupRequired, true);
      assert.equal(h1.lastSuccessfulModelResponseAt, undefined);
      assert.doesNotMatch(h1.reason, /OPENROUTER_API_KEY/);

      const sess = await oc.createSession({ challengeId: ctf.id, auth });
      const blockedReply = await oc.sendMessage({
        challengeId: ctf.id,
        sessionId: sess.sessionId,
        auth,
        prompt: 'Analyze challenge',
      });
      assert.equal(messageRequests, 0, 'Must not send message when no native provider is configured');
      assert.match(blockedReply.assistantMessage.content, /no native provider is configured/i);
      assert.doesNotMatch(blockedReply.assistantMessage.content, /OPENROUTER_API_KEY/);

      connectedProviders = ['anthropic'];
      oc.resetCache();
      const h2 = await oc.getHealthStatus(true);
      assert.equal(h2.available, true);
      assert.equal(h2.providerConfigured, true);
      assert.equal(h2.modelAvailable, true);
      assert.equal(h2.setupRequired, false);
      assert.deepEqual(h2.connectedProviders, ['anthropic']);
      assert.equal(h2.configuredModel, 'anthropic/claude-sonnet-4');
      assert.equal(h2.lastSuccessfulModelResponseAt, undefined);

      const okReply = await oc.sendMessage({
        challengeId: ctf.id,
        sessionId: sess.sessionId,
        auth,
        prompt: 'Analyze challenge',
      });
      assert.equal(messageRequests, 1);
      assert.deepEqual(lastCapturedModel, {
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4',
      });
      assert.equal(okReply.assistantMessage.content, 'Native Anthropic response.');

      oc.resetCache();
      const h3 = await oc.getHealthStatus(true);
      assert.ok(h3.lastSuccessfulModelResponseAt, 'Verified timestamp should be set only after real output');
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
