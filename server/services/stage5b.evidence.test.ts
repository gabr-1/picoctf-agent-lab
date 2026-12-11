import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { EvidenceWorkspaceResponse, HypothesisRecord } from '../../shared/types.js';
import { createEvidenceRouter } from '../routes/evidenceRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { AgentRunManager } from './AgentRunManager.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';

describe('Stage 5B — Interactive Evidence Workspace', () => {
  it('persists notebook items, prevents personal note auto-verification, detects duplicates without hiding contradictions, tracks hypotheses/timeline, and filters via backend', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5b-'));
    try {
      const store = new JsonFileChallengeStore(tmpDir);
      await store.init();
      const wsStore = new Stage5WorkspaceStore(tmpDir);
      await wsStore.init();
      const runManager = new AgentRunManager(tmpDir);
      await runManager.init();

      const access = new TerminalAccessController({ authRequired: true, nodeEnv: 'test' });
      const aliceToken = access.issueScopedBearerToken('alice');
      const bobToken = access.issueScopedBearerToken('bob');

      const challenge = await store.create({
        ownerId: 'alice',
        title: 'Forensic Header Puzzle',
        category: 'Forensics',
        difficulty: 'medium',
        points: 150,
        description: 'Inspect sample.bin endianness and encryption headers.',
      });

      // Seed an actual persisted orchestration run with specialist items
      await runManager.createRun({
        runId: 'run_seed_5b',
        ownerId: 'alice',
        challengeId: challenge.id,
        challengeTitle: challenge.title,
        taskCategory: 'digital_forensics',
        status: 'completed',
        phase: 'completed',
        requestedModel: 'auto',
        includeFiles: true,
        maxOutputTokens: 1600,
        selectedSpecialists: ['challenge_analyst', 'verification_analyst'],
        skippedSpecialists: [],
        tasks: [],
        evidence: [
          {
            id: 'ev_spec_1',
            runId: 'run_seed_5b',
            challengeId: challenge.id,
            specialistRole: 'challenge_analyst',
            taskId: 'task_1',
            kind: 'observation',
            claim: 'sample.bin declares little-endian header metadata.',
            confidence: 'high',
            confidenceBasis: 'Read magic bytes from sample.bin.',
            sources: [{ sourceType: 'workspace_file', refId: 'sample.bin', label: 'sample.bin' }],
            verifiedByTaskIds: ['task_verify'],
            contradictsIds: [],
            createdAt: new Date(Date.now() - 2000).toISOString(),
          },
        ],
        contradictions: [],
        events: [
          {
            id: 'evt_run_1',
            timestamp: new Date(Date.now() - 1000).toISOString(),
            phase: 'completed',
            type: 'run_completed',
            message: 'Completed orchestration run.',
          },
        ],
        limits: runManager.getDefaultRunLimits(),
        usageSummary: {
          runId: 'run_seed_5b',
          totalCalls: 1,
          maxCallsBudget: 8,
          actualPromptTokens: 50,
          actualCompletionTokens: 20,
          actualTotalTokens: 70,
          estimatedPromptTokensTotal: 40,
          hasProviderReportedCost: false,
          providerReportedCostUsd: null,
          estimatedCostUsd: null,
          undocumentedPricingCalls: 1,
          usdCeiling: null,
          freeOnlyDefault: true,
          modelsUsed: ['mock-free'],
        },
        sandboxInventory: {
          activeDriver: 'preview-sandbox',
          networkMode: 'offline',
          aiCommandExecutionEnabled: false,
          workspaceFileCount: 1,
          analyzedFiles: [],
          terminalHistoryCount: 0,
        },
        report: null,
        warnings: [],
        createdAt: new Date(Date.now() - 3000).toISOString(),
        updatedAt: new Date(Date.now() - 1000).toISOString(),
      });

      const service = new EvidenceWorkspaceService({
        store,
        workspaceStore: wsStore,
        runManager,
      });
      const app = express();
      app.use(express.json());
      app.use('/api/evidence', createEvidenceRouter(service, access));

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. Sync from persisted agent run
        const syncRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}/sync`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${aliceToken}` },
        });
        assert.equal(syncRes.status, 200);
        const syncData = (await syncRes.json()) as { importedCount: number; totalCount: number };
        assert.equal(syncData.importedCount, 1);

        // 2. Add personal note trying to set classification='verified_finding' -> coerced to 'personal_observation'
        const noteRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}/notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            claim: 'Personal check confirms sample.bin begins with PK bytes.',
            classification: 'verified_finding',
            confidence: 'high',
            linkedStepIds: ['step_1_abc'],
          }),
        });
        assert.equal(noteRes.status, 201);
        const { item: personalItem } = (await noteRes.json()) as {
          item: EvidenceWorkspaceResponse['items'][number];
        };
        assert.equal(personalItem.classification, 'personal_observation');

        // 3. Add duplicate personal note -> flagged as duplicateOfId
        const dupRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}/notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            claim: 'Personal check confirms sample.bin begins with PK bytes',
          }),
        });
        assert.equal(dupRes.status, 201);
        const { item: dupItem } = (await dupRes.json()) as {
          item: EvidenceWorkspaceResponse['items'][number];
        };
        assert.equal(dupItem.duplicateOfId, personalItem.id);

        // 4. Add contradicting claim with high word overlap -> MUST NOT be suppressed as duplicate, MUST create contradiction relationship
        const contraRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}/notes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            claim: 'sample.bin declares big-endian header metadata.',
          }),
        });
        assert.equal(contraRes.status, 201);
        const { item: contraItem } = (await contraRes.json()) as {
          item: EvidenceWorkspaceResponse['items'][number];
        };
        assert.equal(contraItem.duplicateOfId, undefined);
        assert.equal(contraItem.classification, 'contradictory_evidence');
        assert.ok(contraItem.contradictsIds.includes('ev_spec_1'));

        // 5. Explicit relationship creation
        const relRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}/relationships`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            fromItemId: personalItem.id,
            toItemId: 'ev_spec_1',
            relationshipType: 'supports',
            rationale: 'Both point to archive header structure.',
          }),
        });
        assert.equal(relRes.status, 201);

        // 6. Create & update hypothesis
        const hypRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}/hypotheses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            description: 'Archive header is wrapped in nested ZIP container.',
            supportingEvidenceIds: [personalItem.id],
            confidence: 'medium',
          }),
        });
        assert.equal(hypRes.status, 201);
        const { hypothesis } = (await hypRes.json()) as { hypothesis: HypothesisRecord };
        assert.equal(hypothesis.status, 'proposed');

        const hypPatchRes = await fetch(
          `${baseUrl}/api/evidence/${challenge.id}/hypotheses/${hypothesis.hypothesisId}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
            body: JSON.stringify({
              status: 'contradicted',
              contradictingEvidenceIds: [contraItem.id],
              rationale: 'Header byte-order disagrees with initial ZIP assumption.',
            }),
          }
        );
        assert.equal(hypPatchRes.status, 200);
        const { hypothesis: updatedHyp } = (await hypPatchRes.json()) as { hypothesis: HypothesisRecord };
        assert.equal(updatedHyp.status, 'contradicted');

        // 7. Backend search & filter + chronological timeline check
        const filteredRes = await fetch(
          `${baseUrl}/api/evidence/${challenge.id}?q=big-endian&classification=contradictory_evidence`,
          { headers: { Authorization: `Bearer ${aliceToken}` } }
        );
        assert.equal(filteredRes.status, 200);
        const filteredBody = (await filteredRes.json()) as EvidenceWorkspaceResponse;
        assert.equal(filteredBody.totalCount, 4);
        assert.equal(filteredBody.filteredCount, 1);
        assert.equal(filteredBody.items[0].id, contraItem.id);
        assert.ok(filteredBody.relationships.some((r) => r.relationshipType === 'contradicts'));
        assert.ok(filteredBody.relationships.some((r) => r.relationshipType === 'supports'));
        assert.ok(filteredBody.timeline.length >= 5);
        // Verify timeline is strictly chronological
        for (let i = 1; i < filteredBody.timeline.length; i += 1) {
          assert.ok(filteredBody.timeline[i - 1].timestamp <= filteredBody.timeline[i].timestamp);
        }

        // Filter by stepId
        const stepFilteredRes = await fetch(
          `${baseUrl}/api/evidence/${challenge.id}?stepId=step_1_abc`,
          { headers: { Authorization: `Bearer ${aliceToken}` } }
        );
        const stepFiltered = (await stepFilteredRes.json()) as EvidenceWorkspaceResponse;
        assert.equal(stepFiltered.filteredCount, 1);
        assert.equal(stepFiltered.items[0].id, personalItem.id);

        // 8. Cross-user Bob denied
        const bobRes = await fetch(`${baseUrl}/api/evidence/${challenge.id}`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        });
        assert.equal(bobRes.status, 403);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
