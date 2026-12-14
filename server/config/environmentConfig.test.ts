import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { App } from '../../src/App.js';
import { SettingsView } from '../../src/components/SettingsView.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { createCompetitionNetworkPolicy, createOfflineNetworkPolicy } from '../terminal/networkPolicy.js';
import { DEFAULT_TERMINAL_RESOURCE_LIMITS, SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { Wsl2SandboxDriver } from '../terminal/drivers/Wsl2SandboxDriver.js';
import {
  initializeEnvironmentConfig,
  parseDotEnv,
  SECRET_MASK,
  validateEnvironmentConfig,
} from './environmentConfig.js';
import {
  detectWslEnvironment,
  parseWslListVerbose,
  toWslMountPath,
} from './wslDetector.js';

describe('Automatic Environment Config & WSL2 Ubuntu Integration', () => {
  it('parses UTF-16LE wsl.exe -l -v output and converts Windows/UNC paths to WSL mounts', () => {
    const rawUtf16Padded = [
      '  NAME            STATE           VERSION',
      '* Ubuntu-24.04    Running         2',
      '  docker-desktop  Stopped         2',
      '  Legacy-Distro   Stopped         1',
    ]
      .join('\r\n')
      .split('')
      .join('\u0000');

    const distros = parseWslListVerbose(rawUtf16Padded);
    assert.equal(distros.length, 3);
    assert.deepEqual(distros[0], {
      name: 'Ubuntu-24.04',
      state: 'Running',
      version: 2,
      isDefault: true,
      isUbuntu: true,
    });
    assert.equal(distros[1].isUbuntu, false);
    assert.equal(distros[2].version, 1);

    assert.equal(
      toWslMountPath('C:\\Users\\Alice\\picoctf-agent-lab\\data\\workspaces'),
      '/mnt/c/Users/Alice/picoctf-agent-lab/data/workspaces'
    );
    assert.equal(
      toWslMountPath('\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\workspaces'),
      '/home/alice/workspaces'
    );
  });

  it('detects Windows + WSL2 + Ubuntu when available and handles non-WSL hosts cleanly', async () => {
    const winWslReport = await detectWslEnvironment({
      platform: 'win32',
      workspacePathHost: 'C:\\Lab\\data\\workspaces',
      env: {},
      execRunner: async (_cmd, args) => {
        if (args[0] === '-l' && args[1] === '-v') {
          return {
            stdout: '  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Running         2\r\n',
            stderr: '',
          };
        }
        if (args.includes('wslpath')) {
          return { stdout: '/mnt/c/Lab/data/workspaces\n', stderr: '' };
        }
        return {
          stdout: '__PICO_WSL_OK__\npython3=1\nfile=1\nstrings=1\nxxd=0\n',
          stderr: '',
        };
      },
    });

    assert.equal(winWslReport.windowsDetected, true);
    assert.equal(winWslReport.wsl2Detected, true);
    assert.equal(winWslReport.ubuntuDetected, true);
    assert.equal(winWslReport.selectedDistro, 'Ubuntu-24.04');
    assert.equal(winWslReport.workspacePathWsl, '/mnt/c/Lab/data/workspaces');
    assert.equal(winWslReport.backendValidated, true);
    assert.equal(winWslReport.utilities.python3, true);
    assert.equal(winWslReport.utilities.xxd, false);

    // Non-WSL Linux fallback report
    const linuxReport = await detectWslEnvironment({
      platform: 'linux',
      workspacePathHost: '/tmp/lab/workspaces',
      env: {},
      readProcVersion: async () => 'Linux version 4.19.0-gvisor #1 SMP',
      readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
      hostToolProbe: async () => ({ python3: true, file: true }),
    });

    assert.equal(linuxReport.windowsDetected, false);
    assert.equal(linuxReport.wsl2Detected, false);
    assert.equal(linuxReport.ubuntuDetected, false);
    assert.equal(linuxReport.backendValidated, false);
    assert.match(linuxReport.validationReason, /Debian GNU\/Linux 12/);
  });

  it('executes confined commands via Wsl2SandboxDriver with secret stripping and offline enforcement', async () => {
    const tmpWs = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-wsl-driver-'));
    try {
      await fs.mkdir(path.join(tmpWs, 'sub'), { recursive: true });
      const capturedSpecs: Array<{ executable: string; args: string[]; env: Record<string, string> }> = [];

      const driver = new Wsl2SandboxDriver(DEFAULT_TERMINAL_RESOURCE_LIMITS, {
        detectorOptions: {
          platform: 'win32',
          workspacePathHost: tmpWs,
          env: {},
          execRunner: async (_cmd, args) => {
            if (args[0] === '-l') {
              return {
                stdout: '  NAME STATE VERSION\n* Ubuntu Running 2\n',
                stderr: '',
              };
            }
            if (args.includes('wslpath')) {
              return { stdout: '/mnt/c/ws\n', stderr: '' };
            }
            return { stdout: '__PICO_WSL_OK__\npython3=1\n', stderr: '' };
          },
        },
        spawnExecutor: async (spec) => {
          capturedSpecs.push({ executable: spec.executable, args: spec.args, env: spec.env });
          const argScript = spec.args[spec.args.length - 1] ?? '';
          const match = argScript.match(/__PICO_WSL_CWD_([a-f0-9]+)__/);
          const nonce = match ? match[1] : '0000';
          return {
            exitCode: 0,
            stdout: `inside-wsl\n__PICO_WSL_CWD_${nonce}__:/workspace/sub\n`,
            stderr: '',
            timedOut: false,
            truncated: false,
          };
        },
      });

      assert.equal(await driver.isAvailable(), true);
      await assert.rejects(
        () =>
          driver.createSession(
            'chal_1',
            tmpWs,
            'local-dev',
            createCompetitionNetworkPolicy([{ host: 'example.com', port: 443, protocol: 'tcp' }])
          ),
        /offline network restriction/i
      );

      const session = await driver.createSession('chal_1', tmpWs, 'local-dev', createOfflineNetworkPolicy());

      // Offline network tool blocked
      const netOutcome = await driver.runCommand(session, 'curl https://example.com');
      assert.equal(netOutcome.exitCode, 126);
      assert.match(netOutcome.stderr, /Network restricted/i);

      // Regular command runs via wsl.exe with stripped secrets and tracks CWD
      const okOutcome = await driver.runCommand(session, 'cd sub && pwd');
      assert.equal(okOutcome.exitCode, 0);
      assert.equal(okOutcome.stdout.trim(), 'inside-wsl');
      assert.equal(okOutcome.virtualCwd, '/workspace/sub');
      assert.equal(capturedSpecs[0].executable, 'wsl.exe');
      assert.equal(capturedSpecs[0].env.WSLENV, '');
      assert.equal(capturedSpecs[0].env.OPENROUTER_API_KEY, undefined);
      assert.equal(capturedSpecs[0].env.TERMINAL_ACCESS_TOKEN, undefined);
    } finally {
      await fs.rm(tmpWs, { recursive: true, force: true });
    }
  });

  it('auto-selects wsl2-ubuntu in SandboxTerminalService when validated and keeps Docker disabled', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-wsl-svc-'));
    const prevDriver = process.env.TERMINAL_DRIVER;
    const prevDocker = process.env.ENABLE_DOCKER_SANDBOX;
    try {
      process.env.TERMINAL_DRIVER = 'auto';
      process.env.ENABLE_DOCKER_SANDBOX = 'false';

      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();

      const wslService = new SandboxTerminalService(store, tmpDir, path.join(tmpDir, 'workspaces'), {
        wslDetectorOptions: {
          platform: 'win32',
          env: {},
          execRunner: async (_cmd, args) => {
            if (args[0] === '-l') {
              return { stdout: '* Ubuntu-22.04 Running 2\n', stderr: '' };
            }
            if (args.includes('wslpath')) {
              return { stdout: '/mnt/c/workspaces\n', stderr: '' };
            }
            return { stdout: '__PICO_WSL_OK__\npython3=1\nfile=1\n', stderr: '' };
          },
        },
      });
      await wslService.init();

      const status = wslService.getStatus();
      assert.equal(status.activeDriver, 'wsl2-ubuntu');
      assert.equal(status.containerRuntimeAvailable, false);
      assert.equal(status.aiCommandExecutionEnabled, false);
      assert.equal(status.wsl?.selectedDistro, 'Ubuntu-22.04');
      await wslService.shutdown();
    } finally {
      if (prevDriver === undefined) delete process.env.TERMINAL_DRIVER;
      else process.env.TERMINAL_DRIVER = prevDriver;
      if (prevDocker === undefined) delete process.env.ENABLE_DOCKER_SANDBOX;
      else process.env.ENABLE_DOCKER_SANDBOX = prevDocker;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-configures .env safely, preserves existing secrets, validates errors, and exposes zero secrets via HTTP/UI', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-env-config-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), 'node_modules/\n.env\n', 'utf-8');
      await fs.writeFile(
        path.join(tmpProject, '.env.example'),
        'DATA_DIR=./data\nTERMINAL_ACCESS_TOKEN=\nOPENROUTER_API_KEY=\n',
        'utf-8'
      );

      const isolatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        APP_URL: 'https://preview.example.run.app/subpath',
      };

      const firstReport = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: isolatedEnv,
        writeEnvFile: true,
        detectorOptions: {
          platform: 'linux',
          readProcVersion: async () => 'Linux 4.19',
          readOsRelease: async () => 'PRETTY_NAME="Debian 12"',
          hostToolProbe: async () => ({ python3: true }),
        },
      });

      assert.equal(firstReport.valid, true);
      assert.equal(firstReport.envFilePresent, true);
      assert.equal(firstReport.activeTerminalBackend, 'preview-sandbox');
      assert.equal(firstReport.securityInvariants.dockerDisabled, true);
      assert.equal(firstReport.securityInvariants.envGitIgnored, true);
      assert.equal(firstReport.securityInvariants.paidModelsDisabledByDefault, true);
      assert.equal(firstReport.securityInvariants.externalNetworkDisabledByDefault, true);
      assert.equal(firstReport.securityInvariants.secretsExposedToFrontend, false);

      // Generated local values verified on disk
      const writtenEnv = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
      assert.equal(writtenEnv.DATA_DIR, './data');
      assert.equal(writtenEnv.ENABLE_DOCKER_SANDBOX, 'false');
      assert.equal(writtenEnv.TERMINAL_DRIVER, 'preview-sandbox');
      assert.equal(writtenEnv.ALLOW_PAID_MODEL_EXECUTION, 'false');
      assert.equal(writtenEnv.MAX_USD_BUDGET_PER_RUN, '0');
      assert.match(writtenEnv.ALLOWED_WS_ORIGINS, /https:\/\/preview\.example\.run\.app/);
      assert.match(writtenEnv.TERMINAL_ACCESS_TOKEN, /^[a-f0-9]{64}$/);

      // Ensure secrets are NOT invented
      assert.equal(writtenEnv.OPENROUTER_API_KEY ?? '', '');
      assert.equal(writtenEnv.OPENCODE_PASSWORD ?? '', '');

      const generatedToken = writtenEnv.TERMINAL_ACCESS_TOKEN;

      // Second run with user secrets present must preserve existing credentials AND never leak them
      const secretOpenRouter = 'sk-or-v1-SECRET-DO-NOT-EXPOSE-999';
      const secretOpenCode = 'opencode-SECRET-DO-NOT-EXPOSE-888';
      const secondEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        OPENROUTER_API_KEY: secretOpenRouter,
        OPENCODE_PASSWORD: secretOpenCode,
      };
      const secondReport = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: secondEnv,
        writeEnvFile: true,
        detectorOptions: {
          platform: 'linux',
          readProcVersion: async () => 'Linux 4.19',
          readOsRelease: async () => 'PRETTY_NAME="Debian 12"',
          hostToolProbe: async () => ({ python3: true }),
        },
      });

      assert.equal(secondEnv.TERMINAL_ACCESS_TOKEN, generatedToken);
      const serialized = JSON.stringify(secondReport);
      assert.doesNotMatch(serialized, new RegExp(generatedToken));
      assert.doesNotMatch(serialized, new RegExp(secretOpenRouter));
      assert.doesNotMatch(serialized, new RegExp(secretOpenCode));

      const openRouterVar = secondReport.variables.find((v) => v.key === 'OPENROUTER_API_KEY');
      assert.equal(openRouterVar?.status, 'detected');
      assert.equal(openRouterVar?.displayValue, SECRET_MASK);

      // Invalid configuration diagnostic detection
      const invalidReport = await validateEnvironmentConfig({
        rootDir: tmpProject,
        env: {
          NODE_ENV: 'production',
          DATA_DIR: './data',
          OPENROUTER_CACHE_TTL_MS: 'invalid',
          ALLOW_PAID_MODEL_EXECUTION: 'false',
          MAX_USD_BUDGET_PER_RUN: '-10',
          ENABLE_DOCKER_SANDBOX: 'false',
          TERMINAL_DRIVER: 'preview-sandbox',
          TERMINAL_AUTH_REQUIRED: 'false',
          TERMINAL_NETWORK_MODE: 'offline',
          TERMINAL_COMPETITION_MODE_ENABLED: 'false',
          TERMINAL_REQUIRE_WS_ORIGIN: 'true',
          ALLOWED_WS_ORIGINS: 'not-a-url',
        },
        wslReportOverride: firstReport.wsl,
      });
      assert.equal(invalidReport.valid, false);
      assert.ok(invalidReport.diagnostics.some((d) => d.code === 'AUTH_DISABLED_IN_PRODUCTION'));
      assert.ok(invalidReport.diagnostics.some((d) => d.code === 'INVALID_CACHE_TTL'));

      // HTTP /api/system/config endpoint verification + SettingsView + App navbar SSR verification
      const store = new JsonFileChallengeStore(path.join(tmpProject, 'data'));
      await store.init();
      const registry = new ProviderRegistry();
      const terminalSvc = new SandboxTerminalService(store, path.join(tmpProject, 'data'), path.join(tmpProject, 'data', 'workspaces'));
      await terminalSvc.init();

      const app = express();
      app.use(express.json());
      app.use(
        '/api/system',
        createSystemRouter(store, registry, terminalSvc.getPolicy(), {
          terminalService: terminalSvc,
          accessController: new TerminalAccessController({ authRequired: false, nodeEnv: 'test' }),
          rootDir: tmpProject,
        })
      );
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/system/config`);
        assert.equal(res.status, 200);
        const bodyText = await res.text();
        assert.doesNotMatch(bodyText, new RegExp(generatedToken));
        const parsed = JSON.parse(bodyText);
        assert.equal(parsed.securityInvariants.secretsExposedToFrontend, false);

        // Render SettingsView & App navbar
        const settingsHtml = renderToStaticMarkup(
          React.createElement(SettingsView, {
            config: secondReport,
            loading: false,
            validating: false,
            error: null,
            onRetry: () => {},
            onRevalidate: () => {},
          })
        );
        assert.match(settingsHtml, /Environment &amp; Terminal Settings/);
        assert.match(settingsHtml, /WSL2 \+ Ubuntu Terminal Detection/);
        assert.match(settingsHtml, /OPENROUTER_API_KEY/);
        assert.match(settingsHtml, /TERMINAL_ACCESS_TOKEN/);
        assert.doesNotMatch(settingsHtml, new RegExp(generatedToken));
        assert.doesNotMatch(settingsHtml, new RegExp(secretOpenRouter));

        const appHtml = renderToStaticMarkup(React.createElement(App));
        assert.match(appHtml, />Settings</);
      } finally {
        await terminalSvc.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true });
    }
  });
});
