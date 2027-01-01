import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OpenCodeConfigError, OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { OpenCodeNativeConfigCard } from '../../src/components/OpenCodeNativeConfigCard.js';
import type { OpenCodeNativeConfigDiagnostics } from '../../shared/types.js';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function createTempRuntime() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-oc-repair-'));
  const configDir = path.join(dir, 'opencode-runtime', 'config', 'opencode');
  const dataOcDir = path.join(dir, 'opencode-runtime', 'data', 'opencode');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(dataOcDir, { recursive: true });
  return { dir, configDir, dataOcDir };
}

function setRunningInternalState(manager: OpenCodeRuntimeManager, port = 45999): void {
  const mgr = manager as unknown as Record<string, unknown>;
  mgr.state = 'running';
  mgr.activePort = port;
  mgr.activeServerUrl = `http://127.0.0.1:${port}`;
  mgr.lastConnectedProviders = ['openrouter'];
  mgr.lastModelAvailable = true;
  mgr.lastConfiguredModel = 'openrouter/example-free-model';
}

test('missing native OpenCode provider credentials are classified as unauthenticated', async () => {
  const { dir, configDir } = await createTempRuntime();
  try {
    await fs.writeFile(
      path.join(configDir, 'opencode.jsonc'),
      JSON.stringify({ model: 'opencode/big-pickle' }),
      'utf-8'
    );
    const mgr = new OpenCodeRuntimeManager({
      rootDir: dir,
      dataDir: dir,
      autoRestart: false,
      env: { OPENCODE_INTERNAL_RUNTIME: 'true' },
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/config')) return jsonRes({ model: 'opencode/big-pickle' });
        if (url.endsWith('/provider')) {
          return jsonRes({
            connected: [],
            all: [{
              id: 'opencode',
              name: 'OpenCode',
              models: {
                'big-pickle': { name: 'Big Pickle', status: 'active', cost: { input: 0, output: 0 } },
              },
            }],
          });
        }
        return jsonRes({}, 404);
      },
    });
    setRunningInternalState(mgr);
    const diagnostics = await mgr.inspectNativeConfigDiagnostics();
    assert.equal(diagnostics.modelStatus, 'unauthenticated');
    assert.equal(diagnostics.setupRequired, true);
    assert.ok(diagnostics.issues.some((issue) => issue.code === 'AUTH_MISSING'));
    assert.deepEqual(diagnostics.credentialedProviderIDs, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('offline diagnostics never leak stale connectedProviders or modelAvailable', async () => {
  const { dir, configDir } = await createTempRuntime();
  try {
    await fs.writeFile(
      path.join(configDir, 'opencode.jsonc'),
      JSON.stringify({ model: 'opencode/some-model' }),
      'utf-8'
    );
    const mgr = new OpenCodeRuntimeManager({
      rootDir: dir,
      dataDir: dir,
      autoRestart: false,
      env: { OPENCODE_INTERNAL_RUNTIME: 'true' },
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    // Simulate stale pre-crash cache
    const raw = mgr as unknown as Record<string, unknown>;
    raw.lastConnectedProviders = ['opencode', 'openrouter'];
    raw.lastModelAvailable = true;

    const diag = await mgr.inspectNativeConfigDiagnostics();
    assert.equal(diag.runtimeReachable, false);
    assert.deepEqual(diag.connectedProviders, []);
    assert.equal(diag.providerConfigured, false);
    assert.equal(diag.modelAvailable, false);
    assert.equal(diag.modelStatus, 'unavailable');
    assert.equal(diag.setupRequired, true);
    assert.equal(diag.authStorePath, path.join(dir, 'opencode-runtime', 'data', 'opencode', 'auth.json'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('setProviderCredential and removeProviderCredential use official /auth/:providerID without leaking secrets', async () => {
  const { dir, configDir, dataOcDir } = await createTempRuntime();
  const fakeKey = 'sk-or-v1-SUPERSECRETTOKEN1234567890';
  const authFile = path.join(dataOcDir, 'auth.json');
  const calls: Array<{ method: string; url: string; body?: string }> = [];

  try {
    await fs.writeFile(
      path.join(configDir, 'opencode.jsonc'),
      JSON.stringify({ model: 'openrouter/free-test' }),
      'utf-8'
    );

    const mgr = new OpenCodeRuntimeManager({
      rootDir: dir,
      dataDir: dir,
      autoRestart: false,
      env: { OPENCODE_INTERNAL_RUNTIME: 'true' },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });

        if (method === 'PUT' && url.endsWith('/auth/openrouter')) {
          const parsed = JSON.parse(String(init?.body)) as { type: string; key: string };
          assert.equal(parsed.type, 'api');
          assert.equal(parsed.key, fakeKey);
          await fs.writeFile(authFile, JSON.stringify({ openrouter: parsed }), {
            encoding: 'utf-8',
            mode: 0o666, // Intentionally loose to verify chmod 0o600 hardening
          });
          return jsonRes(true);
        }
        if (method === 'DELETE' && url.endsWith('/auth/openrouter')) {
          await fs.unlink(authFile).catch(() => {});
          return jsonRes(true);
        }
        if (url.endsWith('/global/health')) return jsonRes({ healthy: true, version: '1.19.6' });
        if (url.endsWith('/session')) return jsonRes([]);
        if (url.endsWith('/config')) return jsonRes({ model: 'openrouter/free-test' });
        if (url.endsWith('/api/info')) return jsonRes({});
        if (url.endsWith('/provider')) {
          const hasAuth = await fs
            .access(authFile)
            .then(() => true)
            .catch(() => false);
          return jsonRes({
            connected: hasAuth ? ['openrouter'] : [],
            all: [
              {
                id: 'openrouter',
                name: 'OpenRouter',
                models: {
                  'free-test': {
                    name: 'Free Test',
                    status: 'active',
                    cost: { input: 0, output: 0 },
                    capabilities: { toolcall: true },
                  },
                },
              },
            ],
          });
        }
        return jsonRes({}, 404);
      },
    });

    // Reject invalid provider ID & bad API key
    await assert.rejects(
      () => mgr.setProviderCredential('../evil', fakeKey),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 400
    );
    await assert.rejects(
      () => mgr.setProviderCredential('openrouter', 'abc'),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 400
    );

    // Offline server rejects cleanly with 503
    await assert.rejects(
      () => mgr.setProviderCredential('openrouter', fakeKey),
      (err: unknown) => err instanceof OpenCodeConfigError && err.statusCode === 503
    );

    setRunningInternalState(mgr);

    const setRes = await mgr.setProviderCredential('openrouter', fakeKey);
    assert.equal(setRes.ok, true);
    assert.equal(setRes.action, 'set');
    assert.deepEqual(setRes.diagnostics.credentialedProviderIDs, ['openrouter']);
    assert.deepEqual(setRes.diagnostics.connectedProviders, ['openrouter']);
    assert.equal(setRes.diagnostics.modelStatus, 'catalog_only');
    assert.equal(JSON.stringify(setRes).includes(fakeKey), false, 'API key must never appear in response');

    if (process.platform !== 'win32') {
      const mode = (await fs.stat(authFile)).mode & 0o777;
      assert.equal(mode, 0o600, 'auth.json permissions must be hardened to 0600');
    }

    const delRes = await mgr.removeProviderCredential('openrouter');
    assert.equal(delRes.ok, true);
    assert.equal(delRes.action, 'removed');
    assert.deepEqual(delRes.diagnostics.credentialedProviderIDs, []);
    assert.deepEqual(delRes.diagnostics.connectedProviders, []);
    assert.equal(delRes.diagnostics.modelStatus, 'unauthenticated');
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/auth/openrouter')));
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/auth/openrouter')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('setProviderCredential redacts secret if upstream rejects request', async () => {
  const { dir } = await createTempRuntime();
  const fakeKey = 'sk-or-v1-REFLECTEDSECRET987654321';
  try {
    const mgr = new OpenCodeRuntimeManager({
      rootDir: dir,
      dataDir: dir,
      autoRestart: false,
      fetchFn: async () => new Response(`bad key ${fakeKey}`, { status: 400 }),
    });
    setRunningInternalState(mgr);
    await assert.rejects(
      () => mgr.setProviderCredential('openrouter', fakeKey),
      (err: unknown) => {
        assert.ok(err instanceof OpenCodeConfigError);
        assert.equal(err.message.includes(fakeKey), false);
        assert.ok(err.message.includes('[REDACTED_SECRET]'));
        return true;
      }
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('verifyConfiguredModel distinguishes runtime_unavailable, unauthenticated, rate_limited (log & payload), and verified OK', async () => {
  const { dir, configDir, dataOcDir } = await createTempRuntime();
  try {
    await fs.writeFile(
      path.join(configDir, 'opencode.jsonc'),
      JSON.stringify({ model: 'openrouter/free-model' }),
      'utf-8'
    );
    await fs.writeFile(
      path.join(dataOcDir, 'auth.json'),
      JSON.stringify({ openrouter: { type: 'api', key: 'sk-test-placeholder' } }),
      { mode: 0o600 }
    );

    // 1. Runtime unavailable
    const offlineMgr = new OpenCodeRuntimeManager({ rootDir: dir, dataDir: dir, autoRestart: false });
    const offRes = await offlineMgr.verifyConfiguredModel();
    assert.equal(offRes.ok, false);
    assert.equal(offRes.errorCategory, 'runtime_unavailable');
    assert.ok(offRes.recoveryAction);

    let mode: 'unauth' | 'rate_limit_log' | 'ok' = 'unauth';
    let deletedSession = false;

    const mgr = new OpenCodeRuntimeManager({
      rootDir: dir,
      dataDir: dir,
      autoRestart: false,
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/config')) return jsonRes({ model: 'openrouter/free-model' });
        if (url.endsWith('/provider')) {
          return jsonRes({
            connected: ['openrouter'],
            all: [
              {
                id: 'openrouter',
                name: 'OpenRouter',
                models: {
                  'free-model': {
                    name: 'Free Model',
                    status: 'active',
                    cost: { input: 0, output: 0 },
                  },
                },
              },
            ],
          });
        }
        if (method === 'POST' && url.endsWith('/session')) {
          return jsonRes({ id: 'sess_verify_1' });
        }
        if (method === 'DELETE' && url.endsWith('/session/sess_verify_1')) {
          deletedSession = true;
          return jsonRes(true);
        }
        if (method === 'POST' && url.endsWith('/session/sess_verify_1/message')) {
          if (mode === 'unauth') {
            return jsonRes(
              { info: { error: { name: 'AuthError', data: { statusCode: 401, message: 'Invalid API key' } } } },
              200
            );
          }
          if (mode === 'rate_limit_log') {
            const logDir = path.join(dataOcDir, 'log');
            await fs.mkdir(logDir, { recursive: true });
            await fs.writeFile(
              path.join(logDir, 'opencode.log'),
              `timestamp=${new Date().toISOString()} level=ERROR error="AI_APICallError: Free usage limit reached"\n`,
              'utf-8'
            );
            throw new Error('The operation was aborted due to timeout');
          }
          return jsonRes({ parts: [{ type: 'text', text: 'OK' }] });
        }
        return jsonRes({}, 404);
      },
    });
    setRunningInternalState(mgr);

    // 2. Unauthenticated
    const unauthRes = await mgr.verifyConfiguredModel();
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.errorCategory, 'unauthenticated');
    assert.equal(unauthRes.diagnostics?.modelStatus, 'unauthenticated');
    assert.ok(unauthRes.recoveryAction);
    assert.equal(deletedSession, true);

    // 3. Rate-limited surfaced from opencode.log on timeout
    mode = 'rate_limit_log';
    const rlRes = await mgr.verifyConfiguredModel();
    assert.equal(rlRes.ok, false);
    assert.equal(rlRes.errorCategory, 'rate_limited');
    assert.match(rlRes.error ?? '', /Free usage limit reached/);
    assert.equal(rlRes.diagnostics?.modelStatus, 'rate_limited');

    // 4. Genuine verified response
    mode = 'ok';
    const okRes = await mgr.verifyConfiguredModel();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.responsePreview, 'OK');
    assert.equal(okRes.diagnostics?.modelStatus, 'verified');
    assert.ok(okRes.diagnostics?.lastSuccessfulModelResponseAt);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Assistant OPENROUTER_API_KEY is strictly isolated from OpenCode spawn env', () => {
  const secret = 'sk-or-v1-ASSISTANT-ONLY-KEY-999999';
  const mgr = new OpenCodeRuntimeManager({
    rootDir: '/tmp/test-root',
    dataDir: '/tmp/test-data',
    env: {
      PATH: '/usr/bin:/bin',
      OPENROUTER_API_KEY: secret,
    },
  });
  const buildEnv = (mgr as unknown as { buildSanitizedSpawnEnv: () => Record<string, string> })
    .buildSanitizedSpawnEnv.bind(mgr);
  const spawnEnv = buildEnv();
  assert.equal(spawnEnv.OPENROUTER_API_KEY, undefined);
  assert.equal(Object.values(spawnEnv).some((v) => v.includes(secret)), false);
  assert.equal(spawnEnv.XDG_DATA_HOME, path.join('/tmp/test-data', 'opencode-runtime', 'data'));
});

test('/integrations/status ignores stale OpenCodeService health while runtime is bootstrapping', async () => {
  const app = express();
  app.use(express.json());
  const mockRuntime = {
    getStatus: async () => ({
      state: 'bootstrapping',
      managedInternally: true,
      installed: true,
      binarySource: 'pinned_dependency',
      compatibleVersion: true,
      authMode: 'auto_generated',
      authConfigured: true,
      apiCompatible: false,
      apiProbes: {
        globalHealth: false,
        session: false,
        config: false,
        provider: false,
        apiInfo: 'unreachable',
        unauthenticatedRejected: false,
      },
      connectedProviders: [],
      providerConfigured: false,
      modelAvailable: false,
      setupRequired: true,
      nativeConfigPath: '/tmp/opencode.jsonc',
      openRouterProviderConnected: false,
      openRouterConfigWritten: false,
      nativeCatalogFreeCount: 0,
      nativeCatalogToolcallFreeCount: 0,
      restartCount: 0,
      maxAutoRestarts: 5,
      inFlightRequests: 0,
      reason: 'Starting internal OpenCode runtime...',
      hosting: {
        platform: 'linux',
        arch: 'x64',
        nodeVersion: process.version,
        runtimeEnvironment: 'local',
        childProcesses: { supported: true, detail: 'ok' },
        nativeBinaryExecution: { supported: true, detail: 'ok' },
        persistentStorage: { supported: true, detail: 'ok' },
        backgroundProcesses: { supported: true, detail: 'ok' },
        workspaceConfinement: { supported: true, detail: 'ok' },
        previewProxy: { supported: true, detail: 'ok' },
        restartRecovery: { supported: true, detail: 'ok' },
        allRequiredSupported: true,
        missingCapabilities: [],
        checkedAt: new Date().toISOString(),
      },
    }),
  };
  const mockOpenCodeService = {
    getHealthStatus: async () => ({
      available: true,
      mode: 'http-server',
      connectedProviders: ['opencode'],
      providerConfigured: true,
      modelAvailable: true,
    }),
    resetCache: () => {},
  };

  const mockStore = { list: async () => [] };
  const mockRegistry = {
    listProviderCatalogueStatuses: () => [],
    listPublicModels: () => [],
    refreshAllProviders: async () => {},
  };
  const mockSandboxPolicy = { activeDriver: 'local' };

  app.use(
    '/api/system',
    createSystemRouter(
      mockStore as never,
      mockRegistry as never,
      mockSandboxPolicy as never,
      {
        openCodeRuntimeManager: mockRuntime as unknown as OpenCodeRuntimeManager,
        openCodeService: mockOpenCodeService as never,
      }
    )
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/system/integrations/status`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      openCode: {
        running: boolean;
        connected: boolean;
        connectedProviders: string[];
        providerConfigured: boolean;
        modelAvailable: boolean;
        setupRequired: boolean;
      };
    };
    assert.equal(data.openCode.running, false);
    assert.equal(data.openCode.connected, false);
    assert.deepEqual(data.openCode.connectedProviders, []);
    assert.equal(data.openCode.providerConfigured, false);
    assert.equal(data.openCode.modelAvailable, false);
    assert.equal(data.openCode.setupRequired, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('OpenCodeNativeConfigCard SSR renders authStorePath, native auth panel, distinct status, and recovery action', () => {
  const diag: OpenCodeNativeConfigDiagnostics = {
    checkedAt: new Date().toISOString(),
    configPath: '/app/data/opencode-runtime/config/opencode/opencode.jsonc',
    authStorePath: '/app/data/opencode-runtime/data/opencode/auth.json',
    runtimeReachable: true,
    configExists: true,
    validJson: true,
    configuredModel: 'opencode/test-model',
    configuredProviderIDs: [],
    emptyLegacyProviderIDs: [],
    connectedProviders: ['opencode'],
    credentialedProviderIDs: [],
    permissionsSummary: { edit: 'ask', bash: 'deny' },
    providerConfigured: true,
    modelAvailable: true,
    modelStatus: 'rate_limited',
    setupRequired: false,
    recoveryRecommended: true,
    issues: [
      {
        code: 'RATE_LIMITED',
        severity: 'warning',
        message: 'Free usage limit reached',
      },
    ],
    providers: [],
    backups: [],
    authCommandHint: 'npx opencode auth login',
    lastVerificationResult: {
      ok: false,
      checkedAt: new Date().toISOString(),
      model: 'opencode/test-model',
      latencyMs: 1200,
      message: 'Verification failed.',
      error: 'Free usage limit reached',
      errorCategory: 'rate_limited',
      recoveryAction: 'Authenticate another provider such as OpenRouter via OpenCode native auth.',
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(OpenCodeNativeConfigCard, { initialDiagnostics: diag })
  );
  assert.ok(html.includes('/app/data/opencode-runtime/data/opencode/auth.json'));
  assert.ok(html.includes('Rate / usage limited'));
  assert.ok(html.includes('Connect Provider via OpenCode Native Auth'));
  assert.ok(html.includes('PUT /auth/:providerID'));
  assert.ok(html.includes('Authenticate another provider such as OpenRouter'));
  assert.ok(html.includes('type="password"'));
});

test('native auth command uses the pinned local OpenCode CLI and isolated XDG directories', async () => {
  const { dir } = await createTempRuntime();
  try {
    const mgr = new OpenCodeRuntimeManager({
      rootDir: dir,
      dataDir: dir,
      autoRestart: false,
      env: { OPENCODE_INTERNAL_RUNTIME: 'true' },
    });
    const hint = mgr.getAuthCommandHint();
    assert.match(hint, /node_modules[\\/]\.bin[\\/]opencode/);
    assert.match(hint, /XDG_DATA_HOME=.*opencode-runtime.*data/);
    assert.match(hint, /XDG_CONFIG_HOME=.*opencode-runtime.*config/);
    assert.match(hint, /" auth login$/);
    assert.equal(hint.includes('npx opencode'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
