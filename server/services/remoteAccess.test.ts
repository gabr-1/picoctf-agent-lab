import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Challenge, TerminalResourceLimits } from '../../shared/types.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import {
  createCompetitionNetworkPolicy,
  createOfflineNetworkPolicy,
} from '../terminal/networkPolicy.js';
import { LinuxProcessSandboxDriver } from '../terminal/drivers/LinuxProcessSandboxDriver.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { classifyDeterministically } from './AnalystRouterService.js';
import {
  ChallengeInstanceDetectionService,
  detectChallengeInstanceDeterministically,
} from './ChallengeInstanceDetectionService.js';
import { ChallengeSolveService } from './ChallengeSolveService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import {
  fetchWithSafeRedirects,
  RemoteChallengeAccessService,
} from './RemoteChallengeAccessService.js';
import { VerificationEngineService } from './VerificationEngineService.js';

const TEST_LIMITS: TerminalResourceLimits = {
  maxCommandTimeoutMs: 15_000,
  maxOutputBytes: 64 * 1024,
  maxFileReadBytes: 256 * 1024,
  maxWorkspaceBytes: 16 * 1024 * 1024,
  maxFileDescriptors: 64,
  maxFileWriteBytes: 1024 * 1024,
  maxSessionIdleMs: 300_000,
  cpus: '1',
  memoryMb: 256,
  pidsLimit: 64,
};

