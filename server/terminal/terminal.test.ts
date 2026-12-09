import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { SandboxTerminalService } from './SandboxTerminalService.js';
import { attachTerminalWebSocket } from './terminalWsGateway.js';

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

describe('Stage 2 Terminal Sandbox & WebSocket Gateway', () => {
  let tmpDir: string;
  let store: JsonFileChallengeStore;
  let terminalService: SandboxTerminalService;
  let httpServer: http.Server;
  let baseWsUrl: string;
  let challengeAId: string;
  let challengeBId: string;
  let uploadedStoredNameA: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage2-test-'));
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

    // Large file to verify output truncation limit (> 256 KB)
    await store.attachFile(challengeAId, {
      originalName: 'large.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('A'.repeat(300 * 1024), 'utf-8'),
    });

    // Attempt symlink escape inside workspace A pointing to /etc/passwd
    const workspaceADir = await store.resolveWorkspacePath(challengeAId);
    assert.ok(workspaceADir);
    await fs.symlink('/etc/passwd', path.join(workspaceADir, 'escape_link')).catch(() => {});

    terminalService = new SandboxTerminalService(
      store,
      tmpDir,
      path.join(tmpDir, 'workspaces')
    );
    await terminalService.init();

    const app = express();
    httpServer = http.createServer(app);
    attachTerminalWebSocket(httpServer, terminalService);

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
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function connectWs(challengeId: string): Promise<{
    ws: WebSocket;
    nextMessage: () => Promise<WsServerMsg>;
    runCmd: (command: string) => Promise<{ outputs: WsServerMsg[]; prompt: WsServerMsg }>;
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${baseWsUrl}?challengeId=${encodeURIComponent(challengeId)}`);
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
    });
  }

  it('connects via WebSocket, handles resize, executes workspace tools, and disconnects cleanly', async () => {
    const client = await connectWs(challengeAId);
    const ready = await client.nextMessage();

    assert.equal(ready.type, 'ready');
    assert.equal(ready.challengeId, challengeAId);
    assert.equal(ready.virtualCwd, '/workspace');
    assert.equal(ready.driver, 'preview-sandbox');

    // Resize message should not fail
    client.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 36 }));
    client.ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await client.nextMessage();
    assert.equal(pong.type, 'pong');

    // Inspect uploaded file via ls, file, and piped base64 decode
    const lsRes = await client.runCmd('ls');
    assert.equal(lsRes.prompt.exitCode, 0);
    const lsText = lsRes.outputs.map((o) => o.data ?? '').join('');
    assert.match(lsText, new RegExp(uploadedStoredNameA));

    const decodeRes = await client.runCmd(`cat ${uploadedStoredNameA} | base64 -d`);
    assert.equal(decodeRes.prompt.exitCode, 0);
    assert.equal(decodeRes.outputs.map((o) => o.data ?? '').join(''), 'picoCTF{sandbox_verified}\n');

    const fileRes = await client.runCmd(`file ${uploadedStoredNameA}`);
    assert.equal(fileRes.prompt.exitCode, 0);
    assert.match(fileRes.outputs.map((o) => o.data ?? '').join(''), /ASCII text/);

    // Verify command history was persisted
    const history = await terminalService.getHistory(challengeAId);
    assert.ok(history.some((h) => h.command === `cat ${uploadedStoredNameA} | base64 -d`));

    client.ws.close();
  });

  it('enforces workspace isolation, blocks host access, symlinks, shells, and secrets', async () => {
    const client = await connectWs(challengeAId);
    const ready = await client.nextMessage();
    assert.equal(ready.type, 'ready');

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

    // Symlink escape blocked
    const symRes = await client.runCmd('cat escape_link');
    assert.notEqual(symRes.prompt.exitCode, 0);
    assert.match(symRes.outputs.map((o) => o.data ?? '').join(''), /symlink|blocked/i);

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

  it('enforces output truncation limits, handles invalid workspaces, and keeps AI execution disabled', async () => {
    const client = await connectWs(challengeAId);
    const ready = await client.nextMessage();
    assert.ok(ready.sessionId);

    const largeRes = await client.runCmd(`cat ${ready.sessionId ? '' : ''}`);
    assert.notEqual(largeRes.prompt.exitCode, 0);

    const files = (await store.getById(challengeAId))?.files ?? [];
    const largeFile = files.find((f) => f.originalName === 'large.txt');
    assert.ok(largeFile);

    const truncRes = await client.runCmd(`cat ${largeFile.storedName}`);
    assert.equal(truncRes.prompt.exitCode, 0);
    const truncText = truncRes.outputs.map((o) => o.data ?? '').join('');
    assert.match(truncText, /output truncated at 256 KB limit/);

    // AI command execution remains locked in Stage 2
    await assert.rejects(
      () =>
        terminalService.executeApprovedCommand(ready.sessionId!, {
          requestId: 'req_1',
          challengeId: challengeAId,
          proposedByRole: 'command_proposer',
          command: 'ls',
          rationale: 'Test',
          approved: true,
        }),
      /disabled/i
    );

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
});
