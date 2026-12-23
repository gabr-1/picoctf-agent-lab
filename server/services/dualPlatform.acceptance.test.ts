import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';
import { CtfWorkspaceManager, detectChallengeLinks } from './CtfWorkspaceManager.js';
import { AnalystRouterService } from './AnalystRouterService.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { BuildAgentService } from './BuildAgentService.js';
import { ProjectPreviewService } from './ProjectPreviewService.js';
import { ChallengeSolveService } from './ChallengeSolveService.js';
import { ChallengeInstanceDetectionService } from './ChallengeInstanceDetectionService.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { VerificationEngineService } from './VerificationEngineService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { DualAgentOrchestratorService } from './DualAgentOrchestratorService.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import type { TerminalAuthContext } from '../security/terminalAccessControl.js';

const LOCAL_AUTH: TerminalAuthContext = {
  authenticated: true,
  ownerId: 'local-dev',
  via: 'local-dev',
};

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-dual-platform-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('BuilderWorkspaceManager: CRUD, search, diagnostics, confined commands, and strict CTF ID rejection', async () => {
  await withTempDir(async (dir) => {
    const manager = new BuilderWorkspaceManager(dir);
    await manager.init();

    const project = await manager.createProject({
      ownerId: 'local-dev',
      title: 'Acceptance Web App',
      description: 'Dual platform builder check',
      template: 'web',
    });
    assert.ok(project.id.startsWith('prj_'));

    // Folder + file CRUD
    await manager.createFolder(project.id, 'src/utils');
    await manager.writeFile(
      project.id,
      'src/utils/math.js',
      'export function add(a, b) { return a + b; }\n'
    );
    await manager.writeFile(
      project.id,
      'bad.json',
      '{ "broken": true, }\n'
    );

    const tree = await manager.listTree(project.id);
    assert.ok(tree.some((n) => n.name === 'src' && n.kind === 'folder'));

    // Search
    const matches = await manager.searchFiles(project.id, 'export function add');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].path, 'src/utils/math.js');

    // Diagnostics catch broken JSON
    const diags = await manager.runDiagnostics(project.id);
    assert.ok(diags.some((d) => d.path === 'bad.json' && d.severity === 'error'));

    // Fix JSON and verify clean diagnostics for bad.json
    await manager.writeFile(project.id, 'bad.json', '{ "fixed": true }\n');
    const fixedDiags = await manager.runDiagnostics(project.id);
    assert.ok(!fixedDiags.some((d) => d.path === 'bad.json' && d.severity === 'error'));

    // Rename & delete
    const renamed = await manager.renameEntry(project.id, 'bad.json', 'config/ok.json');
    assert.equal(renamed.to, 'config/ok.json');
    await manager.deleteEntry(project.id, 'config/ok.json');

    // Confined command allowlist
    const lsResult = await manager.executeCommand(project.id, 'ls -la');
    assert.equal(lsResult.status, 'passed');
    assert.equal(lsResult.exitCode, 0);

    // Unsafe commands blocked
    const blocked = await manager.executeCommand(project.id, 'rm -rf /');
    assert.equal(blocked.status, 'blocked');

    const blockedChain = await manager.executeCommand(project.id, 'ls && whoami');
    assert.equal(blockedChain.status, 'blocked');

    // Strict cross-platform ID rejection
    assert.equal(manager.isBuilderProjectId('chal_12345'), false);
    assert.equal(manager.isBuilderProjectId('starter-caesar'), false);
    await assert.rejects(() => manager.readFile('chal_12345', 'index.html'));
  });
});

test('CtfWorkspaceManager: link detection, isolated storage root, and strict Builder ID rejection', async () => {
  await withTempDir(async (dir) => {
    const store = new JsonFileChallengeStore(dir, { workspacesSubdir: 'challenges' });
    await store.init();

    const ctfManager = new CtfWorkspaceManager({ store, dataDir: dir });
    await ctfManager.init();

    const detected = detectChallengeLinks([
      'Download artifact https://artifacts.example.org/files/message.enc',
      'Live instance: http://mercury.picoctf.net:12345/',
      'Docs: https://docs.example.org/overview',
    ]);
    assert.equal(detected.downloadUrls.length, 1);
    assert.equal(detected.instanceLinks.length, 1);
    assert.equal(detected.resourcePages.length, 1);

    const chal = await store.create({
      ownerId: 'local-dev',
      title: 'Isolated Crypto Challenge',
      category: 'Cryptography',
      difficulty: 'easy',
      points: 50,
      status: 'in_progress',
      source: 'test',
      description: 'Instance: http://mercury.picoctf.net:55555/',
      notes: '',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
    });

    const summary = await ctfManager.acquireResources({ challengeId: chal.id });
    assert.equal(summary.detectedInstanceLinks.length, 1);

    const wsPath = await store.resolveWorkspacePath(chal.id);
    assert.ok(wsPath && wsPath.includes(`${path.sep}workspaces${path.sep}challenges${path.sep}`));

    // Cross-platform rejection
    assert.equal(ctfManager.isCtfChallengeId('prj_abc123'), false);
    await assert.rejects(() => ctfManager.listWorkspaceEntries('prj_abc123'));
    await assert.rejects(() => ctfManager.acquireResources({ challengeId: 'prj_abc123' }));
  });
});

