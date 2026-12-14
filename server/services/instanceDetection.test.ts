import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { Challenge } from '../../shared/types.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createChallengesRouter } from '../routes/challengesRouter.js';
import { createTerminalRouter } from '../routes/terminalRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { ChallengeInstanceDetectionService, detectChallengeInstanceDeterministically } from './ChallengeInstanceDetectionService.js';
import { ChallengeIntelligenceService } from './ChallengeIntelligenceService.js';
import { ChallengeAnalystAgent } from './specialists/SpecialistAgents.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { SharedEvidenceStore } from '../storage/SharedEvidenceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

describe('HeroComposer Automatic Competition Instance Detection', () => {
  it('extracts nc, udp, socat, ssh, and explicit service URLs while excluding docs/reference and download URLs', () => {
    const ncResult = detectChallengeInstanceDeterministically({
      title: 'Warmup Netcat',
      description: 'Decrypt the token after connecting via `nc saturn.picoctf.net 51234`. Password required on prompt.',
      officialLinks: [
        'https://primer.picoctf.org/#netcat',
        'https://github.com/picoCTF/sample-notes',
        'https://cdn.example.com/files/chall.zip',
      ],
    });
    assert.equal(ncResult.detection.status, 'INSTANCE_AVAILABLE');
    assert.equal(ncResult.detection.hostname, 'saturn.picoctf.net');
    assert.equal(ncResult.detection.port, 51234);
    assert.equal(ncResult.detection.protocol, 'nc');
    assert.equal(ncResult.detection.credentialsRequired, true);
    assert.ok(ncResult.detection.sourceExcerpt?.includes('nc saturn.picoctf.net 51234'));
    assert.equal(ncResult.proposedInstance?.allowedInNetworkPolicy, false);
    assert.ok(ncResult.detection.referenceLinks.includes('https://primer.picoctf.org/#netcat'));
    assert.ok(ncResult.detection.referenceLinks.includes('https://github.com/picoCTF/sample-notes'));
    assert.ok(ncResult.detection.downloadableFiles.includes('https://cdn.example.com/files/chall.zip'));

    const udpResult = detectChallengeInstanceDeterministically({
      title: 'UDP Echo',
      instructions: 'Send packet with nc -u mercury.picoctf.net 44110',
    });
    assert.equal(udpResult.detection.status, 'INSTANCE_AVAILABLE');
    assert.equal(udpResult.detection.protocol, 'udp');
    assert.equal(udpResult.detection.port, 44110);

    const socatResult = detectChallengeInstanceDeterministically({
      title: 'Socat Pwn',
      description: 'Overflow the buffer on socat - TCP:titan.picoctf.net:60222',
    });
    assert.equal(socatResult.detection.status, 'INSTANCE_AVAILABLE');
    assert.equal(socatResult.detection.detectedCategory, 'Binary Exploitation');
    assert.equal(socatResult.detection.protocol, 'tcp');
    assert.equal(socatResult.detection.hostname, 'titan.picoctf.net');
    assert.equal(socatResult.detection.port, 60222);

    const sshResult = detectChallengeInstanceDeterministically({
      title: 'SSH Challenge',
      description: 'Login with ssh -p 55522 ctf-player@venus.picoctf.net using password "secret".',
    });
    assert.equal(sshResult.detection.status, 'INSTANCE_AVAILABLE');
    assert.equal(sshResult.detection.hostname, 'venus.picoctf.net');
    assert.equal(sshResult.detection.port, 55522);
    assert.equal(sshResult.detection.credentialsRequired, true);

    const httpResult = detectChallengeInstanceDeterministically({
      title: 'Cookie Monster',
      description: 'Inspect the web service and JWT cookie at http://saturn.picoctf.net:64123/',
    });
    assert.equal(httpResult.detection.status, 'INSTANCE_AVAILABLE');
    assert.equal(httpResult.detection.detectedCategory, 'Web Exploitation');
    assert.equal(httpResult.detection.protocol, 'http');
    assert.equal(httpResult.detection.hostname, 'saturn.picoctf.net');
    assert.equal(httpResult.detection.port, 64123);
  });

  it('classifies files-only challenges as NO_INSTANCE without creating instance configs', () => {
    const res = detectChallengeInstanceDeterministically({
      title: 'Static RSA Ciphertext',
      description: 'Read Wikipedia https://en.wikipedia.org/wiki/RSA_(cryptosystem) and decrypt cipher.txt.',
      uploadedFiles: [{ name: 'cipher.txt', contentPreview: 'n = 999630013489\ne = 65537\n' }],
      officialLinks: ['https://artifacts.example.org/files/cipher.zip'],
    });

    assert.equal(res.detection.status, 'NO_INSTANCE');
    assert.equal(res.detection.detectedCategory, 'Cryptography');
    assert.equal(res.detection.hostname, null);
    assert.equal(res.detection.port, null);
    assert.equal(res.proposedInstance, undefined);
    assert.ok(res.detection.downloadableFiles.includes('cipher.txt'));
    assert.ok(res.detection.downloadableFiles.includes('https://artifacts.example.org/files/cipher.zip'));
    assert.ok(res.detection.referenceLinks.includes('https://en.wikipedia.org/wiki/RSA_(cryptosystem)'));
  });

  it('returns INSTANCE_UNCONFIRMED with explicit missingInformation when hints lack endpoints or violate policy', () => {
    const launchOnly = detectChallengeInstanceDeterministically({
      title: 'On-Demand Server',
      description: 'Click Launch Instance to start your server. Additional details will be available once running.',
    });
    assert.equal(launchOnly.detection.status, 'INSTANCE_UNCONFIRMED');
    assert.equal(launchOnly.detection.hostname, null);
    assert.equal(launchOnly.detection.port, null);
    assert.ok(launchOnly.detection.missingInformation.length >= 1);
    assert.equal(launchOnly.proposedInstance, undefined);

    const portOnly = detectChallengeInstanceDeterministically({
      title: 'Missing Host',
      description: 'Connect on port 5000 after downloading the client script.',
    });
    assert.equal(portOnly.detection.status, 'INSTANCE_UNCONFIRMED');
    assert.match(portOnly.detection.missingInformation.join(' '), /port is referenced/i);

    const loopbackBlocked = detectChallengeInstanceDeterministically({
      title: 'Internal Host',
      description: 'Try nc 127.0.0.1 8080 or http://169.254.169.254/latest/meta-data/',
    });
    assert.equal(loopbackBlocked.detection.status, 'INSTANCE_UNCONFIRMED');
    assert.equal(loopbackBlocked.detection.hostname, null);
    assert.equal(loopbackBlocked.proposedInstance, undefined);
  });

  it('enforces opt-in workspace-scoped terminal authorization, lifecycle revocation, file re-detection, and intelligence/evidence alignment', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-instance-detect-'));
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    await fs.mkdir(workspacesRoot, { recursive: true });

    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();

      const access = new TerminalAccessController({ authRequired: false, nodeEnv: 'test' });
      const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
        authRequired: false,
      });
      await terminalService.init();

      const detectionService = new ChallengeInstanceDetectionService({ store });
      const fakeDnsLookup = async () => [{ address: '34.120.55.10', family: 4 }];

      const app = express();
      app.use(express.json());
      app.use(
        '/api/challenges',
        createChallengesRouter(store, access, {
          terminalService,
          detectionService,
          dnsLookup: fakeDnsLookup,
        })
      );
      app.use('/api/terminal', createTerminalRouter(store, terminalService, access));

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. Create challenge via HeroComposer flow with autoDetectInstance + autoDetectCategory
        const createRes = await fetch(`${baseUrl}/api/challenges`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Banner Grab',
            category: 'General Skills',
            difficulty: 'easy',
            points: 100,
            description: 'Connect to the RSA oracle via `nc saturn.picoctf.net 51234` and decrypt the ciphertext.',
            instructions: 'Official guide: https://primer.picoctf.org/',
            autoDetectInstance: true,
            autoDetectCategory: true,
            useAi: false,
          }),
        });
        assert.equal(createRes.status, 201);
        const { challenge: c1 } = (await createRes.json()) as { challenge: Challenge };
        assert.equal(c1.category, 'Cryptography');
        assert.equal(c1.instanceDetection?.status, 'INSTANCE_AVAILABLE');
        assert.equal(c1.instance?.host, 'saturn.picoctf.net');
        assert.equal(c1.instance?.port, 51234);
        // MUST NEVER auto-authorize on detection
        assert.equal(c1.instance?.allowedInNetworkPolicy, false);

        const initialPolicy = await fetch(`${baseUrl}/api/terminal/${c1.id}/policy`);
        assert.equal(initialPolicy.status, 200);
        const initialPolicyData = (await initialPolicy.json()) as {
          networkMode: string;
          allowedTargets: unknown[];
        };
        assert.equal(initialPolicyData.networkMode, 'offline');
        assert.equal(initialPolicyData.allowedTargets.length, 0);

        // 2. Create second challenge (files-only NO_INSTANCE) to ensure workspace isolation
        const noInstRes = await fetch(`${baseUrl}/api/challenges`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Local Forensics',
            category: 'Forensics',
            difficulty: 'easy',
            points: 50,
            description: 'Inspect packet headers in capture.pcap with tshark locally.',
            autoDetectInstance: true,
            useAi: false,
          }),
        });
        assert.equal(noInstRes.status, 201);
        const { challenge: c2 } = (await noInstRes.json()) as { challenge: Challenge };
        assert.equal(c2.instanceDetection?.status, 'NO_INSTANCE');
        assert.equal(c2.instance, undefined);

        // 3. Explicit user confirmation authorizes ONLY c1 workspace
        const allowRes = await fetch(`${baseUrl}/api/challenges/${c1.id}/instance/allow`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved: true }),
        });
        assert.equal(allowRes.status, 200);
        const { challenge: c1Allowed } = (await allowRes.json()) as { challenge: Challenge };
        assert.equal(c1Allowed.instance?.allowedInNetworkPolicy, true);

        const c1PolicyRes = await fetch(`${baseUrl}/api/terminal/${c1.id}/policy`);
        const c1Policy = (await c1PolicyRes.json()) as {
          networkMode: string;
          allowedTargets: Array<{ host: string; port: number; protocol: string; scope: string }>;
        };
        assert.equal(c1Policy.networkMode, 'restricted-competition');
        assert.equal(c1Policy.allowedTargets.length, 1);
        assert.deepEqual(c1Policy.allowedTargets[0], {
          host: 'saturn.picoctf.net',
          port: 51234,
          protocol: 'tcp',
          scope: 'workspace',
        });

        // Workspace c2 MUST remain strictly offline
        const c2PolicyRes = await fetch(`${baseUrl}/api/terminal/${c2.id}/policy`);
        const c2Policy = (await c2PolicyRes.json()) as { networkMode: string; allowedTargets: unknown[] };
        assert.equal(c2Policy.networkMode, 'offline');
        assert.equal(c2Policy.allowedTargets.length, 0);

        // 4. Stopping instance automatically revokes network permission
        const stopRes = await fetch(`${baseUrl}/api/challenges/${c1.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instance: {
              ...c1Allowed.instance,
              active: false,
              status: 'stopped',
            },
          }),
        });
        assert.equal(stopRes.status, 200);
        const { challenge: c1Stopped } = (await stopRes.json()) as { challenge: Challenge };
        assert.equal(c1Stopped.instance?.allowedInNetworkPolicy, false);

        const c1AfterStopPolicyRes = await fetch(`${baseUrl}/api/terminal/${c1.id}/policy`);
        const c1AfterStopPolicy = (await c1AfterStopPolicyRes.json()) as {
          networkMode: string;
          allowedTargets: unknown[];
        };
        assert.equal(c1AfterStopPolicy.networkMode, 'offline');
        assert.equal(c1AfterStopPolicy.allowedTargets.length, 0);

        // 5. Re-enable & expire via past expiresAt -> policy query auto-revokes and marks expired
        await fetch(`${baseUrl}/api/challenges/${c1.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instance: {
              ...c1Allowed.instance,
              active: true,
              status: 'running',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          }),
        });
        await fetch(`${baseUrl}/api/challenges/${c1.id}/instance/allow`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved: true }),
        });
        // Set expiration in the past directly in store to simulate passage of time
        const beforeExpire = await store.getById(c1.id);
        await store.update(c1.id, {
          instance: {
            ...beforeExpire!.instance!,
            expiresAt: new Date(Date.now() - 5_000).toISOString(),
          },
        });
        const expiredPolicyRes = await fetch(`${baseUrl}/api/terminal/${c1.id}/policy`);
        const expiredPolicy = (await expiredPolicyRes.json()) as {
          networkMode: string;
          allowedTargets: unknown[];
        };
        assert.equal(expiredPolicy.networkMode, 'offline');
        assert.equal(expiredPolicy.allowedTargets.length, 0);
        const afterExpire = await store.getById(c1.id);
        assert.equal(afterExpire?.instance?.status, 'expired');
        assert.equal(afterExpire?.instance?.allowedInNetworkPolicy, false);

        // 6. Uploaded file re-detection on c2 detects endpoint inside uploaded instructions.txt
        const form = new FormData();
        form.append(
          'file',
          new Blob(['Launch confirmed: nc jupiter.challenges.picoctf.org 12345\n'], {
            type: 'text/plain',
          }),
          'instructions.txt'
        );
        const uploadRes = await fetch(`${baseUrl}/api/challenges/${c2.id}/files`, {
          method: 'POST',
          body: form,
        });
        assert.equal(uploadRes.status, 201);

        const redetectRes = await fetch(`${baseUrl}/api/challenges/${c2.id}/instance/detect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ useAi: false }),
        });
        assert.equal(redetectRes.status, 200);
        const { challenge: c2Updated } = (await redetectRes.json()) as { challenge: Challenge };
        assert.equal(c2Updated.instanceDetection?.status, 'INSTANCE_AVAILABLE');
        assert.equal(c2Updated.instance?.host, 'jupiter.challenges.picoctf.org');
        assert.equal(c2Updated.instance?.port, 12345);
        assert.equal(c2Updated.instance?.allowedInNetworkPolicy, false);

        // 7. Specialist Agent prompt, SharedEvidenceStore, and ChallengeIntelligenceService reflect instanceDetection
        const intelligenceService = new ChallengeIntelligenceService({
          store,
          workspaceStore: wsStore,
          registry: new ProviderRegistry(),
        });
        const profile = await intelligenceService.generateProfile({
          challengeId: c2Updated.id,
          auth: { authenticated: true, ownerId: c2Updated.ownerId ?? 'local-dev', via: 'local-dev' },
        });
        assert.ok(
          profile.knownInformation.some(
            (fact) =>
              fact.id === 'fact_instance_detected' &&
              fact.provenance === 'challenge_fact' &&
              fact.ref === 'instanceDetection' &&
              fact.text.includes('jupiter.challenges.picoctf.org:12345')
          )
        );

        const packet = {
          fileSections: [],
          summaries: [],
          verifiedFileNames: new Map<string, { id: string; sha256Prefix: string }>(),
          terminalHistory: [],
        };

        const specialist = new ChallengeAnalystAgent();
        const messages = specialist.buildMessages({
          runId: 'run_test',
          taskId: 'task_test',
          ownerId: c2Updated.ownerId ?? 'local-dev',
          challenge: c2Updated,
          taskCategory: 'digital_forensics',
          includeFiles: false,
          maxOutputTokens: 500,
          requestedModel: 'auto',
          allowPaidTiers: false,
          evidencePacket: packet,
          priorFindings: [],
          contradictions: [],
          signal: new AbortController().signal,
        });
        assert.ok(messages[1].content.includes('Automatic Instance Detection (INSTANCE_AVAILABLE)'));

        const evidenceStore = new SharedEvidenceStore('run_test', c2Updated, packet);
        const ingested = evidenceStore.ingestFinding({
          specialistRole: 'challenge_analyst',
          taskId: 'task_1',
          draft: {
            kind: 'observation',
            claim: 'Detected competition endpoint jupiter.challenges.picoctf.org:12345 awaits manual allowlist confirmation.',
            confidence: 'high',
            confidenceBasis: 'Directly extracted by ChallengeInstanceDetectionService',
            sources: [
              {
                sourceType: 'challenge_field',
                refId: 'instanceDetection',
                label: 'Instance Detection',
              },
            ],
          },
        });
        assert.equal(ingested.item.sources[0]?.refId, 'instanceDetection');
        assert.equal(ingested.item.kind, 'observation');
      } finally {
        await terminalService.shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
