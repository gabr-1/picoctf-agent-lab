import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IntegrationStatusDashboard } from '../../shared/types.js';
import { IntegrationStatusCard } from '../../src/components/IntegrationStatusCard.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createOpenCodeRouter } from '../routes/openCodeRouter.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { OpenCodeRuntimeManager, PINNED_OPENCODE_VERSION } from './OpenCodeRuntimeManager.js';
import { OpenCodeService } from './OpenCodeService.js';

describe('Internal OpenCode Runtime Manager — Real Native Binary Verification', () => {
  it('bootstraps real pinned opencode-ai binary, enforces auth, connects OpenCodeService, rotates credentials, recovers from crash, and leaks zero secrets', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t-internal-oc-'));
    const dataDir = path.join(tmpDir, 'data');
    const workspacesRoot = path.join(dataDir, 'workspaces');
    const isolatedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'development',
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      // Intentionally NO OPENCODE_SERVER_URL, NO OPENCODE_PASSWORD, NO OPENROUTER_API_KEY
    };

    const store = new JsonFileChallengeStore(dataDir);
    await store.init();
    const openCodeStore = new OpenCodeWorkspaceStore(dataDir);
    await openCodeStore.init();
    const terminalService = new SandboxTerminalService(store, dataDir, workspacesRoot, {
      authRequired: false,
    });
    await terminalService.init();
    const registry = new ProviderRegistry();
    const access = new TerminalAccessController({ authRequired: false, nodeEnv: 'test' });

    const runtimeManager = new OpenCodeRuntimeManager({
      rootDir: process.cwd(),
      dataDir,
      env: isolatedEnv,
      autoRestart: true,
      maxAutoRestarts: 3,
    });

    const openCodeService = new OpenCodeService({
      store,
      openCodeStore,
      runtimeManager,
    });

    const app = express();
    app.use(express.json());
    app.use('/api/opencode', createOpenCodeRouter(openCodeService, access));
    app.use(
      '/api/system',
      createSystemRouter(store, registry, terminalService.getPolicy(), {
        openCodeService,
        openCodeRuntimeManager: runtimeManager,
        terminalService,
        accessController: access,
        env: isolatedEnv,
        rootDir: tmpDir,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Real hosting capabilities probe
      const hosting = await runtimeManager.probeHostingCapabilities();
      assert.equal(hosting.childProcesses.supported, true);
      assert.equal(hosting.nativeBinaryExecution.supported, true);
      assert.equal(hosting.persistentStorage.supported, true);
      assert.equal(hosting.previewProxy.supported, true);
      assert.equal(hosting.allRequiredSupported, true);

      // 2. Concurrent start() calls must NOT spawn duplicate OpenCode processes
      const [s1, s2] = await Promise.all([runtimeManager.start(), runtimeManager.start()]);
      assert.equal(s1.state, 'running');
      assert.equal(s2.state, 'running');
      assert.equal(s1.pid, s2.pid);
      assert.equal(s1.installed, true);
      assert.equal(s1.binaryVersion, PINNED_OPENCODE_VERSION);
      assert.equal(s1.managedInternally, true);
      assert.equal(s1.authMode, 'auto_generated');
      assert.equal(s1.apiCompatible, true);
      assert.equal(s1.apiProbes.globalHealth, true);
      assert.equal(s1.apiProbes.session, true);
      assert.equal(s1.apiProbes.config, true);
      assert.equal(s1.apiProbes.provider, true);
      assert.equal(s1.apiProbes.unauthenticatedRejected, true);
      // OpenCode v1.19.6 returns SPA HTML on /api/info — verify we classify it honestly
      assert.equal(s1.apiProbes.apiInfo, 'html_spa');
      // No OPENROUTER_API_KEY set -> OpenRouter provider must honestly report NOT connected
      assert.equal(s1.openRouterProviderConnected, false);

      const managed1 = runtimeManager.getManagedConnection();
      assert.equal(managed1.active, true);
      assert.ok(managed1.password && managed1.password.length >= 24);
      const oldPassword = managed1.password!;
      const oldUrl = managed1.serverUrl!;

      // 3. OpenCodeService automatically connects to the real internal OpenCode server
      const ocHealth = await openCodeService.getHealthStatus(true);
      assert.equal(ocHealth.available, true);
      assert.equal(ocHealth.mode, 'http-server');
      assert.equal(ocHealth.managedInternally, true);
      assert.equal(ocHealth.version, PINNED_OPENCODE_VERSION);

      // 4. Create a REAL OpenCode session inside an isolated workspace
      const ws = await store.create({
        title: 'Internal OC Workspace',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        status: 'in_progress',
        source: 'B345T 44 Project',
        description: 'Real internal OpenCode session smoke test',
        notes: '',
      });
      const session = await openCodeService.createSession({
        challengeId: ws.id,
        auth: { ownerId: 'local-dev', via: 'local-dev', authenticated: true },
        title: 'Real Session Test',
      });
      assert.ok(session.remoteSessionId, 'Expected real remoteSessionId from opencode serve');

      // 5. Integration Status Dashboard API exposes honest states & leaks ZERO internal credentials
      const dashRes = await fetch(`${base}/api/system/integrations/status?refresh=true`);
      assert.equal(dashRes.status, 200);
      const dashText = await dashRes.text();
      assert.equal(dashText.includes(oldPassword), false, 'Internal OpenCode password must NEVER leak in API JSON');
      const dash = JSON.parse(dashText) as IntegrationStatusDashboard;
      assert.equal(dash.openCode.installed, true);
      assert.equal(dash.openCode.running, true);
      assert.equal(dash.openCode.connected, true);
      // Never tested_successfully solely because HTTP server probes passed
      assert.equal(dash.openCode.testedSuccessfully, false);
      assert.ok(
        ['running', 'configured', 'connected'].includes(dash.openCode.badge),
        `Unexpected openCode badge: ${dash.openCode.badge}`
      );
      if (dash.openCode.providerConfigured) {
        assert.equal(dash.openCode.badge, dash.openCode.modelAvailable ? 'connected' : 'configured');
        assert.ok((dash.openCode.connectedProviders ?? []).length > 0);
      } else {
        assert.equal(dash.openCode.badge, 'running');
        assert.equal(dash.openCode.setupRequired, true);
      }
      assert.equal(dash.openRouter.badge, 'unavailable');
      assert.equal(dash.openRouter.connected, false);
      assert.equal(dash.workspaceStorage.writable, true);

      // 6. SSR render check for IntegrationStatusCard
      const cardHtml = renderToStaticMarkup(
        React.createElement(IntegrationStatusCard, { initialStatus: dash })
      );
      assert.match(cardHtml, /Internal Runtime &amp; Integration Status/);
      assert.match(cardHtml, /CTF Agent \(OpenCode CLI &amp; Server\)/);
      assert.match(cardHtml, /B345T 44 Assistant \(OpenRouter API\)/);
      assert.match(cardHtml, /Verified response: None yet/);
      assert.match(cardHtml, /Rotate Credentials/);
      assert.equal(cardHtml.includes(oldPassword), false);

      // 7. Rotate internal credentials -> restarts server, old password rejected (401), new password healthy!
      const rotateRes = await fetch(`${base}/api/system/integrations/opencode/rotate-credentials`, {
        method: 'POST',
      });
      assert.equal(rotateRes.status, 200);
      const rotateJson = (await rotateRes.json()) as { ok: boolean; runtime: { state: string; pid?: number; credentialRotatedAt?: string } };
      assert.equal(rotateJson.ok, true);
      assert.equal(rotateJson.runtime.state, 'running');
      assert.ok(rotateJson.runtime.credentialRotatedAt);

      const managed2 = runtimeManager.getManagedConnection();
      assert.equal(managed2.active, true);
      assert.notEqual(managed2.password, oldPassword);

      // Confirm old password is NOT accepted on the rotated server
      const staleAuthRes = await fetch(`${managed2.serverUrl}/global/health`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`opencode:${oldPassword}`).toString('base64')}`,
        },
      });
      assert.equal(staleAuthRes.status, 401);

      // 8. Real crash recovery: SIGKILL active child process and verify automatic restart
      const pidBeforeCrash = rotateJson.runtime.pid;
      assert.ok(pidBeforeCrash);
      process.kill(pidBeforeCrash, 'SIGKILL');

      let recovered = false;
      let lastStatus: unknown = null;
      for (let i = 0; i < 65; i += 1) {
        await new Promise((r) => setTimeout(r, 400));
        const st = await runtimeManager.getStatus(false);
        lastStatus = { state: st.state, pid: st.pid, restartCount: st.restartCount, reason: st.reason };
        if (st.state === 'running' && st.pid && st.pid !== pidBeforeCrash && st.restartCount >= 1) {
          recovered = true;
          break;
        }
      }
      assert.equal(
        recovered,
        true,
        `OpenCodeRuntimeManager should automatically restart after SIGKILL crash (last=${JSON.stringify(lastStatus)})`
      );
      assert.ok(oldUrl.startsWith('http://127.0.0.1:'));
    } finally {
      await runtimeManager.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
