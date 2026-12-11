import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
} from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createIntelligenceRouter } from '../routes/intelligenceRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { ChallengeIntelligenceService } from './ChallengeIntelligenceService.js';

function createMockProvider(params: {
  configured: boolean;
  handler: (req: ModelCompletionRequest) => Promise<ModelCompletionResponse>;
}): ModelProvider {
  const models: ModelDescriptor[] = [
    {
      id: 'meta-llama/llama-3.3-70b-instruct:free',
      providerId: 'openrouter',
      displayName: 'Llama 3.3 70B (Free)',
      tier: 'free',
      isFree: true,
      contextLength: 65_536,
      capabilities: ['triage', 'reasoning', 'coding', 'verification'],
      enabled: true,
      notes: 'Mock free model',
    },
  ];
  return {
    id: 'openrouter',
    name: 'OpenRouter Mock',
    tierDefault: 'free',
    isConfigured: () => params.configured,
    listModels: () => models,
    refreshModels: async () => {
      const now = new Date().toISOString();
      return {
        providerId: 'openrouter',
        ok: true,
        models,
        fetchedAt: now,
        lastUpdatedAt: now,
        fromCache: false,
        stale: false,
        error: null,
      };
    },
    getCatalogueStatus: () => ({
      id: 'openrouter',
      name: 'OpenRouter Mock',
      configured: params.configured,
      tierDefault: 'free',
      modelsCount: models.length,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: params.handler,
  };
}

describe('Stage 5A — Guided Challenge Intelligence', () => {
  it('generates structured profile, estimates difficulty, creates plan, preserves progress on adaptation, and enforces ownership', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5a-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();

      const access = new TerminalAccessController({ authRequired: true, nodeEnv: 'test' });
      const aliceToken = access.issueScopedBearerToken('alice');
      const bobToken = access.issueScopedBearerToken('bob');

      const registry = new ProviderRegistry();
      registry.registerProvider(
        createMockProvider({
          configured: true,
          handler: async (req) => ({
            modelId: req.modelId,
            providerId: 'openrouter',
            text: JSON.stringify({
              summary: 'RSA encryption challenge with modulus and exponent metadata.',
              relevantConcepts: ['RSA Modulus Factoring', 'Modular Arithmetic'],
              aiHypotheses: ['Public modulus N may share small prime factors.'],
              unknownInformation: ['Exact bit-length of modulus N'],
              initialQuestions: ['What values of e and N appear in artifact.txt?'],
              learningPrerequisites: ['Euler totient and modular inverse'],
              investigationDirections: ['Inspect artifact.txt headers without executing code'],
            }),
            finishReason: 'stop',
            usage: { promptTokens: 120, completionTokens: 60, totalTokens: 180 },
          }),
        })
      );

      const service = new ChallengeIntelligenceService({
        store,
        workspaceStore: wsStore,
        registry,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/intelligence', createIntelligenceRouter(service, access));

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const rsaChallenge = await store.create({
          ownerId: 'alice',
          title: 'Small RSA Modulus',
          category: 'Cryptography',
          difficulty: 'medium',
          points: 200,
          description: 'Decrypt an RSA ciphertext payload using modulus parameters from artifact.txt.',
        });
        await store.attachFile(rsaChallenge.id, {
          originalName: 'artifact.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('N=3233\ne=17\n', 'utf-8'),
        });

        // 1. Profile generation via HTTP API
        const profRes = await fetch(`${baseUrl}/api/intelligence/${rsaChallenge.id}/profile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(profRes.status, 200);
        const { profile } = (await profRes.json()) as {
          profile: Awaited<ReturnType<ChallengeIntelligenceService['generateProfile']>>;
        };
        assert.equal(profile.classification.primaryCategory, 'Cryptography');
        assert.equal(profile.classification.insufficientData, false);
        assert.equal(profile.difficultyAssessment.isEstimate, true);
        assert.equal(profile.generationMode, 'ai_assisted');
        assert.ok(profile.knownInformation.some((f) => f.provenance === 'workspace_observation' && f.ref === 'artifact.txt'));
        assert.ok(profile.aiHypotheses.length >= 1);

        // 2. Plan generation
        const planRes = await fetch(`${baseUrl}/api/intelligence/${rsaChallenge.id}/plan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(planRes.status, 200);
        const { plan } = (await planRes.json()) as {
          plan: Awaited<ReturnType<ChallengeIntelligenceService['generatePlan']>>;
        };
        assert.ok(plan.steps.length >= 4);
        assert.ok(plan.steps.every((s) => s.autoCommandExecutionDisabled === true));

        // 3. Update first step status + user observation
        const firstStepId = plan.steps[0].stepId;
        const stepPatchRes = await fetch(
          `${baseUrl}/api/intelligence/${rsaChallenge.id}/plan/steps/${firstStepId}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
            body: JSON.stringify({
              status: 'completed',
              userObservations: 'Confirmed flag format picoCTF{...} and artifact.txt bytes.',
            }),
          }
        );
        assert.equal(stepPatchRes.status, 200);
        const { plan: afterPatch } = (await stepPatchRes.json()) as {
          plan: Awaited<ReturnType<ChallengeIntelligenceService['updateStep']>>;
        };
        assert.equal(afterPatch.steps[0].status, 'completed');
        assert.match(afterPatch.steps[0].userObservations, /Confirmed flag format/);

        // 4. Add unresolved question + contradiction in workspace store & adapt plan
        await wsStore.mutateRecord('alice', rsaChallenge.id, (rec) => {
          rec.evidenceItems.push({
            id: 'ev_q1',
            challengeId: rsaChallenge.id,
            origin: 'user',
            classification: 'unresolved_question',
            claim: 'Is modulus N small enough for trial factoring?',
            confidence: 'low',
            confidenceBasis: 'Open question from user triage',
            sources: [],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [],
            contradictsIds: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          rec.hypotheses.push({
            hypothesisId: 'hyp_1',
            challengeId: rsaChallenge.id,
            description: 'Small prime factors allow instant private exponent recovery.',
            supportingEvidenceIds: [],
            contradictingEvidenceIds: [],
            confidence: 'medium',
            status: 'proposed',
            createdBy: 'user',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        });

        const adaptRes = await fetch(`${baseUrl}/api/intelligence/${rsaChallenge.id}/plan/adapt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(adaptRes.status, 200);
        const { plan: adaptedPlan, adaptation } = (await adaptRes.json()) as Awaited<
          ReturnType<ChallengeIntelligenceService['adaptPlanFromEvidence']>
        >;
        // Existing completed step & observation MUST NOT be discarded
        const preservedStep = adaptedPlan.steps.find((s) => s.stepId === firstStepId);
        assert.equal(preservedStep?.status, 'completed');
        assert.match(preservedStep?.userObservations ?? '', /Confirmed flag format/);
        assert.ok(adaptation.completedStepIds.includes(firstStepId));
        assert.ok(adaptation.addedStepIds.length >= 1);
        assert.ok(adaptation.newUnresolvedQuestions.length >= 1);
        assert.ok(adaptation.newHypotheses.length >= 1);

        // 5. Cross-user ownership enforcement (Bob denied)
        const bobRes = await fetch(`${baseUrl}/api/intelligence/${rsaChallenge.id}`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        });
        assert.equal(bobRes.status, 403);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles missing metadata safely, refuses forced category, and degrades cleanly when AI fails or is unconfigured', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5a-fallback-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();
      const auth = { authenticated: true, ownerId: 'alice', via: 'scoped-token' as const };

      // 1. Minimal challenge with missing metadata & no files -> Insufficient Information
      const minimal = await store.create({
        ownerId: 'alice',
        title: 'Untitled',
        category: 'General Skills',
        difficulty: 'easy',
        points: 10,
        description: 'Check this',
      });

      // Registry with invalid JSON model output
      const badJsonRegistry = new ProviderRegistry();
      badJsonRegistry.registerProvider(
        createMockProvider({
          configured: true,
          handler: async (req) => ({
            modelId: req.modelId,
            providerId: 'openrouter',
            text: 'NOT VALID JSON AT ALL',
            finishReason: 'stop',
            usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
          }),
        })
      );

      const badService = new ChallengeIntelligenceService({
        store,
        workspaceStore: wsStore,
        registry: badJsonRegistry,
      });
      const profileAfterBadModel = await badService.generateProfile({
        challengeId: minimal.id,
        auth,
      });
      assert.equal(profileAfterBadModel.classification.primaryCategory, 'Insufficient Information');
      assert.equal(profileAfterBadModel.classification.insufficientData, true);
      assert.equal(profileAfterBadModel.difficultyAssessment.estimatedDifficulty, 'uncertain');
      assert.equal(profileAfterBadModel.generationMode, 'deterministic_fallback');
      assert.match(profileAfterBadModel.aiUnavailableReason ?? '', /non-JSON/i);

      // 2. Unconfigured provider -> clean deterministic fallback
      const unconfiguredRegistry = new ProviderRegistry();
      unconfiguredRegistry.registerProvider(
        createMockProvider({
          configured: false,
          handler: async () => {
            throw new Error('Should not be called');
          },
        })
      );

      const offlineService = new ChallengeIntelligenceService({
        store,
        workspaceStore: wsStore,
        registry: unconfiguredRegistry,
      });
      assert.equal(offlineService.isAiAvailable(), false);

      const pcapChallenge = await store.create({
        ownerId: 'alice',
        title: 'Beacon Trace',
        category: 'Forensics',
        difficulty: 'medium',
        points: 200,
        description: 'Inspect captured pcapng DNS and HTTP stream packets from the training lab.',
      });
      const offlineProfile = await offlineService.generateProfile({
        challengeId: pcapChallenge.id,
        auth,
      });
      assert.equal(offlineProfile.generationMode, 'deterministic_fallback');
      assert.equal(offlineProfile.classification.primaryCategory, 'Network Analysis');
      assert.match(offlineProfile.aiUnavailableReason ?? '', /not configured/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
