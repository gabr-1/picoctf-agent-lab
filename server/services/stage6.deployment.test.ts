import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { initializeEnvironmentConfig } from '../config/environmentConfig.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import {
  classifyOpenCodeConnectionMode,
  detectRuntimeEnvironment,
  OpenCodeService,
} from './OpenCodeService.js';

describe('Stage 6 — AI Studio Preview & Cloud Run Deployment Environment Architecture', () => {
  it('classifies connection modes correctly for local, remote, and unconfigured URLs', () => {
    // Local / loopback addresses
    assert.equal(classifyOpenCodeConnectionMode('http://127.0.0.1:4096'), 'local');
    assert.equal(classifyOpenCodeConnectionMode('http://localhost:4096'), 'local');
    assert.equal(classifyOpenCodeConnectionMode('http://localhost'), 'local');
    assert.equal(classifyOpenCodeConnectionMode('http://[::1]:4096'), 'local');
    assert.equal(classifyOpenCodeConnectionMode('http://app.localhost:4096'), 'local');

    // Remote addresses
    assert.equal(classifyOpenCodeConnectionMode('https://opencode-service.run.app'), 'remote');
    assert.equal(classifyOpenCodeConnectionMode('http://192.168.1.50:4096'), 'remote');
    assert.equal(classifyOpenCodeConnectionMode('https://opencode.internal.corp'), 'remote');

    // Unconfigured or invalid addresses
    assert.equal(classifyOpenCodeConnectionMode(''), 'unconfigured');
    assert.equal(classifyOpenCodeConnectionMode('   '), 'unconfigured');
    assert.equal(classifyOpenCodeConnectionMode(undefined), 'unconfigured');
    assert.equal(classifyOpenCodeConnectionMode('not-a-valid-url'), 'unconfigured');
  });

  it('detects runtime environment correctly across AI Studio preview, Cloud Run, Cloud Shell, and local', () => {
    const origKService = process.env.K_SERVICE;
    const origAisEnv = process.env.AIS_ENV;
    const origCloudShell = process.env.CLOUD_SHELL;
    const origDevshell = process.env.DEVSHELL_PROJECT_ID;

    try {
      // 1. AI Studio preview
      process.env.K_SERVICE = 'ais-dev-xvmddnqo7s5edea2jrv334';
      delete process.env.CLOUD_SHELL;
      delete process.env.DEVSHELL_PROJECT_ID;
      assert.equal(detectRuntimeEnvironment(), 'ai-studio-preview');

      // 2. Generic Cloud Run
      process.env.K_SERVICE = 'picoctf-agent-lab-prod';
      delete process.env.AIS_ENV;
      assert.equal(detectRuntimeEnvironment(), 'cloud-run');

      // 3. Google Cloud Shell
      delete process.env.K_SERVICE;
      delete process.env.AIS_ENV;
      process.env.CLOUD_SHELL = 'true';
      assert.equal(detectRuntimeEnvironment(), 'cloud-shell');

      // 4. Local machine
      delete process.env.CLOUD_SHELL;
      delete process.env.DEVSHELL_PROJECT_ID;
      assert.equal(detectRuntimeEnvironment(), 'local');
    } finally {
      if (origKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = origKService;
      if (origAisEnv === undefined) delete process.env.AIS_ENV;
      else process.env.AIS_ENV = origAisEnv;
      if (origCloudShell === undefined) delete process.env.CLOUD_SHELL;
      else process.env.CLOUD_SHELL = origCloudShell;
      if (origDevshell === undefined) delete process.env.DEVSHELL_PROJECT_ID;
      else process.env.DEVSHELL_PROJECT_ID = origDevshell;
    }
  });

  it('emits diagnostic warnings for missing credentials on remote servers and notices for AI Studio preview localhost', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-env-diag-'));
    try {
      // 1. Remote server with OPENCODE_ENABLED=true but missing OPENCODE_PASSWORD
      const remoteNoPasswordReport = await initializeEnvironmentConfig({
        rootDir: tmpDir,
        env: {
          OPENCODE_ENABLED: 'true',
          OPENCODE_SERVER_URL: 'https://opencode-service.a.run.app',
          OPENCODE_PASSWORD: '',
        },
        writeEnvFile: false,
      });

      const missingCredsDiag = remoteNoPasswordReport.diagnostics.find(
        (d) => d.code === 'MISSING_OPENCODE_REMOTE_CREDENTIALS'
      );
      assert.ok(missingCredsDiag, 'Should flag MISSING_OPENCODE_REMOTE_CREDENTIALS for remote server without password');
      assert.equal(missingCredsDiag.severity, 'warning');

      const passwordVar = remoteNoPasswordReport.variables.find((v) => v.key === 'OPENCODE_PASSWORD');
      assert.equal(passwordVar?.status, 'requires_user_input');

      // 2. Localhost server inside Cloud Run / AI Studio preview
      const localInPreviewReport = await initializeEnvironmentConfig({
        rootDir: tmpDir,
        env: {
          K_SERVICE: 'ais-dev-test-container',
          OPENCODE_ENABLED: 'true',
          OPENCODE_SERVER_URL: 'http://127.0.0.1:4096',
        },
        writeEnvFile: false,
      });

      const sandboxNoticeDiag = localInPreviewReport.diagnostics.find(
        (d) => d.code === 'OPENCODE_LOCALHOST_SANDBOX_NOTICE'
      );
      assert.ok(sandboxNoticeDiag, 'Should flag OPENCODE_LOCALHOST_SANDBOX_NOTICE when localhost used in Cloud Run/preview');
      assert.equal(sandboxNoticeDiag.severity, 'info');
      assert.match(sandboxNoticeDiag.message, /Google Cloud Shell/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('explains Cloud Shell localhost separation and remote auth requirements in OpenCodeService health status', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-service-diag-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(tmpDir);
    await openCodeStore.init();

    const origKService = process.env.K_SERVICE;
    try {
      process.env.K_SERVICE = 'ais-dev-preview-1234';

      // 1. Localhost probe in AI Studio preview must clearly explain that Cloud Shell localhost is not accessible
      const localService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: 'http://127.0.0.1:4096',
        fetchFn: async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:4096');
        },
      });

      const localHealth = await localService.getHealthStatus(true);
      assert.equal(localHealth.enabled, true);
      assert.equal(localHealth.available, false);
      assert.equal(localHealth.connectionMode, 'local');
      assert.equal(localHealth.runtimeEnvironment, 'ai-studio-preview');
      assert.match(localHealth.reason, /Google Cloud Shell/i);
      assert.match(localHealth.reason, /Cloud Shell localhost is not directly accessible/i);

      // 2. Remote server probe without password must clearly warn that OPENCODE_PASSWORD is required
      const remoteServiceNoAuth = new OpenCodeService({
        store,
        openCodeStore,
        enabled: true,
        serverUrl: 'https://opencode-service.run.app',
        fetchFn: async () => {
          throw new Error('HTTP 401 Unauthorized');
        },
      });

      const remoteHealth = await remoteServiceNoAuth.getHealthStatus(true);
      assert.equal(remoteHealth.enabled, true);
      assert.equal(remoteHealth.available, false);
      assert.equal(remoteHealth.connectionMode, 'remote');
      assert.equal(remoteHealth.authConfigured, false);
      assert.match(remoteHealth.reason, /OPENCODE_PASSWORD/i);
      assert.match(remoteHealth.reason, /HTTP Basic Authentication/i);

      // 3. Disabled integration remains completely inert without any network calls
      let fetchCalled = false;
      const disabledService = new OpenCodeService({
        store,
        openCodeStore,
        enabled: false,
        serverUrl: 'https://opencode-service.run.app',
        fetchFn: async () => {
          fetchCalled = true;
          throw new Error('Should not be called');
        },
      });

      const disabledHealth = await disabledService.getHealthStatus(true);
      assert.equal(disabledHealth.enabled, false);
      assert.equal(disabledHealth.available, false);
      assert.equal(disabledHealth.mode, 'disabled');
      assert.equal(fetchCalled, false, 'Disabled OpenCode service must never issue network requests');
    } finally {
      if (origKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = origKService;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps all configuration fields empty and Stage 6 disabled initially', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-initial-cfg-'));
    try {
      const report = await initializeEnvironmentConfig({
        rootDir: tmpDir,
        env: {},
        writeEnvFile: false,
        probes: {
          probeOpenCode: async () => ({}),
          probeExecutionService: async () => ({}),
        },
      });

      const opencodeEnabled = report.variables.find((v) => v.key === 'OPENCODE_ENABLED');
      assert.equal(opencodeEnabled?.displayValue, 'false');
      assert.equal(opencodeEnabled?.status, 'optional_disabled');

      const opencodeUrl = report.variables.find((v) => v.key === 'OPENCODE_SERVER_URL');
      assert.equal(opencodeUrl?.displayValue, null);

      const opencodePassword = report.variables.find((v) => v.key === 'OPENCODE_PASSWORD');
      assert.equal(opencodePassword?.displayValue, null);
      assert.equal(opencodePassword?.isSecret, true);

      const opencodeModel = report.variables.find((v) => v.key === 'OPENCODE_MODEL');
      assert.equal(opencodeModel?.displayValue, null);

      const opencodeCli = report.variables.find((v) => v.key === 'OPENCODE_CLI_PATH');
      assert.equal(opencodeCli?.displayValue, null);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prepares hardened Cloud Run two-container sidecar deployment manifests with Secret Manager, probes, storage, and defaults disabled in base image', async () => {
    const repoRoot = path.resolve(process.cwd());
    const [sidecarYaml, appDockerfile, opencodeDockerfile, readmeMd] = await Promise.all([
      fs.readFile(path.join(repoRoot, 'deploy/cloudrun/service-sidecar.yaml'), 'utf-8'),
      fs.readFile(path.join(repoRoot, 'deploy/cloudrun/Dockerfile'), 'utf-8'),
      fs.readFile(path.join(repoRoot, 'deploy/cloudrun/Dockerfile.opencode'), 'utf-8'),
      fs.readFile(path.join(repoRoot, 'deploy/cloudrun/README.md'), 'utf-8'),
    ]);

    // Base app Dockerfile preserves Stage 6 disabled by default with empty credentials
    assert.match(appDockerfile, /ENV OPENCODE_ENABLED=false/);
    assert.match(appDockerfile, /ENV OPENCODE_SERVER_URL=\s*$/m);
    assert.match(appDockerfile, /USER node/);

    // Sidecar Dockerfile installs v2.5.1, enforces loopback 127.0.0.1:4096, fail-closed auth, and restricted permissions
    assert.match(opencodeDockerfile, /opencode-ai@2\.5\.1/);
    assert.match(opencodeDockerfile, /'127\.0\.0\.1'/);
    assert.match(opencodeDockerfile, /'4096'/);
    assert.match(opencodeDockerfile, /OPENCODE_PASSWORD is required/);
    assert.match(opencodeDockerfile, /"bash":"deny"/);
    assert.match(opencodeDockerfile, /USER node/);

    // Knative multi-container YAML enforces container startup ordering, Secret Manager, probes, and workspace subPath isolation
    assert.match(sidecarYaml, /run\.googleapis\.com\/container-dependencies:\s*'\{"app":\["opencode-sidecar"\]\}'/);
    assert.match(sidecarYaml, /OPENCODE_SERVER_URL[\s\S]*?http:\/\/127\.0\.0\.1:4096/);
    assert.match(sidecarYaml, /secretKeyRef:\s*\n\s*name:\s*opencode-password/);
    assert.match(sidecarYaml, /secretKeyRef:\s*\n\s*name:\s*terminal-access-token/);
    assert.match(sidecarYaml, /startupProbe:[\s\S]*?\/api\/system\/health/);
    assert.match(sidecarYaml, /livenessProbe:[\s\S]*?\/api\/system\/health/);
    assert.match(sidecarYaml, /tcpSocket:\s*\n\s*port:\s*4096/);
    assert.match(sidecarYaml, /driver:\s*gcsfuse\.run\.googleapis\.com/);
    assert.match(sidecarYaml, /subPath:\s*workspaces/);
    assert.match(sidecarYaml, /subPath:\s*opencode/);
    // OpenCode sidecar must not declare public containerPort ingress
    const sidecarSection = sidecarYaml.split('- name: opencode-sidecar')[1] ?? '';
    assert.doesNotMatch(sidecarSection, /containerPort:/);

    // Deployment docs cover minScale billing and persistent storage
    assert.match(readmeMd, /minScale/i);
    assert.match(readmeMd, /billing/i);
    assert.match(readmeMd, /Secret Manager/i);
    assert.match(readmeMd, /gcsfuse/i);
  });
});
