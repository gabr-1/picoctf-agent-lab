import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { SolutionExplanationReport, VerificationAssessment } from '../../shared/types.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
} from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createVerificationRouter } from '../routes/verificationRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { VerificationEngineService } from './VerificationEngineService.js';

function createMockProvider(
  handler: (req: ModelCompletionRequest) => Promise<ModelCompletionResponse>
): ModelProvider {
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
      notes: 'Mock verifier model',
    },
  ];
  return {
    id: 'openrouter',
    name: 'OpenRouter Mock',
    tierDefault: 'free',
    isConfigured: () => true,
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
      configured: true,
      tierDefault: 'free',
      modelsCount: models.length,
      lastUpdatedAt: new Date().toISOString(),
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: handler,
  };
}

describe('Stage 5D — Investigation Quality & Independent Verification', () => {
  it('validates provenance, rejects fabricated refs, refuses AI-only repetition as proof, generates 10-section report with Markdown export, and enforces ownership', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5d-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();

      const access = new TerminalAccessController({ authRequired: true, nodeEnv: 'test' });
      const aliceToken = access.issueScopedBearerToken('alice');
      const bobToken = access.issueScopedBearerToken('bob');

      const challenge = await store.create({
        ownerId: 'alice',
        title: 'ELF Header Audit',
        category: 'Reverse Engineering',
        difficulty: 'medium',
        points: 250,
        description: 'Inspect crackme.bin symbol layout.',
      });
      await store.attachFile(challenge.id, {
        originalName: 'crackme.bin',
        mimeType: 'application/octet-stream',
        buffer: Buffer.from('\x7fELF\x02\x01\x01\x00hello', 'binary'),
      });

      const now = new Date().toISOString();
      await wsStore.mutateRecord('alice', challenge.id, (rec) => {
        rec.evidenceItems.push(
          // 1. Independently verified with concrete file provenance -> verified
          {
            id: 'ev_verified',
            challengeId: challenge.id,
            origin: 'specialist_agent',
            specialistRole: 'reverse_engineering_analyst',
            classification: 'verified_finding',
            claim: 'crackme.bin starts with ELF64 little-endian magic bytes.',
            confidence: 'high',
            confidenceBasis: 'Header inspection + verification task.',
            sources: [{ sourceType: 'workspace_file', refId: 'crackme.bin', label: 'crackme.bin' }],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: ['task_ver_1'],
            contradictsIds: [],
            createdAt: now,
            updatedAt: now,
          },
          // 2. Repeated AI claim WITHOUT file/terminal provenance -> aiAgreementOnlyWarning, NOT verified
          {
            id: 'ev_ai_repeat_1',
            challengeId: challenge.id,
            origin: 'specialist_agent',
            specialistRole: 'challenge_analyst',
            classification: 'supported_hypothesis',
            claim: 'Password check uses constant XOR key 0x42.',
            confidence: 'high',
            confidenceBasis: 'Inferred from challenge title.',
            sources: [{ sourceType: 'challenge_field', refId: 'title', label: 'Title' }],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [],
            contradictsIds: [],
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 'ev_ai_repeat_2',
            challengeId: challenge.id,
            origin: 'specialist_agent',
            specialistRole: 'cryptography_analyst',
            classification: 'supported_hypothesis',
            claim: 'Password check uses constant XOR key 0x42',
            confidence: 'high',
            confidenceBasis: 'Second agent repeated claim.',
            sources: [{ sourceType: 'challenge_field', refId: 'title', label: 'Title' }],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [],
            duplicateOfId: 'ev_ai_repeat_1',
            contradictsIds: [],
            createdAt: now,
            updatedAt: now,
          },
          // 3. Fabricated missing workspace file reference -> rejected
          {
            id: 'ev_fabricated',
            challengeId: challenge.id,
            origin: 'specialist_agent',
            specialistRole: 'reverse_engineering_analyst',
            classification: 'unverified_hypothesis',
            claim: 'ghost_secret.txt contains plaintext password.',
            confidence: 'high',
            confidenceBasis: 'Hallucinated reference.',
            sources: [{ sourceType: 'workspace_file', refId: 'ghost_secret.txt', label: 'ghost_secret.txt' }],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [],
            contradictsIds: [],
            createdAt: now,
            updatedAt: now,
          },
          // 4. Unsupported claim with zero sources -> inconclusive
          {
            id: 'ev_unsupported',
            challengeId: challenge.id,
            origin: 'user',
            classification: 'personal_observation',
            claim: 'Maybe the flag is encoded in base32.',
            confidence: 'low',
            confidenceBasis: 'Guess without source.',
            sources: [],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [],
            contradictsIds: [],
            createdAt: now,
            updatedAt: now,
          },
          // 5. Contradicted entry -> contradicted
          {
            id: 'ev_contra',
            challengeId: challenge.id,
            origin: 'specialist_agent',
            specialistRole: 'digital_forensics_analyst',
            classification: 'contradictory_evidence',
            claim: 'crackme.bin is big-endian.',
            confidence: 'low',
            confidenceBasis: 'Disputed interpretation.',
            sources: [{ sourceType: 'workspace_file', refId: 'crackme.bin', label: 'crackme.bin' }],
            linkedStepIds: [],
            linkedHypothesisIds: [],
            verifiedByTaskIds: [],
            contradictsIds: ['ev_verified'],
            createdAt: now,
            updatedAt: now,
          }
        );
        rec.evidenceRelationships.push({
          id: 'rel_c1',
          challengeId: challenge.id,
          fromItemId: 'ev_contra',
          toItemId: 'ev_verified',
          relationshipType: 'contradicts',
          rationale: 'Endianness conflict.',
          createdBy: 'system',
          createdAt: now,
        });
      });

      const registry = new ProviderRegistry();
      registry.registerProvider(
        createMockProvider(async (req) => ({
          modelId: req.modelId,
          providerId: 'openrouter',
          text: JSON.stringify({
            auditSummary: 'ELF64 header verified; endianness contradiction and XOR assumption require disassembly check.',
            uncertainties: ['Static XOR hypothesis unconfirmed without inspecting .text bytes.'],
          }),
          finishReason: 'stop',
          usage: { promptTokens: 90, completionTokens: 45, totalTokens: 135 },
        }))
      );

      const service = new VerificationEngineService({
        store,
        workspaceStore: wsStore,
        registry,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/verification', createVerificationRouter(service, access));

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. Run verification assessment
        const verRes = await fetch(`${baseUrl}/api/verification/${challenge.id}/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(verRes.status, 200);
        const { assessment } = (await verRes.json()) as { assessment: VerificationAssessment };
        assert.equal(assessment.generationMode, 'ai_assisted');

        const evalVerified = assessment.evaluations.find((e) => e.evidenceId === 'ev_verified');
        const evalAiRepeat = assessment.evaluations.find((e) => e.evidenceId === 'ev_ai_repeat_1');
        const evalFabricated = assessment.evaluations.find((e) => e.evidenceId === 'ev_fabricated');
        const evalUnsupported = assessment.evaluations.find((e) => e.evidenceId === 'ev_unsupported');
        const evalContra = assessment.evaluations.find((e) => e.evidenceId === 'ev_contra');

        assert.equal(evalVerified?.verdict, 'verified');
        assert.notEqual(evalAiRepeat?.verdict, 'verified');
        assert.equal(evalAiRepeat?.aiAgreementOnlyWarning, true);
        assert.equal(evalFabricated?.verdict, 'rejected');
        assert.equal(evalUnsupported?.verdict, 'inconclusive');
        assert.equal(evalContra?.verdict, 'contradicted');

        // 2. Generate Solution Explanation Report
        const repRes = await fetch(`${baseUrl}/api/verification/${challenge.id}/reports`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({}),
        });
        assert.equal(repRes.status, 201);
        const { report } = (await repRes.json()) as { report: SolutionExplanationReport };

        // Because contradiction exists, solutionVerified MUST be false and unverifiedNotice explicit
        assert.equal(report.solutionVerified, false);
        assert.match(report.unverifiedNotice ?? '', /NOT verified/i);
        assert.equal(report.reproducibility.autoCommandExecutionDisabled, true);
        assert.ok(report.importantObservations.some((o) => o.includes('ELF64')));
        assert.ok(report.educationalLessons.length >= 2);
        assert.match(report.markdownExport, /## 1\. Challenge Summary/);
        assert.match(report.markdownExport, /## 10\. Educational Lessons/);

        // 3. Export Markdown endpoint
        const expRes = await fetch(
          `${baseUrl}/api/verification/${challenge.id}/reports/${report.id}/export`,
          { headers: { Authorization: `Bearer ${aliceToken}` } }
        );
        assert.equal(expRes.status, 200);
        assert.match(expRes.headers.get('content-type') ?? '', /text\/markdown/);
        const mdText = await expRes.text();
        assert.match(mdText, /# Investigation Report: ELF Header Audit/);

        // 4. Cross-user Bob denied -> 403
        const bobRes = await fetch(`${baseUrl}/api/verification/${challenge.id}`, {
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

  it('marks unverified results explicitly when zero findings exist', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5d-empty-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();
      const auth = { authenticated: true, ownerId: 'alice', via: 'scoped-token' as const };
      const challenge = await store.create({
        ownerId: 'alice',
        title: 'Blank Lab',
        category: 'General Skills',
        difficulty: 'easy',
        points: 50,
        description: 'Empty workspace without verified evidence.',
      });

      const emptyRegistry = new ProviderRegistry();
      const service = new VerificationEngineService({
        store,
        workspaceStore: wsStore,
        registry: emptyRegistry,
      });

      const report = await service.generateSolutionReport({
        challengeId: challenge.id,
        auth,
      });
      assert.equal(report.solutionVerified, false);
      assert.match(report.unverifiedNotice ?? '', /NOT verified/i);
      assert.ok(report.remainingUncertainties.length >= 1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
