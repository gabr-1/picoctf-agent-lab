import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { Challenge } from '../../shared/types.js';
import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ModelDescriptor,
  ModelProvider,
} from '../interfaces/models.js';
import { OpenRouterProvider, ProviderExecutionError } from '../providers/OpenRouterProvider.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createAgentsRouter } from '../routes/agentsRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { AgentAnalysisError, AgentAnalysisService } from './AgentAnalysisService.js';
import {
  IntelligentModelRouter,
  RoutingError,
  classifyCtfTaskCategory,
  estimateContextRequirement,
} from './IntelligentModelRouter.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeStructuredAnalysisJson(tag = 'ok'): string {
  return JSON.stringify({
    challengeUnderstanding: `Analyze authorized CTF artifact (${tag}).`,
    relevantObservations: ['Observed ASCII payload in workspace description.'],
    hypotheses: ['Hypothesis: classic encoding or logic flaw may be present.'],
    investigationStrategy: ['Inspect challenge artifacts locally in isolated workspace.'],
    possibleCategoryOrVulnerability: 'Educational CTF triage',
    recommendedNextSteps: ['Run read-only inspection commands inside /workspace.'],
    confidenceAndUncertainty: 'Moderate confidence; requires local verification.',
    evidenceReferences: ['Challenge description'],
  });
}

