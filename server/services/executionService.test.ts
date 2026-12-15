import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { initializeEnvironmentConfig } from '../config/environmentConfig.js';
import { createExecutionAuthMiddleware } from '../execution-service/auth.js';
import { createExecutionServiceApp } from '../execution-service/server.js';
import { RemoteExecutionClient } from '../execution/RemoteExecutionClient.js';
import { RemoteExecutionRunner } from '../execution/RemoteExecutionRunner.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { getArchitectureOverview } from '../services/architectureOverview.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { buildDefaultSandboxPolicy } from '../services/architectureOverview.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { SettingsView } from '../../src/components/SettingsView.js';
import { ArchitectureView } from '../../src/components/ArchitectureView.js';

function createFakeOidcJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.signature`;
}

describe('Separately Deployable Linux Execution Service & Client Adapter', () => {
  it('enforces fail-closed Bearer token and Cloud Run IAM OIDC authentication', async () => {
    // 1. With configured Bearer token
    const tokenApp = express();
    tokenApp.use(express.json());
    tokenApp.use(
      createExecutionAuthMiddleware({
        token: 'exec-secret-token-xyz',
        expectedAudience: 'https://exec.example.run.app',
      })
    );
    tokenApp.get('/check', (_req, res) => res.json({ ok: true }));

    const resMissing = await request(tokenApp).get('/check');
    assert.equal(resMissing.status, 401);

    const resWrong = await request(tokenApp)
      .get('/check')
      .set('Authorization', 'Bearer wrong-token');
    assert.equal(resWrong.status, 401);

    const resValidToken = await request(tokenApp)
      .get('/check')
      .set('Authorization', 'Bearer exec-secret-token-xyz');
    assert.equal(resValidToken.status, 200);
    assert.equal(resValidToken.body.ok, true);

    // 2. Fail-closed when NO shared token is set (requires valid Google OIDC JWT)
    const iamOnlyApp = express();
    iamOnlyApp.use(express.json());
    iamOnlyApp.use(
      createExecutionAuthMiddleware({
        token: '',
        expectedAudience: 'https://exec.example.run.app',
      })
    );
    iamOnlyApp.get('/check', (_req, res) => res.json({ ok: true }));

    const prevToken = process.env.EXECUTION_SERVICE_TOKEN;
    const prevTermToken = process.env.TERMINAL_ACCESS_TOKEN;
    delete process.env.EXECUTION_SERVICE_TOKEN;
    delete process.env.TERMINAL_ACCESS_TOKEN;

    try {
      const resBogus = await request(iamOnlyApp)
        .get('/check')
        .set('Authorization', 'Bearer not-a-jwt');
      assert.equal(resBogus.status, 401);

      const expiredJwt = createFakeOidcJwt({
        iss: 'https://accounts.google.com',
        aud: 'https://exec.example.run.app',
        exp: Math.floor(Date.now() / 1000) - 60,
      });
      const resExpired = await request(iamOnlyApp)
        .get('/check')
        .set('Authorization', `Bearer ${expiredJwt}`);
      assert.equal(resExpired.status, 401);

      const wrongAudJwt = createFakeOidcJwt({
        iss: 'https://accounts.google.com',
        aud: 'https://wrong-audience.run.app',
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const resWrongAud = await request(iamOnlyApp)
        .get('/check')
        .set('Authorization', `Bearer ${wrongAudJwt}`);
      assert.equal(resWrongAud.status, 401);

      const validIamJwt = createFakeOidcJwt({
        iss: 'https://accounts.google.com',
        aud: 'https://exec.example.run.app',
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const resValidIam = await request(iamOnlyApp)
        .get('/check')
        .set('Authorization', `Bearer ${validIamJwt}`);
      assert.equal(resValidIam.status, 200);
    } finally {
      if (prevToken !== undefined) process.env.EXECUTION_SERVICE_TOKEN = prevToken;
      if (prevTermToken !== undefined) process.env.TERMINAL_ACCESS_TOKEN = prevTermToken;
    }
  });

  it('requires explicit command approval, enforces commandHash, validates args arrays, and blocks unrestricted shells', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-exec-svc-'));
    const { app, manager } = createExecutionServiceApp({
      auth: { token: 'test-exec-token' },
      manager: { dataDir: tmpDir },
    });

    try {
      await manager.init();

      // Sync a challenge file
      const flagContent = 'picoCTF{remote_exec_verified}';
      const syncRes = await request(app)
        .post('/api/execution/workspace/sync')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          files: [
            {
              relativePath: 'flag.txt',
              contentBase64: Buffer.from(flagContent).toString('base64'),
              sizeBytes: Buffer.byteLength(flagContent),
            },
          ],
        });
      assert.equal(syncRes.status, 200);
      assert.equal(syncRes.body.synced, true);

      // Missing approval -> 403
      const noApprovalRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'cat flag.txt',
        });
      assert.equal(noApprovalRes.status, 403);
      assert.match(noApprovalRes.body.error, /approval/i);

      // Unapproved (approved: false) -> 403
      const rejectedApprovalRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'cat flag.txt',
          approval: { approved: false, approvalId: 'ap_1' },
        });
      assert.equal(rejectedApprovalRes.status, 403);

      // Hash mismatch -> 403
      const mismatchRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'cat flag.txt',
          approval: {
            approved: true,
            approvalId: 'ap_2',
            commandHash: '0'.repeat(64),
          },
        });
      assert.equal(mismatchRes.status, 403);
      assert.match(mismatchRes.body.error, /hash mismatch/i);

      // Invalid requests -> 400
      const invalidReqRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'cat',
          args: 'not-an-array',
          approval: { approved: true },
        });
      assert.equal(invalidReqRes.status, 400);

      // Unrestricted shell blocked -> 403
      const bashRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'bash -c "cat /etc/passwd"',
          approval: { approved: true },
        });
      assert.equal(bashRes.status, 403);
      assert.equal(bashRes.body.exitCode, 126);

      // Multi-line shell script blocked -> 403
      const scriptRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'pwd\nls',
          approval: { approved: true },
        });
      assert.equal(scriptRes.status, 403);
      assert.equal(scriptRes.body.exitCode, 126);

      // Approved execution with validated args array & matching commandHash -> 200
      const commandHash = crypto.createHash('sha256').update('cat flag.txt').digest('hex');
      const okExecRes = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer test-exec-token')
        .send({
          challengeId: 'chal_auth_approval',
          sessionId: 'sess_1',
          command: 'cat',
          args: ['flag.txt'],
          approval: {
            approved: true,
            approvalId: 'ap_valid',
            commandHash,
            proposedByRole: 'operator',
          },
        });
      assert.equal(okExecRes.status, 200);
      assert.equal(okExecRes.body.exitCode, 0);
      assert.equal(okExecRes.body.stdout.trim(), flagContent);
      assert.ok(okExecRes.body.executionId);

      // Execution status & output retrieval endpoint
      const statusRes = await request(app)
        .get(`/api/execution/executions/${okExecRes.body.executionId}`)
        .set('Authorization', 'Bearer test-exec-token');
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.status, 'completed');
      assert.equal(statusRes.body.stdout.trim(), flagContent);
    } finally {
      await manager.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces workspace isolation across sync, file read, list, symlinks, and command args', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-exec-iso-'));
    const { app, manager } = createExecutionServiceApp({
      auth: { token: 'iso-token' },
      manager: { dataDir: tmpDir },
    });

    try {
      await manager.init();

      // Path traversal in challengeId
      const badChallengeSync = await request(app)
        .post('/api/execution/workspace/sync')
        .set('Authorization', 'Bearer iso-token')
        .send({
          challengeId: '../escape',
          files: [],
        });
      assert.equal(badChallengeSync.status, 400);

      // Path traversal in synced file relativePath
      const traversalSync = await request(app)
        .post('/api/execution/workspace/sync')
        .set('Authorization', 'Bearer iso-token')
        .send({
          challengeId: 'chal_iso',
          files: [
            {
              relativePath: '../../outside.txt',
              contentBase64: Buffer.from('nope').toString('base64'),
              sizeBytes: 4,
            },
          ],
        });
      assert.equal(traversalSync.status, 400);

      // Sync valid file
      await request(app)
        .post('/api/execution/workspace/sync')
        .set('Authorization', 'Bearer iso-token')
        .send({
          challengeId: 'chal_iso',
          files: [
            {
              relativePath: 'notes/clue.txt',
              contentBase64: Buffer.from('inside-workspace').toString('base64'),
              sizeBytes: 16,
            },
          ],
        })
        .expect(200);

      // Confined file read succeeds inside workspace, blocks ../ outside workspace
      const goodRead = await request(app)
        .get('/api/execution/workspace/file')
        .query({ challengeId: 'chal_iso', path: 'notes/clue.txt' })
        .set('Authorization', 'Bearer iso-token');
      assert.equal(goodRead.status, 200);
      assert.equal(
        Buffer.from(goodRead.body.contentBase64, 'base64').toString('utf-8'),
        'inside-workspace'
      );

      const badRead = await request(app)
        .get('/api/execution/workspace/file')
        .query({ challengeId: 'chal_iso', path: '../../../etc/passwd' })
        .set('Authorization', 'Bearer iso-token');
      assert.equal(badRead.status, 403);

      // Traversal in command args blocked -> 403
      const badExec = await request(app)
        .post('/api/execution/execute')
        .set('Authorization', 'Bearer iso-token')
        .send({
          challengeId: 'chal_iso',
          sessionId: 'sess_iso',
          command: 'cat',
          args: ['../../../etc/passwd'],
          approval: { approved: true },
        });
      assert.equal(badExec.status, 403);

      // Symlink escape removed during sync / blocked at runtime
      const wsPath = path.join(tmpDir, 'workspaces', 'chal_iso');
      await fs.symlink('/etc/passwd', path.join(wsPath, 'evil_link')).catch(() => {});
      await manager.syncWorkspace({ challengeId: 'chal_iso', files: [] });
      const files = await manager.listWorkspaceFiles('chal_iso');
      assert.equal(
        files.some((f) => f.relativePath === 'evil_link'),
        false
      );
    } finally {
      await manager.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports execution cancellation and accurate tool availability reporting', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-exec-cancel-'));
    const { app, manager } = createExecutionServiceApp({
      auth: { token: 'cancel-token' },
      manager: { dataDir: tmpDir },
    });

    try {
      await manager.init();

      // Tool reporting endpoint
      const toolsRes = await request(app)
        .get('/api/execution/tools')
        .set('Authorization', 'Bearer cancel-token');
      assert.equal(toolsRes.status, 200);
      assert.ok(Array.isArray(toolsRes.body.tools));
      assert.ok(toolsRes.body.toolSummary);
      assert.equal(
        toolsRes.body.toolSummary.total,
        toolsRes.body.toolSummary.installedCount +
          toolsRes.body.toolSummary.missingCount +
          toolsRes.body.toolSummary.disabledCount
      );

      // Cancellation test on Linux (sleep 10 cancelled within ~150ms)
      if (process.platform === 'linux') {
        const execPromise = request(app)
          .post('/api/execution/execute')
          .set('Authorization', 'Bearer cancel-token')
          .send({
            challengeId: 'chal_cancel',
            sessionId: 'sess_cancel',
            command: 'sleep',
            args: ['10'],
            approval: { approved: true },
          })
          .then((res) => res);

        // Wait briefly for child process to spawn
        await new Promise((r) => setTimeout(r, 150));

        const cancelRes = await request(app)
          .post('/api/execution/cancel')
          .set('Authorization', 'Bearer cancel-token')
          .send({ sessionId: 'sess_cancel' });
        assert.equal(cancelRes.status, 200);
        assert.equal(cancelRes.body.cancelled, true);

        const execResult = await execPromise;
        assert.notEqual(execResult.body.exitCode, 0);
        assert.equal(execResult.body.status, 'cancelled');
      }
    } finally {
      await manager.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports all five connection states honestly and never claims preview-sandbox is a real Linux shell', async () => {
    // 1. PREVIEW_FALLBACK when unconfigured
    const unconfiguredClient = new RemoteExecutionClient({ serviceUrl: '' });
    const fallbackReport = await unconfiguredClient.checkConnection();
    assert.equal(fallbackReport.state, 'PREVIEW_FALLBACK');
    assert.equal(fallbackReport.executesRealLinuxProcesses, false);
    assert.equal(fallbackReport.driver, 'preview-sandbox');

    // 2. DISCONNECTED when unreachable
    const unreachableClient = new RemoteExecutionClient({
      serviceUrl: 'http://127.0.0.1:59998',
      token: 'unused',
      timeoutMs: 1000,
    });
    const disconnectedReport = await unreachableClient.checkConnection();
    assert.equal(disconnectedReport.state, 'DISCONNECTED');
    assert.equal(disconnectedReport.executesRealLinuxProcesses, false);

    // 3. AUTHENTICATION_FAILED when server rejects credentials
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-exec-states-'));
    const { app, manager } = createExecutionServiceApp({
      auth: { token: 'real-server-secret' },
      manager: { dataDir: tmpDir },
    });
    await manager.init();

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const badAuthClient = new RemoteExecutionClient({
        serviceUrl: baseUrl,
        token: 'wrong-client-secret',
      });
      const authFailedReport = await badAuthClient.checkConnection();
      assert.equal(authFailedReport.state, 'AUTHENTICATION_FAILED');
      assert.equal(authFailedReport.executesRealLinuxProcesses, false);

      // 4. EXECUTION_UNAVAILABLE when remote reports preview-sandbox or /test fails
      const mockUnavailableApp = express();
      mockUnavailableApp.use(express.json());
      mockUnavailableApp.get('/api/execution/health', (_req, res) => {
        res.json({
          status: 'ok',
          service: 'picoctf-execution-service',
          version: '1.0.0',
          driver: 'preview-sandbox',
          driverDisplayName: 'Preview Sandbox',
          executesRealLinuxProcesses: false,
          runtimeOs: 'Virtual Preview',
          platform: 'linux',
          arch: 'x64',
          nodeVersion: process.version,
          isCloudShell: false,
          isContainer: false,
          networkMode: 'offline',
          checkedAt: new Date().toISOString(),
        });
      });
      mockUnavailableApp.get('/api/execution/tools', (_req, res) => {
        res.json({ tools: [], toolSummary: { total: 0, installedCount: 0, missingCount: 0, disabledCount: 0, installed: [], missing: [], disabled: [], installCommandHint: null } });
      });
      mockUnavailableApp.post('/api/execution/test', (_req, res) => {
        res.json({ ok: true, driver: 'preview-sandbox', verifiedRealLinux: false, exitCode: 0, stdout: '', stderr: '', durationMs: 1 });
      });

      const unavailableServer = http.createServer(mockUnavailableApp);
      await new Promise<void>((resolve) =>
        unavailableServer.listen(0, '127.0.0.1', () => resolve())
      );

      try {
        const uAddr = unavailableServer.address();
        assert.ok(uAddr && typeof uAddr === 'object');
        const unavailClient = new RemoteExecutionClient({
          serviceUrl: `http://127.0.0.1:${uAddr.port}`,
          token: 'any',
        });
        const unavailReport = await unavailClient.checkConnection();
        assert.equal(unavailReport.state, 'EXECUTION_UNAVAILABLE');
        assert.equal(unavailReport.executesRealLinuxProcesses, false);

        const runner = new RemoteExecutionRunner({ client: unavailClient });
        assert.equal(runner.executesHostCommands, false);
      } finally {
        await new Promise<void>((resolve) => unavailableServer.close(() => resolve()));
      }

      // 5. CONNECTED over real execution service (when running on Linux)
      const validClient = new RemoteExecutionClient({
        serviceUrl: baseUrl,
        token: 'real-server-secret',
      });
      const connectedReport = await validClient.checkConnection();
      if (process.platform === 'linux') {
        assert.equal(connectedReport.state, 'CONNECTED');
        assert.equal(connectedReport.executesRealLinuxProcesses, true);
        assert.equal(connectedReport.testExecutionOk, true);
        assert.ok(connectedReport.tools.length > 0);
        assert.ok(connectedReport.toolsSummary);

        const runner = new RemoteExecutionRunner({ client: validClient });
        assert.equal(runner.executesHostCommands, true);

        // End-to-end execution via RemoteExecutionRunner
        const session = await runner.openSession({
          challengeId: 'chal_e2e',
          ownerId: 'operator',
          workspaceSource: { kind: 'synced-bundle', bundleId: 'chal_e2e' },
          networkPolicy: { mode: 'offline', defaultEgress: 'deny', allowedTargets: [], blockedCidrs: [] },
          limits: {
            maxCommandTimeoutMs: 5000,
            maxOutputBytes: 65536,
            maxFileReadBytes: 65536,
            maxWorkspaceBytes: 1024 * 1024,
            maxFileDescriptors: 64,
            maxFileWriteBytes: 65536,
            maxSessionIdleMs: 60_000,
            cpus: '0.5',
            memoryMb: 256,
            pidsLimit: 32,
          },
        });
        const outcome = await runner.runCommand(session, 'pwd');
        assert.equal(outcome.exitCode, 0);
        assert.equal(outcome.stdout.trim(), '/workspace');
      }

      // 6. Existing application preserves functionality without execution service and distinguishes hosts in UI without leaking secrets
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const secretToken = 'super-secret-exec-token-never-leak-in-ui';
      const terminalSvc = new SandboxTerminalService(store, tmpDir, path.join(tmpDir, 'workspaces'));
      await terminalSvc.init();
      const termStatus = terminalSvc.getStatus();
      assert.equal(termStatus.executionConnectionState, 'PREVIEW_FALLBACK');

      const configReport = await initializeEnvironmentConfig({
        rootDir: tmpDir,
        env: {
          DATA_DIR: tmpDir,
          EXECUTION_SERVICE_URL: baseUrl,
          EXECUTION_SERVICE_TOKEN: secretToken,
        },
        writeEnvFile: false,
        executionHostOverride: connectedReport,
      });
      const serializedConfig = JSON.stringify(configReport);
      assert.doesNotMatch(serializedConfig, new RegExp(secretToken));

      const settingsHtml = renderToStaticMarkup(
        React.createElement(SettingsView, {
          config: configReport,
          loading: false,
          validating: false,
          error: null,
          onRetry: () => {},
          onRevalidate: () => {},
        })
      );
      assert.match(settingsHtml, /Linux Execution Service \(Execution Host\)/);
      assert.match(settingsHtml, /Application Host:/);
      assert.doesNotMatch(settingsHtml, new RegExp(secretToken));

      const registry = new ProviderRegistry();
      const archOverview = getArchitectureOverview(
        store,
        registry,
        buildDefaultSandboxPolicy(path.join(tmpDir, 'workspaces')),
        undefined,
        configReport,
        connectedReport
      );
      const archHtml = renderToStaticMarkup(
        React.createElement(ArchitectureView, {
          overview: archOverview,
          loading: false,
          error: null,
          onRetry: () => {},
          modelsCatalogue: null,
          loadingModels: false,
          refreshingModels: false,
          modelsError: null,
          freeOnlyModels: true,
          modelSearch: '',
          onFreeOnlyChange: () => {},
          onModelSearchChange: () => {},
          onRefreshModels: () => {},
        })
      );
      assert.match(archHtml, /Linux Execution Host/);
      assert.match(archHtml, /Application Host Terminal/);

      await terminalSvc.shutdown();
    } finally {
      await manager.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
