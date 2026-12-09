import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';
import { createTerminalRouter } from '../routes/terminalRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { CommandApprovalStore } from './CommandApprovalStore.js';
import { ContainerSandboxDriver } from './drivers/ContainerSandboxDriver.js';
import { PreviewSandboxDriver } from './drivers/PreviewSandboxDriver.js';
import {
  createCompetitionNetworkPolicy,
  createOfflineNetworkPolicy,
  validateCompetitionTarget,
} from './networkPolicy.js';
import {
  DEFAULT_TERMINAL_RESOURCE_LIMITS,
  SandboxTerminalService,
} from './SandboxTerminalService.js';
import { attachTerminalWebSocket } from './terminalWsGateway.js';
import { auditWorkspaceSymlinks } from './workspacePathGuard.js';

interface WsServerMsg {
  type: string;
  sessionId?: string;
  challengeId?: string;
  virtualCwd?: string;
  driver?: string;
  data?: string;
  stream?: string;
  exitCode?: number;
  message?: string;
}

function connectWsClient(
  url: string,
  options?: { headers?: Record<string, string> }
): Promise<{
  ws: WebSocket;
  nextMessage: () => Promise<WsServerMsg>;
  runCmd: (command: string) => Promise<{ outputs: WsServerMsg[]; prompt: WsServerMsg }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const queue: WsServerMsg[] = [];
    let waiting: ((msg: WsServerMsg) => void) | null = null;

    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf-8')) as WsServerMsg;
      if (waiting) {
        const fn = waiting;
        waiting = null;
        fn(parsed);
      } else {
        queue.push(parsed);
      }
    });

    const nextMessage = (): Promise<WsServerMsg> => {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift()!);
      }
      return new Promise((res) => {
        waiting = res;
      });
    };

    const runCmd = async (command: string) => {
      ws.send(JSON.stringify({ type: 'command', command }));
      const outputs: WsServerMsg[] = [];
      while (true) {
        const msg = await nextMessage();
        if (msg.type === 'prompt' || msg.type === 'error') {
          return { outputs, prompt: msg };
        }
        outputs.push(msg);
      }
    };

    ws.on('open', () => resolve({ ws, nextMessage, runCmd }));
    ws.on('error', reject);
    ws.on('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${res.statusCode ?? 0}`));
    });
  });
}