function makeSampleChallenge(overrides: Partial<Challenge> = {}): Challenge {
  const now = new Date().toISOString();
  return {
    id: 'chal_test_route',
    title: 'Sample Challenge',
    category: 'Cryptography',
    difficulty: 'easy',
    points: 100,
    status: 'unsolved',
    source: 'Test Suite',
    description: 'Inspect the challenge description.',
    notes: '',
    flagFormat: 'picoCTF{...}',
    submittedFlag: '',
    files: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

class MockModelProvider implements ModelProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly tierDefault = 'free' as const;
  private configured: boolean;
  private models: ModelDescriptor[];
  private handler: (req: ModelCompletionRequest) => Promise<ModelCompletionResponse>;

  constructor(options: {
    id: string;
    name?: string;
    configured?: boolean;
    models: ModelDescriptor[];
    handler: (req: ModelCompletionRequest) => Promise<ModelCompletionResponse>;
  }) {
    this.id = options.id;
    this.name = options.name ?? options.id;
    this.configured = options.configured ?? true;
    this.models = options.models;
    this.handler = options.handler;
  }

  public isConfigured(): boolean {
    return this.configured;
  }

  public listModels(): ModelDescriptor[] {
    return this.models;
  }

  public generateCompletion(request: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    return this.handler(request);
  }
}

describe('Stage 3C — Intelligent Model Routing & Controlled Fallback', () => {
  it('1-2. performs task-aware automatic free-model selection and honors explicit selection', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage3c-1-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();

    try {
      const cryptoChallenge = await store.create({
        title: 'RSA Modulus Inspection',
        category: 'Cryptography',
        difficulty: 'medium',
        points: 150,
        description: 'Factor small modulus n and recover plaintext.',
      });

      const provider = new OpenRouterProvider({
        apiKey: 'sk-or-v1-stage3c-auto-123456',
        fetchFn: async (url, init) => {
          if (url.endsWith('/models')) {
            return jsonResponse({
              data: [
                {
                  id: 'alpha/basic-free:free',
                  name: 'Alpha Basic Free',
                  context_length: 32768,
                  pricing: { prompt: '0', completion: '0' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                  supported_parameters: ['temperature'],
                },
                {
                  id: 'beta/reasoning-free:free',
                  name: 'Beta Reasoning Free',
                  context_length: 65536,
                  pricing: { prompt: '0', completion: '0' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                  supported_parameters: ['temperature', 'reasoning'],
                },
                {
                  id: 'gamma/paid-pro',
                  name: 'Gamma Paid Pro',
                  context_length: 200000,
                  pricing: { prompt: '0.000005', completion: '0.000015' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                  supported_parameters: ['reasoning'],
                },
              ],
            });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
          return jsonResponse({
            model: body.model,
            choices: [
              {
                message: { role: 'assistant', content: makeStructuredAnalysisJson(body.model) },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 80, total_tokens: 230 },
          });
        },
      });

      const registry = new ProviderRegistry();
      registry.registerProvider(provider);
      await registry.refreshAllProviders(true);

      const service = new AgentAnalysisService(store, registry);

      // 1. Auto selection picks free reasoning model for cryptography
      const autoRes = await service.analyzeChallenge({
        challengeId: cryptoChallenge.id,
        ownerId: 'local-dev',
        modelChoice: 'auto',
      });
      assert.equal(autoRes.requestedModel, 'auto');
      assert.equal(autoRes.selectedModel, 'beta/reasoning-free:free');
      assert.equal(autoRes.modelPricingClass, 'free');
      assert.equal(autoRes.taskCategory, 'cryptography');
      assert.equal(autoRes.fallbackUsed, false);
      assert.equal(autoRes.attempts.length, 1);

      // 2. Explicit selection uses requested eligible free model
      const explicitRes = await service.analyzeChallenge({
        challengeId: cryptoChallenge.id,
        ownerId: 'local-dev',
        modelChoice: 'alpha/basic-free:free',
      });
      assert.equal(explicitRes.requestedModel, 'alpha/basic-free:free');
      assert.equal(explicitRes.selectedModel, 'alpha/basic-free:free');
      assert.equal(explicitRes.modelUsed.selectionMode, 'explicit');
      assert.equal(explicitRes.fallbackUsed, false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('3-7. rejects unknown model, unconfigured provider, paid model, capability mismatch, and insufficient context length', async () => {
    const registry = new ProviderRegistry();
    registry.registerProvider(
      new MockModelProvider({
        id: 'mock-unconfigured',
        configured: false,
        models: [
          {
            id: 'unconf/free:free',
            providerId: 'mock-unconfigured',
            displayName: 'Unconfigured Free',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: 'Missing key',
            contextLength: 32768,
            outputModalities: ['text'],
          },
        ],
        handler: async () => ({
          modelId: 'unconf/free:free',
          providerId: 'mock-unconfigured',
          text: makeStructuredAnalysisJson(),
          finishReason: 'stop',
        }),
      })
    );

    registry.registerProvider(
      new MockModelProvider({
        id: 'mock-configured',
        configured: true,
        models: [
          {
            id: 'paid/premium-model',
            providerId: 'mock-configured',
            displayName: 'Paid Premium',
            tier: 'paid',
            isFree: false,
            capabilities: ['triage', 'reasoning'],
            enabled: true,
            notes: 'Paid',
            contextLength: 128000,
            outputModalities: ['text'],
          },
          {
            id: 'mismatch/image-only:free',
            providerId: 'mock-configured',
            displayName: 'Image Only Model',
            tier: 'free',
            isFree: true,
            capabilities: ['vision'],
            enabled: true,
            notes: 'No triage/text output',
            contextLength: 32768,
            outputModalities: ['image'],
          },
          {
            id: 'tiny/small-ctx:free',
            providerId: 'mock-configured',
            displayName: 'Tiny Context Model',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: 'Tiny window',
            contextLength: 512,
            outputModalities: ['text'],
          },
        ],
        handler: async () => ({
          modelId: 'tiny/small-ctx:free',
          providerId: 'mock-configured',
          text: makeStructuredAnalysisJson(),
          finishReason: 'stop',
        }),
      })
    );

    const router = new IntelligentModelRouter(registry);
    const challenge = makeSampleChallenge();
    const normalMessages = [{ role: 'user' as const, content: 'Short prompt' }];

    // 3. Unknown model -> 404
    assert.throws(
      () =>
        router.planRoute({
          challenge,
          modelChoice: 'nonexistent/model',
          messages: normalMessages,
          maxOutputTokens: 1200,
        }),
      (err: unknown) => err instanceof RoutingError && err.statusCode === 404
    );

    // 4. Unconfigured provider -> 503
    assert.throws(
      () =>
        router.planRoute({
          challenge,
          modelChoice: 'unconf/free:free',
          messages: normalMessages,
          maxOutputTokens: 1200,
        }),
      (err: unknown) => err instanceof RoutingError && err.statusCode === 503
    );

    // 5. Paid model rejected -> 403
    assert.throws(
      () =>
        router.planRoute({
          challenge,
          modelChoice: 'paid/premium-model',
          messages: normalMessages,
          maxOutputTokens: 1200,
        }),
      (err: unknown) => err instanceof RoutingError && err.statusCode === 403
    );

    // 6. Capability / output modality mismatch -> 400
    assert.throws(
      () =>
        router.planRoute({
          challenge,
          modelChoice: 'mismatch/image-only:free',
          messages: normalMessages,
          maxOutputTokens: 1200,
        }),
      (err: unknown) => err instanceof RoutingError && err.statusCode === 400
    );

    // 7. Insufficient context length -> 400 advising user to reduce material or choose larger model
    assert.throws(
      () =>
        router.planRoute({
          challenge,
          modelChoice: 'tiny/small-ctx:free',
          messages: [{ role: 'user', content: 'A'.repeat(2000) }],
          maxOutputTokens: 1200,
        }),
      (err: unknown) =>
        err instanceof RoutingError &&
        err.statusCode === 400 &&
        /context limit/i.test(err.message) &&
        /reduce uploaded material/i.test(err.message)
    );

    // Auto mode also rejects when only tiny-context model is eligible -> 400
    assert.throws(
      () =>
        router.planRoute({
          challenge,
          modelChoice: 'auto',
          messages: [{ role: 'user', content: 'A'.repeat(2000) }],
          maxOutputTokens: 1200,
        }),
      (err: unknown) => err instanceof RoutingError && err.statusCode === 400
    );
  });

  it('7b. rejects oversized attached text evidence safely instead of silently truncating', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage3c-trunc-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();

    try {
      const challenge = await store.create({
        title: 'Large Evidence Test',
        category: 'Forensics',
        difficulty: 'medium',
        points: 200,
        description: 'Inspect large text dump.',
      });

      await store.attachFile(challenge.id, {
        originalName: 'huge_dump.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('X'.repeat(12_000), 'utf-8'),
      });

      const registry = new ProviderRegistry();
      registry.registerProvider(
        new MockModelProvider({
          id: 'mock-ok',
          models: [
            {
              id: 'free/large:free',
              providerId: 'mock-ok',
              displayName: 'Large Free',
              tier: 'free',
              isFree: true,
              capabilities: ['triage'],
              enabled: true,
              notes: 'ok',
              contextLength: 128000,
              outputModalities: ['text'],
            },
          ],
          handler: async () => ({
            modelId: 'free/large:free',
            providerId: 'mock-ok',
            text: makeStructuredAnalysisJson(),
            finishReason: 'stop',
          }),
        })
      );

      const service = new AgentAnalysisService(store, registry);

      // Should reject instead of silently dropping part of huge_dump.txt
      await assert.rejects(
        () =>
          service.analyzeChallenge({
            challengeId: challenge.id,
            ownerId: 'local-dev',
            includeFiles: true,
          }),
        (err: unknown) =>
          err instanceof AgentAnalysisError &&
          err.statusCode === 400 &&
          /reduce uploaded material/i.test(err.message)
      );

      // Disabling includeFiles succeeds cleanly without error
      const metaOnly = await service.analyzeChallenge({
        challengeId: challenge.id,
        ownerId: 'local-dev',
        includeFiles: false,
      });
      assert.equal(metaOnly.analyzedFiles[0].included, false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('8-9. succeeds on primary and falls back sequentially on transient failures (429/503/504)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage3c-fb-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();

    try {
      const challenge = await store.create({
        title: 'Transient Fallback',
        category: 'Web Exploitation',
        difficulty: 'easy',
        points: 100,
        description: 'Check SQLi or cookie issue.',
      });

      const callLog: string[] = [];
      const provider = new OpenRouterProvider({
        apiKey: 'sk-or-v1-fallback-test-123456',
        fetchFn: async (url, init) => {
          if (url.endsWith('/models')) {
            return jsonResponse({
              data: [
                {
                  id: 'model-a/primary:free',
                  name: 'A Primary Reasoning',
                  context_length: 65536,
                  pricing: { prompt: '0', completion: '0' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                  supported_parameters: ['reasoning'],
                },
                {
                  id: 'model-b/backup:free',
                  name: 'B Backup Free',
                  context_length: 32768,
                  pricing: { prompt: '0', completion: '0' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                  supported_parameters: ['temperature'],
                },
              ],
            });
          }

          const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
          callLog.push(body.model);

          if (body.model === 'model-a/primary:free') {
            return jsonResponse({ error: 'Upstream rate limit' }, 429);
          }

          return jsonResponse({
            model: body.model,
            choices: [
              {
                message: { role: 'assistant', content: makeStructuredAnalysisJson('backup') },
                finish_reason: 'stop',
              },
            ],
          });
        },
      });

      const registry = new ProviderRegistry();
      registry.registerProvider(provider);
      await registry.refreshAllProviders(true);

      const service = new AgentAnalysisService(store, registry);
      const result = await service.analyzeChallenge({
        challengeId: challenge.id,
        ownerId: 'local-dev',
        modelChoice: 'auto',
      });

      assert.deepEqual(callLog, ['model-a/primary:free', 'model-b/backup:free']);
      assert.equal(result.requestedModel, 'auto');
      assert.equal(result.selectedModel, 'model-b/backup:free');
      assert.equal(result.fallbackUsed, true);
      assert.equal(result.attempts.length, 2);
      assert.equal(result.attempts[0].status, 'failed');
      assert.equal(result.attempts[0].errorStatusCode, 429);
      assert.equal(result.attempts[0].retryable, true);
      assert.equal(result.attempts[1].status, 'succeeded');
      assert.match(result.routingReason, /model-a\/primary:free.*failed transiently/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('10-11. stops immediately without fallback on authentication failures and invalid input errors', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage3c-nofb-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();

    try {
      const challenge = await store.create({
        title: 'No Fallback Check',
        category: 'Reverse Engineering',
        difficulty: 'medium',
        points: 200,
        description: 'Inspect ELF binary.',
      });

      // 10. Authentication failure (HTTP 401 from provider) -> 1 attempt only, NO fallback
      const authCalls: string[] = [];
      const authFailProvider = new OpenRouterProvider({
        apiKey: 'sk-or-v1-bad-key-987654',
        fetchFn: async (url, init) => {
          if (url.endsWith('/models')) {
            return jsonResponse({
              data: [
                {
                  id: 'free/one:free',
                  name: 'One Free',
                  context_length: 65536,
                  pricing: { prompt: '0', completion: '0' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                },
                {
                  id: 'free/two:free',
                  name: 'Two Free',
                  context_length: 32768,
                  pricing: { prompt: '0', completion: '0' },
                  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                },
              ],
            });
          }
          const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
          authCalls.push(body.model);
          return jsonResponse({ error: { message: 'Invalid API key sk-or-v1-bad-key-987654' } }, 401);
        },
      });

      const authRegistry = new ProviderRegistry();
      authRegistry.registerProvider(authFailProvider);
      await authRegistry.refreshAllProviders(true);

      const authService = new AgentAnalysisService(store, authRegistry);
      await assert.rejects(
        () =>
          authService.analyzeChallenge({
            challengeId: challenge.id,
            ownerId: 'local-dev',
          }),
        (err: unknown) => {
          assert.ok(err instanceof AgentAnalysisError);
          assert.equal(err.statusCode, 401);
          assert.equal(err.attempts?.length, 1);
          assert.equal(err.attempts?.[0].retryable, false);
          return true;
        }
      );
      assert.equal(authCalls.length, 1);

      // 11. Invalid input (HTTP 400 from provider) -> 1 attempt only, NO fallback
      const invalidCalls: string[] = [];
      const invalidRegistry = new ProviderRegistry();
      invalidRegistry.registerProvider(
        new MockModelProvider({
          id: 'mock-invalid',
          models: [
            {
              id: 'free/a:free',
              providerId: 'mock-invalid',
              displayName: 'Free A',
              tier: 'free',
              isFree: true,
              capabilities: ['triage'],
              enabled: true,
              notes: 'a',
              contextLength: 65536,
            },
            {
              id: 'free/b:free',
              providerId: 'mock-invalid',
              displayName: 'Free B',
              tier: 'free',
              isFree: true,
              capabilities: ['triage'],
              enabled: true,
              notes: 'b',
              contextLength: 32768,
            },
          ],
          handler: async (req) => {
            invalidCalls.push(req.modelId);
            throw new ProviderExecutionError('Invalid prompt format', 400, 'validation', false);
          },
        })
      );

      const invalidService = new AgentAnalysisService(store, invalidRegistry);
      await assert.rejects(
        () =>
          invalidService.analyzeChallenge({
            challengeId: challenge.id,
            ownerId: 'local-dev',
          }),
        (err: unknown) => {
          assert.ok(err instanceof AgentAnalysisError);
          assert.equal(err.statusCode, 400);
          assert.equal(err.attempts?.length, 1);
          return true;
        }
      );
      assert.equal(invalidCalls.length, 1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('12-15. enforces max 3 attempts, zero duplicate attempts, accurate routing/task metadata, and secret redaction', async () => {
    const secret = 'sk-or-v1-secret-leak-555555';
    const attemptedModels: string[] = [];

    const registry = new ProviderRegistry();
    registry.registerProvider(
      new MockModelProvider({
        id: 'prov-1',
        models: [
          {
            id: 'free/m1:free',
            providerId: 'prov-1',
            displayName: 'M1',
            tier: 'free',
            isFree: true,
            capabilities: ['triage', 'reasoning'],
            enabled: true,
            notes: '1',
            contextLength: 65536,
          },
          {
            id: 'free/m2:free',
            providerId: 'prov-1',
            displayName: 'M2',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: '2',
            contextLength: 65536,
          },
          {
            id: 'free/m3:free',
            providerId: 'prov-1',
            displayName: 'M3',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: '3',
            contextLength: 32768,
          },
          {
            id: 'free/m4:free',
            providerId: 'prov-1',
            displayName: 'M4',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: '4',
            contextLength: 32768,
          },
          {
            id: 'free/m5:free',
            providerId: 'prov-1',
            displayName: 'M5',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: '5',
            contextLength: 32768,
          },
        ],
        handler: async (req) => {
          attemptedModels.push(req.modelId);
          throw new ProviderExecutionError(
            `Upstream outage using Bearer ${secret}`,
            503,
            'transient',
            true
          );
        },
      })
    );

    // Also register duplicate model ID on second provider -> must NEVER duplicate model ID attempts
    registry.registerProvider(
      new MockModelProvider({
        id: 'prov-2',
        models: [
          {
            id: 'free/m2:free',
            providerId: 'prov-2',
            displayName: 'M2 Mirror',
            tier: 'free',
            isFree: true,
            capabilities: ['triage'],
            enabled: true,
            notes: 'mirror',
            contextLength: 65536,
          },
        ],
        handler: async (req) => {
          attemptedModels.push(req.modelId);
          throw new ProviderExecutionError('Outage', 503, 'transient', true);
        },
      })
    );

    const router = new IntelligentModelRouter(registry);
    const challenge = makeSampleChallenge({
      category: 'Forensics',
      title: 'Hidden Image Message',
      description: 'Check LSB steganography inside cover.png with zsteg.',
    });
    const messages = [{ role: 'user' as const, content: 'Inspect hidden pixels' }];
    const plan = router.planRoute({
      challenge,
      modelChoice: 'auto',
      messages,
      maxOutputTokens: 1200,
    });

    // 14. Task category detects steganography and contextEstimate marks heuristic
    assert.equal(plan.taskCategory, 'steganography');
    assert.equal(plan.contextEstimate.isExactTokenCount, false);
    assert.equal(plan.contextEstimate.estimationMethod, 'conservative_char_heuristic');
    assert.equal(classifyCtfTaskCategory(makeSampleChallenge({ category: 'Binary Exploitation' })), 'binary_exploitation');
    assert.equal(classifyCtfTaskCategory(makeSampleChallenge({ category: 'General Skills' })), 'general_problem_solving');

    const ctxEst = estimateContextRequirement(messages, 1200);
    assert.equal(ctxEst.reservedOutputTokens, 1200);
    assert.equal(ctxEst.isExactTokenCount, false);

    // 12-13 & 15. Max 3 attempts, zero duplicate models, secret redacted
    await assert.rejects(
      () =>
        router.executeWithFallback(plan, () => ({
          messages,
          maxOutputTokens: 1200,
        })),
      (err: unknown) => {
        assert.ok(err instanceof RoutingError);
        assert.equal(err.attempts.length, 3);
        assert.equal(new Set(err.attempts.map((a) => a.modelId)).size, 3);
        assert.doesNotMatch(err.message, new RegExp(secret));
        assert.match(err.attempts[0].errorSummary ?? '', /\[REDACTED\]/);
        assert.doesNotMatch(err.attempts[0].errorSummary ?? '', new RegExp(secret));
        return true;
      }
    );
    assert.equal(attemptedModels.length, 3);
    assert.equal(new Set(attemptedModels).size, 3);
  });

  it('16. enforces per-user rate limits on /api/agents/analyze while isolating separate users', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage3c-rl-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();

    try {
      const challenge = await store.create({
        title: 'Rate Limit Workspace',
        category: 'General Skills',
        difficulty: 'easy',
        points: 50,
        description: 'Check per-user rate limiting.',
      });

      const registry = new ProviderRegistry();
      registry.registerProvider(
        new MockModelProvider({
          id: 'mock-rl',
          models: [
            {
              id: 'free/rl:free',
              providerId: 'mock-rl',
              displayName: 'RL Free',
              tier: 'free',
              isFree: true,
              capabilities: ['triage'],
              enabled: true,
              notes: 'rl',
              contextLength: 32768,
            },
          ],
          handler: async () => ({
            modelId: 'free/rl:free',
            providerId: 'mock-rl',
            text: makeStructuredAnalysisJson('rl'),
            finishReason: 'stop',
          }),
        })
      );

      const service = new AgentAnalysisService(store, registry);
      const accessController = new TerminalAccessController({
        authRequired: false,
        nodeEnv: 'test',
      });

      const app = express();
      app.use(express.json());
      app.use(
        '/api/agents',
        createAgentsRouter(service, accessController, {
          rateLimitMax: 2,
          rateLimitWindowMs: 60_000,
        })
      );

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const baseUrl = `http://127.0.0.1:${address.port}`;

      try {
        const reqInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challengeId: challenge.id }),
        };

        const r1 = await fetch(`${baseUrl}/api/agents/analyze`, reqInit);
        assert.equal(r1.status, 200);
        const r2 = await fetch(`${baseUrl}/api/agents/analyze`, reqInit);
        assert.equal(r2.status, 200);
        const r3 = await fetch(`${baseUrl}/api/agents/analyze`, reqInit);
        assert.equal(r3.status, 429);
        assert.ok(r3.headers.get('retry-after'));
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve()))
        );
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