function makeWorkspace(overrides: Partial<Challenge> = {}): Challenge {
  const now = new Date().toISOString();
  return {
    id: 'ws_remote_test',
    ownerId: 'local-dev',
    title: 'Remote Test',
    category: 'General Skills',
    difficulty: 'easy',
    points: 100,
    status: 'unsolved',
    source: 'Test',
    description: '',
    notes: '',
    flagFormat: 'picoCTF{...}',
    submittedFlag: '',
    files: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Automatic Remote CTF Instance & Download Access', () => {
  it('detects submitted instance links and download links cleanly and routes them to SOLVE while keeping web build prompts in BUILD', () => {
    const httpInstancePrompt = 'solve https://web-chall.example.com/login';
    const instDet = detectChallengeInstanceDeterministically({
      description: httpInstancePrompt,
    });
    assert.equal(instDet.detection.status, 'INSTANCE_AVAILABLE');
    assert.equal(instDet.detection.hostname, 'web-chall.example.com');
    assert.equal(instDet.detection.port, 443);
    assert.equal(instDet.detection.protocol, 'http');

    const instRoute = classifyDeterministically({
      workspace: makeWorkspace(),
      description: httpInstancePrompt,
      attachments: [],
    });
    assert.equal(instRoute.mode, 'SOLVE');

    const downloadPrompt = 'https://cdn.example.com/files/chall.zip';
    const dlDet = detectChallengeInstanceDeterministically({
      description: downloadPrompt,
    });
    assert.equal(dlDet.detection.status, 'NO_INSTANCE');
    assert.deepEqual(dlDet.detection.downloadableFiles, ['https://cdn.example.com/files/chall.zip']);

    const dlRoute = classifyDeterministically({
      workspace: makeWorkspace(),
      description: downloadPrompt,
      attachments: [],
    });
    assert.equal(dlRoute.mode, 'SOLVE');

    const buildRoute = classifyDeterministically({
      workspace: makeWorkspace(),
      description: 'Build a website like https://example.com',
      attachments: [],
    });
    assert.equal(buildRoute.mode, 'BUILD');
  });

  it('blocks unsafe local, private DNS, credentialed, non-HTTP, and redirect-to-loopback URLs', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const privateDns = async () => [{ address: '10.0.0.25', family: 4 }];

    await assert.rejects(
      () =>
        fetchWithSafeRedirects('http://127.0.0.1:8080/admin', {
          dnsLookup: publicDns,
          fetchFn: async () => new Response('secret'),
        }),
      /blocked|loopback|public/i
    );

    await assert.rejects(
      () =>
        fetchWithSafeRedirects('http://169.254.169.254/latest/meta-data/', {
          dnsLookup: publicDns,
          fetchFn: async () => new Response('secret'),
        }),
      /blocked|link-local|metadata|public/i
    );

    await assert.rejects(
      () =>
        fetchWithSafeRedirects('file:///etc/passwd', {
          dnsLookup: publicDns,
          fetchFn: async () => new Response('secret'),
        }),
      /Unsupported URL scheme/i
    );

    await assert.rejects(
      () =>
        fetchWithSafeRedirects('https://user:pass@public.example.com/chall.zip', {
          dnsLookup: publicDns,
          fetchFn: async () => new Response('ok'),
        }),
      /credentials/i
    );

    await assert.rejects(
      () =>
        fetchWithSafeRedirects('https://internal-alias.example.com/chall.zip', {
          dnsLookup: privateDns,
          fetchFn: async () => new Response('ok'),
        }),
      /private|blocked/i
    );

    await assert.rejects(
      () =>
        fetchWithSafeRedirects('https://redirect.example.com/chall.zip', {
          dnsLookup: publicDns,
          fetchFn: async () =>
            new Response(null, {
              status: 302,
              headers: { Location: 'http://127.0.0.1:9000/internal' },
            }),
        }),
      /blocked|loopback|public/i
    );
  });

  it('auto-downloads remote challenge artifacts and auto-authorizes + probes live HTTP & TCP instances during solve', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t44-remote-solve-'));
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    await fs.mkdir(workspacesRoot, { recursive: true });

    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const stage5Store = new Stage5WorkspaceStore(tmpDir);
      await stage5Store.init();
      const runManager = new AgentRunManager(tmpDir);
      await runManager.init();
      const usageLedger = new ModelUsageLedger(tmpDir);
      await usageLedger.init();

      const registry = new ProviderRegistry();
      const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
        authRequired: false,
      });
      await terminalService.init();

      const detectionService = new ChallengeInstanceDetectionService({ store });
      const orchestratorService = new AgentOrchestratorService({
        store,
        registry,
        runManager,
        usageLedger,
        terminalService,
      });
      const verificationService = new VerificationEngineService({
        store,
        workspaceStore: stage5Store,
        registry,
        runManager,
        usageLedger,
        terminalService,
      });

      const publicDns = async () => [{ address: '34.120.55.10', family: 4 }];
      const mockFetch = async (input: string | URL | Request): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://artifacts.ctf.example/files/secret.txt') {
          return new Response('Extracted secret: picoCTF{auto_dl_verified_1}\n', {
            status: 200,
            headers: {
              'Content-Type': 'text/plain',
              'Content-Disposition': 'attachment; filename="secret.txt"',
            },
          });
        }
        if (url === 'http://web.ctf.example:8080/flag') {
          return new Response('<html><body>Flag: picoCTF{live_http_agent_2}</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response('Not found', { status: 404 });
      };

      const remoteAccessService = new RemoteChallengeAccessService({
        dnsLookup: publicDns,
        fetchFn: mockFetch,
        tcpProbeFn: async ({ host, port }) => ({
          reachable: true,
          banner: `Welcome to ${host}:${port}!\npicoCTF{tcp_banner_agent_3}\n`,
          latencyMs: 14,
        }),
      });

      const solveService = new ChallengeSolveService({
        store,
        stage5Store,
        providerRegistry: registry,
        detectionService,
        orchestratorService,
        verificationService,
        terminalService,
        remoteAccessService,
        dataDir: tmpDir,
      });
      await solveService.init();

      const auth = { authenticated: true, ownerId: 'local-dev', via: 'local-dev' as const };

      // 1. Download-link challenge -> auto-downloads artifact and verifies flag
      const dlChallenge = await store.create({
        title: 'Remote Artifact Download',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        description: 'Download and inspect https://artifacts.ctf.example/files/secret.txt',
        ownerId: 'local-dev',
      });
      const dlStart = await solveService.startSolve(
        {
          challengeId: dlChallenge.id,
        },
        auth
      );
      const dlFinal = await solveService.waitForSolve(dlStart.solveId);
      assert.equal(dlFinal?.verified, true);
      assert.equal(dlFinal?.verifiedFlag, 'picoCTF{auto_dl_verified_1}');
      assert.ok(dlFinal?.evidenceSummary.inspectedArtifacts.includes('secret.txt'));

      // 2. Live HTTP instance link -> auto-allows workspace policy, probes live HTTP endpoint, and recovers flag
      const httpChallenge = await store.create({
        title: 'Live Web Instance',
        category: 'Web Exploitation',
        difficulty: 'easy',
        points: 150,
        description: 'Solve http://web.ctf.example:8080/flag',
        ownerId: 'local-dev',
      });
      const httpStart = await solveService.startSolve(
        {
          challengeId: httpChallenge.id,
        },
        auth
      );
      const httpFinal = await solveService.waitForSolve(httpStart.solveId);
      assert.equal(httpFinal?.verified, true);
      assert.equal(httpFinal?.verifiedFlag, 'picoCTF{live_http_agent_2}');
      assert.equal(httpFinal?.technicalDetails?.workspace.networkMode, 'restricted-competition');

      const refreshedHttpChallenge = await store.getById(httpChallenge.id);
      assert.equal(refreshedHttpChallenge?.instance?.allowedInNetworkPolicy, true);
      assert.equal(refreshedHttpChallenge?.instance?.status, 'running');

      const httpPolicy = terminalService.getChallengeNetworkPolicySummary(httpChallenge.id);
      assert.equal(httpPolicy.networkMode, 'restricted-competition');
      assert.equal(httpPolicy.allowedTargets[0]?.host, 'web.ctf.example');
      assert.equal(httpPolicy.allowedTargets[0]?.port, 8080);

      // 3. Live TCP instance -> auto-allows workspace policy and probes banner
      const tcpChallenge = await store.create({
        title: 'TCP Banner Instance',
        category: 'General Skills',
        difficulty: 'easy',
        points: 100,
        description: 'Connect using nc tcp.ctf.example 31337',
        ownerId: 'local-dev',
      });
      const tcpStart = await solveService.startSolve(
        {
          challengeId: tcpChallenge.id,
        },
        auth
      );
      const tcpFinal = await solveService.waitForSolve(tcpStart.solveId);
      assert.equal(tcpFinal?.verified, true);
      assert.equal(tcpFinal?.verifiedFlag, 'picoCTF{tcp_banner_agent_3}');
      assert.equal(tcpFinal?.technicalDetails?.workspace.networkMode, 'restricted-competition');

      await terminalService.shutdown();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('allows curl flags properly in LinuxProcessSandboxDriver when target is authorized and blocks unauthorized or offline curl', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'b345t44-curl-driver-'));
    try {
      let capturedArgs: string[] = [];
      const driver = new LinuxProcessSandboxDriver(TEST_LIMITS, {
        kind: 'linux-process',
        dnsLookup: async () => [{ address: '34.120.55.10', family: 4 }],
        spawnExecutor: async (_cmd, args) => {
          capturedArgs = args;
          return {
            exitCode: 0,
            stdout: 'ok',
            stderr: '',
            timedOut: false,
            truncated: false,
          };
        },
      });

      const session = await driver.createSession('ch_curl', tmpDir, 'local-dev');
      const allowedPolicy = createCompetitionNetworkPolicy([
        { host: 'web.ctf.example', port: 8443, protocol: 'tcp' },
      ]);

      const okRes = await driver.runCommand(session, {
        sessionId: session.sessionId,
        challengeId: 'ch_curl',
        command: 'curl -s -L -k -H "X-Test: 1" -d "a=1" -o out.txt https://web.ctf.example:8443/flag',
        virtualCwd: '/workspace',
        limits: TEST_LIMITS,
        networkPolicy: allowedPolicy,
      });
      assert.equal(okRes.exitCode, 0);
      assert.ok(capturedArgs.includes('https://web.ctf.example:8443/flag'));
      assert.ok(capturedArgs.includes('out.txt'));

      const blockedOther = await driver.runCommand(session, {
        sessionId: session.sessionId,
        challengeId: 'ch_curl',
        command: 'curl -s https://other-host.example/flag',
        virtualCwd: '/workspace',
        limits: TEST_LIMITS,
        networkPolicy: allowedPolicy,
      });
      assert.equal(blockedOther.exitCode, 126);
      assert.match(blockedOther.stderr, /not in allowed competition targets/i);

      const blockedOffline = await driver.runCommand(session, {
        sessionId: session.sessionId,
        challengeId: 'ch_curl',
        command: 'curl -s https://web.ctf.example:8443/flag',
        virtualCwd: '/workspace',
        limits: TEST_LIMITS,
        networkPolicy: createOfflineNetworkPolicy(),
      });
      assert.equal(blockedOffline.exitCode, 126);
      assert.match(blockedOffline.stderr, /offline network mode/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
