import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Challenge, ModelsCatalogueResponse } from '../../shared/types.js';
import { App } from '../../src/App.js';
import { HeroComposer } from '../../src/components/HeroComposer.js';
import type { ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createAgentsRouter } from '../routes/agentsRouter.js';
import { createChallengesRouter } from '../routes/challengesRouter.js';
import { createIntelligenceRouter } from '../routes/intelligenceRouter.js';
import { createModelsRouter } from '../routes/modelsRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentAnalysisService } from './AgentAnalysisService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { ChallengeIntelligenceService } from './ChallengeIntelligenceService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';

function createUnconfiguredProvider(): ModelProvider {
  return {
    id: 'openrouter',
    name: 'OpenRouter Unconfigured Fixture',
    tierDefault: 'free',
    isConfigured: () => false,
    listModels: () => [],
    refreshModels: async () => ({
      providerId: 'openrouter',
      ok: false,
      models: [],
      fetchedAt: new Date().toISOString(),
      lastUpdatedAt: null,
      fromCache: false,
      stale: false,
      error: 'OPENROUTER_API_KEY missing',
    }),
    getCatalogueStatus: () => ({
      id: 'openrouter',
      name: 'OpenRouter Unconfigured Fixture',
      configured: false,
      tierDefault: 'free',
      modelsCount: 0,
      lastUpdatedAt: null,
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: async () => {
      throw new Error('No provider configured');
    },
  };
}

describe('Navbar Simplification & Central Composer Acceptance', () => {
  it('renders simplified navbar without New Challenge while preserving Solve, Workspaces, Architecture, and Terminal', () => {
    const html = renderToStaticMarkup(React.createElement(App));

    assert.doesNotMatch(html, /New Challenge/);
    assert.match(html, />Solve</);
    assert.match(html, />Workspaces \(0\)</);
    assert.match(html, />Orchestration</);
    assert.match(html, />Architecture</);
    assert.match(html, />Terminal</);
    assert.match(
      html,
      /Describe your CTF challenge or paste its challenge description\.\.\./
    );
  });

  it('renders HeroComposer with objective input, Guided/Agent mode, model selector, progress, and validation error states', () => {
    const existingChallenge: Challenge = {
      id: 'chal_existing_1',
      title: 'Existing Forensics Workspace',
      category: 'Forensics',
      difficulty: 'easy',
      points: 100,
      status: 'in_progress',
      source: 'Authorized Lab',
      description: 'Inspect disk header.',
      notes: '',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:00:00.000Z',
    };

    const catalogue: ModelsCatalogueResponse = {
      models: [
        {
          id: 'meta/llama-3:free',
          providerId: 'openrouter',
          displayName: 'Llama 3 Free',
          tier: 'free',
          isFree: true,
          contextLength: 32768,
          capabilities: ['triage', 'reasoning'],
          enabled: true,
          notes: 'Test model',
        },
      ],
      totalCount: 1,
      filteredCount: 1,
      limit: 60,
      offset: 0,
      freeOnlyDefault: true,
      lastUpdatedAt: null,
      stale: false,
      providers: [],
    };

    const idleHtml = renderToStaticMarkup(
      React.createElement(HeroComposer, {
        challenges: [existingChallenge],
        modelsCatalogue: catalogue,
        loadingModels: false,
        refreshingModels: false,
        modelsError: null,
        modelSearch: '',
        freeOnlyModels: true,
        modelCapabilityFilter: '',
        onModelSearchChange: () => {},
        onFreeOnlyChange: () => {},
        onCapabilityFilterChange: () => {},
        onRefreshModels: () => {},
        submitting: false,
        progressMessage: null,
        error: null,
        onSubmit: async () => {},
      })
    );

    assert.match(idleHtml, /aria-label="Challenge objective"/);
    assert.match(idleHtml, /aria-label="Challenge description"/);
    assert.match(idleHtml, /Existing Forensics Workspace/);
    assert.match(idleHtml, /Guided Mode/);
    assert.match(idleHtml, /Agent Mode \(Approval Gated\)/);
    assert.match(idleHtml, /Auto-Detect \(Free-First\)/);
    assert.match(idleHtml, /Start Investigation/);

    const submittingHtml = renderToStaticMarkup(
      React.createElement(HeroComposer, {
        challenges: [existingChallenge],
        modelsCatalogue: catalogue,
        loadingModels: false,
        refreshingModels: false,
        modelsError: null,
        modelSearch: '',
        freeOnlyModels: true,
        modelCapabilityFilter: '',
        onModelSearchChange: () => {},
        onFreeOnlyChange: () => {},
        onCapabilityFilterChange: () => {},
        onRefreshModels: () => {},
        submitting: true,
        progressMessage: 'Generating Challenge Intelligence profile & investigation plan...',
        error: 'Simulated validation feedback',
        onSubmit: async () => {},
      })
    );

    assert.match(submittingHtml, /Starting Investigation\.\.\./);
    assert.match(
      submittingHtml,
      /Generating Challenge Intelligence profile &amp; investigation plan\.\.\./
    );
    assert.match(submittingHtml, /Simulated validation feedback/);
  });

  it('creates challenges via existing API, runs Guided and Agent workflows, and keeps existing workspaces accessible', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-composer-accept-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    const access = new TerminalAccessController({ authRequired: false, nodeEnv: 'test' });
    const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
      authRequired: false,
    });
    await terminalService.init();

    const registry = new ProviderRegistry();
    registry.registerProvider(createUnconfiguredProvider());

    const runManager = new AgentRunManager(tmpDir);
    await runManager.init();
    const usageLedger = new ModelUsageLedger(tmpDir);
    await usageLedger.init();
    const wsStore = new Stage5WorkspaceStore(tmpDir);
    await wsStore.init();

    const intelligenceService = new ChallengeIntelligenceService({
      store,
      workspaceStore: wsStore,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const orchestratorService = new AgentOrchestratorService({
      store,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const analysisService = new AgentAnalysisService(store, registry);

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/challenges', createChallengesRouter(store, access));
    app.use('/api/models', createModelsRouter(registry, access));
    app.use('/api/agents', createAgentsRouter(analysisService, access, { orchestratorService }));
    app.use('/api/intelligence', createIntelligenceRouter(intelligenceService, access));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Composer creates a new challenge through existing POST /api/challenges API
      const createRes = await fetch(`${base}/api/challenges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'RSA Composer Launch',
          category: 'Cryptography',
          difficulty: 'easy',
          points: 100,
          status: 'in_progress',
          source: 'Authorized Workspace',
          description: 'Recover plaintext from small public exponent RSA ciphertext.',
          notes: 'Objective: Factor or take integer cube root safely',
        }),
      });
      assert.equal(createRes.status, 201);
      const { challenge: created } = (await createRes.json()) as { challenge: Challenge };
      assert.equal(created.title, 'RSA Composer Launch');

      // 2. Guided mode workflow (Stage 5 Intelligence profile + plan)
      const profRes = await fetch(`${base}/api/intelligence/${created.id}/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelChoice: 'auto' }),
      });
      assert.equal(profRes.status, 200);

      const planRes = await fetch(`${base}/api/intelligence/${created.id}/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceRegenerate: false }),
      });
      assert.equal(planRes.status, 200);
      const planJson = (await planRes.json()) as { plan: { steps: unknown[] } };
      assert.ok(planJson.plan.steps.length >= 3);

      // 3. Agent mode workflow (Stage 4 orchestration run)
      const runRes = await fetch(`${base}/api/agents/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: created.id,
          modelChoice: 'auto',
          userPrompt: 'Objective: Recover plaintext\n\nInspect RSA parameters.',
          includeFiles: true,
        }),
      });
      assert.equal(runRes.status, 202);
      const runJson = (await runRes.json()) as { run: { runId: string } };
      assert.ok(runJson.run?.runId);

      // Wait briefly for the background deterministic Stage 4 run to finish cleanly before temp dir cleanup
      let runStatus = 'queued';
      for (let i = 0; i < 40; i += 1) {
        const pollRes = await fetch(`${base}/api/agents/runs/${runJson.run.runId}`);
        assert.equal(pollRes.status, 200);
        const polled = (await pollRes.json()) as { run: { status: string } };
        runStatus = polled.run.status;
        if (runStatus === 'completed' || runStatus === 'failed' || runStatus === 'cancelled') {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(runStatus === 'completed' || runStatus === 'failed' || runStatus === 'cancelled');

      // 4. Existing workspaces remain accessible
      const listRes = await fetch(`${base}/api/challenges`);
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { challenges: Challenge[] };
      assert.ok(listJson.challenges.some((c) => c.id === created.id));

      const detailRes = await fetch(`${base}/api/challenges/${created.id}`);
      assert.equal(detailRes.status, 200);

      // 5. Source audit guard: no duplicate challenge creation route or New Challenge navbar item
      const appSource = await fs.readFile(path.join(process.cwd(), 'src/App.tsx'), 'utf-8');
      assert.doesNotMatch(appSource, /New Challenge/);
      const createMatches = appSource.match(/createChallenge\(/g) ?? [];
      assert.equal(createMatches.length, 2, 'Only composer and existing edit/modal reuse createChallenge API');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
