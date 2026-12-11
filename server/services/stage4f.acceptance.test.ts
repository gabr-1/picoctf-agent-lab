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
  PublicAgentRun,
} from '../../shared/types.js';
import { OrchestrationDashboard } from '../../src/components/OrchestrationDashboard.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
} from '../interfaces/models.js';
import { OpenRouterProvider } from '../providers/OpenRouterProvider.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createAgentsRouter } from '../routes/agentsRouter.js';
import { createChallengesRouter } from '../routes/challengesRouter.js';
import { createModelsRouter } from '../routes/modelsRouter.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { createTerminalRouter } from '../routes/terminalRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { SharedEvidenceStore } from '../storage/SharedEvidenceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentAnalysisService } from './AgentAnalysisService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { buildDefaultSandboxPolicy } from './architectureOverview.js';
import { selectRelevantSpecialists } from './specialists/SpecialistAgents.js';

class DeterministicStage4Provider implements ModelProvider {
  public readonly id: string;
  public readonly name = 'Deterministic Test Provider';
  public readonly tierDefault = 'free' as const;
  private models: ModelDescriptor[];
  private handler: (req: ModelCompletionRequest) => Promise<ModelCompletionResponse>;

  constructor(
    models: ModelDescriptor[],
    handler: (req: ModelCompletionRequest) => Promise<ModelCompletionResponse>,
    id = 'openrouter'
  ) {
    this.id = id;
    this.models = models;
    this.handler = handler;
  }

  public isConfigured(): boolean {
    return true;
  }

  public listModels(): ModelDescriptor[] {
    return this.models;
  }

  public generateCompletion(request: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    return this.handler(request);
  }
}

function buildModelsFixture(): ModelDescriptor[] {
  return [
    {
      id: 'meta/llama-free:free',
      providerId: 'openrouter',
      displayName: 'Llama Free',
      tier: 'free',
      isFree: true,
      capabilities: ['triage', 'reasoning'],
      enabled: true,
      notes: 'Primary free test model',
      contextLength: 65536,
      outputModalities: ['text'],
      supportsReasoning: true,
      pricing: { prompt: '0', completion: '0', promptPerMillionUsd: 0, completionPerMillionUsd: 0 },
    },
    {
      id: 'qwen/qwen-free:free',
      providerId: 'openrouter',
      displayName: 'Qwen Free',
      tier: 'free',
      isFree: true,
      capabilities: ['triage', 'coding'],
      enabled: true,
      notes: 'Secondary free fallback test model',
      contextLength: 32768,
      outputModalities: ['text'],
      pricing: { prompt: '0', completion: '0', promptPerMillionUsd: 0, completionPerMillionUsd: 0 },
    },
    {
      id: 'openai/paid-pro',
      providerId: 'openrouter',
      displayName: 'Paid Pro',
      tier: 'paid',
      isFree: false,
      capabilities: ['triage', 'reasoning', 'verification'],
      enabled: true,
      notes: 'Paid metered test model',
      contextLength: 128000,
      outputModalities: ['text'],
      supportsReasoning: true,
      pricing: {
        prompt: '0.00001',
        completion: '0.00003',
        promptPerMillionUsd: 10,
        completionPerMillionUsd: 30,
      },
    },
  ];
}

function makeOpenRouterCatalogueJson() {
  return JSON.stringify({
    data: [
      {
        id: 'deepseek/deepseek-r1:free',
        name: 'DeepSeek R1 Free',
        context_length: 64000,
        pricing: { prompt: '0', completion: '0' },
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: ['reasoning'],
      },
      {
        id: 'mistral/mistral-free:free',
        name: 'Mistral Free',
        context_length: 32000,
        pricing: { prompt: '0', completion: '0' },
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: [],
      },
      {
        id: 'anthropic/claude-paid',
        name: 'Claude Paid',
        context_length: 200000,
        pricing: { prompt: '0.000003', completion: '0.000015' },
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        supported_parameters: ['reasoning', 'tools'],
      },
    ],
  });
}

