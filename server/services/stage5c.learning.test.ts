import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type {
  AdaptiveLearningStateResponse,
  ChallengeLearningState,
  LearningConversationMessage,
  RevealedHintRecord,
} from '../../shared/types.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
} from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createLearningRouter } from '../routes/learningRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { AdaptiveLearningService } from './AdaptiveLearningService.js';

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

describe('Stage 5C — Adaptive Learning Assistant & Progressive Hints', () => {
  it('maintains isolated per-challenge conversations, enforces progressive hint levels, tracks descriptive learning state, and falls back safely on AI failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5c-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();

      const access = new TerminalAccessController({ authRequired: true, nodeEnv: 'test' });
      const aliceToken = access.issueScopedBearerToken('alice');
      const bobToken = access.issueScopedBearerToken('bob');

      let forceInvalidAi = false;
      const registry = new ProviderRegistry();
      registry.registerProvider(
        createMockProvider({
          configured: true,
          handler: async (req) => {
            if (forceInvalidAi) {
              return {
                modelId: req.modelId,
                providerId: 'openrouter',
                text: 'BAD NON-JSON ASSISTANT OUTPUT',
                finishReason: 'stop',
                usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              };
            }
            const sys = req.messages.find((m) => m.role === 'system')?.content ?? '';
            if (sys.includes('progressive CTF hints')) {
              return {
                modelId: req.modelId,
                providerId: 'openrouter',
                text: JSON.stringify({
                  hint: 'Check how JWT signatures bind header + payload with base64url encoding.',
                  relatedConcepts: ['JWT Signature Validation'],
                  evidenceReferences: ['cookie_trace.txt'],
                }),
                finishReason: 'stop',
                usage: { promptTokens: 50, completionTokens: 30, totalTokens: 80 },
              };
            }
            return {
              modelId: req.modelId,
              providerId: 'openrouter',
              text: JSON.stringify({
                answer: 'A JWT consists of three dot-separated base64url segments: header, payload, and signature.',
                relatedConcepts: ['JWT Structure', 'Algorithm Verification'],
                evidenceReferences: ['cookie_trace.txt'],
                followUpQuestions: ['Which alg header field appears in the decoded token?'],
                commonMistakes: ['Trusting client-supplied alg=none headers.'],
              }),
              finishReason: 'stop',
              usage: { promptTokens: 60, completionTokens: 40, totalTokens: 100 },
            };
          },
        })
      );

      const service = new AdaptiveLearningService({
        store,
        workspaceStore: wsStore,
        registry,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/learning', createLearningRouter(service, access));

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const webChallenge = await store.create({
          ownerId: 'alice',
          title: 'JWT Session Audit',
          category: 'Web Exploitation',
          difficulty: 'medium',
          points: 200,
          description: 'Analyze cookie_trace.txt for JWT signing behavior.',
        });
        const cryptoChallenge = await store.create({
          ownerId: 'alice',
          title: 'Caesar Cipher',
          category: 'Cryptography',
          difficulty: 'easy',
          points: 50,
          description: 'Decode a shifted ciphertext string.',
        });

        // 1. Missing challenge -> 404
        const missingRes = await fetch(`${baseUrl}/api/learning/missing_chal_id`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(missingRes.status, 404);

        // 2. Ask assistant on webChallenge -> AI-assisted reply persisted
        const chatRes = await fetch(`${baseUrl}/api/learning/${webChallenge.id}/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ question: 'How does JWT validation work here?' }),
        });
        assert.equal(chatRes.status, 200);
        const chatData = (await chatRes.json()) as {
          assistantMessage: LearningConversationMessage;
          learningProgress: ChallengeLearningState;
        };
        assert.equal(chatData.assistantMessage.generationMode, 'ai_assisted');
        assert.ok(chatData.assistantMessage.relatedConcepts.includes('JWT Structure'));
        assert.equal(chatData.learningProgress.questionsAnswered, 1);

        // 3. Reveal Level 1 & Level 2 hints progressively
        const hint1Res = await fetch(`${baseUrl}/api/learning/${webChallenge.id}/hints/reveal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ level: 1 }),
        });
        assert.equal(hint1Res.status, 200);
        const hint1Data = (await hint1Res.json()) as {
          hint: RevealedHintRecord;
          alreadyRevealed: boolean;
        };
        assert.equal(hint1Data.hint.level, 1);
        assert.equal(hint1Data.alreadyRevealed, false);

        // Revisit Level 1 -> returns persisted hint without duplicating
        const revisitRes = await fetch(`${baseUrl}/api/learning/${webChallenge.id}/hints/reveal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ level: 1 }),
        });
        const revisitData = (await revisitRes.json()) as {
          hint: RevealedHintRecord;
          alreadyRevealed: boolean;
        };
        assert.equal(revisitData.alreadyRevealed, true);
        assert.equal(revisitData.hint.id, hint1Data.hint.id);

        // Invalid model output triggers graceful deterministic fallback without failing
        forceInvalidAi = true;
        const hint2Res = await fetch(`${baseUrl}/api/learning/${webChallenge.id}/hints/reveal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ level: 2 }),
        });
        assert.equal(hint2Res.status, 200);
        const hint2Data = (await hint2Res.json()) as { hint: RevealedHintRecord };
        assert.equal(hint2Data.hint.level, 2);
        assert.equal(hint2Data.hint.generationMode, 'deterministic_fallback');

        // Mark concept as needing review
        const conceptRes = await fetch(`${baseUrl}/api/learning/${webChallenge.id}/concepts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({ concept: 'Algorithm Verification', needsReview: true }),
        });
        assert.equal(conceptRes.status, 200);

        // Verify persisted state on webChallenge (only levels 1 and 2 revealed, NOT 3 or 4)
        const webStateRes = await fetch(`${baseUrl}/api/learning/${webChallenge.id}`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        const webState = (await webStateRes.json()) as AdaptiveLearningStateResponse;
        assert.equal(webState.messages.length, 2);
        assert.deepEqual(webState.learningProgress.hintsRequestedLevels, [1, 2]);
        assert.ok(webState.learningProgress.conceptsNeedingReview.includes('Algorithm Verification'));

        // Verify context isolation: cryptoChallenge has zero messages & zero revealed hints
        const cryptoStateRes = await fetch(`${baseUrl}/api/learning/${cryptoChallenge.id}`, {
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        const cryptoState = (await cryptoStateRes.json()) as AdaptiveLearningStateResponse;
        assert.equal(cryptoState.messages.length, 0);
        assert.equal(cryptoState.revealedHints.length, 0);

        // Cross-user Bob denied -> 403
        const bobRes = await fetch(`${baseUrl}/api/learning/${webChallenge.id}`, {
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
});