describe('Stage 2 & 2.5 Terminal Sandbox, Security Hardening & Architecture', () => {
  let tmpDir: string;
  let store: JsonFileChallengeStore;
  let terminalService: SandboxTerminalService;
  let httpServer: http.Server;
  let baseWsUrl: string;
  let challengeAId: string;
  let challengeBId: string;
  let uploadedStoredNameA: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage25-test-'));
    process.env.GEMINI_API_KEY = 'secret-should-never-leak';

    store = new JsonFileChallengeStore(tmpDir);
    await store.init();

    const chalA = await store.create({
      title: 'Workspace Alpha',
      category: 'Cryptography',
      difficulty: 'easy',
      points: 50,
      description: 'Test challenge A',
    });
    const chalB = await store.create({
      title: 'Workspace Beta',
      category: 'Forensics',
      difficulty: 'medium',
      points: 100,
      description: 'Test challenge B',
    });
    challengeAId = chalA.id;
    challengeBId = chalB.id;

    const encodedSecret = Buffer.from('picoCTF{sandbox_verified}\n', 'utf-8').toString('base64');
    const attached = await store.attachFile(challengeAId, {
      originalName: 'artifact.b64',
      mimeType: 'text/plain',
      buffer: Buffer.from(encodedSecret + '\n', 'utf-8'),
    });
    uploadedStoredNameA = attached.storedName;

    await store.attachFile(challengeBId, {
      originalName: 'secret_b.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('workspace_b_only\n', 'utf-8'),
    });

    // Nested directory to verify persistent cd across commands
    const workspaceADir = await store.resolveWorkspacePath(challengeAId);
    assert.ok(workspaceADir);
    await fs.mkdir(path.join(workspaceADir, 'subdir'), { recursive: true });
    await fs.writeFile(path.join(workspaceADir, 'subdir', 'clue.txt'), 'nested-clue\n', 'utf-8');

    // Large file to verify output truncation limit (> 256 KB)
    await store.attachFile(challengeAId, {
      originalName: 'large.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('A'.repeat(300 * 1024), 'utf-8'),
    });

    terminalService = new SandboxTerminalService(
      store,
      tmpDir,
      path.join(tmpDir, 'workspaces')
    );
    await terminalService.init();

    const app = express();
    httpServer = http.createServer(app);
    attachTerminalWebSocket(httpServer, terminalService, new TerminalAccessController());

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        assert.ok(addr && typeof addr === 'object');
        baseWsUrl = `ws://127.0.0.1:${addr.port}/ws/terminal`;
        resolve();
      });
    });
  });

  after(async () => {
    delete process.env.GEMINI_API_KEY;
    await terminalService.shutdown();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('connects via WebSocket, preserves cd session state, handles resize, and disconnects cleanly', async () => {
    const client = await connectWsClient(`${baseWsUrl}?challengeId=${challengeAId}`);
    const ready = await client.nextMessage();

    assert.equal(ready.type, 'ready');
    assert.equal(ready.challengeId, challengeAId);
    assert.equal(ready.virtualCwd, '/workspace');
    assert.equal(ready.driver, 'preview-sandbox');

    client.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 36 }));
    client.ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await client.nextMessage();
    assert.equal(pong.type, 'pong');

    // Persistent cd state across sequential commands
    const cdRes = await client.runCmd('cd subdir');
    assert.equal(cdRes.prompt.exitCode, 0);
    assert.equal(cdRes.prompt.virtualCwd, '/workspace/subdir');

    const pwdRes = await client.runCmd('pwd');
    assert.equal(pwdRes.outputs.map((o) => o.data ?? '').join(''), '/workspace/subdir\n');

    const clueRes = await client.runCmd('cat clue.txt');
    assert.equal(clueRes.outputs.map((o) => o.data ?? '').join(''), 'nested-clue\n');

    await client.runCmd('cd /workspace');

    const decodeRes = await client.runCmd(`cat ${uploadedStoredNameA} | base64 -d`);
    assert.equal(decodeRes.prompt.exitCode, 0);
    assert.equal(decodeRes.outputs.map((o) => o.data ?? '').join(''), 'picoCTF{sandbox_verified}\n');

    const fileRes = await client.runCmd(`file ${uploadedStoredNameA}`);
    assert.equal(fileRes.prompt.exitCode, 0);
    assert.match(fileRes.outputs.map((o) => o.data ?? '').join(''), /ASCII text/);

    const history = await terminalService.getHistory(challengeAId);
    assert.ok(history.some((h) => h.command === `cat ${uploadedStoredNameA} | base64 -d`));

    client.ws.close();
  });

  it('enforces workspace isolation, blocks host traversal, symlinks, shells, and secrets', async () => {
    const client = await connectWsClient(`${baseWsUrl}?challengeId=${challengeAId}`);
    const ready = await client.nextMessage();
    assert.equal(ready.type, 'ready');

    const workspaceADir = await store.resolveWorkspacePath(challengeAId);
    assert.ok(workspaceADir);
    const linkPath = path.join(workspaceADir, 'escape_link');
    await fs.symlink('/etc/passwd', linkPath).catch(() => {});

    // Host files blocked
    const etcRes = await client.runCmd('cat /etc/passwd');
    assert.notEqual(etcRes.prompt.exitCode, 0);
    assert.match(etcRes.outputs.map((o) => o.data ?? '').join(''), /outside \/workspace/i);

    // Directory traversal blocked
    const travRes = await client.runCmd('cd ../..');
    assert.notEqual(travRes.prompt.exitCode, 0);
    assert.match(travRes.outputs.map((o) => o.data ?? '').join(''), /blocked/i);

    // Other challenge workspace inaccessible
    const crossRes = await client.runCmd(`ls ../${challengeBId}`);
    assert.notEqual(crossRes.prompt.exitCode, 0);

    // Symlink escape blocked during command read and cleaned up by auditWorkspaceSymlinks
    const symRes = await client.runCmd('cat escape_link');
    assert.notEqual(symRes.prompt.exitCode, 0);
    assert.match(symRes.outputs.map((o) => o.data ?? '').join(''), /symlink|blocked/i);

    const audit = await auditWorkspaceSymlinks(workspaceADir, { removeBlockedSymlinks: true });
    assert.equal(audit.clean, false);
    assert.deepEqual(audit.blockedPaths, ['/workspace/escape_link']);

    // Host shells and network tools blocked
    const bashRes = await client.runCmd('bash');
    assert.equal(bashRes.prompt.exitCode, 126);
    const curlRes = await client.runCmd('curl https://example.com');
    assert.equal(curlRes.prompt.exitCode, 126);

    // Env never leaks GEMINI_API_KEY
    const envRes = await client.runCmd('env');
    assert.equal(envRes.prompt.exitCode, 0);
    const envOutput = envRes.outputs.map((o) => o.data ?? '').join('');
    assert.doesNotMatch(envOutput, /GEMINI_API_KEY|secret-should-never-leak/);

    client.ws.close();
  });

  it('enforces output truncation, timeout cancellation, idle session cleanup, and keeps AI execution disabled', async () => {
    const client = await connectWsClient(`${baseWsUrl}?challengeId=${challengeAId}`);
    const ready = await client.nextMessage();
    assert.ok(ready.sessionId);

    const files = (await store.getById(challengeAId))?.files ?? [];
    const largeFile = files.find((f) => f.originalName === 'large.txt');
    assert.ok(largeFile);

    const truncRes = await client.runCmd(`cat ${largeFile.storedName}`);
    assert.equal(truncRes.prompt.exitCode, 0);
    const truncText = truncRes.outputs.map((o) => o.data ?? '').join('');
    assert.match(truncText, /output truncated at 256 KB limit/);

    // AbortSignal / timeout enforcement on runner
    const preview = new PreviewSandboxDriver(DEFAULT_TERMINAL_RESOURCE_LIMITS);
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const session = await preview.createSession(
      challengeAId,
      (await store.resolveWorkspacePath(challengeAId))!
    );
    const abortedOutcome = await preview.runCommand(
      session,
      {
        sessionId: session.sessionId,
        challengeId: challengeAId,
        command: 'ls',
        virtualCwd: '/workspace',
        limits: DEFAULT_TERMINAL_RESOURCE_LIMITS,
        networkPolicy: createOfflineNetworkPolicy(),
      },
      abortCtrl.signal
    );
    assert.equal(abortedOutcome.timedOut, true);
    assert.equal(abortedOutcome.exitCode, 124);

    // AI command execution remains locked
    await assert.rejects(
      () =>
        terminalService.executeApprovedCommand(ready.sessionId!, {
          approvalId: 'appr_1',
          challengeId: challengeAId,
          proposedByRole: 'command_proposer',
          command: 'ls',
          rationale: 'Test',
          approved: true,
        }),
      /disabled/i
    );

    // Idle reaper cleans up expired sessions
    const idleSession = await terminalService.createSession(challengeAId, 'idle-tester');
    const reaped = await terminalService.reapIdleSessions(
      Date.now() + DEFAULT_TERMINAL_RESOURCE_LIMITS.maxSessionIdleMs + 5000
    );
    assert.ok(reaped >= 1);
    assert.equal(terminalService.getSession(idleSession.sessionId), null);

    client.ws.close();

    // Nonexistent challengeId closes with policy code 1008
    await new Promise<void>((resolve) => {
      const badWs = new WebSocket(`${baseWsUrl}?challengeId=nonexistent_id`);
      badWs.on('close', (code) => {
        assert.equal(code, 1008);
        resolve();
      });
    });
  });

  it('enforces authentication for REST and WebSocket, Origin validation, and cross-user/cross-challenge isolation', async () => {
    const access = new TerminalAccessController({
      authToken: 'test-operator-secret-xyz',
      authRequired: true,
      allowedOrigins: ['https://trusted.lab.local'],
      requireOrigin: true,
      nodeEnv: 'test',
    });

    const securedService = new SandboxTerminalService(
      store,
      tmpDir,
      path.join(tmpDir, 'workspaces'),
      { authRequired: true }
    );
    await securedService.init();

    const app = express();
    app.use(express.json());
    app.use('/api/terminal', createTerminalRouter(store, securedService, access));

    const secServer = http.createServer(app);
    attachTerminalWebSocket(secServer, securedService, access);

    await new Promise<void>((resolve) => secServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = secServer.address();
    assert.ok(addr && typeof addr === 'object');
    const secHttpBase = `http://127.0.0.1:${addr.port}`;
    const secWsBase = `ws://127.0.0.1:${addr.port}/ws/terminal`;

    try {
      // 1. Unauthorized REST requests rejected (401)
      const unauthStatus = await fetch(`${secHttpBase}/api/terminal/status`);
      assert.equal(unauthStatus.status, 401);

      const badTokenHistory = await fetch(
        `${secHttpBase}/api/terminal/${challengeAId}/history`,
        { headers: { Authorization: 'Bearer wrong-token' } }
      );
      assert.equal(badTokenHistory.status, 401);

      // Valid REST request succeeds
      const okStatus = await fetch(`${secHttpBase}/api/terminal/status`, {
        headers: { Authorization: 'Bearer test-operator-secret-xyz' },
      });
      assert.equal(okStatus.status, 200);
      const statusJson = (await okStatus.json()) as { authRequired: boolean };
      assert.equal(statusJson.authRequired, true);

      // 2. Production mode without TERMINAL_ACCESS_TOKEN fails closed (503)
      const prodNoSecret = new TerminalAccessController({ nodeEnv: 'production' });
      assert.equal(prodNoSecret.isMisconfiguredProduction(), true);
      assert.equal(prodNoSecret.authenticateHeaders({}), null);

      // 3. Unauthorized WebSocket connection rejected (401)
      await assert.rejects(
        () =>
          connectWsClient(`${secWsBase}?challengeId=${challengeAId}`, {
            headers: { Origin: 'https://trusted.lab.local' },
          }),
        /HTTP 401/
      );

      // 4. Invalid Origin rejected (403) even with valid bearer token
      await assert.rejects(
        () =>
          connectWsClient(`${secWsBase}?challengeId=${challengeAId}`, {
            headers: {
              Origin: 'https://evil.attacker.example',
              Authorization: 'Bearer test-operator-secret-xyz',
            },
          }),
        /HTTP 403/
      );

      // Missing Origin rejected (403) when requireOrigin is enabled
      await assert.rejects(
        () =>
          connectWsClient(`${secWsBase}?challengeId=${challengeAId}`, {
            headers: { Authorization: 'Bearer test-operator-secret-xyz' },
          }),
        /HTTP 403/
      );

      // 5. Short-lived WS ticket issued via REST connects once and cannot be replayed
      const aliceToken = access.issueScopedBearerToken('alice');
      const bobToken = access.issueScopedBearerToken('bob');

      const ticketRes = await fetch(`${secHttpBase}/api/terminal/ws-ticket`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceToken}`,
          Origin: 'https://trusted.lab.local',
        },
        body: JSON.stringify({ challengeId: challengeAId }),
      });
      assert.equal(ticketRes.status, 201);
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      const aliceWs = await connectWsClient(
        `${secWsBase}?challengeId=${challengeAId}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { Origin: 'https://trusted.lab.local' } }
      );
      const readyMsg = await aliceWs.nextMessage();
      assert.equal(readyMsg.type, 'ready');
      aliceWs.ws.close();

      // Replaying the same single-use ticket fails with 401
      await assert.rejects(
        () =>
          connectWsClient(
            `${secWsBase}?challengeId=${challengeAId}&ticket=${encodeURIComponent(ticket)}`,
            { headers: { Origin: 'https://trusted.lab.local' } }
          ),
        /HTTP 401/
      );

      // 6. Cross-user & cross-challenge session isolation
      const aliceSession = await securedService.createSession(challengeAId, 'alice');
      assert.equal(securedService.getSession(aliceSession.sessionId, 'bob'), null);
      assert.ok(bobToken !== aliceToken);

      await assert.rejects(
        () => securedService.executeManualCommand(aliceSession.sessionId, 'pwd', 'bob', challengeAId),
        /cross-user/i
      );

      await securedService.executeManualCommand(aliceSession.sessionId, 'pwd', 'alice', challengeAId);
      const aliceHist = await securedService.getHistory(challengeAId, 'alice');
      const bobHist = await securedService.getHistory(challengeAId, 'bob');
      assert.ok(aliceHist.some((h) => h.command === 'pwd'));
      assert.equal(bobHist.some((h) => h.command === 'pwd'), false);

      await assert.rejects(
        () =>
          securedService.executeManualCommand(aliceSession.sessionId, 'pwd', 'alice', challengeBId),
        /cross-challenge/i
      );
    } finally {
      await securedService.shutdown();
      await new Promise<void>((resolve) => secServer.close(() => resolve()));
    }
  });

  it('validates CommandApprovalStore expiration, single-use replay, command hash, and session/challenge binding', () => {
    const approvals = new CommandApprovalStore();
    const baseTime = 1_700_000_000_000;

    const proposal = approvals.createProposal({
      challengeId: challengeAId,
      sessionId: 'sess_alice_1',
      ownerId: 'alice',
      command: 'strings artifact.bin',
      rationale: 'Inspect printable ASCII markers',
      proposedByRole: 'command_proposer',
      ttlMs: 60_000,
      nowMs: baseTime,
    });

    // Unapproved record must fail
    assert.throws(
      () =>
        approvals.verifyAndConsumeApproval({
          approvalId: proposal.approvalId,
          challengeId: challengeAId,
          sessionId: 'sess_alice_1',
          ownerId: 'alice',
          command: 'strings artifact.bin',
          nowMs: baseTime + 1000,
        }),
      /not been explicitly approved/i
    );

    // Cross-user approval rejected
    assert.throws(
      () => approvals.approveProposal(proposal.approvalId, 'bob', baseTime + 1000),
      /cross-user/i
    );

    approvals.approveProposal(proposal.approvalId, 'alice', baseTime + 1000);

    // Command hash mismatch rejected
    assert.throws(
      () =>
        approvals.verifyAndConsumeApproval({
          approvalId: proposal.approvalId,
          challengeId: challengeAId,
          sessionId: 'sess_alice_1',
          ownerId: 'alice',
          command: 'strings artifact.bin; cat /etc/passwd',
          nowMs: baseTime + 2000,
        }),
      /hash mismatch/i
    );

    // Cross-challenge & cross-session rejected
    assert.throws(
      () =>
        approvals.verifyAndConsumeApproval({
          approvalId: proposal.approvalId,
          challengeId: challengeBId,
          sessionId: 'sess_alice_1',
          ownerId: 'alice',
          command: 'strings artifact.bin',
          nowMs: baseTime + 2000,
        }),
      /challenge ID/i
    );
    assert.throws(
      () =>
        approvals.verifyAndConsumeApproval({
          approvalId: proposal.approvalId,
          challengeId: challengeAId,
          sessionId: 'sess_other',
          ownerId: 'alice',
          command: 'strings artifact.bin',
          nowMs: baseTime + 2000,
        }),
      /session ID/i
    );

    // Valid approval succeeds once
    const consumed = approvals.verifyAndConsumeApproval({
      approvalId: proposal.approvalId,
      challengeId: challengeAId,
      sessionId: 'sess_alice_1',
      ownerId: 'alice',
      command: 'strings artifact.bin',
      nowMs: baseTime + 2000,
    });
    assert.equal(consumed.used, true);

    // Single-use replay rejected
    assert.throws(
      () =>
        approvals.verifyAndConsumeApproval({
          approvalId: proposal.approvalId,
          challengeId: challengeAId,
          sessionId: 'sess_alice_1',
          ownerId: 'alice',
          command: 'strings artifact.bin',
          nowMs: baseTime + 3000,
        }),
      /already been consumed/i
    );

    // Expired approval rejected
    const expiring = approvals.createProposal({
      challengeId: challengeAId,
      sessionId: 'sess_alice_1',
      ownerId: 'alice',
      command: 'file artifact.bin',
      rationale: 'Check magic bytes',
      proposedByRole: 'analyst',
      ttlMs: 1000,
      nowMs: baseTime,
    });
    approvals.approveProposal(expiring.approvalId, 'alice', baseTime + 100);
    assert.throws(
      () =>
        approvals.verifyAndConsumeApproval({
          approvalId: expiring.approvalId,
          challengeId: challengeAId,
          sessionId: 'sess_alice_1',
          ownerId: 'alice',
          command: 'file artifact.bin',
          nowMs: baseTime + 5000,
        }),
      /expired/i
    );
  });

  it('verifies ContainerSandboxDriver hardening, tool probing accuracy, and competition network policies', async () => {
    const driver = new ContainerSandboxDriver(DEFAULT_TERMINAL_RESOURCE_LIMITS, 'ubuntu:24.04');

    // In Codespaces/AI Studio preview without Docker daemon, tools must not claim availability
    const dockerPresent = await driver.isAvailable();
    if (!dockerPresent) {
      const probed = await driver.probeTools();
      assert.equal(Object.values(probed).every((v) => v === false), true);
      const statuses = driver.getToolStatuses({ python3: true }, probed);
      assert.equal(statuses.every((s) => s.availableInActiveDriver === false), true);
    }

    // Verify hardened container flags for persistent sessions
    const args = driver.buildContainerStartArgs({
      sessionId: 'cterm_test123',
      challengeId: challengeAId,
      ownerId: 'alice',
      workspacePath: '/tmp/ws',
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: 'offline',
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      containerName: 'picoctf_sbx_cterm_test123',
    });

    assert.ok(args.includes('--network=none'));
    assert.ok(args.includes('--ipc=none'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges:true'));
    assert.ok(args.includes('65534:65534'));
    assert.ok(args.includes(`nofile=${DEFAULT_TERMINAL_RESOURCE_LIMITS.maxFileDescriptors}:${DEFAULT_TERMINAL_RESOURCE_LIMITS.maxFileDescriptors}`));

    // Competition network policy validation: blocks private IPs, metadata, wildcards, localhost
    assert.throws(
      () => validateCompetitionTarget({ host: '169.254.169.254', port: 80, protocol: 'tcp' }),
      /internal\/metadata|private, loopback, or metadata/i
    );
    assert.throws(
      () => validateCompetitionTarget({ host: '169.254.10.20', port: 80, protocol: 'tcp' }),
      /private, loopback, or metadata/i
    );
    assert.throws(
      () => validateCompetitionTarget({ host: '::ffff:127.0.0.1', port: 8080, protocol: 'tcp' }),
      /private, loopback, or metadata/i
    );
    assert.throws(
      () => validateCompetitionTarget({ host: '127.0.0.1', port: 3000, protocol: 'tcp' }),
      /private, loopback, or metadata/i
    );
    assert.throws(
      () => validateCompetitionTarget({ host: '10.0.0.5', port: 8080, protocol: 'tcp' }),
      /private, loopback, or metadata/i
    );
    assert.throws(
      () => validateCompetitionTarget({ host: 'localhost', port: 8080, protocol: 'tcp' }),
      /internal\/metadata/i
    );
    assert.throws(
      () => validateCompetitionTarget({ host: '*.picoctf.net', port: 443, protocol: 'tcp' }),
      /wildcards/i
    );

    const validPolicy = createCompetitionNetworkPolicy([
      { host: 'saturn.picoctf.net', port: 54321, protocol: 'tcp' },
    ]);
    assert.equal(validPolicy.mode, 'restricted-competition');
    assert.equal(validPolicy.defaultEgress, 'deny');
    assert.equal(validPolicy.allowedTargets.length, 1);
  });
});
