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
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { categorizeToolStatuses } from '../terminal/toolAvailability.js';
import {
  initializeEnvironmentConfig,
  parseDotEnv,
  SECRET_MASK,
  validateEnvironmentConfig,
} from './environmentConfig.js';
import { detectHostEnvironment } from './hostEnvironmentDetector.js';

describe('Cloud Shell & Linux Host Environment Detection and Config Security', () => {
  it('distinguishes Google Cloud Shell, Container, Native Ubuntu, Generic Linux, and Windows hosts truthfully', async () => {
    const cloudShell = await detectHostEnvironment({
      platform: 'linux',
      arch: 'x64',
      env: { CLOUD_SHELL: 'true', DEVSHELL_PROJECT_ID: 'picoctf-lab-proj' },
      dataDir: '/home/alice/picoctf-agent-lab/data',
      readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
      readProcVersion: async () => 'Linux version 6.1.0-cloud-amd64 #1 SMP',
      checkPathExists: async (p) => p === '/google/devshell',
      probeBinary: async (bin) => bin === 'bash' || bin === 'python3',
    });

    assert.equal(cloudShell.environment, 'cloud-shell');
    assert.equal(cloudShell.isCloudShell, true);
    assert.equal(cloudShell.isContainer, false);
    assert.equal(cloudShell.isWindows, false);
    assert.equal(cloudShell.recommendedDriver, 'cloud-shell-process');
    assert.equal(cloudShell.workspaceRoot, '/home/alice/picoctf-agent-lab/data/workspaces');
    assert.doesNotMatch(cloudShell.workspaceRoot, /^\/mnt\/c/);
    assert.match(cloudShell.displayName, /Google Cloud Shell/);
    assert.match(cloudShell.osRelease, /Debian GNU\/Linux 12/);
    assert.equal(cloudShell.isolation.level, 'workspace-confined-process');
    assert.equal(cloudShell.isolation.osSandboxed, false);
    assert.ok(cloudShell.isolation.limitations.some((l) => /OS-level kernel|chroot/i.test(l)));

    // Generic Linux (e.g., Debian host outside Cloud Shell / container)
    const genericLinux = await detectHostEnvironment({
      platform: 'linux',
      arch: 'x64',
      env: {},
      dataDir: '/srv/ctf/data/workspaces',
      readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
      readProcVersion: async () => 'Linux version 6.1.0-amd64 #1 SMP',
      checkPathExists: async () => false,
      probeBinary: async (bin) => bin === 'python3',
    });
    assert.equal(genericLinux.environment, 'generic-linux');
    assert.equal(genericLinux.isCloudShell, false);
    assert.equal(genericLinux.recommendedDriver, 'linux-process');
    // Handles dataDir that already ends in "workspaces" without duplicating "/workspaces/workspaces"
    assert.equal(genericLinux.workspaceRoot, '/srv/ctf/data/workspaces');

    // Container / Cloud Run / gVisor detection
    const containerHost = await detectHostEnvironment({
      platform: 'linux',
      arch: 'x64',
      env: { K_SERVICE: 'picoctf-preview' },
      dataDir: '/app/data',
      readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
      readProcVersion: async () => 'Linux version 4.4.0-gvisor #1 SMP',
      checkPathExists: async (p) => p === '/.dockerenv',
      probeBinary: async (bin) => bin === 'python3',
    });
    assert.equal(containerHost.environment, 'container');
    assert.equal(containerHost.isContainer, true);
    assert.equal(containerHost.isolation.osSandboxed, true);
    assert.equal(containerHost.isolation.level, 'workspace-confined-process');

    // Native Ubuntu
    const nativeUbuntu = await detectHostEnvironment({
      platform: 'linux',
      arch: 'x64',
      env: {},
      dataDir: '/home/bob/data',
      readOsRelease: async () => 'PRETTY_NAME="Ubuntu 24.04 LTS"',
      readProcVersion: async () => 'Linux version 6.8.0-generic #1 SMP',
      checkPathExists: async () => false,
      probeBinary: async (bin) => bin === 'python3',
    });
    assert.equal(nativeUbuntu.environment, 'native-ubuntu');
    assert.equal(nativeUbuntu.isUbuntu, true);

    // Windows fallback (never falsely reports WSL2)
    const winHost = await detectHostEnvironment({
      platform: 'win32',
      arch: 'x64',
      env: {},
      dataDir: 'C:\\ctf\\data',
      probeBinary: async () => false,
    });
    assert.equal(winHost.environment, 'windows');
    assert.equal(winHost.isWindows, true);
    assert.equal(winHost.recommendedDriver, 'preview-sandbox');
    assert.equal(winHost.isolation.level, 'virtual-sandbox');
  });

  it('auto-selects cloud-shell-process in SandboxTerminalService under Cloud Shell and categorizes CTF tools accurately', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-cs-svc-'));
    const prevDriver = process.env.TERMINAL_DRIVER;
    const prevDocker = process.env.ENABLE_DOCKER_SANDBOX;
    const prevCloudShell = process.env.CLOUD_SHELL;
    try {
      process.env.TERMINAL_DRIVER = 'auto';
      process.env.ENABLE_DOCKER_SANDBOX = 'false';
      process.env.CLOUD_SHELL = 'true';

      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();

      const svc = new SandboxTerminalService(store, tmpDir, path.join(tmpDir, 'workspaces'));
      await svc.init();

      const status = svc.getStatus();
      if (process.platform === 'linux') {
        assert.ok(
          status.activeDriver === 'cloud-shell-process' ||
            status.activeDriver === 'linux-process'
        );
        assert.equal(status.executesHostCommands, true);
      }
      assert.equal(status.containerRuntimeAvailable, false);
      assert.equal(status.aiCommandExecutionEnabled, false);
      assert.ok(status.toolSummary);
      assert.equal(
        status.toolSummary.total,
        status.toolSummary.installedCount +
          status.toolSummary.missingCount +
          status.toolSummary.disabledCount
      );

      // Verify missing tools are categorized accurately with manual install hint (never faked)
      const categorized = categorizeToolStatuses([
        {
          name: 'file',
          category: 'File Analysis',
          description: 'Detect file type',
          hostInstalled: true,
          availableInActiveDriver: true,
          status: 'installed',
          availabilityNote: 'Installed in Cloud Shell',
        },
        {
          name: 'xxd',
          category: 'File Analysis',
          description: 'Hex dump',
          hostInstalled: false,
          availableInActiveDriver: false,
          status: 'missing',
          availabilityNote: 'Not found in PATH',
          installHint: 'sudo apt-get install -y xxd',
        },
      ]);
      assert.equal(categorized.installedCount, 1);
      assert.equal(categorized.missingCount, 1);
      assert.match(categorized.installCommandHint ?? '', /sudo apt-get install -y xxd/);

      await svc.shutdown();
    } finally {
      if (prevDriver === undefined) delete process.env.TERMINAL_DRIVER;
      else process.env.TERMINAL_DRIVER = prevDriver;
      if (prevDocker === undefined) delete process.env.ENABLE_DOCKER_SANDBOX;
      else process.env.ENABLE_DOCKER_SANDBOX = prevDocker;
      if (prevCloudShell === undefined) delete process.env.CLOUD_SHELL;
      else process.env.CLOUD_SHELL = prevCloudShell;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-configures .env cleanly for Cloud Shell, masks secrets, detects invalid config, and renders SettingsView without WSL2', async () => {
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
        CLOUD_SHELL: 'true',
        DEVSHELL_PROJECT_ID: 'my-cloud-shell',
        APP_URL: 'https://preview.example.run.app/subpath',
      };

      const firstReport = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: isolatedEnv,
        writeEnvFile: true,
        hostDetectorOptions: {
          platform: 'linux',
          arch: 'x64',
          env: isolatedEnv,
          readProcVersion: async () => 'Linux 6.1.0-cloud',
          readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
          checkPathExists: async (p) => p === '/google/devshell',
          probeBinary: async (bin) => bin === 'bash' || bin === 'python3',
        },
      });

      assert.equal(firstReport.valid, true);
      assert.equal(firstReport.envFilePresent, true);
      assert.equal(firstReport.hostEnvironment.environment, 'cloud-shell');
      assert.equal(firstReport.activeTerminalBackend, 'cloud-shell-process');
      assert.equal(firstReport.nodeVersion, process.version);
      assert.ok(firstReport.workspaceRoot.endsWith(path.join('data', 'workspaces')));
      assert.equal(firstReport.securityInvariants.dockerDisabled, true);
      assert.equal(firstReport.securityInvariants.envGitIgnored, true);
      assert.equal(firstReport.securityInvariants.paidModelsDisabledByDefault, true);
      assert.equal(firstReport.securityInvariants.externalNetworkDisabledByDefault, true);
      assert.equal(firstReport.securityInvariants.secretsExposedToFrontend, false);

      // Generated local values verified on disk (zero WSL vars written)
      const writtenEnv = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
      assert.equal(writtenEnv.DATA_DIR, './data');
      assert.equal(writtenEnv.ENABLE_DOCKER_SANDBOX, 'false');
      assert.equal(writtenEnv.TERMINAL_DRIVER, 'cloud-shell-process');
      assert.equal(writtenEnv.ALLOW_PAID_MODEL_EXECUTION, 'false');
      assert.equal(writtenEnv.MAX_USD_BUDGET_PER_RUN, '0');
      assert.equal('WSL_DISTRO_NAME' in writtenEnv, false);
      assert.equal('WSL_WORKSPACE_ROOT' in writtenEnv, false);
      assert.match(writtenEnv.ALLOWED_WS_ORIGINS, /https:\/\/preview\.example\.run\.app/);
      assert.match(writtenEnv.TERMINAL_ACCESS_TOKEN, /^[a-f0-9]{64}$/);

      const generatedToken = writtenEnv.TERMINAL_ACCESS_TOKEN;

      // Second run with secrets preserves existing credentials AND masks them
      const secretOpenRouter = 'sk-or-v1-SECRET-DO-NOT-EXPOSE-999';
      const secretOpenCode = 'opencode-SECRET-DO-NOT-EXPOSE-888';
      const secondEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'development',
        CLOUD_SHELL: 'true',
        OPENROUTER_API_KEY: secretOpenRouter,
        OPENCODE_PASSWORD: secretOpenCode,
      };
      const secondReport = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: secondEnv,
        writeEnvFile: true,
        hostDetectorOptions: {
          platform: 'linux',
          env: secondEnv,
          readProcVersion: async () => 'Linux 6.1',
          readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
          probeBinary: async (bin) => bin === 'python3',
        },
      });

      assert.equal(secondEnv.TERMINAL_ACCESS_TOKEN, generatedToken);
      const serialized = JSON.stringify(secondReport);
      assert.doesNotMatch(serialized, new RegExp(generatedToken));
      assert.doesNotMatch(serialized, new RegExp(secretOpenRouter));
      assert.doesNotMatch(serialized, new RegExp(secretOpenCode));
      assert.doesNotMatch(serialized, /\/mnt\/c\//);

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
          TERMINAL_DRIVER: 'auto',
          TERMINAL_AUTH_REQUIRED: 'false',
          TERMINAL_NETWORK_MODE: 'offline',
          TERMINAL_COMPETITION_MODE_ENABLED: 'false',
          TERMINAL_REQUIRE_WS_ORIGIN: 'true',
          ALLOWED_WS_ORIGINS: 'not-a-url',
        },
      });
      assert.equal(invalidReport.valid, false);
      assert.ok(invalidReport.diagnostics.some((d) => d.code === 'AUTH_DISABLED_IN_PRODUCTION'));
      assert.ok(invalidReport.diagnostics.some((d) => d.code === 'INVALID_CACHE_TTL'));

      // HTTP /api/system/config endpoint verification + SettingsView & App navbar SSR
      const store = new JsonFileChallengeStore(path.join(tmpProject, 'data'));
      await store.init();
      const registry = new ProviderRegistry();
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
        assert.equal('wsl' in parsed, false);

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
        assert.match(settingsHtml, /Cloud Shell &amp; Linux Execution Environment/);
        assert.match(settingsHtml, /OPENROUTER_API_KEY/);
        assert.match(settingsHtml, /TERMINAL_ACCESS_TOKEN/);
        assert.doesNotMatch(settingsHtml, /WSL2|Detect WSL|WSL_DISTRO_NAME/);
        assert.doesNotMatch(settingsHtml, new RegExp(generatedToken));
        assert.doesNotMatch(settingsHtml, new RegExp(secretOpenRouter));

        const appHtml = renderToStaticMarkup(React.createElement(App));
        assert.match(appHtml, />Technical Details</);
      } finally {
        await terminalSvc.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true });
    }
  });

  it('applies agent-managed auto-assignment rules, preserves OpenCode v2.5.1 Basic Auth, leaves user secrets unfabricated, and never invents unreachable URLs', async () => {
    const tmpProject = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-assign-rules-'));
    try {
      await fs.writeFile(path.join(tmpProject, '.gitignore'), '.env\n', 'utf-8');
      await fs.writeFile(
        path.join(tmpProject, '.env.example'),
        'NODE_ENV=\nDATA_DIR=\nOPENROUTER_CACHE_TTL_MS=\nTERMINAL_DRIVER=\nEXECUTION_SERVICE_URL=\nEXECUTION_SERVICE_TOKEN=\nOPENCODE_ENABLED=\nOPENCODE_CLI_PATH=\nOPENCODE_SERVER_URL=\nOPENCODE_PASSWORD=\nOPENCODE_API_KEY=\nOPENROUTER_API_KEY=\n',
        'utf-8'
      );

      // Case 1: Runtime with OpenCode v2.5.1 CLI + verified OpenCode daemon + verified Cloud Shell execution service
      // Pre-existing OPENCODE_PASSWORD & OPENCODE_SERVER_URL must be preserved verbatim.
      const existingPassword = 'existing-opencode-basic-auth-pw';
      const existingServerUrl = 'https://opencode.example.internal:4096';
      const execServiceUrl = 'https://cloudshell-exec.example.run.app';
      const envCase1: NodeJS.ProcessEnv = {
        OPENCODE_PASSWORD: existingPassword,
        OPENCODE_SERVER_URL: existingServerUrl,
      };

      const report1 = await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: envCase1,
        writeEnvFile: true,
        hostDetectorOptions: {
          platform: 'linux',
          arch: 'x64',
          env: envCase1,
          readProcVersion: async () => 'Linux 6.1.0-cloud',
          readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
          checkPathExists: async (p) => p === '/google/devshell',
          probeBinary: async () => true,
        },
        probes: {
          probeOpenCode: async ({ existingServerUrl: passedUrl, password }) => {
            assert.equal(passedUrl, existingServerUrl);
            assert.equal(password, existingPassword);
            return {
              cliPath: '/usr/local/bin/opencode',
              cliVersion: '2.5.1',
              cliExecutableValid: true,
              serverUrl: existingServerUrl,
              serverHealthy: true,
              serverVersion: '2.5.1',
            };
          },
          probeExecutionService: async () => ({
            serviceUrl: execServiceUrl,
            report: {
              state: 'CONNECTED',
              configured: true,
              serviceUrl: execServiceUrl,
              driver: 'cloud-shell-process',
              driverDisplayName: 'Google Cloud Shell Linux Process',
              executesRealLinuxProcesses: true,
              runtimeOs: 'Debian GNU/Linux 12',
              platform: 'linux',
              arch: 'x64',
              nodeVersion: process.version,
              isCloudShell: true,
              isContainer: false,
              networkMode: 'offline',
              tools: [],
              isolation: {
                level: 'workspace-confined-process',
                osSandboxed: false,
                ptySupported: false,
                summary: 'Connected',
                enforcedControls: [],
                limitations: [],
              },
              statusDetail: 'Connected & verified',
              lastCheckedAt: new Date().toISOString(),
              latencyMs: 12,
              testExecutionOk: true,
            },
          }),
        },
      });

      assert.equal(report1.valid, true);
      assert.equal(envCase1.NODE_ENV, 'development');
      assert.equal(envCase1.DATA_DIR, './data');
      assert.equal(envCase1.OPENROUTER_CACHE_TTL_MS, '300000');
      assert.equal(envCase1.OPENCODE_CLI_PATH, '/usr/local/bin/opencode');
      assert.equal(envCase1.OPENCODE_SERVER_URL, existingServerUrl);
      assert.equal(envCase1.OPENCODE_ENABLED, 'true');
      assert.equal(envCase1.OPENCODE_PASSWORD, existingPassword);
      assert.equal(envCase1.EXECUTION_SERVICE_URL, execServiceUrl);
      assert.equal(envCase1.TERMINAL_DRIVER, 'remote-sandbox');

      // Secrets must never be fabricated
      assert.equal(envCase1.OPENCODE_API_KEY, undefined);
      assert.equal(envCase1.OPENROUTER_API_KEY, undefined);
      assert.equal(envCase1.EXECUTION_SERVICE_TOKEN, undefined);

      // Existing OPENCODE_PASSWORD must remain untouched in .env and never leaked in report JSON
      const diskEnv = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
      assert.equal(diskEnv.NODE_ENV, 'development');
      assert.equal(diskEnv.OPENCODE_CLI_PATH, '/usr/local/bin/opencode');
      assert.equal(diskEnv.OPENCODE_SERVER_URL, existingServerUrl);
      assert.equal(diskEnv.OPENCODE_ENABLED, 'true');
      assert.equal(diskEnv.EXECUTION_SERVICE_URL, execServiceUrl);
      assert.equal(diskEnv.TERMINAL_DRIVER, 'remote-sandbox');
      assert.equal(diskEnv.OPENCODE_PASSWORD ?? '', '');
      assert.equal(diskEnv.OPENROUTER_API_KEY ?? '', '');
      assert.equal(diskEnv.OPENCODE_API_KEY ?? '', '');
      assert.equal(diskEnv.EXECUTION_SERVICE_TOKEN ?? '', '');

      const serialized1 = JSON.stringify(report1);
      assert.doesNotMatch(serialized1, new RegExp(existingPassword));

      const nodeEnvVar = report1.variables.find((v) => v.key === 'NODE_ENV');
      assert.equal(nodeEnvVar?.assignmentPolicy, 'agent_managed');
      assert.equal(nodeEnvVar?.status, 'automatically_configured');
      assert.equal(nodeEnvVar?.displayValue, 'development');

      const pwVar = report1.variables.find((v) => v.key === 'OPENCODE_PASSWORD');
      assert.equal(pwVar?.assignmentPolicy, 'user_managed');
      assert.equal(pwVar?.status, 'detected');
      assert.equal(pwVar?.displayValue, SECRET_MASK);

      const apiKeyVar = report1.variables.find((v) => v.key === 'OPENCODE_API_KEY');
      assert.equal(apiKeyVar?.assignmentPolicy, 'user_managed');
      assert.equal(apiKeyVar?.displayValue, null);
      assert.equal(apiKeyVar?.isSecret, true);

      // Re-running initialization when OPENCODE_PASSWORD is already saved in .env preserves it
      await fs.writeFile(
        path.join(tmpProject, '.env'),
        `NODE_ENV=development\nOPENCODE_PASSWORD=${existingPassword}\nOPENCODE_SERVER_URL=${existingServerUrl}\n`,
        'utf-8'
      );
      const envRerun: NodeJS.ProcessEnv = {};
      await initializeEnvironmentConfig({
        rootDir: tmpProject,
        env: envRerun,
        writeEnvFile: true,
        hostDetectorOptions: {
          platform: 'linux',
          env: envRerun,
          readProcVersion: async () => 'Linux 6.1',
          readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
          probeBinary: async () => true,
        },
        probes: {
          probeOpenCode: async () => ({}),
          probeExecutionService: async () => ({}),
        },
      });
      const diskEnvAfter = parseDotEnv(await fs.readFile(path.join(tmpProject, '.env'), 'utf-8'));
      assert.equal(diskEnvAfter.OPENCODE_PASSWORD, existingPassword);
      assert.equal(diskEnvAfter.OPENCODE_SERVER_URL, existingServerUrl);

      // Case 2: Runtime without OpenCode or Execution Service NEVER invents URLs or paths
      const tmpUnavailable = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-no-svc-'));
      try {
        await fs.writeFile(path.join(tmpUnavailable, '.gitignore'), '.env\n', 'utf-8');
        const envUnavailable: NodeJS.ProcessEnv = {
          K_SERVICE: 'ais-dev-preview-abc',
        };
        const reportUnavail = await initializeEnvironmentConfig({
          rootDir: tmpUnavailable,
          env: envUnavailable,
          writeEnvFile: false,
          hostDetectorOptions: {
            platform: 'linux',
            env: envUnavailable,
            readProcVersion: async () => 'Linux 4.4.0-gvisor',
            readOsRelease: async () => 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
            probeBinary: async () => false,
          },
          probes: {
            probeOpenCode: async () => ({}),
            probeExecutionService: async () => ({}),
          },
        });

        assert.equal(envUnavailable.NODE_ENV, 'development');
        assert.equal(envUnavailable.TERMINAL_DRIVER, 'linux-process');
        assert.equal(envUnavailable.OPENCODE_ENABLED, 'false');
        assert.equal(envUnavailable.OPENCODE_CLI_PATH, undefined);
        assert.equal(envUnavailable.OPENCODE_SERVER_URL, undefined);
        assert.equal(envUnavailable.EXECUTION_SERVICE_URL, undefined);

        const execVar = reportUnavail.variables.find((v) => v.key === 'EXECUTION_SERVICE_URL');
        assert.equal(execVar?.displayValue, null);
        assert.match(execVar?.diagnostic ?? '', /Not auto-assigned/i);

        const ocServerVar = reportUnavail.variables.find((v) => v.key === 'OPENCODE_SERVER_URL');
        assert.equal(ocServerVar?.displayValue, null);
        assert.match(ocServerVar?.diagnostic ?? '', /Not auto-assigned/i);

        // Invalid NODE_ENV detection
        const invalidNodeEnvReport = await validateEnvironmentConfig({
          rootDir: tmpUnavailable,
          env: {
            NODE_ENV: 'staging-invalid',
            DATA_DIR: './data',
            OPENROUTER_CACHE_TTL_MS: '300000',
            ALLOW_PAID_MODEL_EXECUTION: 'false',
            MAX_USD_BUDGET_PER_RUN: '0',
            ENABLE_DOCKER_SANDBOX: 'false',
            TERMINAL_DRIVER: 'linux-process',
            TERMINAL_AUTH_REQUIRED: 'false',
            TERMINAL_NETWORK_MODE: 'offline',
            TERMINAL_COMPETITION_MODE_ENABLED: 'false',
            TERMINAL_REQUIRE_WS_ORIGIN: 'true',
            ALLOWED_WS_ORIGINS: 'http://localhost:3000',
          },
        });
        assert.equal(invalidNodeEnvReport.valid, false);
        assert.ok(invalidNodeEnvReport.diagnostics.some((d) => d.code === 'INVALID_NODE_ENV'));
      } finally {
        await fs.rm(tmpUnavailable, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(tmpProject, { recursive: true, force: true });
    }
  });
});