test('AnalystRouterService routes BUILD, SOLVE, and ASSISTANT requests accurately', async () => {
  await withTempDir(async (dir) => {
    const store = new JsonFileChallengeStore(dir, { workspacesSubdir: 'challenges' });
    await store.init();
    const registry = new ProviderRegistry();
    const ledger = new ModelUsageLedger(dir);
    await ledger.init();
    const router = new AnalystRouterService({ store, registry, usageLedger: ledger });

    const makeWorkspace = (description: string) => ({
      id: 'pending',
      ownerId: 'local-dev',
      title: 'Test Request',
      category: 'General Skills' as const,
      difficulty: 'easy' as const,
      points: 0,
      status: 'in_progress' as const,
      source: 'test',
      description,
      notes: '',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const buildDesc = 'Build a modern React todo dashboard app with filters and tests';
    const buildDecision = await router.classifyAndPlan({
      workspace: makeWorkspace(buildDesc),
      description: buildDesc,
    });
    assert.equal(buildDecision.mode, 'BUILD');

    const ctfDesc = 'Solve this picoCTF cryptography challenge: decode this Caesar cipher to find picoCTF{...}';
    const ctfDecision = await router.classifyAndPlan({
      workspace: makeWorkspace(ctfDesc),
      description: ctfDesc,
    });
    assert.equal(ctfDecision.mode, 'SOLVE');

    const assistantDesc = 'Explain what the difference between TCP and UDP is';
    const assistantDecision = await router.classifyAndPlan({
      workspace: makeWorkspace(assistantDesc),
      description: assistantDesc,
    });
    assert.equal(assistantDecision.mode, 'ASSISTANT');
  });
});

test('DualAgentOrchestratorService enforces cross-platform 403 separation and exposes 12 live subsystems', async () => {
  await withTempDir(async (dir) => {
    const store = new JsonFileChallengeStore(dir, { workspacesSubdir: 'challenges' });
    await store.init();
    const stage5Store = new Stage5WorkspaceStore(dir);
    await stage5Store.init();
    const builderManager = new BuilderWorkspaceManager(dir);
    await builderManager.init();
    const ctfManager = new CtfWorkspaceManager({ store, dataDir: dir });
    await ctfManager.init();

    const registry = new ProviderRegistry();
    const ledger = new ModelUsageLedger(dir);
    await ledger.init();
    const runManager = new AgentRunManager(dir);
    await runManager.init();
    const terminalService = new SandboxTerminalService(
      store,
      dir,
      path.join(dir, 'workspaces', 'challenges'),
      { authRequired: false }
    );
    await terminalService.init();

    try {
      const analystRouter = new AnalystRouterService({ store, registry, usageLedger: ledger });
      const buildAgent = new BuildAgentService({
        store,
        stage5Store,
        registry,
        terminalService,
        usageLedger: ledger,
        builderManager,
      });
      const previewService = new ProjectPreviewService(store, { builderManager });
      const orchestratorService = new AgentOrchestratorService({
        store,
        registry,
        runManager,
        usageLedger: ledger,
        terminalService,
      });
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
        usageLedger: ledger,
        terminalService,
      });
      const detectionService = new ChallengeInstanceDetectionService({ store, registry });
      const solveService = new ChallengeSolveService({
        store,
        stage5Store,
        orchestratorService,
        verificationService,
        detectionService,
        evidenceWorkspaceService,
        terminalService,
        providerRegistry: registry,
        dataDir: dir,
      });
      await solveService.init();

      const orchestrator = new DualAgentOrchestratorService({
        store,
        analystRouter,
        buildAgent,
        solveService,
        providerRegistry: registry,
        terminalService,
        previewService,
        builderManager,
        ctfManager,
        dataDir: dir,
      });
      await orchestrator.init();

      const chal = await store.create({
        ownerId: 'local-dev',
        title: 'CTF Only',
        category: 'Web Exploitation',
        difficulty: 'easy',
        points: 100,
        status: 'unsolved',
        source: 'test',
        description: 'Test CTF challenge',
        notes: '',
        flagFormat: 'picoCTF{...}',
        submittedFlag: '',
      });

      // Builder APIs must reject CTF IDs with 403
      await assert.rejects(
        () => orchestrator.getProjectForOwner(chal.id, LOCAL_AUTH),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : '';
          return /cross-platform|builder|not found/i.test(msg);
        }
      );

      const telemetry = await orchestrator.getDualPlatformTelemetry('local-dev');
      assert.equal(telemetry.separationEnforced, true);
      assert.equal(telemetry.subsystems.length, 12);
      assert.ok(telemetry.builderRootLabel.includes('projects'));
      assert.ok(telemetry.ctfRootLabel.includes('challenges'));
    } finally {
      await terminalService.shutdown();
    }
  });
});