describe('Stage 4F — Comprehensive Integration, Reliability, Security & Dashboard Acceptance', () => {
  it('Phase 2 & 3: executes full HTTP E2E workflow across all 6 specialists, evidence validation, and cross-user isolation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage4f-e2e-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot);
    await terminalService.init();

    const executedRolesSeen: string[] = [];

    try {
      const access = new TerminalAccessController({
        authToken: 'stage4f-operator-token-secret',
        authRequired: true,
        nodeEnv: 'test',
      });
      const aliceToken = access.issueScopedBearerToken('alice');
      const bobToken = access.issueScopedBearerToken('bob');

      const registry = new ProviderRegistry();
      registry.registerProvider(
        new DeterministicStage4Provider(buildModelsFixture(), async (req) => {
          const sys = req.messages[0].content;
          if (sys.includes('(challenge_analyst)')) {
            executedRolesSeen.push('challenge_analyst');
            return {
              modelId: req.modelId,
              providerId: 'openrouter',
              text: JSON.stringify({
                summary: 'Framed multi-domain CTF artifacts (PCAP, ELF, RSA, cookie).',
                findings: [
                  {
                    kind: 'observation',
                    claim: 'Challenge workspace includes artifact.txt with encrypted header.',
                    confidence: 'medium',
                    confidenceBasis: 'Verified workspace upload metadata.',
                    sources: [{ sourceType: 'workspace_file', refId: 'artifact.txt', label: 'artifact.txt' }],
                  },
                  {
                    // Non-verifier claiming kind='verification' must be downgraded to hypothesis
                    kind: 'verification',
                    claim: 'Unverified speculator claim without file proof',
                    confidence: 'high',
                    confidenceBasis: 'Claimed prematurely',
                    sources: [{ sourceType: 'workspace_file', refId: 'missing.bin', label: 'missing.bin' }],
                  },
                ],
                unresolvedQuestions: ['Determine RSA modulus bit-length.'],
                commandRecommendations: [{ command: 'file artifact.txt', rationale: 'Check magic bytes' }],
              }),
              finishReason: 'stop',
              usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 },
            };
          }
          if (sys.includes('(digital_forensics_analyst)')) {
            executedRolesSeen.push('digital_forensics_analyst');
            return {
              modelId: req.modelId,
              providerId: 'openrouter',
              text: JSON.stringify({
                summary: 'Reviewed PCAP & file header provenance.',
                findings: [
                  {
                    kind: 'observation',
                    claim: 'artifact.txt declares RSA parameters and little-endian header metadata.',
                    confidence: 'medium',
                    confidenceBasis: 'Inspected text contents of artifact.txt.',
                    sources: [{ sourceType: 'workspace_file', refId: 'artifact.txt', label: 'artifact.txt' }],
                  },
                ],
                unresolvedQuestions: [],
                commandRecommendations: [{ command: 'sha256sum artifact.txt', rationale: 'Confirm checksum' }],
              }),
              finishReason: 'stop',
              usage: { promptTokens: 210, completionTokens: 70, totalTokens: 280 },
            };
          }
          if (sys.includes('(reverse_engineering_analyst)')) {
            executedRolesSeen.push('reverse_engineering_analyst');
            // Return malformed JSON for one domain specialist to verify graceful isolation of invalid model response
            return {
              modelId: req.modelId,
              providerId: 'openrouter',
              text: 'INVALID NON-JSON OUTPUT FROM RE SPECIALIST',
              finishReason: 'stop',
              usage: { promptTokens: 150, completionTokens: 20, totalTokens: 170 },
            };
          }
          if (sys.includes('(cryptography_analyst)')) {
            executedRolesSeen.push('cryptography_analyst');
            return {
              modelId: req.modelId,
              providerId: 'openrouter',
              text: JSON.stringify({
                summary: 'Analyzed RSA modulus and endianness clues.',
                findings: [
                  {
                    kind: 'observation',
                    claim: 'artifact.txt declares RSA parameters and big-endian header metadata.',
                    confidence: 'medium',
                    confidenceBasis: 'Alternative endianness hypothesis from header bytes.',
                    sources: [{ sourceType: 'workspace_file', refId: 'artifact.txt', label: 'artifact.txt' }],
                  },
                ],
                unresolvedQuestions: ['Confirm byte order against binary.'],
                commandRecommendations: [],
              }),
              finishReason: 'stop',
              usage: { promptTokens: 220, completionTokens: 90, totalTokens: 310 },
            };
          }
          if (sys.includes('(web_challenge_analyst)')) {
            executedRolesSeen.push('web_challenge_analyst');
            return {
              modelId: req.modelId,
              providerId: 'openrouter',
              text: JSON.stringify({
                summary: 'Checked HTTP session cookie structure.',
                findings: [
                  {
                    kind: 'hypothesis',
                    claim: 'Session cookie parameter may accept tampered payload.',
                    confidence: 'low',
                    confidenceBasis: 'Mentioned in challenge description.',
                    sources: [{ sourceType: 'challenge_field', refId: 'description', label: 'Description' }],
                  },
                ],
                unresolvedQuestions: [],
                commandRecommendations: [],
              }),
              finishReason: 'stop',
              usage: { promptTokens: 190, completionTokens: 60, totalTokens: 250 },
            };
          }
          // verification_analyst
          executedRolesSeen.push('verification_analyst');
          return {
            modelId: req.modelId,
            providerId: 'openrouter',
            text: JSON.stringify({
              summary: 'Independently verified workspace artifact and preserved endianness disagreement.',
              findings: [
                {
                  kind: 'verification',
                  claim: 'Confirmed artifact.txt exists in workspace and matches SHA-256 provenance.',
                  confidence: 'high',
                  confidenceBasis: 'Cross-checked against workspace inventory and terminal history.',
                  sources: [{ sourceType: 'workspace_file', refId: 'artifact.txt', label: 'artifact.txt' }],
                },
              ],
              unresolvedQuestions: ['Endianness conflict remains unresolved without running strings/xxd.'],
              commandRecommendations: [{ command: 'xxd -l 64 artifact.txt', rationale: 'Inspect raw bytes' }],
            }),
            finishReason: 'stop',
            usage: { promptTokens: 260, completionTokens: 100, totalTokens: 360 },
          };
        })
      );

      const runManager = new AgentRunManager(tmpDir);
      await runManager.init();
      const usageLedger = new ModelUsageLedger(tmpDir);
      await usageLedger.init();
      const orchestrator = new AgentOrchestratorService({
        store,
        registry,
        runManager,
        usageLedger,
        terminalService,
      });
      const analysisService = new AgentAnalysisService(store, registry);
      const sandboxPolicy = buildDefaultSandboxPolicy(workspacesRoot);

      const app = express();
      app.use(express.json());
      app.use('/api/challenges', createChallengesRouter(store, access));
      app.use('/api/models', createModelsRouter(registry, access));
      app.use('/api/agents', createAgentsRouter(analysisService, access, { orchestratorService: orchestrator }));
      app.use('/api/terminal', createTerminalRouter(store, terminalService, access));
      app.use('/api/system', createSystemRouter(store, registry, sandboxPolicy));

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. Create challenge via HTTP API (spoofed owner ignored)
        const createRes = await fetch(`${baseUrl}/api/challenges`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${aliceToken}`,
            'x-workspace-owner': 'bob',
          },
          body: JSON.stringify({
            ownerId: 'bob',
            title: 'Multi-Vector PCAP ELF RSA Cookie',
            category: 'Cryptography',
            difficulty: 'hard',
            points: 400,
            description: 'Analyze pcap capture, elf binary strings, rsa modulus, and http cookie.',
          }),
        });
        assert.equal(createRes.status, 201);
        const { challenge } = (await createRes.json()) as { challenge: Challenge };
        assert.equal(challenge.ownerId, 'alice');

        // 2. Upload artifact file via multipart API
        const form = new FormData();
        form.append('file', new Blob(['RSA N=12345 e=65537\n'], { type: 'text/plain' }), 'artifact.txt');
        const uploadRes = await fetch(`${baseUrl}/api/challenges/${challenge.id}/files`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${aliceToken}` },
          body: form,
        });
        assert.equal(uploadRes.status, 201);

        // 3. Invalid payloads rejected (400), missing run (404)
        const badStart = await fetch(`${baseUrl}/api/agents/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ challengeId: challenge.id, unsupportedField: 123 }),
        });
        assert.equal(badStart.status, 400);

        const missingRun = await fetch(`${baseUrl}/api/agents/runs/run_does_not_exist`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(missingRun.status, 404);

        // 4. Start orchestration run via POST /api/agents/runs -> 202
        const startRes = await fetch(`${baseUrl}/api/agents/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            challengeId: challenge.id,
            modelChoice: 'auto',
            includeFiles: true,
          }),
        });
        assert.equal(startRes.status, 202);
        const { run: queuedRun } = (await startRes.json()) as { run: PublicAgentRun };
        assert.equal(queuedRun.status, 'queued');
        assert.equal(queuedRun.selectedSpecialists.length, 6);

        // 5. Wait for completion and inspect GET /api/agents/runs/:runId
        await orchestrator.waitForRun(queuedRun.runId);
        const getRes = await fetch(`${baseUrl}/api/agents/runs/${queuedRun.runId}`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(getRes.status, 200);
        const { run: completedRun } = (await getRes.json()) as { run: PublicAgentRun };

        assert.equal(completedRun.status, 'completed');
        assert.equal(completedRun.phase, 'completed');
        assert.equal(executedRolesSeen.length, 6);
        assert.ok(executedRolesSeen.includes('challenge_analyst'));
        assert.ok(executedRolesSeen.includes('digital_forensics_analyst'));
        assert.ok(executedRolesSeen.includes('reverse_engineering_analyst'));
        assert.ok(executedRolesSeen.includes('cryptography_analyst'));
        assert.ok(executedRolesSeen.includes('web_challenge_analyst'));
        assert.ok(executedRolesSeen.includes('verification_analyst'));

        // RE specialist malformed JSON failed cleanly while others completed
        const reTask = completedRun.tasks.find((t) => t.role === 'reverse_engineering_analyst');
        assert.equal(reTask?.status, 'failed');
        assert.match(reTask?.error ?? '', /non-JSON/i);

        // Evidence validation, downgrade, contradiction retention, and report sections
        assert.ok(completedRun.report);
        assert.ok(completedRun.report.verifiedFindings.length >= 1);
        assert.ok(completedRun.report.unverifiedHypotheses.some((h) => h.claim.includes('Unverified speculator')));
        assert.ok(completedRun.contradictions.length >= 1);
        assert.ok(completedRun.report.contradictoryEvidence.length >= 1);
        assert.ok(completedRun.report.commandRecommendations.every((c) => c.autoExecutionDisabled && c.requiresApproval));

        // Cancelling already-completed run returns 409
        const cancelDone = await fetch(`${baseUrl}/api/agents/runs/${queuedRun.runId}/cancel`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(cancelDone.status, 409);

        // Cross-user Bob denied on Alice's challenge, file upload, terminal history, run read, and run cancel
        assert.equal(
          (await fetch(`${baseUrl}/api/challenges/${challenge.id}`, { headers: { Authorization: `Bearer ${bobToken}` } })).status,
          403
        );
        assert.equal(
          (await fetch(`${baseUrl}/api/terminal/${challenge.id}/history`, { headers: { Authorization: `Bearer ${bobToken}` } })).status,
          403
        );
        assert.equal(
          (await fetch(`${baseUrl}/api/agents/runs/${queuedRun.runId}`, { headers: { Authorization: `Bearer ${bobToken}` } })).status,
          403
        );
        assert.equal(
          (
            await fetch(`${baseUrl}/api/agents/runs/${queuedRun.runId}/cancel`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${bobToken}` },
            })
          ).status,
          403
        );

        // Selective specialist skipping works cleanly when cues absent
        const simpleChallenge = await store.create({
          ownerId: 'alice',
          title: 'Simple Plain Cipher',
          category: 'Cryptography',
          difficulty: 'easy',
          points: 50,
          description: 'Decrypt substitution text.',
        });
        const selective = selectRelevantSpecialists(simpleChallenge, 'cryptography');
        assert.ok(selective.skipped.some((s) => s.role === 'web_challenge_analyst'));
        assert.ok(selective.skipped.some((s) => s.role === 'reverse_engineering_analyst'));
        assert.ok(selective.skipped.some((s) => s.role === 'digital_forensics_analyst'));
      } finally {
        await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      }
    } finally {
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Phase 3 & 4: rejects unverified terminal_history refs, enforces run-level timeout (zero orphan queued tasks), global cap, retention limit & pagination', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage4f-rel-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const terminalService = new SandboxTerminalService(store, tmpDir, path.join(tmpDir, 'workspaces'));
    await terminalService.init();

    try {
      const chalAlice = await store.create({
        ownerId: 'alice',
        title: 'Timeout & Concurrency Lab',
        category: 'Cryptography',
        difficulty: 'medium',
        points: 200,
        description: 'Inspect RSA parameters and binary strings.',
      });
      const chalBob = await store.create({
        ownerId: 'bob',
        title: 'Bob Workspace',
        category: 'Web Exploitation',
        difficulty: 'easy',
        points: 100,
        description: 'Inspect cookie.',
      });
      const chalCharlie = await store.create({
        ownerId: 'charlie',
        title: 'Charlie Workspace',
        category: 'Forensics',
        difficulty: 'easy',
        points: 100,
        description: 'Inspect header.',
      });

      // SharedEvidenceStore rejects fabricated terminal_history ID and computes low confidence when insufficient
      const evStore = new SharedEvidenceStore('run_fake_term', chalAlice, {
        fileSections: [],
        summaries: [],
        verifiedFileNames: new Map(),
        terminalHistory: [],
      });
      const fakeTermRes = evStore.ingestFinding({
        specialistRole: 'challenge_analyst',
        taskId: 't_fake',
        draft: {
          kind: 'observation',
          claim: 'Terminal showed secret key',
          confidence: 'high',
          confidenceBasis: 'Pretended terminal output',
          sources: [{ sourceType: 'terminal_history', refId: 'hist_nonexistent', label: 'cat secret' }],
        },
      });
      assert.equal(fakeTermRes.item.kind, 'hypothesis');
      assert.equal(fakeTermRes.item.confidence, 'low');
      assert.ok(evStore.getWarnings().some((w) => /unverified terminal_history/i.test(w)));
      assert.equal(evStore.computeConfidenceAssessment(0).overallLevel, 'low');

      const slowProvider = new DeterministicStage4Provider(buildModelsFixture(), async (req) => {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 60);
          req.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            },
            { once: true }
          );
        });
        return {
          modelId: req.modelId,
          providerId: 'openrouter',
          text: JSON.stringify({
            summary: 'OK',
            findings: [
              {
                kind: 'observation',
                claim: 'Observed cipher text',
                confidence: 'medium',
                confidenceBasis: 'Description read',
                sources: [{ sourceType: 'challenge_field', refId: 'description', label: 'Desc' }],
              },
            ],
            unresolvedQuestions: [],
            commandRecommendations: [],
          }),
          finishReason: 'stop',
        };
      });

      const registry = new ProviderRegistry();
      registry.registerProvider(slowProvider);

      const runManager = new AgentRunManager(tmpDir, {
        maxStoredRuns: 10,
        maxActiveRunsPerOwner: 2,
        maxGlobalActiveRuns: 2,
      });
      await runManager.init();
      const usageLedger = new ModelUsageLedger(tmpDir);
      await usageLedger.init();

      const orchestrator = new AgentOrchestratorService({
        store,
        registry,
        runManager,
        usageLedger,
        terminalService,
      });

      // 1. Run-level timeout fires mid-run -> run fails with phase 'timed_out' and ZERO tasks left queued/running
      const timedRun = await orchestrator.startInvestigationRun({
        challengeId: chalAlice.id,
        auth: { authenticated: true, ownerId: 'alice', via: 'scoped-token' },
        maxRunDurationMs: 25,
      });
      const finishedTimedRun = await orchestrator.waitForRun(timedRun.runId);
      assert.ok(finishedTimedRun);
      assert.equal(finishedTimedRun.status, 'failed');
      assert.equal(finishedTimedRun.phase, 'timed_out');
      assert.ok(finishedTimedRun.tasks.every((t) => t.status === 'timed_out'));

      // 2. Global concurrency limit (2) across separate owners blocks 3rd owner with 429
      const rAlice = await orchestrator.startInvestigationRun({
        challengeId: chalAlice.id,
        auth: { authenticated: true, ownerId: 'alice', via: 'scoped-token' },
      });
      const rBob = await orchestrator.startInvestigationRun({
        challengeId: chalBob.id,
        auth: { authenticated: true, ownerId: 'bob', via: 'scoped-token' },
      });
      await assert.rejects(
        () =>
          orchestrator.startInvestigationRun({
            challengeId: chalCharlie.id,
            auth: { authenticated: true, ownerId: 'charlie', via: 'scoped-token' },
          }),
        (err: unknown) => (err as { statusCode?: number }).statusCode === 429
      );
      await Promise.all([orchestrator.waitForRun(rAlice.runId), orchestrator.waitForRun(rBob.runId)]);

      // 3. Retention limit (maxStoredRuns = 10) + multi-page pagination
      for (let i = 0; i < 10; i += 1) {
        const now = new Date(Date.now() + i * 10).toISOString();
        await runManager.createRun({
          runId: `run_ret_${i}`,
          ownerId: 'alice',
          challengeId: chalAlice.id,
          challengeTitle: chalAlice.title,
          taskCategory: 'cryptography',
          status: 'completed',
          phase: 'completed',
          requestedModel: 'auto',
          includeFiles: true,
          maxOutputTokens: 500,
          selectedSpecialists: ['challenge_analyst'],
          skippedSpecialists: [],
          tasks: [],
          evidence: [],
          contradictions: [],
          events: [],
          limits: runManager.getDefaultRunLimits(),
          usageSummary: {
            runId: `run_ret_${i}`,
            totalCalls: 1,
            maxCallsBudget: 8,
            actualPromptTokens: 10,
            actualCompletionTokens: 10,
            actualTotalTokens: 20,
            estimatedPromptTokensTotal: 10,
            hasProviderReportedCost: false,
            providerReportedCostUsd: null,
            estimatedCostUsd: 0,
            undocumentedPricingCalls: 0,
            usdCeiling: null,
            freeOnlyDefault: true,
            modelsUsed: [],
          },
          sandboxInventory: {
            activeDriver: 'preview-sandbox',
            networkMode: 'offline',
            aiCommandExecutionEnabled: false,
            workspaceFileCount: 0,
            analyzedFiles: [],
            terminalHistoryCount: 0,
          },
          report: null,
          warnings: [],
          createdAt: now,
          updatedAt: now,
        });
      }

      const page1 = await orchestrator.listRuns({ ownerId: 'alice', limit: 4, offset: 0 });
      const page2 = await orchestrator.listRuns({ ownerId: 'alice', limit: 4, offset: 4 });
      assert.equal(page1.totalCount, 10);
      assert.equal(page1.runs.length, 4);
      assert.equal(page2.runs.length, 4);
      assert.notEqual(page1.runs[0].runId, page2.runs[0].runId);

      // Concurrent usage ledger writes stay serialized & lossless
      await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          usageLedger.recordUsage({
            eventId: `run_conc_ledger:t_${idx}:completion`,
            runId: 'run_conc_ledger',
            taskId: `t_${idx}`,
            ownerId: 'alice',
            challengeId: chalAlice.id,
            providerId: 'openrouter',
            modelId: 'meta/llama-free:free',
            pricingClass: 'free',
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedPromptTokens: 8,
            providerReportedCostUsd: 0,
            estimatedCostUsd: 0,
            pricingDocumented: true,
            recordedAt: new Date().toISOString(),
          })
        )
      );
      const ledgerSummary = await usageLedger.getRunUsageSummary('run_conc_ledger', 8, null, true);
      assert.equal(ledgerSummary.totalCalls, 6);
      assert.equal(ledgerSummary.actualTotalTokens, 90);
    } finally {
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Phase 5 & 7: exercises OpenRouterProvider fallback on 429, immediate fail on 401/malformed, timeout, USD ceiling, secret redaction & symlink/execution locks', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage4f-prov-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot);
    await terminalService.init();

    const secretApiKey = 'sk-or-v1-stage4f-topsecret-9999';
    const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
    const previousTermToken = process.env.TERMINAL_ACCESS_TOKEN;

    try {
      process.env.OPENROUTER_API_KEY = secretApiKey;
      process.env.TERMINAL_ACCESS_TOKEN = 'term-secret-stage4f-8888';

      let mode: '429-then-ok' | '401-auth' | 'malformed' | 'timeout' | 'paid-usd' = '429-then-ok';

      const mockFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.endsWith('/models')) {
          return new Response(makeOpenRouterCatalogueJson(), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
        if (mode === '429-then-ok') {
          if (body.model === 'deepseek/deepseek-r1:free') {
            return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
          }
          return new Response(
            JSON.stringify({
              model: body.model,
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      summary: 'Fallback model completed triage.',
                      findings: [
                        {
                          kind: 'observation',
                          claim: 'Observed cipher cue in challenge description.',
                          confidence: 'medium',
                          confidenceBasis: 'Direct description check.',
                          sources: [{ sourceType: 'challenge_field', refId: 'description', label: 'Desc' }],
                        },
                      ],
                      unresolvedQuestions: [],
                      commandRecommendations: [],
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, cost: 0 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (mode === '401-auth') {
          return new Response(`Invalid API key ${secretApiKey}`, { status: 401 });
        }

        if (mode === 'malformed') {
          return new Response(JSON.stringify({ unexpected: 'payload' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (mode === 'timeout') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              { once: true }
            );
          });
        }

        // paid-usd
        return new Response(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    summary: 'Paid metered execution.',
                    findings: [
                      {
                        kind: 'observation',
                        claim: 'Observed paid model note.',
                        confidence: 'medium',
                        confidenceBasis: 'Description read.',
                        sources: [{ sourceType: 'challenge_field', refId: 'description', label: 'Desc' }],
                      },
                    ],
                    unresolvedQuestions: [],
                    commandRecommendations: [],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700, cost: 0.005 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const provider = new OpenRouterProvider({
        apiKey: secretApiKey,
        completionTimeoutMs: 40,
        fetchFn: mockFetch,
      });
      await provider.refreshModels(true);

      const registry = new ProviderRegistry();
      registry.registerProvider(provider);

      const runManager = new AgentRunManager(tmpDir);
      await runManager.init();
      const usageLedger = new ModelUsageLedger(tmpDir);
      await usageLedger.init();

      const orchestrator = new AgentOrchestratorService({
        store,
        registry,
        runManager,
        usageLedger,
        terminalService,
      });

      const challenge = await store.create({
        ownerId: 'alice',
        title: 'Provider Edge Case Test',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        description: 'Plain text triage.',
      });
      const aliceAuth = { authenticated: true, ownerId: 'alice', via: 'scoped-token' as const };

      // 1. 429 fallback to Mistral Free
      mode = '429-then-ok';
      const fallbackRun = await orchestrator.startInvestigationRun({ challengeId: challenge.id, auth: aliceAuth });
      const doneFallback = await orchestrator.waitForRun(fallbackRun.runId);
      assert.ok(doneFallback);
      assert.equal(doneFallback.status, 'completed');
      assert.ok(doneFallback.tasks.some((t) => t.fallbackUsed && t.attempts.length === 2));

      // 2. 401 auth failure stops immediately without fallback & redacts secret
      mode = '401-auth';
      const authFailRun = await orchestrator.startInvestigationRun({ challengeId: challenge.id, auth: aliceAuth });
      const doneAuthFail = await orchestrator.waitForRun(authFailRun.runId);
      assert.ok(doneAuthFail);
      assert.equal(doneAuthFail.status, 'failed');
      assert.equal(doneAuthFail.tasks[0].attempts.length, 1);
      assert.doesNotMatch(JSON.stringify(doneAuthFail), new RegExp(secretApiKey));

      // 3. Malformed provider response fails without fallback
      mode = 'malformed';
      const malRun = await orchestrator.startInvestigationRun({ challengeId: challenge.id, auth: aliceAuth });
      const doneMal = await orchestrator.waitForRun(malRun.runId);
      assert.equal(doneMal?.status, 'failed');
      assert.equal(doneMal?.tasks[0].attempts.length, 1);

      // 4. Timeout
      mode = 'timeout';
      const toRun = await orchestrator.startInvestigationRun({ challengeId: challenge.id, auth: aliceAuth });
      const doneTo = await orchestrator.waitForRun(toRun.runId);
      assert.equal(doneTo?.status, 'failed');
      assert.ok((doneTo?.tasks[0].attempts.length ?? 0) >= 1);

      // 5. Paid model blocked by free-only default -> rejected
      const blockedPaidRun = await orchestrator.startInvestigationRun({
        challengeId: challenge.id,
        auth: aliceAuth,
        modelChoice: 'anthropic/claude-paid',
        allowPaidTiers: false,
      });
      const doneBlockedPaid = await orchestrator.waitForRun(blockedPaidRun.runId);
      assert.equal(doneBlockedPaid?.status, 'failed');
      assert.match(doneBlockedPaid?.error ?? '', /free-first pricing policy/i);

      // 6. Paid USD ceiling stops 2nd specialist call cleanly
      mode = 'paid-usd';
      const usdRun = await orchestrator.startInvestigationRun({
        challengeId: challenge.id,
        auth: aliceAuth,
        modelChoice: 'anthropic/claude-paid',
        allowPaidTiers: true,
        maxUsdBudgetPerRun: 0.002,
      });
      const doneUsd = await orchestrator.waitForRun(usdRun.runId);
      assert.ok(doneUsd);
      assert.equal(doneUsd.usageSummary.totalCalls, 1);
      assert.equal(doneUsd.usageSummary.providerReportedCostUsd, 0.005);
      assert.ok(doneUsd.warnings.some((w) => /spending ceiling/i.test(w)));

      // 7. Unconfigured provider returns 503 cleanly
      const unconfProvider = new OpenRouterProvider({ apiKey: '' });
      const emptyReg = new ProviderRegistry();
      emptyReg.registerProvider(unconfProvider);
      const emptyOrch = new AgentOrchestratorService({
        store,
        registry: emptyReg,
        runManager,
        usageLedger,
        terminalService,
      });
      const unconfRun = await emptyOrch.startInvestigationRun({
        challengeId: challenge.id,
        auth: aliceAuth,
      });
      const doneUnconf = await emptyOrch.waitForRun(unconfRun.runId);
      assert.equal(doneUnconf?.status, 'failed');
      assert.match(doneUnconf?.error ?? '', /No configured free model|OPENROUTER_API_KEY/i);

      // 8. Security invariants: secret absence, symlink escape block, execution disabled
      const overview = buildDefaultSandboxPolicy(workspacesRoot);
      assert.equal(overview.commandExecutionEnabled, false);
      assert.equal(terminalService.getStatus().aiCommandExecutionEnabled, false);
      await assert.rejects(
        () =>
          terminalService.executeApprovedCommand('fake', {
            approvalId: 'a1',
            challengeId: challenge.id,
            proposedByRole: 'command_proposer',
            command: 'ls',
            rationale: 'test',
            approved: true,
          }),
        /disabled/i
      );

      // Symlink in workspace blocked during Stage 4 evidence assembly
      const attached = await store.attachFile(challenge.id, {
        originalName: 'link.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('placeholder', 'utf-8'),
      });
      const chalDir = path.join(workspacesRoot, challenge.id);
      const storedPath = path.join(chalDir, attached.storedName);
      await fs.rm(storedPath, { force: true });
      await fs.symlink('/etc/passwd', storedPath).catch(() => {});
      await assert.rejects(
        () => orchestrator.startInvestigationRun({ challengeId: challenge.id, auth: aliceAuth }),
        /symbolic link|unsafe file/i
      );
    } finally {
      if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
      if (previousTermToken === undefined) delete process.env.TERMINAL_ACCESS_TOKEN;
      else process.env.TERMINAL_ACCESS_TOKEN = previousTermToken;
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('Phase 6: renders OrchestrationDashboard across loading, empty, error, active, completed, cancelled, and paginated states', () => {
    const challenge: Challenge = {
      id: 'chal_ui_1',
      title: 'UI Dashboard Fixture',
      category: 'Cryptography',
      difficulty: 'medium',
      points: 200,
      status: 'in_progress',
      source: 'Authorized Lab',
      description: 'Decrypt test artifact.',
      notes: '',
      flagFormat: 'picoCTF{...}',
      submittedFlag: '',
      files: [],
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:00:00.000Z',
    };

    const modelsCatalogue: ModelsCatalogueResponse = {
      models: buildModelsFixture(),
      totalCount: 3,
      filteredCount: 2,
      limit: 50,
      offset: 0,
      freeOnlyDefault: true,
      lastUpdatedAt: '2026-12-10T10:00:00.000Z',
      stale: false,
      providers: [
        {
          id: 'openrouter',
          name: 'OpenRouter Dynamic Catalogue',
          configured: true,
          tierDefault: 'free',
          modelsCount: 3,
          lastUpdatedAt: '2026-12-10T10:00:00.000Z',
          stale: false,
          cacheTtlMs: 900000,
          lastError: null,
        },
      ],
    };

    const architecture: ArchitectureOverviewResponse = {
      stage: 'Stage 4',
      persistence: { driver: 'local-json-filesystem', durableAcrossRestarts: true },
      providers: [
        { id: 'openrouter', name: 'OpenRouter Dynamic Catalogue', configured: true, tierDefault: 'free', modelsCount: 3 },
      ],
      models: buildModelsFixture(),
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
    };

    const makeRun = (overrides: Partial<PublicAgentRun>): PublicAgentRun => ({
      runId: 'run_ui_1',
      challengeId: challenge.id,
      challengeTitle: challenge.title,
      taskCategory: 'cryptography',
      status: 'completed',
      phase: 'completed',
      requestedModel: 'auto',
      includeFiles: true,
      selectedSpecialists: ['challenge_analyst', 'cryptography_analyst', 'verification_analyst'],
      skippedSpecialists: [
        { role: 'web_challenge_analyst', reason: 'Skipped: no web indicators.' },
      ],
      tasks: [
        {
          taskId: 't1',
          role: 'challenge_analyst',
          displayName: 'Challenge Analyst',
          status: 'completed',
          selectionReason: 'Primary triage',
          requestedModel: 'auto',
          selectedModel: 'meta/llama-free:free',
          providerId: 'openrouter',
          modelPricingClass: 'free',
          routingReason: 'Auto-selected free model',
          fallbackUsed: false,
          attempts: [
            { attemptNumber: 1, modelId: 'meta/llama-free:free', providerId: 'openrouter', tier: 'free', status: 'succeeded', durationMs: 42 },
          ],
          promptTokens: 120,
          completionTokens: 45,
          totalTokens: 165,
          estimatedPromptTokens: 110,
          providerReportedCostUsd: 0,
          estimatedCostUsd: 0,
          durationMs: 45,
          summary: 'Framed artifact.',
          findingsCount: 1,
        },
      ],
      evidence: [
        {
          id: 'ev_1',
          runId: 'run_ui_1',
          challengeId: challenge.id,
          specialistRole: 'challenge_analyst',
          taskId: 't1',
          kind: 'observation',
          claim: 'Observed cipher text',
          confidence: 'medium',
          confidenceBasis: 'Challenge description',
          sources: [{ sourceType: 'challenge_field', refId: 'description', label: 'Description' }],
          verifiedByTaskIds: [],
          contradictsIds: ['ev_2'],
          createdAt: '2026-12-10T10:00:01.000Z',
        },
      ],
      contradictions: [
        {
          id: 'ctr_1',
          itemAId: 'ev_1',
          itemBId: 'ev_2',
          summary: 'Endianness conflict',
          detectedAt: '2026-12-10T10:00:02.000Z',
          resolved: false,
        },
      ],
      events: [
        {
          id: 'evt_1',
          timestamp: '2026-12-10T10:00:00.000Z',
          phase: 'completed',
          type: 'run_completed',
          message: 'Investigation completed.',
        },
      ],
      limits: {
        maxActiveRunsPerOwner: 2,
        maxGlobalActiveRuns: 5,
        maxConcurrentModelCallsPerRun: 2,
        maxModelCallsPerRun: 8,
        maxSpecialistDurationMs: 45000,
        maxRunDurationMs: 180000,
        maxUsdBudgetPerRun: null,
        allowPaidTiers: false,
      },
      usageSummary: {
        runId: 'run_ui_1',
        totalCalls: 1,
        maxCallsBudget: 8,
        actualPromptTokens: 120,
        actualCompletionTokens: 45,
        actualTotalTokens: 165,
        estimatedPromptTokensTotal: 110,
        hasProviderReportedCost: true,
        providerReportedCostUsd: 0,
        estimatedCostUsd: 0,
        undocumentedPricingCalls: 0,
        usdCeiling: null,
        freeOnlyDefault: true,
        modelsUsed: ['meta/llama-free:free'],
      },
      sandboxInventory: {
        activeDriver: 'preview-sandbox',
        networkMode: 'offline',
        aiCommandExecutionEnabled: false,
        workspaceFileCount: 0,
        analyzedFiles: [],
        terminalHistoryCount: 0,
      },
      report: {
        executiveSummary: 'Completed UI report fixture.',
        taskCategory: 'cryptography',
        specialistsExecuted: ['challenge_analyst'],
        specialistsSkipped: [{ role: 'web_challenge_analyst', reason: 'Skipped: no web indicators.' }],
        verifiedFindings: [],
        supportedHypotheses: [],
        unverifiedHypotheses: [],
        contradictoryEvidence: [
          {
            id: 'ctr_1',
            itemAId: 'ev_1',
            itemBId: 'ev_2',
            summary: 'Endianness conflict',
            detectedAt: '2026-12-10T10:00:02.000Z',
            resolved: false,
          },
        ],
        unresolvedQuestions: ['Check padding byte order'],
        commandRecommendations: [
          {
            id: 'cmd_1',
            specialistRole: 'challenge_analyst',
            command: 'xxd artifact.bin',
            rationale: 'Manual byte check',
            requiresApproval: true,
            autoExecutionDisabled: true,
          },
        ],
        confidenceAssessment: {
          overallLevel: 'low',
          basis: 'Contradiction detected.',
          verifiedCount: 0,
          supportedCount: 0,
          unverifiedCount: 1,
          contradictionCount: 1,
          unresolvedCount: 1,
        },
        generatedAt: '2026-12-10T10:00:03.000Z',
      },
      warnings: [],
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:00:03.000Z',
      ...overrides,
    });

    // 1. Loading & Error state
    const loadingHtml = renderToStaticMarkup(
      React.createElement(OrchestrationDashboard, {
        challenges: [challenge],
        modelsCatalogue,
        architecture,
        initialRuns: [],
        initialLoading: true,
        initialError: 'Run fetch failed banner',
      })
    );
    assert.match(loadingHtml, /Loading run history/i);
    assert.match(loadingHtml, /Run fetch failed banner/);

    // 2. Empty state
    const emptyHtml = renderToStaticMarkup(
      React.createElement(OrchestrationDashboard, {
        challenges: [challenge],
        modelsCatalogue,
        architecture,
        initialRuns: [],
        initialLoading: false,
      })
    );
    assert.match(emptyHtml, /No multi-agent investigation runs recorded yet/);

    // 3. Active running state shows Cancel Active Run button
    const runningRun = makeRun({ runId: 'run_active_1', status: 'running', phase: 'specialist_analysis', report: null });
    const runningHtml = renderToStaticMarkup(
      React.createElement(OrchestrationDashboard, {
        challenges: [challenge],
        modelsCatalogue,
        architecture,
        initialRuns: [runningRun],
        initialSelectedRun: runningRun,
        initialLoading: false,
      })
    );
    assert.match(runningHtml, /Cancel Active Run/);
    assert.match(runningHtml, /Investigation is in progress/);

    // 4. Completed + paginated state displays all 10 panels and disabled auto-execution label
    const pagedRuns = Array.from({ length: 8 }, (_, idx) => makeRun({ runId: `run_pg_${idx}` }));
    const completedHtml = renderToStaticMarkup(
      React.createElement(OrchestrationDashboard, {
        challenges: [challenge],
        modelsCatalogue,
        architecture,
        initialRuns: pagedRuns,
        initialTotalRunsCount: 12,
        initialSelectedRun: pagedRuns[0],
        initialLoading: false,
      })
    );
    assert.match(completedHtml, /Run Progress Tracker/);
    assert.match(completedHtml, /Token Usage Monitor/);
    assert.match(completedHtml, /Cost Monitor/);
    assert.match(completedHtml, /Specialist Agent Grid/);
    assert.match(completedHtml, /Live Investigation Activity Feed/);
    assert.match(completedHtml, /Model &amp; Provider Routing Monitor/);
    assert.match(completedHtml, /Shared Evidence &amp; Provenance Explorer/);
    assert.match(completedHtml, /Final Consolidated Investigation Report/);
    assert.match(completedHtml, /Endianness conflict/);
    assert.match(completedHtml, /Auto-execution disabled/);
    assert.match(completedHtml, /Showing 1–8 of 12/);

    // 5. Cancelled state renders cleanly
    const cancelledRun = makeRun({
      runId: 'run_cancelled_1',
      status: 'cancelled',
      phase: 'cancelled',
      error: 'Investigation cancelled by operator.',
      report: null,
    });
    const cancelledHtml = renderToStaticMarkup(
      React.createElement(OrchestrationDashboard, {
        challenges: [challenge],
        modelsCatalogue,
        architecture,
        initialRuns: [cancelledRun],
        initialSelectedRun: cancelledRun,
        initialLoading: false,
      })
    );
    assert.match(cancelledHtml, /Investigation cancelled by operator/);
    assert.match(cancelledHtml, /No consolidated report available for this run/);
  });
});
