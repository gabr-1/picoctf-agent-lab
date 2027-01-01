import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OpenCodeConfigError, OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import { OpenCodeNativeConfigCard } from '../../src/components/OpenCodeNativeConfigCard.js';
import type { OpenCodeNativeConfigDiagnostics } from '../../shared/types.js';

interface MockServerState {
  connected: string[];
  configuredModel?: string;
  sessionDeletedIds: string[];
  sessionCreatedIds: string[];
  messageResponse: { status: number; body: unknown };
  providers: Array<{
    id: string;
    name: string;
    models: Record<string, unknown>;
  }>;
}

function createMockFetch(state: MockServerState): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.endsWith('/config') && method === 'GET') {
      return new Response(
        JSON.stringify(state.configuredModel ? { model: state.configuredModel } : {}),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.endsWith('/provider') && method === 'GET') {
      return new Response(
        JSON.stringify({
          connected: state.connected,
          default: { opencode: 'big-pickle' },
          all: state.providers,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (url.endsWith('/session') && method === 'POST') {
      const id = `ses_verify_${state.sessionCreatedIds.length + 1}`;
      state.sessionCreatedIds.push(id);
      return new Response(JSON.stringify({ id }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const msgMatch = url.match(/\/session\/([^/]+)\/message$/);
    if (msgMatch && method === 'POST') {
      return new Response(JSON.stringify(state.messageResponse.body), {
        status: state.messageResponse.status,
        headers: { 'content-type': 'application/json' },
      });
    }

    const delMatch = url.match(/\/session\/([^/]+)$/);
    if (delMatch && method === 'DELETE') {
      state.sessionDeletedIds.push(decodeURIComponent(delMatch[1]));
      return new Response(JSON.stringify(true), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

async function createTempRuntimeEnv(options?: {
  configJson?: Record<string, unknown>;
  authJson?: Record<string, unknown>;
  mockState?: Partial<MockServerState>;
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-phase5-'));
  const dataDir = path.join(tmpDir, 'data');
  const configDir = path.join(dataDir, 'opencode-runtime', 'config', 'opencode');
  const authDir = path.join(dataDir, 'opencode-runtime', 'data', 'opencode');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(authDir, { recursive: true });

  if (options?.configJson) {
    await fs.writeFile(
      path.join(configDir, 'opencode.jsonc'),
      `${JSON.stringify(options.configJson, null, 2)}\n`,
      { encoding: 'utf-8', mode: 0o600 }
    );
  }
  if (options?.authJson) {
    await fs.writeFile(
      path.join(authDir, 'auth.json'),
      `${JSON.stringify(options.authJson, null, 2)}\n`,
      { encoding: 'utf-8', mode: 0o600 }
    );
  }

  const state: MockServerState = {
    connected: options?.mockState?.connected ?? ['openrouter', 'opencode'],
    configuredModel: options?.mockState?.configuredModel,
    sessionCreatedIds: [],
    sessionDeletedIds: [],
    messageResponse: options?.mockState?.messageResponse ?? {
      status: 200,
      body: { parts: [{ type: 'text', text: 'OK' }] },
    },
    providers: options?.mockState?.providers ?? [
      {
        id: 'opencode',
        name: 'OpenCode',
        models: {
          'big-pickle': {
            name: 'Big Pickle',
            status: 'active',
            cost: { input: 0, output: 0 },
            limit: { context: 200000 },
            capabilities: { toolcall: true, reasoning: true },
          },
          'old-deprecated': {
            name: 'Old Deprecated',
            status: 'deprecated',
            cost: { input: 0, output: 0 },
          },
        },
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        models: {
          'paid/example-pro': {
            name: 'Paid Example Pro',
            status: 'active',
            cost: { input: 2.5, output: 10 },
            limit: { context: 128000 },
            capabilities: { toolcall: true },
          },
        },
      },
    ],
  };

  const assistantSecret = 'sk-or-v1-ASSISTANT_SUPER_SECRET_TOKEN_999999';
  const authSecret = 'sk-AUTH_FILE_SUPER_SECRET_TOKEN_888888';

  const manager = new OpenCodeRuntimeManager({
    rootDir: tmpDir,
    dataDir,
    autoRestart: false,
    env: {
      OPENCODE_SERVER_URL: 'http://127.0.0.1:49999',
      OPENROUTER_API_KEY: assistantSecret,
    },
    fetchFn: createMockFetch(state),
  });
  await manager.start(); // Sets state = 'external'

  return { tmpDir, dataDir, configDir, manager, state, assistantSecret, authSecret };
}

test('Phase 5 detects invalid legacy openrouter/pareto-code config without leaking secrets', async () => {
  const authSecret = 'sk-AUTH_FILE_SUPER_SECRET_TOKEN_888888';
  const { tmpDir, manager, assistantSecret } = await createTempRuntimeEnv({
    configJson: {
      $schema: 'https://opencode.ai/config.json',
      permission: { edit: 'ask', bash: 'deny', webfetch: 'deny', external_directory: 'deny' },
      provider: { openrouter: { options: {} } },
      model: 'openrouter/pareto-code',
      small_model: 'openrouter/pareto-code',
    },
    authJson: {
      openrouter: { type: 'api', key: authSecret },
    },
  });

  try {
    const diag = await manager.inspectNativeConfigDiagnostics();
    assert.equal(diag.configuredModel, 'openrouter/pareto-code');
    assert.equal(diag.modelAvailable, false);
    assert.equal(diag.recoveryRecommended, true);
    assert.deepEqual(diag.emptyLegacyProviderIDs, ['openrouter']);
    assert.deepEqual(diag.credentialedProviderIDs, ['openrouter']);
    assert.ok(diag.issues.some((i) => i.code === 'MODEL_NOT_FOUND'));
    assert.ok(diag.issues.some((i) => i.code === 'LEGACY_EMPTY_PROVIDER'));

    const serialized = JSON.stringify(diag);
    assert.ok(!serialized.includes(assistantSecret), 'Assistant OPENROUTER_API_KEY must never leak');
    assert.ok(!serialized.includes(authSecret), 'auth.json credential value must never leak');
    assert.ok(diag.authCommandHint.includes('opencode auth login'));
  } finally {
    await manager.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5 enforces confirmation, live catalog check, free-first guardrail, and deprecation rejection', async () => {
  const { tmpDir, manager } = await createTempRuntimeEnv({
    configJson: {
      model: 'openrouter/pareto-code',
      provider: { openrouter: { options: {} } },
    },
  });

  try {
    await assert.rejects(
      () =>
        manager.applyNativeModelConfig({
          providerID: 'opencode',
          modelID: 'big-pickle',
          confirmReplace: false,
        }),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 400
    );

    await assert.rejects(
      () =>
        manager.applyNativeModelConfig({
          providerID: 'opencode',
          modelID: 'invented-model-id',
          confirmReplace: true,
        }),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 400
    );

    await assert.rejects(
      () =>
        manager.applyNativeModelConfig({
          providerID: 'openrouter',
          modelID: 'paid/example-pro',
          confirmReplace: true,
        }),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 400
    );

    await assert.rejects(
      () =>
        manager.applyNativeModelConfig({
          providerID: 'opencode',
          modelID: 'old-deprecated',
          allowPaid: true,
          confirmReplace: true,
        }),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 400
    );
  } finally {
    await manager.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5 creates mode-0600 backup, preserves non-empty providers and permissions, and verifies live model responses honestly', async () => {
  const { tmpDir, configDir, manager, state, assistantSecret } = await createTempRuntimeEnv({
    configJson: {
      $schema: 'https://opencode.ai/config.json',
      permission: { edit: 'ask', bash: 'deny', webfetch: 'deny', external_directory: 'deny' },
      provider: {
        openrouter: { options: {} },
        ollama: { options: { baseURL: 'http://127.0.0.1:11434/v1' } },
      },
      model: 'openrouter/pareto-code',
      small_model: 'openrouter/pareto-code',
    },
  });

  try {
    // 1. Apply valid free native model with backup + empty legacy stub cleanup
    const applyRes = await manager.applyNativeModelConfig({
      providerID: 'opencode',
      modelID: 'big-pickle',
      setSmallModel: true,
      removeEmptyLegacyProviders: true,
      confirmReplace: true,
    });

    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.backupCreated, true);
    assert.ok(applyRes.backupFileName);
    assert.equal(applyRes.appliedModel, 'opencode/big-pickle');

    const backupPath = path.join(configDir, 'backups', applyRes.backupFileName!);
    const backupRaw = await fs.readFile(backupPath, 'utf-8');
    assert.ok(backupRaw.includes('openrouter/pareto-code'), 'Backup must preserve prior config');
    if (process.platform !== 'win32') {
      const st = await fs.stat(backupPath);
      assert.equal(st.mode & 0o777, 0o600);
    }

    const updatedRaw = await fs.readFile(path.join(configDir, 'opencode.jsonc'), 'utf-8');
    const updated = JSON.parse(updatedRaw) as {
      model: string;
      small_model: string;
      permission: Record<string, string>;
      provider: Record<string, unknown>;
    };
    assert.equal(updated.model, 'opencode/big-pickle');
    assert.equal(updated.small_model, 'opencode/big-pickle');
    assert.equal(updated.permission.bash, 'deny');
    assert.equal(updated.permission.webfetch, 'deny');
    assert.equal(updated.permission.external_directory, 'deny');
    assert.equal(updated.provider.openrouter, undefined, 'Empty legacy stub should be removed');
    assert.ok(updated.provider.ollama, 'Non-empty provider config must be preserved');

    // 2. Failing model probe must NOT mark verified response
    state.messageResponse = {
      status: 200,
      body: {
        info: {
          error: {
            name: 'APIError',
            data: { message: `Unauthorized key ${assistantSecret}` },
          },
        },
        parts: [],
      },
    };
    const failProbe = await manager.verifyConfiguredModel();
    assert.equal(failProbe.ok, false);
    assert.equal(failProbe.diagnostics?.lastSuccessfulModelResponseAt, undefined);
    assert.ok(!JSON.stringify(failProbe).includes(assistantSecret));
    assert.equal(state.sessionDeletedIds.length, 1, 'Temp verification session must be deleted');

    // 3. Genuine non-error response marks verified timestamp & cleans up temp session
    state.messageResponse = {
      status: 200,
      body: { parts: [{ type: 'text', text: 'OK' }] },
    };
    const okProbe = await manager.verifyConfiguredModel();
    assert.equal(okProbe.ok, true);
    assert.equal(okProbe.responsePreview, 'OK');
    assert.ok(okProbe.diagnostics?.lastSuccessfulModelResponseAt);
    assert.equal(state.sessionDeletedIds.length, 2, 'Temp verification session must be deleted');
  } finally {
    await manager.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('OpenCodeNativeConfigCard SSR renders distinct statuses, recovery issues, and auth hint without leaking secrets', () => {
  const sampleDiag: OpenCodeNativeConfigDiagnostics = {
    checkedAt: '2026-12-31T01:00:00.000Z',
    configPath: '/data/opencode-runtime/config/opencode/opencode.jsonc',
    configExists: true,
    validJson: true,
    configuredModel: 'openrouter/pareto-code',
    configuredSmallModel: 'openrouter/pareto-code',
    configuredProviderIDs: ['openrouter'],
    emptyLegacyProviderIDs: ['openrouter'],
    connectedProviders: ['openrouter', 'opencode'],
    credentialedProviderIDs: [],
    permissionsSummary: { edit: 'ask', bash: 'deny', webfetch: 'deny', external_directory: 'deny' },
    providerConfigured: true,
    modelAvailable: false,
    setupRequired: true,
    recoveryRecommended: true,
    issues: [
      {
        code: 'MODEL_NOT_FOUND',
        severity: 'error',
        field: 'model',
        message: 'Configured model "openrouter/pareto-code" was not found in OpenCode catalog.',
      },
    ],
    providers: [
      {
        id: 'opencode',
        name: 'OpenCode',
        connected: true,
        hasStoredCredential: false,
        defaultModel: 'big-pickle',
        modelsCount: 1,
        freeModelsCount: 1,
        models: [
          {
            fullId: 'opencode/big-pickle',
            providerID: 'opencode',
            modelID: 'big-pickle',
            name: 'Big Pickle',
            status: 'active',
            isFree: true,
            costInput: 0,
            costOutput: 0,
            contextLimit: 200000,
            toolcall: true,
            reasoning: true,
          },
        ],
      },
    ],
    backups: [],
    authCommandHint: 'npx opencode auth login',
  };

  const html = renderToStaticMarkup(
    React.createElement(OpenCodeNativeConfigCard, { initialDiagnostics: sampleDiag })
  );
  assert.ok(html.includes('Native OpenCode Provider'));
  assert.ok(html.includes('MODEL_NOT_FOUND'));
  assert.ok(html.includes('openrouter/pareto-code'));
  assert.ok(html.includes('opencode/big-pickle'));
  assert.ok(html.includes('Recovery recommended'));
  assert.ok(html.includes('Not verified yet'));
  assert.ok(html.includes('Back Up &amp; Save Model'));
  assert.ok(html.includes('npx opencode auth login'));
});
