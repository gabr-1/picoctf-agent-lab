import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelsCatalogueResponse, SystemConfigurationReport } from '../../shared/types.js';
import { App } from '../../src/App.js';
import { SettingsView } from '../../src/components/SettingsView.js';
import { initializeEnvironmentConfig, parseDotEnv } from '../config/environmentConfig.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentRunManager } from './AgentRunManager.js';

function getVarValue(report: SystemConfigurationReport, key: string): string | null | undefined {
  return report.variables.find((v) => v.key === key)?.displayValue;
}

describe('Settings Dashboard: Navigation, 5 Sections, Persistence, Redaction, and Strict Pricing', () => {
  it('renders permanent Settings nav item in App alongside CTF Agent, Challenges, Assistant, and History', () => {
    const html = renderToStaticMarkup(React.createElement(App));
    assert.match(html, />CTF Agent</);
    assert.match(html, />Challenges</);
    assert.match(html, />Assistant</);
    assert.match(html, />History</);
    assert.match(html, />Settings</);
    assert.match(html, />New Challenge</);
    assert.doesNotMatch(html, />Projects</);
    assert.doesNotMatch(html, />Technical Details</);
    assert.doesNotMatch(html, />New Task</);
  });

  it('renders all 5 Settings sections, masks secrets, and never classifies undocumented pricing as Verified Free', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-settings-ssr-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
      const secretOpenRouter = 'sk-or-v1-supersecret-openrouter-99999';
      const secretOpenCode = 'oc-supersecret-password-88888';
      const secretTerminal = 'term-supersecret-token-77777';

      const report = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: {
          NODE_ENV: 'development',
          CLOUD_SHELL: 'true',
          DATA_DIR: './data',
          OPENROUTER_API_KEY: secretOpenRouter,
          OPENCODE_ENABLED: 'true',
          OPENCODE_SERVER_URL: 'http://127.0.0.1:4096',
          OPENCODE_PASSWORD: secretOpenCode,
          TERMINAL_ACCESS_TOKEN: secretTerminal,
          ALLOW_PAID_MODEL_EXECUTION: 'false',
          MAX_USD_BUDGET_PER_RUN: '0',
          MAX_MODEL_CALLS_PER_RUN: '8',
          OPENROUTER_DEFAULT_MODEL: 'auto',
        },
        writeEnvFile: false,
        hostDetectorOptions: {
          platform: 'linux',
          env: { CLOUD_SHELL: 'true' },
          readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
          readProcVersion: async () => 'Linux version 6.1.0-cloud-amd64 #1 SMP',
          checkPathExists: async (p) => p === '/google/devshell',
          probeBinary: async (bin) => bin === 'python3' || bin === 'bash',
        },
      });

      const modelsCatalogue: ModelsCatalogueResponse = {
        models: [
          {
            id: 'verified/zero-model:free',
            providerId: 'openrouter',
            displayName: 'Verified Zero Model',
            tier: 'free',
            isFree: true,
            pricing: {
              prompt: '0',
              completion: '0',
              promptPerMillionUsd: 0,
              completionPerMillionUsd: 0,
            },
            contextLength: 32768,
            capabilities: ['triage', 'reasoning'],
            enabled: true,
            notes: '',
          },
          {
            id: 'mystery/undocumented-model:free',
            providerId: 'openrouter',
            displayName: 'Undocumented Pricing Model',
            tier: 'free',
            isFree: true, // Even if upstream flags :free without documented pricing!
            contextLength: 32768,
            capabilities: ['reasoning'],
            enabled: true,
            notes: '',
          },
          {
            id: 'paid/pro-model',
            providerId: 'openrouter',
            displayName: 'Paid Pro Model',
            tier: 'paid',
            isFree: false,
            pricing: {
              prompt: '0.0000025',
              completion: '0.00001',
              promptPerMillionUsd: 2.5,
              completionPerMillionUsd: 10,
            },
            contextLength: 128000,
            capabilities: ['coding', 'reasoning'],
            enabled: true,
            notes: '',
          },
        ],
        totalCount: 3,
        filteredCount: 3,
        limit: 60,
        offset: 0,
        freeOnlyDefault: true,
        lastUpdatedAt: '2026-12-19T00:00:00.000Z',
        stale: false,
        providers: [],
      };

      const html = renderToStaticMarkup(
        React.createElement(SettingsView, {
          config: report,
          loading: false,
          validating: false,
          error: null,
          onRetry: () => {},
          onRevalidate: () => {},
          modelsCatalogue,
        })
      );

      // All 5 sections present
      assert.match(html, /id="settings-openrouter"/);
      assert.match(html, /id="settings-runtime"/);
      assert.match(html, /id="settings-integrations"/);
      assert.match(html, /id="settings-models"/);
      assert.match(html, /id="settings-execution"/);
      assert.match(html, /id="settings-general"/);

      // External OpenCode user configuration fields must NOT be present
      assert.equal(html.includes('id="opencode-server-url"'), false);
      assert.equal(html.includes('id="opencode-password"'), false);
      assert.equal(html.includes('id="opencode-cli-path"'), false);
      assert.equal(html.includes('id="opencode-model"'), false);

      // Preserved headings
      assert.match(html, /Environment &amp; Terminal Settings/);
      assert.match(html, /Terminal Security Configuration/);
      assert.match(html, /Cloud Shell &amp; Linux Execution Environment/);
      assert.match(html, /Model Provider Configuration/);

      // Strict pricing classification: verified zero is Verified Free, missing pricing is Unpriced (Undocumented)
      assert.match(html, /Verified Free/);
      assert.match(html, /Unpriced \(Undocumented\)/);
      assert.match(html, /\$0\.00 \/ \$0\.00 per 1M/);
      assert.match(html, /\$2\.50 \/ \$10\.00 per 1M/);
      assert.match(html, /Not documented/);

      // Zero raw secrets rendered
      assert.equal(html.includes(secretOpenRouter), false);
      assert.equal(html.includes(secretOpenCode), false);
      assert.equal(html.includes(secretTerminal), false);
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('persists OpenRouter key, OpenCode config, and Models/Budget safely with empty-secret preservation and live test probes', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-settings-dash-'));
    const prevEnvValues = {
      ALLOW_PAID_MODEL_EXECUTION: process.env.ALLOW_PAID_MODEL_EXECUTION,
      MAX_USD_BUDGET_PER_RUN: process.env.MAX_USD_BUDGET_PER_RUN,
      MAX_MODEL_CALLS_PER_RUN: process.env.MAX_MODEL_CALLS_PER_RUN,
    };

    // Mock OpenCode HTTP server requiring HTTP Basic Auth (opencode:correct-oc-pass)
    const mockOpenCode = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? '';
      const expected = `Basic ${Buffer.from('opencode:correct-oc-pass').toString('base64')}`;
      if (auth !== expected) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, version: '2.5.1' }));
    });
    await new Promise<void>((resolve) => mockOpenCode.listen(0, '127.0.0.1', () => resolve()));
    const ocAddr = mockOpenCode.address();
    assert.ok(ocAddr && typeof ocAddr === 'object');
    const mockOpenCodeUrl = `http://127.0.0.1:${ocAddr.port}`;

    await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
    const isolatedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      DATA_DIR: './data',
      TERMINAL_AUTH_REQUIRED: 'false',
    };

    await initializeEnvironmentConfig({
      rootDir: tmpProject,
      env: isolatedEnv,
      writeEnvFile: true,
    });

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
      authToken: 'test-settings-token-0123456789abcdef',
      authRequired: false,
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
      const base = `http://127.0.0.1:${addr.port}/api/system`;

      // 1. Cross-origin mutation rejected with 403
      const evilRes = await fetch(`${base}/config/models-budget`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ freeOnly: false }),
      });
      assert.equal(evilRes.status, 403);

      // 2. OpenRouter key rejects empty string
      const emptyKeyRes = await fetch(`${base}/config/openrouter/key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: '   ' }),
      });
      assert.equal(emptyKeyRes.status, 400);

      // 3. Save OpenRouter key -> persists to .env and never echoes raw key
      const testKey = 'sk-or-v1-test-redaction-key-abcdef';
      const saveKeyRes = await fetch(`${base}/config/openrouter/key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: testKey }),
      });
      assert.equal(saveKeyRes.status, 200);
      const saveKeyText = await saveKeyRes.text();
      assert.equal(saveKeyText.includes(testKey), false);
      const saveKeyJson = JSON.parse(saveKeyText) as { ok: boolean; persistedToEnv: boolean };
      assert.equal(saveKeyJson.ok, true);
      assert.equal(saveKeyJson.persistedToEnv, true);
      assert.equal(isolatedEnv.OPENROUTER_API_KEY, testKey);

      const dotEnvAfterKey = parseDotEnv(
        await fs.readFile(path.join(tmpProject, '.env'), 'utf-8')
      );
      assert.equal(dotEnvAfterKey.OPENROUTER_API_KEY, testKey);

      // Clear OpenRouter key
      const delKeyRes = await fetch(`${base}/config/openrouter/key`, { method: 'DELETE' });
      assert.equal(delKeyRes.status, 200);
      assert.equal(isolatedEnv.OPENROUTER_API_KEY, undefined);

      // 4. OpenCode config saves password, preserves it on empty input, clears only on clearPassword: true
      const ocSave1 = await fetch(`${base}/config/opencode`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          serverUrl: mockOpenCodeUrl,
          password: 'correct-oc-pass',
          model: 'anthropic/claude-sonnet',
          cliPath: '/usr/local/bin/opencode',
        }),
      });
      assert.equal(ocSave1.status, 200);
      const ocSave1Text = await ocSave1.text();
      assert.equal(ocSave1Text.includes('correct-oc-pass'), false);
      assert.equal(isolatedEnv.OPENCODE_PASSWORD, 'correct-oc-pass');

      // Update model with empty password -> MUST keep existing password!
      const ocSave2 = await fetch(`${base}/config/opencode`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          serverUrl: mockOpenCodeUrl,
          password: '',
          model: 'openai/gpt-4.1',
          cliPath: '/usr/local/bin/opencode',
        }),
      });
      assert.equal(ocSave2.status, 200);
      assert.equal(isolatedEnv.OPENCODE_PASSWORD, 'correct-oc-pass');
      assert.equal(isolatedEnv.OPENCODE_MODEL, 'openai/gpt-4.1');

      // Test draft OpenCode wrong password -> 401 message, does not overwrite saved password
      const ocTestBad = await fetch(`${base}/config/opencode/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverUrl: mockOpenCodeUrl, password: 'wrong-password' }),
      });
      assert.equal(ocTestBad.status, 200);
      const ocTestBadJson = (await ocTestBad.json()) as { ok: boolean; message: string };
      assert.equal(ocTestBadJson.ok, false);
      assert.match(ocTestBadJson.message, /401/);
      assert.equal(ocTestBadJson.message.includes('wrong-password'), false);
      assert.equal(isolatedEnv.OPENCODE_PASSWORD, 'correct-oc-pass');

      // Test OpenCode with saved password -> 200 OK v2.5.1
      const ocTestGood = await fetch(`${base}/config/opencode/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverUrl: mockOpenCodeUrl }),
      });
      assert.equal(ocTestGood.status, 200);
      const ocTestGoodJson = (await ocTestGood.json()) as { ok: boolean; message: string };
      assert.equal(ocTestGoodJson.ok, true);
      assert.match(ocTestGoodJson.message, /v2\.5\.1/);

      // Clear password explicitly
      const ocClear = await fetch(`${base}/config/opencode`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          serverUrl: mockOpenCodeUrl,
          clearPassword: true,
        }),
      });
      assert.equal(ocClear.status, 200);
      assert.equal(isolatedEnv.OPENCODE_PASSWORD, undefined);

      // 5. Model & Spending budget bounds + persistence + simulated restart
      const badBudget = await fetch(`${base}/config/models-budget`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxUsdBudgetPerRun: 999 }),
      });
      assert.equal(badBudget.status, 400);

      const badCalls = await fetch(`${base}/config/models-budget`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxModelCallsPerRun: 100 }),
      });
      assert.equal(badCalls.status, 400);

      const goodBudget = await fetch(`${base}/config/models-budget`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          freeOnly: false,
          maxUsdBudgetPerRun: 1.5,
          maxModelCallsPerRun: 14,
          defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
        }),
      });
      assert.equal(goodBudget.status, 200);
      const goodBudgetJson = (await goodBudget.json()) as {
        ok: boolean;
        persistedToEnv: boolean;
        report: SystemConfigurationReport;
      };
      assert.equal(goodBudgetJson.ok, true);
      assert.equal(goodBudgetJson.persistedToEnv, true);
      assert.equal(getVarValue(goodBudgetJson.report, 'ALLOW_PAID_MODEL_EXECUTION'), 'true');
      assert.equal(getVarValue(goodBudgetJson.report, 'MAX_USD_BUDGET_PER_RUN'), '1.5');
      assert.equal(getVarValue(goodBudgetJson.report, 'MAX_MODEL_CALLS_PER_RUN'), '14');
      assert.equal(
        getVarValue(goodBudgetJson.report, 'OPENROUTER_DEFAULT_MODEL'),
        'meta-llama/llama-3.3-70b-instruct:free'
      );

      // Verify AgentRunManager picks up the live process.env limits immediately
      process.env.ALLOW_PAID_MODEL_EXECUTION = isolatedEnv.ALLOW_PAID_MODEL_EXECUTION;
      process.env.MAX_USD_BUDGET_PER_RUN = isolatedEnv.MAX_USD_BUDGET_PER_RUN;
      process.env.MAX_MODEL_CALLS_PER_RUN = isolatedEnv.MAX_MODEL_CALLS_PER_RUN;
      const runManager = new AgentRunManager(path.join(tmpProject, 'data'));
      const limits = runManager.getDefaultRunLimits();
      assert.equal(limits.allowPaidTiers, true);
      assert.equal(limits.maxUsdBudgetPerRun, 1.5);
      assert.equal(limits.maxModelCallsPerRun, 14);

      // Simulate restart with fresh env reading from .env
      const restartedEnv: NodeJS.ProcessEnv = { NODE_ENV: 'development' };
      const restartedReport = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: restartedEnv,
        writeEnvFile: false,
      });
      assert.equal(getVarValue(restartedReport, 'ALLOW_PAID_MODEL_EXECUTION'), 'true');
      assert.equal(getVarValue(restartedReport, 'MAX_USD_BUDGET_PER_RUN'), '1.5');
      assert.equal(getVarValue(restartedReport, 'MAX_MODEL_CALLS_PER_RUN'), '14');
      assert.equal(
        getVarValue(restartedReport, 'OPENROUTER_DEFAULT_MODEL'),
        'meta-llama/llama-3.3-70b-instruct:free'
      );
    } finally {
      if (prevEnvValues.ALLOW_PAID_MODEL_EXECUTION === undefined) {
        delete process.env.ALLOW_PAID_MODEL_EXECUTION;
      } else {
        process.env.ALLOW_PAID_MODEL_EXECUTION = prevEnvValues.ALLOW_PAID_MODEL_EXECUTION;
      }
      if (prevEnvValues.MAX_USD_BUDGET_PER_RUN === undefined) {
        delete process.env.MAX_USD_BUDGET_PER_RUN;
      } else {
        process.env.MAX_USD_BUDGET_PER_RUN = prevEnvValues.MAX_USD_BUDGET_PER_RUN;
      }
      if (prevEnvValues.MAX_MODEL_CALLS_PER_RUN === undefined) {
        delete process.env.MAX_MODEL_CALLS_PER_RUN;
      } else {
        process.env.MAX_MODEL_CALLS_PER_RUN = prevEnvValues.MAX_MODEL_CALLS_PER_RUN;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => mockOpenCode.close(() => resolve()));
      await terminalSvc.shutdown();
      await fs.rm(tmpProject, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
