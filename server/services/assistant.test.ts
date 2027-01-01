import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import type {
  AssistantStatusSummary,
  Challenge,
  PublicDualTaskResult,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import { OpenRouterProvider } from '../providers/OpenRouterProvider.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createAssistantRouter } from '../routes/assistantRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { AssistantConversationStore } from '../storage/AssistantConversationStore.js';
import { AssistantContextService } from './AssistantContextService.js';
import { AssistantModelSelector } from './AssistantModelSelector.js';
import { AssistantService } from './AssistantService.js';
import type { DualAgentOrchestratorService } from './DualAgentOrchestratorService.js';
import { App } from '../../src/App.js';
import { AssistantSettingsCard } from '../../src/components/AssistantSettingsCard.js';
import { AssistantView } from '../../src/components/AssistantView.js';
import { ChallengeDetailPanel } from '../../src/components/ChallengeDetailPanel.js';
import { OrchestrationDashboard } from '../../src/components/OrchestrationDashboard.js';

function makeChallenge(overrides: Partial<Challenge> & Pick<Challenge, 'id' | 'title'>): Challenge {
  const now = new Date().toISOString();
  return {
    category: 'Web Exploitation',
    difficulty: 'easy',
    points: 0,
    status: 'in_progress',
    source: 'local',
    description: '',
    notes: '',
    flagFormat: '',
    submittedFlag: '',
    files: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createMockChallengeStore(challenges: Challenge[] = []): ChallengeStore {
  return {
    driverName: 'json-file',
    async init() {},
    async list() {
      return [...challenges];
    },
    async getById(id: string) {
      return challenges.find((c) => c.id === id) ?? null;
    },
    async create(input) {
      throw new Error(`Unexpected create: ${input.title}`);
    },
    async update() {
      return null;
    },
    async delete() {
      return false;
    },
    async attachFile() {
      throw new Error('Unexpected attachFile');
    },
    async removeFile() {
      return false;
    },
    async resolveFileDownload() {
      return null;
    },
    async resolveWorkspacePath() {
      return null;
    },
  };
}

function makeCatalogueResponse() {
  return new Response(
    JSON.stringify({
      data: [
        {
          id: 'synthetic-org/embed-v3:free',
          name: 'Synthetic Embedding Model',
          description: 'Fast vector embedding model for semantic search.',
          context_length: 8192,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: [],
        },
        {
          id: 'synthetic-org/rerank-nano:free',
          name: 'Synthetic Rerank Helper',
          description: 'Document rerank model.',
          context_length: 16384,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: [],
        },
        {
          id: 'synthetic-org/tiny-chat:free',
          name: 'Tiny Context Chat',
          description: 'General conversational chat model.',
          context_length: 1024,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['temperature', 'max_tokens'],
        },
        {
          id: 'synthetic-org/unpriced-chat',
          name: 'Unpriced Chat Mystery',
          description: 'Helpful general-purpose assistant chat model with no pricing metadata.',
          context_length: 65536,
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['temperature', 'max_tokens'],
        },
        {
          id: 'synthetic-org/paid-flagship-chat',
          name: 'Paid Flagship Chat',
          description: 'High quality conversational assistant dialogue model.',
          context_length: 131072,
          pricing: { prompt: '0.000002', completion: '0.000006' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['temperature', 'max_tokens', 'top_p'],
        },
        {
          id: 'synthetic-org/secondary-free-chat:free',
          name: 'Secondary Free Chat',
          description: 'Basic instruct model for text tasks.',
          context_length: 16384,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['temperature'],
        },
        {
          id: 'synthetic-org/primary-free-assistant:free',
          name: 'Primary Free Assistant',
          description: 'Helpful general-purpose conversational chat assistant with strong dialogue skills.',
          context_length: 131072,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          supported_parameters: ['temperature', 'max_tokens', 'top_p'],
        },
        {
          id: 'synthetic-org/audio-whisper:free',
          name: 'Whisper Audio Transcriber',
          description: 'Speech-to-text transcription model.',
          context_length: 32768,
          pricing: { prompt: '0', completion: '0' },
          architecture: { input_modalities: ['audio'], output_modalities: ['text'] },
          supported_parameters: [],
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function makeSseStreamResponse(chunks: string[], modelId: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const text of chunks) {
        const payload = JSON.stringify({
          id: 'gen_stream_1',
          model: modelId,
          choices: [{ delta: { content: text }, finish_reason: null }],
        });
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      }
      const donePayload = JSON.stringify({
        id: 'gen_stream_1',
        model: modelId,
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
      });
      controller.enqueue(encoder.encode(`data: ${donePayload}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function parseSseEvents(rawBody: string): Array<Record<string, unknown>> {
  return rawBody
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.slice(5).trim()) as Record<string, unknown>);
}

async function createTestHarness(options: {
  env?: NodeJS.ProcessEnv;
  fetchHandler?: (url: string, init?: RequestInit) => Promise<Response>;
  challenges?: Challenge[];
  tasks?: PublicDualTaskResult[];
  chatRateLimitPerMinute?: number;
  authToken?: string;
} = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-assistant-test-'));
  const env: NodeJS.ProcessEnv = {
    OPENROUTER_API_KEY: 'sk-or-v1-supersecret-test-key-123456',
    OPENCODE_PASSWORD: 'opencode-secret-password-9876',
    TERMINAL_ACCESS_TOKEN: 'term-secret-token-xyz123',
    ALLOW_PAID_MODEL_EXECUTION: 'false',
    MAX_USD_BUDGET_PER_RUN: '0',
    ...options.env,
  };

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith('/models')) {
      return makeCatalogueResponse();
    }
    if (options.fetchHandler) {
      return options.fetchHandler(url, init);
    }
    return makeSseStreamResponse(['Hello ', 'from ', 'B345T 44 Assistant.'], 'synthetic-org/primary-free-assistant:free');
  };

  const provider = new OpenRouterProvider({
    apiKey: env.OPENROUTER_API_KEY ?? '',
    fetchFn: fetchImpl,
  });
  const registry = new ProviderRegistry();
  registry.registerProvider(provider);

  const convStore = new AssistantConversationStore(tempDir);
  await convStore.init();

  const challengeStore = createMockChallengeStore(options.challenges ?? []);
  const selector = new AssistantModelSelector(registry, env);

  const mockOrchestrator = {
    async listTasksForOwner(ownerId: string) {
      return (options.tasks ?? []).filter((t) => {
        if (!t.workspaceId) return true;
        return ownerId === 'local-dev' || t.title.includes(ownerId);
      });
    },
  } as unknown as DualAgentOrchestratorService;

  const contextService = new AssistantContextService({
    store: challengeStore,
    registry,
    dualOrchestrator: mockOrchestrator,
    openCodeRuntimeManager: {
      async getStatus() {
        return {
          state: 'running' as const,
          binaryVersion: '1.19.6',
          openRouterProviderConnected: true,
          reason: 'Running internally',
          checkedAt: new Date().toISOString(),
          port: 4096,
          managedInternally: true,
          host: '127.0.0.1',
          binaryInstalled: true,
          restartCount: 0,
        };
      },
    } as never,
    env,
  });

  const assistantService = new AssistantService({
    store: convStore,
    selector,
    contextService,
    registry,
  });

  const accessController = new TerminalAccessController({
    authToken: options.authToken ?? '',
    authRequired: Boolean(options.authToken),
    nodeEnv: 'test',
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/assistant',
    createAssistantRouter(assistantService, selector, accessController, {
      env,
      chatRateLimitPerMinute: options.chatRateLimitPerMinute ?? 20,
    })
  );

  return {
    tempDir,
    env,
    app,
    registry,
    convStore,
    selector,
    contextService,
    assistantService,
    accessController,
    async cleanup() {
      await fs.rm(tempDir, { recursive: true, force: true });
    },
  };
}

describe('B345T 44 Assistant — dynamic model selection, streaming, security, and UI audit', () => {
  it('dynamically evaluates OpenRouter metadata and excludes non-chat, tiny-context, unpriced, and paid models under free-only policy', async () => {
    const h = await createTestHarness();
    try {
      const result = await h.selector.selectModels(true);
      assert.equal(result.selected?.id, 'synthetic-org/primary-free-assistant:free');
      assert.equal(result.selected?.isVerifiedFree, true);
      assert.equal(result.candidates.length, 2, 'only the 2 verified free chat models should be eligible');
      const ids = result.candidates.map((c) => c.id);
      assert.ok(ids.includes('synthetic-org/primary-free-assistant:free'));
      assert.ok(ids.includes('synthetic-org/secondary-free-chat:free'));
      assert.ok(!ids.includes('synthetic-org/embed-v3:free'));
      assert.ok(!ids.includes('synthetic-org/rerank-nano:free'));
      assert.ok(!ids.includes('synthetic-org/tiny-chat:free'));
      assert.ok(!ids.includes('synthetic-org/unpriced-chat'));
      assert.ok(!ids.includes('synthetic-org/paid-flagship-chat'));
      assert.ok(!ids.includes('synthetic-org/audio-whisper:free'));
    } finally {
      await h.cleanup();
    }
  });

  it('never silently selects undocumented-pricing models even when paid execution is allowed', async () => {
    const h = await createTestHarness({
      env: { ALLOW_PAID_MODEL_EXECUTION: 'true', MAX_USD_BUDGET_PER_RUN: '5' },
    });
    try {
      const result = await h.selector.selectModels(true);
      const ids = result.candidates.map((c) => c.id);
      assert.ok(ids.includes('synthetic-org/paid-flagship-chat'));
      assert.ok(!ids.includes('synthetic-org/unpriced-chat'), 'undocumented pricing must remain excluded');
      assert.equal(result.selected?.isVerifiedFree, true, 'verified free chat model still preferred first');
    } finally {
      await h.cleanup();
    }
  });

  it('enforces separate ASSISTANT_OPENROUTER_MODEL config and rejects disallowed paid models under $0.00 policy', async () => {
    const h = await createTestHarness({
      env: { OPENROUTER_DEFAULT_MODEL: 'builder-default-unchanged' },
    });
    try {
      await request(h.app).get('/api/assistant/models?refresh=true').expect(200);

      // Paid model must be rejected under free-only policy
      const rejected = await request(h.app)
        .post('/api/assistant/config')
        .send({ selectedModelId: 'synthetic-org/paid-flagship-chat' })
        .expect(400);
      assert.match(rejected.body.error, /Free-Only|spending policy/i);

      // Valid free model succeeds without touching OPENROUTER_DEFAULT_MODEL
      const accepted = await request(h.app)
        .post('/api/assistant/config')
        .send({ selectedModelId: 'synthetic-org/secondary-free-chat:free' })
        .expect(200);
      assert.equal(accepted.body.ok, true);
      assert.equal(accepted.body.status.activeModel.id, 'synthetic-org/secondary-free-chat:free');
      assert.equal(h.env.OPENROUTER_DEFAULT_MODEL, 'builder-default-unchanged');
    } finally {
      await h.cleanup();
    }
  });

  it('streams SSE deltas, retains multi-turn follow-up context, persists across reload, and deletes cleanly', async () => {
    const capturedBodies: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
    const h = await createTestHarness({
      challenges: [
        makeChallenge({
          id: 'proj_1',
          title: 'Campus Portal App',
          description: 'Student portal workspace',
        }),
      ],
      fetchHandler: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        capturedBodies.push(parsed);
        const turn = capturedBodies.length;
        return makeSseStreamResponse(
          turn === 1
            ? ['Use Home ', 'to build Campus Portal App.']
            : ['Yes, ', 'your previous question was about building.'],
          parsed.model
        );
      },
    });
    try {
      const created = await request(h.app)
        .post('/api/assistant/conversations')
        .send({})
        .expect(201);
      const convId: string = created.body.conversation.id;

      // Turn 1 — SSE stream
      const res1 = await request(h.app)
        .post(`/api/assistant/conversations/${convId}/messages`)
        .set('Accept', 'text/event-stream')
        .send({ content: 'Which tool should I use to build a website?', stream: true })
        .expect(200);

      assert.match(res1.headers['content-type'] ?? '', /text\/event-stream/);
      const events1 = parseSseEvents(res1.text);
      assert.equal(events1[0]?.type, 'meta');
      const deltas1 = events1.filter((e) => e.type === 'delta').map((e) => String(e.text));
      assert.deepEqual(deltas1, ['Use Home ', 'to build Campus Portal App.']);
      const done1 = events1.find((e) => e.type === 'done');
      assert.ok(done1, 'stream must emit done event');

      // Turn 2 — follow-up retains history
      await request(h.app)
        .post(`/api/assistant/conversations/${convId}/messages`)
        .send({ content: 'Can you summarize what I asked?', stream: true })
        .expect(200);

      assert.equal(capturedBodies.length, 2);
      assert.ok(
        capturedBodies[1].messages.some(
          (m) => m.role === 'user' && m.content.includes('Which tool should I use to build a website?')
        ),
        'follow-up turn must include prior user message'
      );
      assert.ok(
        capturedBodies[1].messages.some(
          (m) => m.role === 'assistant' && m.content.includes('Campus Portal App')
        ),
        'follow-up turn must include prior assistant message'
      );

      // Reload from disk to confirm separate persistence
      const reloaded = new AssistantConversationStore(h.tempDir);
      await reloaded.init();
      const persisted = reloaded.get(convId);
      assert.ok(persisted);
      assert.equal(persisted.messages.length, 4);

      // Delete conversation
      await request(h.app).delete(`/api/assistant/conversations/${convId}`).expect(200);
      await request(h.app).get(`/api/assistant/conversations/${convId}`).expect(404);
    } finally {
      await h.cleanup();
    }
  });

  it('automatically falls back to a secondary conversational model on HTTP 429 and stops on auth 401', async () => {
    const calledModels: string[] = [];
    const h = await createTestHarness({
      fetchHandler: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        calledModels.push(body.model);
        if (body.model === 'synthetic-org/primary-free-assistant:free') {
          return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
            status: 429,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return makeSseStreamResponse(['Recovered via fallback model.'], body.model);
      },
    });
    try {
      const created = await request(h.app).post('/api/assistant/conversations').send({}).expect(201);
      const convId = created.body.conversation.id;
      const res = await request(h.app)
        .post(`/api/assistant/conversations/${convId}/messages`)
        .send({ content: 'Hello?', stream: false })
        .expect(200);

      assert.deepEqual(calledModels, [
        'synthetic-org/primary-free-assistant:free',
        'synthetic-org/secondary-free-chat:free',
      ]);
      assert.equal(res.body.assistantMessage.fallbackUsed, true);
      assert.equal(res.body.assistantMessage.content, 'Recovered via fallback model.');
    } finally {
      await h.cleanup();
    }

    // Auth failure (401) must NOT retry fallback models
    const authCalls: string[] = [];
    const hAuth = await createTestHarness({
      fetchHandler: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        authCalls.push(body.model);
        return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    try {
      const created = await request(hAuth.app).post('/api/assistant/conversations').send({}).expect(201);
      await request(hAuth.app)
        .post(`/api/assistant/conversations/${created.body.conversation.id}/messages`)
        .send({ content: 'Hi', stream: false })
        .expect(502);
      assert.equal(authCalls.length, 1, 'auth failure must abort immediately without looping models');
    } finally {
      await hAuth.cleanup();
    }
  });

  it('provides owner-scoped read-only context and redacts secrets from context and model output', async () => {
    const h = await createTestHarness({
      authToken: 'term-secret-token-xyz123',
      challenges: [
        makeChallenge({
          id: 'proj_a',
          ownerId: 'owner-a',
          title: 'Owner A Secret App',
          description: 'PRIVATE OPENROUTER_API_KEY=sk-or-v1-leakme9999',
        }),
        makeChallenge({
          id: 'proj_b',
          ownerId: 'owner-b',
          title: 'Owner B Public Demo',
          description: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
        }),
      ],
      tasks: [
        {
          taskId: 'task_b1',
          workspaceId: 'ws_b1',
          mode: 'BUILD',
          taskCategory: 'NEW_PROJECT',
          title: 'owner-b Analytics Dashboard',
          requestText: 'Build dashboard',
          status: 'failed',
          stage: 'failed',
          clarificationHistory: [],
          collaborationLog: [],
          warnings: ['OPENROUTER_API_KEY=sk-or-v1-warning-leak-55555'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as unknown as PublicDualTaskResult,
      ],
      fetchHandler: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return makeSseStreamResponse(
          ['Key sk-or-v1-outputleak8888 and Bearer abcdefghijklmnopqrstuv should be scrubbed.'],
          body.model
        );
      },
    });
    try {
      const ownerBToken = h.accessController.issueScopedBearerToken('owner-b');
      const snap = await h.contextService.buildSnapshot(null, {
        authenticated: true,
        ownerId: 'owner-b',
        via: 'scoped-token',
      });
      assert.ok(snap.systemPrompt.includes('Owner B Public Demo'));
      assert.ok(!snap.systemPrompt.includes('Owner A Secret App'), 'must isolate workspaces by owner');
      assert.ok(!snap.systemPrompt.includes('sk-or-v1-supersecret-test-key-123456'));
      assert.ok(!snap.systemPrompt.includes('opencode-secret-password-9876'));
      assert.ok(!snap.systemPrompt.includes('term-secret-token-xyz123'));
      assert.ok(!snap.systemPrompt.includes('sk-or-v1-warning-leak-55555'));
      assert.ok(snap.systemPrompt.includes('Running internally (1.19.6)'));

      const created = await request(h.app)
        .post('/api/assistant/conversations')
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({})
        .expect(201);
      const reply = await request(h.app)
        .post(`/api/assistant/conversations/${created.body.conversation.id}/messages`)
        .set('Authorization', `Bearer ${ownerBToken}`)
        .send({ content: 'Status?', stream: false })
        .expect(200);
      assert.ok(!reply.body.assistantMessage.content.includes('sk-or-v1-outputleak8888'));
      assert.ok(!reply.body.assistantMessage.content.includes('abcdefghijklmnopqrstuv'));
      assert.match(reply.body.assistantMessage.content, /\[REDACTED\]/);
    } finally {
      await h.cleanup();
    }
  });

  it('enforces sliding-window rate limiting on /api/assistant chat mutations with HTTP 429 and Retry-After', async () => {
    const h = await createTestHarness({ chatRateLimitPerMinute: 2 });
    try {
      await request(h.app).post('/api/assistant/conversations').send({}).expect(201);
      await request(h.app).post('/api/assistant/conversations').send({}).expect(201);
      const limited = await request(h.app).post('/api/assistant/conversations').send({}).expect(429);
      assert.ok(limited.headers['retry-after'], '429 response must include Retry-After header');
    } finally {
      await h.cleanup();
    }
  });

  it('renders Assistant nav, AssistantView states, AssistantSettingsCard, and removes unnecessary model selectors in audit views', () => {
    const appHtml = renderToStaticMarkup(React.createElement(App));
    assert.match(appHtml, />CTF Agent</);
    assert.match(appHtml, />Challenges</);
    assert.match(appHtml, />Assistant</);
    assert.match(appHtml, />History</);
    assert.match(appHtml, />Settings</);
    assert.match(appHtml, />New Challenge</);
    assert.doesNotMatch(appHtml, />Home</);
    assert.doesNotMatch(appHtml, />Projects</);
    assert.doesNotMatch(appHtml, />Technical Details</);

    const unconfiguredStatus: AssistantStatusSummary = {
      available: false,
      openRouterConfigured: false,
      catalogueLoaded: false,
      catalogueCount: 0,
      verifiedFreeConversationalCount: 0,
      config: {
        mode: 'auto',
        selectedModelId: 'auto',
        freeOnlyEnforced: true,
        maxUsdBudgetPerRun: 0,
      },
      activeModel: null,
      fallbackCount: 0,
      builderModelLabel: 'Automatic Free-First Routing',
      openCodeStatusLabel: 'Running internally (1.19.6)',
      pricingPolicyLabel: 'Free-Only ($0.00 spend limit)',
      reason: 'OpenRouter API key is not configured yet.',
      checkedAt: new Date().toISOString(),
    };

    const unconfHtml = renderToStaticMarkup(
      React.createElement(AssistantView, {
        initialStatus: unconfiguredStatus,
        initialConversations: [],
        onOpenSettings: () => {},
        onOpenBuilder: () => {},
      })
    );
    assert.match(unconfHtml, /B345T 44 Assistant/);
    assert.match(unconfHtml, /Open Settings/);
    assert.match(unconfHtml, /does not edit files or run commands directly/i);

    const readyStatus: AssistantStatusSummary = {
      ...unconfiguredStatus,
      available: true,
      openRouterConfigured: true,
      activeModel: {
        id: 'synthetic-org/hidden-chat-model:free',
        providerId: 'openrouter',
        friendlyLabel: 'Hidden Chat Model (Free)',
        displayName: 'Hidden Chat Model',
        isVerifiedFree: true,
        pricingLabel: 'Verified Free ($0.00)',
        contextLength: 65536,
        supportedParameters: ['temperature', 'max_tokens'],
        supportsStreaming: true,
        suitabilityScore: 140,
        suitabilityReason: 'verified $0.00 pricing',
        description: 'Helpful chat model',
      },
    };
    const answeredHtml = renderToStaticMarkup(
      React.createElement(AssistantView, {
        initialStatus: readyStatus,
        initialConversations: [],
        initialConversation: {
          id: 'chat_1',
          title: 'Help question',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          messages: [
            {
              id: 'm1',
              role: 'user',
              content: 'How do I start?',
              createdAt: new Date().toISOString(),
              status: 'completed',
            },
            {
              id: 'm2',
              role: 'assistant',
              content: 'Describe your project on Home.',
              modelLabel: 'Hidden Chat Model (Free)',
              modelId: 'synthetic-org/hidden-chat-model:free',
              fallbackUsed: true,
              createdAt: new Date().toISOString(),
              status: 'completed',
            },
          ],
        },
        onOpenSettings: () => {},
        onOpenBuilder: () => {},
      })
    );
    assert.match(answeredHtml, /Describe your project on Home\./);
    assert.ok(!answeredHtml.includes('Hidden Chat Model'), 'current model must not be shown when answering in Assistant');
    assert.ok(!answeredHtml.includes('Fallback used'), 'fallback model indicator must not appear in message footer');

    const settingsCardHtml = renderToStaticMarkup(React.createElement(AssistantSettingsCard));
    assert.match(settingsCardHtml, /Assistant/i);

    const challenge = makeChallenge({
      id: 'ch_audit',
      title: 'Audit Workspace',
      description: 'Test workspace',
    });
    const detailHtml = renderToStaticMarkup(
      React.createElement(ChallengeDetailPanel, {
        challenge,
        architecture: null,
        executionMode: 'guided',
        selectedModelId: 'auto',
        onBack: () => {},
        onEdit: () => {},
        onUpdate: async () => {},
        onUploadFile: async () => {},
        onDeleteFile: async () => {},
        onDelete: async () => {},
        onAnalyze: async () => {},
        analyzing: false,
        analysisResult: null,
        analysisError: null,
        initialWorkspaceTab: 'specialists',
        initialAiViewMode: 'single',
      })
    );
    assert.ok(!detailHtml.includes('Select AI analysis model'), 'manual model dropdown must be removed');
    assert.match(detailHtml, /Automatic model selection \(Free-First\)/);

    const orchHtml = renderToStaticMarkup(
      React.createElement(OrchestrationDashboard, {
        challenges: [challenge],
        modelsCatalogue: null,
        architecture: null,
        fixedChallengeId: challenge.id,
        initialRuns: [],
        initialTotalRunsCount: 0,
        initialLoading: false,
      })
    );
    assert.ok(!orchHtml.includes('Model Policy'), 'manual orchestration model selector must be removed');
    assert.match(orchHtml, /Automatic free-first routing/);
  });
});
