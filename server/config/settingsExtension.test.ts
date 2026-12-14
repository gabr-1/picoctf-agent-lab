import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelProvidersSettingsResponse } from '../../shared/types.js';
import { SettingsView } from '../../src/components/SettingsView.js';
import { OpenRouterProvider } from '../providers/OpenRouterProvider.js';
import { ProviderManagerService } from '../providers/ProviderManagerService.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { initializeEnvironmentConfig, parseDotEnv } from './environmentConfig.js';
import type { WslDetectorOptions } from './wslDetector.js';

describe('Extended Settings: Terminal Security, WSL Configuration, and Visual Provider Manager', () => {
  it('regenerates and copies TERMINAL_ACCESS_TOKEN cleanly without exposing it in config reports or accepting cross-origin calls', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-settings-token-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
      await fs.writeFile(
        path.join(tmpProject, '.env.example'),
        'DATA_DIR=./data\nTERMINAL_ACCESS_TOKEN=\nTERMINAL_ALLOWED_TARGETS=\n',
        'utf-8'
      );

      const isolatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        DATA_DIR: './data',
        TERMINAL_AUTH_REQUIRED: 'true',
      };

      const initReport = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: isolatedEnv,
        writeEnvFile: true,
        detectorOptions: {
          platform: 'linux',
          readProcVersion: async () => 'Linux 6.1',
          readOsRelease: async () => 'PRETTY_NAME="Debian 12"',
          hostToolProbe: async () => ({ python3: true }),
        },
      });

      const initialToken = isolatedEnv.TERMINAL_ACCESS_TOKEN!;
      assert.match(initialToken, /^[a-f0-9]{64}$/);
      assert.equal(initReport.terminalSecurity?.tokenConfigured, true);

      const store = new JsonFileChallengeStore(path.join(tmpProject, 'data'));
      await store.init();
      const registry = new ProviderRegistry();
      const terminalSvc = new SandboxTerminalService(
        store,
        path.join(tmpProject, 'data'),
        path.join(tmpProject, 'data', 'workspaces')
      );
      await terminalSvc.init();

      const accessController = new TerminalAccessController({
        authToken: initialToken,
        authRequired: true,
        allowedOrigins: ['http://127.0.0.1'],
        nodeEnv: 'development',
      });

      const app = express();
      app.use(express.json());
      app.use(
        '/api/system',
        createSystemRouter(store, registry, terminalSvc.getPolicy(), {
          terminalService: terminalSvc,
          accessController,
          env: isolatedEnv,
          rootDir: tmpProject,
        })
      );

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const baseUrl = `http://127.0.0.1:${addr.port}/api/system`;

        // Unauthenticated copy is rejected
        const unauthRes = await fetch(`${baseUrl}/config/terminal-token/copy`, { method: 'POST' });
        assert.equal(unauthRes.status, 401);

        // Cross-origin copy with valid token is rejected
        const crossOriginRes = await fetch(`${baseUrl}/config/terminal-token/copy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${initialToken}`,
            Origin: 'https://evil.example',
          },
        });
        assert.equal(crossOriginRes.status, 403);

        // Authorized same-origin copy returns current token with Cache-Control: no-store
        const copyRes = await fetch(`${baseUrl}/config/terminal-token/copy`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${initialToken}`,
            Origin: 'http://127.0.0.1',
          },
        });
        assert.equal(copyRes.status, 200);
        assert.equal(copyRes.headers.get('cache-control'), 'no-store');
        const copyJson = (await copyRes.json()) as { ok: boolean; token: string };
        assert.equal(copyJson.token, initialToken);

        // Regenerate rotates token on disk + live AccessController + masks in report
        const regenRes = await fetch(`${baseUrl}/config/terminal-token/regenerate`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${initialToken}`,
            Origin: 'http://127.0.0.1',
          },
        });
        assert.equal(regenRes.status, 200);
        assert.equal(regenRes.headers.get('cache-control'), 'no-store');
        const regenJson = (await regenRes.json()) as {
          ok: boolean;
          token: string;
          report: unknown;
        };
        assert.match(regenJson.token, /^[a-f0-9]{64}$/);
        assert.notEqual(regenJson.token, initialToken);
        assert.doesNotMatch(JSON.stringify(regenJson.report), new RegExp(regenJson.token));

        const diskEnv = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
        assert.equal(diskEnv.TERMINAL_ACCESS_TOKEN, regenJson.token);

        // Old token now fails; new token succeeds
        const oldAuthCheck = await fetch(`${baseUrl}/config`, {
          headers: { Authorization: `Bearer ${initialToken}` },
        });
        assert.equal(oldAuthCheck.status, 401);

        const newAuthCheck = await fetch(`${baseUrl}/config`, {
          headers: { Authorization: `Bearer ${regenJson.token}` },
        });
        assert.equal(newAuthCheck.status, 200);

        // Managed TERMINAL_ALLOWED_TARGETS validation & persistence
        const badTargetsRes = await fetch(`${baseUrl}/config/terminal-security`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${regenJson.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ allowedTargets: '/etc/passwd,127.0.0.1:3000' }),
        });
        assert.equal(badTargetsRes.status, 400);

        const goodTargetsRes = await fetch(`${baseUrl}/config/terminal-security`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${regenJson.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            allowedTargets: [
              { protocol: 'tcp', host: 'saturn.picoctf.net', port: 54321 },
              { protocol: 'udp', host: 'chal.example.org', port: 9000 },
            ],
          }),
        });
        assert.equal(goodTargetsRes.status, 200);
        const goodTargetsJson = (await goodTargetsRes.json()) as {
          allowedTargets: Array<{ raw: string }>;
          report: {
            terminalSecurity: {
              networkMode: string;
              competitionModeEnabled: boolean;
              aiCommandExecutionEnabled: boolean;
            };
          };
        };
        assert.deepEqual(
          goodTargetsJson.allowedTargets.map((t) => t.raw),
          ['saturn.picoctf.net:54321', 'udp://chal.example.org:9000']
        );
        // Boundary E preserved
        assert.equal(goodTargetsJson.report.terminalSecurity.networkMode, 'offline');
        assert.equal(goodTargetsJson.report.terminalSecurity.competitionModeEnabled, false);
        assert.equal(goodTargetsJson.report.terminalSecurity.aiCommandExecutionEnabled, false);
      } finally {
        await terminalSvc.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true });
    }
  });

  it('validates and persists WSL_DISTRO_NAME and WSL_WORKSPACE_ROOT safely while keeping WSL optional when unavailable', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-settings-wsl-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
      await fs.writeFile(
        path.join(tmpProject, '.env.example'),
        'DATA_DIR=./data\nWSL_DISTRO_NAME=\nWSL_WORKSPACE_ROOT=\n',
        'utf-8'
      );

      const isolatedEnv: NodeJS.ProcessEnv = { NODE_ENV: 'development', DATA_DIR: './data' };
      const store = new JsonFileChallengeStore(path.join(tmpProject, 'data'));
      await store.init();
      const registry = new ProviderRegistry();
      const terminalSvc = new SandboxTerminalService(
        store,
        path.join(tmpProject, 'data'),
        path.join(tmpProject, 'data', 'workspaces')
      );
      await terminalSvc.init();

      let simulateWindowsWsl = false;
      const dynamicDetector: WslDetectorOptions = {
        platform: 'linux',
        readProcVersion: async () => 'Linux 6.1',
        readOsRelease: async () => 'PRETTY_NAME="Debian 12"',
        hostToolProbe: async () => ({ python3: true }),
      };

      const winWslDetector: WslDetectorOptions = {
        platform: 'win32',
        execRunner: async (_cmd, args) => {
          if (args[0] === '-l') {
            return {
              stdout: [
                '  NAME            STATE           VERSION',
                '* Ubuntu-24.04    Running         2',
                '  Ubuntu-22.04    Stopped         2',
              ].join('\r\n'),
              stderr: '',
            };
          }
          if (args.includes('wslpath')) {
            return { stdout: '/mnt/c/lab/workspaces\n', stderr: '' };
          }
          return { stdout: '__PICO_WSL_OK__\npython3=1\nfile=1\n', stderr: '' };
        },
      };

      const app = express();
      app.use(express.json());
      app.use(
        '/api/system',
        createSystemRouter(store, registry, terminalSvc.getPolicy(), {
          terminalService: terminalSvc,
          accessController: new TerminalAccessController({ authRequired: false, nodeEnv: 'test' }),
          env: isolatedEnv,
          rootDir: tmpProject,
          wslDetectorOptions: {
            ...dynamicDetector,
            platform: undefined,
            execRunner: (...args) => {
              if (!simulateWindowsWsl) throw new Error('no wsl');
              return winWslDetector.execRunner!(...args);
            },
            readProcVersion: async () => 'Linux 6.1',
            readOsRelease: async () => 'PRETTY_NAME="Debian 12"',
            hostToolProbe: async () => ({ python3: true }),
          },
        })
      );

      // Build two dedicated routers cleanly: unavailable host & Windows WSL host
      const unavailableApp = express();
      unavailableApp.use(express.json());
      unavailableApp.use(
        '/api/system',
        createSystemRouter(store, registry, terminalSvc.getPolicy(), {
          accessController: new TerminalAccessController({ authRequired: false, nodeEnv: 'test' }),
          env: { ...isolatedEnv },
          rootDir: tmpProject,
          wslDetectorOptions: dynamicDetector,
        })
      );

      const unavailServer = http.createServer(unavailableApp);
      await new Promise<void>((resolve) => unavailServer.listen(0, '127.0.0.1', () => resolve()));
      try {
        const addr = unavailServer.address();
        assert.ok(addr && typeof addr === 'object');
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/system/config/wsl`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ distroName: 'Ubuntu-24.04' }),
        });
        assert.equal(res.status, 400);
      } finally {
        await new Promise<void>((resolve) => unavailServer.close(() => resolve()));
      }

      simulateWindowsWsl = true;
      const winApp = express();
      winApp.use(express.json());
      winApp.use(
        '/api/system',
        createSystemRouter(store, registry, terminalSvc.getPolicy(), {
          accessController: new TerminalAccessController({ authRequired: false, nodeEnv: 'test' }),
          env: isolatedEnv,
          rootDir: tmpProject,
          wslDetectorOptions: winWslDetector,
        })
      );

      const winServer = http.createServer(winApp);
      await new Promise<void>((resolve) => winServer.listen(0, '127.0.0.1', () => resolve()));

      try {
        const addr = winServer.address();
        assert.ok(addr && typeof addr === 'object');
        const base = `http://127.0.0.1:${addr.port}/api/system`;

        const detectRes = await fetch(`${base}/config/wsl/detect`, { method: 'POST' });
        assert.equal(detectRes.status, 200);
        const detectJson = (await detectRes.json()) as {
          wsl: { distros: Array<{ name: string }> };
        };
        assert.deepEqual(
          detectJson.wsl.distros.map((d) => d.name),
          ['Ubuntu-24.04', 'Ubuntu-22.04']
        );

        // System path / traversal rejected
        const badPathRes = await fetch(`${base}/config/wsl`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceRoot: '/etc' }),
        });
        assert.equal(badPathRes.status, 400);

        const winSysRes = await fetch(`${base}/config/wsl`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceRoot: '/mnt/c/Windows' }),
        });
        assert.equal(winSysRes.status, 400);

        // Valid selection & confined workspace path saved
        const saveRes = await fetch(`${base}/config/wsl`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            distroName: 'Ubuntu-22.04',
            workspaceRoot: '/mnt/d/ctf/workspaces',
          }),
        });
        assert.equal(saveRes.status, 200);
        const saveJson = (await saveRes.json()) as {
          report: { wsl: { selectedDistro: string; workspacePathWsl: string } };
        };
        assert.equal(saveJson.report.wsl.selectedDistro, 'Ubuntu-22.04');
        assert.equal(saveJson.report.wsl.workspacePathWsl, '/mnt/d/ctf/workspaces');

        const diskEnv = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
        assert.equal(diskEnv.WSL_DISTRO_NAME, 'Ubuntu-22.04');
        assert.equal(diskEnv.WSL_WORKSPACE_ROOT, '/mnt/d/ctf/workspaces');

        // Reset to auto
        const resetRes = await fetch(`${base}/config/wsl`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clearManualOverrides: true }),
        });
        assert.equal(resetRes.status, 200);
        const resetJson = (await resetRes.json()) as {
          report: { wsl: { selectedDistro: string; workspacePathWsl: string } };
        };
        assert.equal(resetJson.report.wsl.selectedDistro, 'Ubuntu-24.04');
        assert.equal(resetJson.report.wsl.workspacePathWsl, '/mnt/c/lab/workspaces');
      } finally {
        await terminalSvc.shutdown();
        await new Promise<void>((resolve) => winServer.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true });
    }
  });

  it('manages MODEL_PROVIDER_CONFIG visually, isolates keys in .env, requires overwrite confirmation, preserves OpenRouter routing, and runs real HTTP connection tests', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-settings-prov-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
      await fs.writeFile(
        path.join(tmpProject, '.env.example'),
        'DATA_DIR=./data\nOPENROUTER_API_KEY=\nMODEL_PROVIDER_CONFIG=\n',
        'utf-8'
      );

      let expectedBearer = 'sk-local-provider-secret-12345';
      let forceServerError = false;

      // Real local mock HTTP OpenAI-compatible provider server
      const mockLlmServer = http.createServer((req, res) => {
        if (forceServerError) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'Upstream offline' }));
          return;
        }
        const authHeader = req.headers.authorization;
        if (authHeader !== `Bearer ${expectedBearer}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        if (req.url === '/v1/models' && req.method === 'GET') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ data: [{ id: 'local-coder-free' }] }));
          return;
        }
        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              model: 'local-coder-free',
              choices: [{ message: { content: 'Verified response' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', () => resolve()));
      const mockAddr = mockLlmServer.address();
      assert.ok(mockAddr && typeof mockAddr === 'object');
      const providerEndpoint = `http://127.0.0.1:${mockAddr.port}/v1`;

      const isolatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        DATA_DIR: './data',
        OPENROUTER_API_KEY: 'sk-or-v1-preserved-openrouter-key-xyz',
      };

      const registry = new ProviderRegistry();
      registry.registerProvider(new OpenRouterProvider({ apiKey: isolatedEnv.OPENROUTER_API_KEY }));
      const manager = new ProviderManagerService({
        rootDir: tmpProject,
        registry,
        env: isolatedEnv,
      });
      manager.syncRegistryFromConfig();

      const store = new JsonFileChallengeStore(path.join(tmpProject, 'data'));
      await store.init();
      const terminalSvc = new SandboxTerminalService(
        store,
        path.join(tmpProject, 'data'),
        path.join(tmpProject, 'data', 'workspaces')
      );
      await terminalSvc.init();

      const app = express();
      app.use(express.json());
      app.use(
        '/api/system',
        createSystemRouter(store, registry, terminalSvc.getPolicy(), {
          accessController: new TerminalAccessController({ authRequired: false, nodeEnv: 'test' }),
          providerManager: manager,
          env: isolatedEnv,
          rootDir: tmpProject,
        })
      );

      const apiServer = http.createServer(app);
      await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));

      try {
        const apiAddr = apiServer.address();
        assert.ok(apiAddr && typeof apiAddr === 'object');
        const base = `http://127.0.0.1:${apiAddr.port}/api/system`;

        // Create custom provider
        const createRes = await fetch(`${base}/config/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'local-openai',
            name: 'Local OpenAI Server',
            kind: 'openai-compatible',
            baseUrl: providerEndpoint,
            tierDefault: 'free',
            apiKey: expectedBearer,
            models: [
              {
                id: 'local-coder-free',
                displayName: 'Local Coder Free',
                tier: 'free',
                capabilities: ['triage', 'coding', 'reasoning'],
                enabled: true,
              },
            ],
          }),
        });
        assert.equal(createRes.status, 201);
        const createJson = (await createRes.json()) as {
          provider: { status: string; hasCredential: boolean };
          state: ModelProvidersSettingsResponse;
        };
        // Must NOT claim 'connected' before real test succeeds
        assert.equal(createJson.provider.status, 'configured');
        assert.equal(createJson.provider.hasCredential, true);
        assert.doesNotMatch(JSON.stringify(createJson), new RegExp(expectedBearer));
        assert.doesNotMatch(JSON.stringify(createJson), /sk-or-v1-preserved-openrouter-key-xyz/);

        // Duplicate create without confirmOverwrite returns 409
        const dupRes = await fetch(`${base}/config/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'local-openai',
            name: 'Duplicate',
            kind: 'openai-compatible',
            baseUrl: providerEndpoint,
          }),
        });
        assert.equal(dupRes.status, 409);

        // Update without confirmOverwrite returns 409
        const noConfirmPut = await fetch(`${base}/config/providers/local-openai`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed', kind: 'openai-compatible', baseUrl: providerEndpoint }),
        });
        assert.equal(noConfirmPut.status, 409);

        // Real connection test succeeds -> status becomes 'connected'
        const testOkRes = await fetch(`${base}/config/providers/local-openai/test`, {
          method: 'POST',
        });
        assert.equal(testOkRes.status, 200);
        const testOkJson = (await testOkRes.json()) as {
          result: { ok: boolean; status: string; discoveredModelsCount?: number };
          state: ModelProvidersSettingsResponse;
        };
        assert.equal(testOkJson.result.ok, true);
        assert.equal(testOkJson.result.status, 'connected');
        assert.equal(testOkJson.result.discoveredModelsCount, 1);

        // Verify intelligent routing works across registered custom model + preserves OpenRouter
        const routing = registry.selectModelForTask({
          challengeCategory: 'Cryptography',
          requiredCapabilities: ['coding'],
          allowPaidTiers: false,
          preferredModelId: 'local-coder-free',
        });
        assert.equal(routing.selectedModel?.id, 'local-coder-free');
        assert.ok(registry.getProvider('openrouter')?.isConfigured());

        // Real endpoint failure -> status must NOT report connected
        forceServerError = true;
        const testFailRes = await fetch(`${base}/config/providers/local-openai/test`, {
          method: 'POST',
        });
        assert.equal(testFailRes.status, 200);
        const testFailJson = (await testFailRes.json()) as {
          result: { ok: boolean; status: string };
        };
        assert.equal(testFailJson.result.ok, false);
        assert.equal(testFailJson.result.status, 'unavailable');
        forceServerError = false;

        // Invalid key update + test -> status 'invalid'
        expectedBearer = 'sk-different-secret';
        const test401Res = await fetch(`${base}/config/providers/local-openai/test`, {
          method: 'POST',
        });
        const test401Json = (await test401Res.json()) as {
          result: { ok: boolean; status: string };
        };
        assert.equal(test401Json.result.ok, false);
        assert.equal(test401Json.result.status, 'invalid');

        // Check .env isolation: secret stored in PROVIDER_API_KEY_LOCAL_OPENAI, NOT MODEL_PROVIDER_CONFIG
        const diskEnv = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
        assert.equal(diskEnv.PROVIDER_API_KEY_LOCAL_OPENAI, 'sk-local-provider-secret-12345');
        assert.doesNotMatch(diskEnv.MODEL_PROVIDER_CONFIG, /sk-local-provider-secret-12345/);

        // SSR rendering check of SettingsView with all 3 new panels and zero leaked secrets
        const report = await initializeEnvironmentConfig({
          rootDir: tmpProject,
          env: isolatedEnv,
          writeEnvFile: false,
          detectorOptions: {
            platform: 'linux',
            readProcVersion: async () => 'Linux 6.1',
            readOsRelease: async () => 'PRETTY_NAME="Debian 12"',
            hostToolProbe: async () => ({ python3: true }),
          },
        });
        const html = renderToStaticMarkup(
          React.createElement(SettingsView, {
            config: report,
            loading: false,
            validating: false,
            error: null,
            onRetry: () => {},
            onRevalidate: () => {},
            initialProvidersState: manager.listManagedProviders(),
          })
        );
        assert.match(html, /Terminal Security Configuration/);
        assert.match(html, /TERMINAL_ALLOWED_TARGETS/);
        assert.match(html, /WSL_DISTRO_NAME/);
        assert.match(html, /WSL_WORKSPACE_ROOT/);
        assert.match(html, /Model Provider Configuration/);
        assert.match(html, /Local OpenAI Server/);
        assert.doesNotMatch(html, /sk-local-provider-secret-12345/);
        assert.doesNotMatch(html, /sk-or-v1-preserved-openrouter-key-xyz/);

        // Disable & delete with confirmOverwrite
        const disableRes = await fetch(`${base}/config/providers/local-openai`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Local OpenAI Server',
            kind: 'openai-compatible',
            baseUrl: providerEndpoint,
            enabled: false,
            confirmOverwrite: true,
          }),
        });
        assert.equal(disableRes.status, 200);
        assert.equal(registry.getProvider('local-openai'), undefined);

        const delRes = await fetch(`${base}/config/providers/local-openai`, {
          method: 'DELETE',
        });
        assert.equal(delRes.status, 200);
      } finally {
        await terminalSvc.shutdown();
        await new Promise<void>((resolve) => apiServer.close(() => resolve()));
        await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true });
    }
  });
});
