import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AdaptiveLearningStateResponse,
  ArchitectureOverviewResponse,
  Challenge,
  ChallengeIntelligenceResponse,
  EvidenceWorkspaceResponse,
  ModelsCatalogueResponse,
  PublicModelDescriptor,
  VerificationAndReportsResponse,
} from '../../shared/types.js';
import { AdaptiveLearningPanel } from '../../src/components/AdaptiveLearningPanel.js';
import { ChallengeDetailPanel } from '../../src/components/ChallengeDetailPanel.js';
import { ChallengeIntelligencePanel } from '../../src/components/ChallengeIntelligencePanel.js';
import { EvidenceWorkspacePanel } from '../../src/components/EvidenceWorkspacePanel.js';
import { VerificationReportPanel } from '../../src/components/VerificationReportPanel.js';
import type { ModelDescriptor, ModelProvider } from '../interfaces/models.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { createAgentsRouter } from '../routes/agentsRouter.js';
import { createChallengesRouter } from '../routes/challengesRouter.js';
import { createEvidenceRouter } from '../routes/evidenceRouter.js';
import { createIntelligenceRouter } from '../routes/intelligenceRouter.js';
import { createLearningRouter } from '../routes/learningRouter.js';
import { createSystemRouter } from '../routes/systemRouter.js';
import { createTerminalRouter } from '../routes/terminalRouter.js';
import { createVerificationRouter } from '../routes/verificationRouter.js';
import { TerminalAccessController } from '../security/terminalAccessControl.js';
import { JsonFileChallengeStore } from '../storage/JsonFileChallengeStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import { AdaptiveLearningService } from './AdaptiveLearningService.js';
import { AgentAnalysisService } from './AgentAnalysisService.js';
import { AgentOrchestratorService } from './AgentOrchestratorService.js';
import { AgentRunManager } from './AgentRunManager.js';
import { ChallengeIntelligenceService } from './ChallengeIntelligenceService.js';
import { EvidenceWorkspaceService } from './EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './ModelUsageLedger.js';
import { VerificationEngineService } from './VerificationEngineService.js';

function createUnconfiguredProvider(): ModelProvider {
  const models: ModelDescriptor[] = [];
  return {
    id: 'openrouter',
    name: 'OpenRouter Unconfigured Fixture',
    tierDefault: 'free',
    isConfigured: () => false,
    listModels: () => models,
    refreshModels: async () => ({
      providerId: 'openrouter',
      ok: false,
      models,
      fetchedAt: new Date().toISOString(),
      lastUpdatedAt: null,
      fromCache: false,
      stale: false,
      error: 'OPENROUTER_API_KEY missing (offline fixture)',
    }),
    getCatalogueStatus: () => ({
      id: 'openrouter',
      name: 'OpenRouter Unconfigured Fixture',
      configured: false,
      tierDefault: 'free',
      modelsCount: 0,
      lastUpdatedAt: null,
      stale: false,
      cacheTtlMs: 300_000,
      lastError: null,
    }),
    generateCompletion: async () => {
      throw new Error('No provider configured');
    },
  };
}

function makeFixtureChallenge(id: string, title = 'Unified Crypto Audit'): Challenge {
  return {
    id,
    title,
    category: 'Cryptography',
    difficulty: 'medium',
    points: 200,
    status: 'in_progress',
    source: 'Authorized Lab',
    description: 'Inspect cipher.txt for repeating XOR pattern without modifying binaries.',
    notes: '',
    flagFormat: 'picoCTF{...}',
    submittedFlag: '',
    files: [],
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
  };
}

describe('Stage 5E — Unified End-to-End Flow & Component SSR Verification', () => {
  it('executes complete Stage 5A-5D Express API lifecycle with strict cross-challenge/owner isolation and security invariants', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picoctf-stage5e-'));
    const store = new JsonFileChallengeStore(tmpDir);
    await store.init();
    const workspacesRoot = path.join(tmpDir, 'workspaces');
    const access = new TerminalAccessController({ authRequired: true, nodeEnv: 'test' });
    const terminalService = new SandboxTerminalService(store, tmpDir, workspacesRoot, {
      authRequired: true,
    });
    await terminalService.init();

    const aliceToken = access.issueScopedBearerToken('alice');
    const bobToken = access.issueScopedBearerToken('bob');

    const registry = new ProviderRegistry();
    registry.registerProvider(createUnconfiguredProvider());

    const runManager = new AgentRunManager(tmpDir);
    await runManager.init();
    const usageLedger = new ModelUsageLedger(tmpDir);
    await usageLedger.init();
    const wsStore = new Stage5WorkspaceStore(tmpDir);
    await wsStore.init();

    const intelligenceService = new ChallengeIntelligenceService({
      store,
      workspaceStore: wsStore,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const evidenceService = new EvidenceWorkspaceService({
      store,
      workspaceStore: wsStore,
      runManager,
    });
    const learningService = new AdaptiveLearningService({
      store,
      workspaceStore: wsStore,
      registry,
      usageLedger,
    });
    const verificationService = new VerificationEngineService({
      store,
      workspaceStore: wsStore,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const orchestratorService = new AgentOrchestratorService({
      store,
      registry,
      runManager,
      usageLedger,
      terminalService,
    });
    const analysisService = new AgentAnalysisService(store, registry);

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/challenges', createChallengesRouter(store, access));
    app.use('/api/agents', createAgentsRouter(analysisService, access, { orchestratorService }));
    app.use('/api/intelligence', createIntelligenceRouter(intelligenceService, access));
    app.use('/api/evidence', createEvidenceRouter(evidenceService, access));
    app.use('/api/learning', createLearningRouter(learningService, access));
    app.use('/api/verification', createVerificationRouter(verificationService, access));
    app.use('/api/terminal', createTerminalRouter(store, terminalService, access));
    app.use('/api/system', createSystemRouter(store, registry, terminalService.getPolicy()));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // Create two isolated challenges for Alice
      const c1Res = await fetch(`${base}/api/challenges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          title: 'RSA Modulus Lab',
          category: 'Cryptography',
          difficulty: 'medium',
          points: 200,
          description: 'Analyze provided n, e, c parameters in rsa_params.txt for small e attack.',
        }),
      });
      assert.equal(c1Res.status, 201);
      const { challenge: c1 } = (await c1Res.json()) as { challenge: Challenge };

      const c2Res = await fetch(`${base}/api/challenges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          title: 'Separate Heap Lab',
          category: 'Binary Exploitation',
          difficulty: 'hard',
          points: 400,
          description: 'Review UAF layout in binary.',
        }),
      });
      assert.equal(c2Res.status, 201);
      const { challenge: c2 } = (await c2Res.json()) as { challenge: Challenge };

      // 1. Intelligence Profile & Plan
      const profRes = await fetch(`${base}/api/intelligence/${c1.id}/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(profRes.status, 200);

      const planRes = await fetch(`${base}/api/intelligence/${c1.id}/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200);
      const { plan } = (await planRes.json()) as { plan: { steps: Array<{ stepId: string }> } };
      assert.ok(plan.steps.length >= 3);

      // Complete first step
      const stepPatch = await fetch(
        `${base}/api/intelligence/${c1.id}/plan/steps/${plan.steps[0].stepId}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
          body: JSON.stringify({
            status: 'completed',
            userObservations: 'Checked e=3 in rsa_params.txt',
          }),
        }
      );
      assert.equal(stepPatch.status, 200);

      // 2. Evidence note + Hypothesis
      const noteRes = await fetch(`${base}/api/evidence/${c1.id}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({
          claim: 'Public exponent e=3 is small enough to check unpadded integer cube root',
          classification: 'verified_finding', // should never trust personal submission as verified!
        }),
      });
      assert.equal(noteRes.status, 201);
      const { item: noteItem } = (await noteRes.json()) as {
        item: { id: string; classification: string };
      };
      assert.equal(noteItem.classification, 'personal_observation');

      // 3. Progressive hint L1 only + Learning chat + cross-challenge isolation
      const hintRes = await fetch(`${base}/api/learning/${c1.id}/hints/reveal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({ level: 1 }),
      });
      assert.equal(hintRes.status, 200);

      const chatRes = await fetch(`${base}/api/learning/${c1.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({ question: 'Why check integer root when e=3?' }),
      });
      assert.equal(chatRes.status, 200);

      const c2LearningRes = await fetch(`${base}/api/learning/${c2.id}`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(c2LearningRes.status, 200);
      const c2Learning = (await c2LearningRes.json()) as AdaptiveLearningStateResponse;
      assert.equal(c2Learning.messages.length, 0);
      assert.equal(c2Learning.revealedHints.length, 0);

      // 4. Plan adaptation preserves completed step 1
      const adaptRes = await fetch(`${base}/api/intelligence/${c1.id}/plan/adapt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(adaptRes.status, 200);
      const { plan: adaptedPlan } = (await adaptRes.json()) as {
        plan: { steps: Array<{ stepId: string; status: string }> };
      };
      assert.equal(adaptedPlan.steps[0].status, 'completed');

      // 5. Independent Verification + 10-Section Report + Markdown export
      const verRes = await fetch(`${base}/api/verification/${c1.id}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(verRes.status, 200);

      const repRes = await fetch(`${base}/api/verification/${c1.id}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(repRes.status, 201);
      const { report } = (await repRes.json()) as {
        report: { id: string; solutionVerified: boolean; unverifiedNotice?: string };
      };
      assert.equal(report.solutionVerified, false);
      assert.ok(report.unverifiedNotice);

      const expRes = await fetch(
        `${base}/api/verification/${c1.id}/reports/${report.id}/export`,
        { headers: { Authorization: `Bearer ${aliceToken}` } }
      );
      assert.equal(expRes.status, 200);
      const md = await expRes.text();
      assert.match(md, /## 1\. Challenge Summary/);
      assert.match(md, /## 10\. Educational Lessons/);
      assert.match(md, /Unverified \/ Incomplete/i);

      // 6. Cross-owner isolation (Bob blocked with 403 across all Stage 5 routers)
      for (const route of [
        `/api/intelligence/${c1.id}`,
        `/api/evidence/${c1.id}`,
        `/api/learning/${c1.id}`,
        `/api/verification/${c1.id}`,
      ]) {
        const deny = await fetch(`${base}${route}`, {
          headers: { Authorization: `Bearer ${bobToken}` },
        });
        assert.equal(deny.status, 403);
      }

      // 7. Security invariants: aiCommandExecutionEnabled === false & commandExecutionEnabled === false
      const termStatus = await fetch(`${base}/api/terminal/status`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(termStatus.status, 200);
      const termJson = (await termStatus.json()) as {
        aiCommandExecutionEnabled: boolean;
      };
      assert.equal(termJson.aiCommandExecutionEnabled, false);

      const archRes = await fetch(`${base}/api/system/architecture`);
      assert.equal(archRes.status, 200);
      const archJson = (await archRes.json()) as ArchitectureOverviewResponse;
      assert.equal(archJson.sandboxPolicy.commandExecutionEnabled, false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await terminalService.shutdown();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders all Stage 5A-5E UI panels across loading, empty, error, populated, and unified tab states without crashing', () => {
    const challenge = makeFixtureChallenge('chal_ui_stage5');

    // 1. ChallengeIntelligencePanel states
    const intelLoading = renderToStaticMarkup(
      React.createElement(ChallengeIntelligencePanel, {
        challenge,
        initialLoading: true,
        initialError: 'Intel fetch error',
      })
    );
    assert.match(intelLoading, /Intel fetch error/);

    const intelEmpty = renderToStaticMarkup(
      React.createElement(ChallengeIntelligencePanel, {
        challenge,
        initialData: { profile: null, plan: null, adaptations: [], aiAvailable: false },
        initialLoading: false,
      })
    );
    assert.match(intelEmpty, /No Challenge Intelligence profile generated yet/);

    const intelFixture: ChallengeIntelligenceResponse = {
      profile: {
        challengeId: challenge.id,
        generatedAt: '2026-12-10T10:00:00.000Z',
        generationMode: 'deterministic_fallback',
        summary: 'Cipher triage summary.',
        classification: {
          primaryCategory: 'Cryptography',
          confidence: 'medium',
          rationale: 'Matched XOR cipher indicators.',
          alternativeCategories: ['Digital Forensics'],
          insufficientData: false,
        },
        knownInformation: [
          {
            id: 'fact_1',
            provenance: 'challenge_fact',
            text: 'Description references cipher.txt',
          },
        ],
        unknownInformation: ['Key length unknown'],
        aiHypotheses: ['Single-byte or short repeating XOR key'],
        investigationDirections: ['Inspect entropy of cipher.txt'],
        relevantConcepts: ['XOR Cipher', 'Frequency Analysis'],
        subjectAreas: ['Symmetric Cryptography'],
        learningPrerequisites: ['Binary & ASCII encoding'],
        difficultyAssessment: {
          estimatedDifficulty: 'medium',
          isEstimate: true,
          rationale: 'Advisory heuristic only.',
          contributingFactors: ['Repeating key cipher cue'],
        },
        initialQuestions: ['Does cipher.txt use hex or raw bytes?'],
        warnings: [],
      },
      plan: {
        planId: 'plan_ui_1',
        challengeId: challenge.id,
        summary: 'Structured cipher triage workflow.',
        createdAt: '2026-12-10T10:01:00.000Z',
        updatedAt: '2026-12-10T10:01:00.000Z',
        generationMode: 'deterministic_fallback',
        recommendedNextStepId: 'step_1',
        steps: [
          {
            stepId: 'step_1',
            stepNumber: 1,
            title: 'Inspect artifact format',
            objective: 'Determine encoding of cipher.txt',
            explanation: 'Determine whether cipher.txt contains raw bytes or hex strings.',
            whyItMatters: 'Avoid decoding wrong representation',
            requiredEvidence: ['Encoding sample from cipher.txt'],
            expectedObservations: ['Hex characters or raw byte magic header'],
            suggestedManualChecks: ['xxd cipher.txt | head'],
            completionCriteria: 'Encoding documented',
            estimatedDifficulty: 'easy',
            relevantConcepts: ['Hex Encoding'],
            status: 'completed',
            userObservations: 'Hex encoded',
            linkedEvidenceIds: [],
            autoCommandExecutionDisabled: true,
            updatedAt: '2026-12-10T10:01:00.000Z',
          },
        ],
      },
      adaptations: [],
      aiAvailable: false,
    };
    const intelPop = renderToStaticMarkup(
      React.createElement(ChallengeIntelligencePanel, {
        challenge,
        initialData: intelFixture,
        initialLoading: false,
      })
    );
    assert.match(intelPop, /1 of 1 steps completed/);
    assert.match(intelPop, /Difficulty Estimate \(Advisory Only\)/);
    assert.match(intelPop, /Inspect artifact format/);

    // 2. EvidenceWorkspacePanel states
    const evEmpty = renderToStaticMarkup(
      React.createElement(EvidenceWorkspacePanel, {
        challenge,
        initialWorkspace: {
          items: [],
          totalCount: 0,
          filteredCount: 0,
          relationships: [],
          hypotheses: [],
          timeline: [],
        },
        initialLoading: false,
      })
    );
    assert.match(evEmpty, /No matching evidence entries yet/);

    const evPopFixture: EvidenceWorkspaceResponse = {
      items: [
        {
          id: 'ev_1',
          challengeId: challenge.id,
          origin: 'user',
          classification: 'personal_observation',
          claim: 'Hex pairs repeat every 4 bytes',
          notes: 'Checked in workspace',
          confidence: 'medium',
          confidenceBasis: 'User inspection',
          sources: [{ sourceType: 'workspace_file', refId: 'cipher.txt', label: 'cipher.txt' }],
          linkedStepIds: [],
          linkedHypothesisIds: [],
          verifiedByTaskIds: [],
          contradictsIds: [],
          createdAt: '2026-12-10T10:02:00.000Z',
          updatedAt: '2026-12-10T10:02:00.000Z',
        },
      ],
      totalCount: 1,
      filteredCount: 1,
      relationships: [],
      hypotheses: [
        {
          hypothesisId: 'hyp_1',
          challengeId: challenge.id,
          description: '4-byte repeating XOR key',
          supportingEvidenceIds: ['ev_1'],
          contradictingEvidenceIds: [],
          confidence: 'low',
          status: 'proposed',
          createdBy: 'user',
          createdAt: '2026-12-10T10:02:30.000Z',
          updatedAt: '2026-12-10T10:02:30.000Z',
        },
      ],
      timeline: [
        {
          id: 'tl_1',
          challengeId: challenge.id,
          timestamp: '2026-12-10T10:02:00.000Z',
          source: 'evidence_notebook',
          eventType: 'note_added',
          title: 'Personal observation recorded',
          detail: 'Hex pairs repeat',
          actor: 'user',
        },
      ],
    };
    const evPop = renderToStaticMarkup(
      React.createElement(EvidenceWorkspacePanel, {
        challenge,
        initialWorkspace: evPopFixture,
        initialLoading: false,
      })
    );
    assert.match(evPop, /Hex pairs repeat every 4 bytes/);
    assert.match(evPop, /4-byte repeating XOR key/);
    assert.match(evPop, /Personal observation recorded/);

    // 3. AdaptiveLearningPanel states (verifies no invented numeric scores)
    const learnFixture: AdaptiveLearningStateResponse = {
      challengeId: challenge.id,
      aiAvailable: false,
      aiStatusMessage: 'Deterministic educational guidance active (no external API key).',
      messages: [
        {
          id: 'msg_1',
          challengeId: challenge.id,
          role: 'assistant',
          content: 'Focus on XOR period estimation using Hamming distance.',
          relatedConcepts: ['Hamming Distance'],
          evidenceReferences: ['cipher.txt'],
          followUpQuestions: ['How does index of coincidence help?'],
          commonMistakes: ['Assuming ASCII input when bytes are raw'],
          generationMode: 'deterministic_fallback',
          createdAt: '2026-12-10T10:03:00.000Z',
        },
      ],
      revealedHints: [
        {
          id: 'h1',
          challengeId: challenge.id,
          level: 1,
          levelTitle: 'Level 1 · Conceptual Direction',
          content: 'Check repeating period before guessing characters.',
          relatedConcepts: ['XOR Periodicity'],
          evidenceReferences: ['cipher.txt'],
          generationMode: 'deterministic_fallback',
          requestedAt: '2026-12-10T10:03:10.000Z',
        },
      ],
      learningProgress: {
        conceptsExplored: ['Hamming Distance', 'XOR Periodicity'],
        hintsRequestedLevels: [1],
        explanationsViewed: 1,
        questionsAnswered: 1,
        conceptsNeedingReview: ['Hamming Distance'],
        lastActivityAt: '2026-12-10T10:03:10.000Z',
      },
      stepsCompletedCount: 1,
      totalStepsCount: 4,
    };
    const learnPop = renderToStaticMarkup(
      React.createElement(AdaptiveLearningPanel, {
        challenge,
        initialState: learnFixture,
        initialLoading: false,
      })
    );
    assert.match(learnPop, /Descriptive Only/);
    assert.match(learnPop, /1\/4 hints opened/);
    assert.match(learnPop, /Check repeating period before guessing characters/);
    assert.match(learnPop, /Review flagged/);
    assert.doesNotMatch(learnPop, /skill score|mastery score|innovation score/i);

    // 4. VerificationReportPanel states
    const verFixture: VerificationAndReportsResponse = {
      aiAvailable: false,
      assessments: [
        {
          id: 'ver_1',
          challengeId: challenge.id,
          generatedAt: '2026-12-10T10:04:00.000Z',
          generationMode: 'deterministic_fallback',
          overallSummary: '1 finding reviewed; workspace proof missing.',
          evaluations: [
            {
              evidenceId: 'ev_1',
              claim: 'Repeating 4-byte XOR key',
              originalClassification: 'unverified_hypothesis',
              verdict: 'inconclusive',
              confidence: 'low',
              explanation: 'Multiple AIs agreed, but no decrypted prefix was attached.',
              evidenceUsed: [],
              unsupportedAssumptions: ['4-byte key length assumed'],
              alternativeInterpretations: ['Could be 8-byte key'],
              contradictingEvidenceIds: [],
              missingEvidence: ['Workspace output showing readable plaintext header'],
              reproducibilityNote: 'Manual inspection required.',
              aiAgreementOnlyWarning: true,
            },
          ],
          contradictionsDetected: [],
          remainingUncertainties: ['Key value unconfirmed'],
          warnings: ['AI-only agreement rejected as verification proof.'],
        },
      ],
      reports: [
        {
          id: 'rep_1',
          challengeId: challenge.id,
          generatedAt: '2026-12-10T10:05:00.000Z',
          verificationId: 'ver_1',
          challengeSummary: 'Analyze cipher.txt',
          problemInterpretation: 'Determine XOR key and plaintext',
          relevantConcepts: ['XOR'],
          investigationApproach: ['Inspect byte header'],
          importantObservations: ['Hex format'],
          evidenceReferences: ['cipher.txt'],
          reasoning: ['XOR involution property'],
          verificationResultsSummary: 'Pending plaintext proof.',
          remainingUncertainties: ['Key length unverified'],
          educationalLessons: ['Never assume key length without statistical test'],
          reproducibility: {
            evidenceUsed: ['ev_1'],
            analysisPerformed: ['Verification audit'],
            relevantSteps: ['Step 1: Completed'],
            expectedObservations: ['Readable ASCII header'],
            actualObservations: ['Hex bytes observed'],
            verificationStatus: 'Pending verification',
            autoCommandExecutionDisabled: true,
          },
          solutionVerified: false,
          unverifiedNotice: 'This investigation has not yet produced a verified solution.',
          markdownExport: '# Report\n## 1. Challenge Summary\nAnalyze cipher.txt',
        },
      ],
    };
    const verPop = renderToStaticMarkup(
      React.createElement(VerificationReportPanel, {
        challenge,
        initialData: verFixture,
        initialLoading: false,
      })
    );
    assert.match(verPop, /Verification Pending \/ Incomplete/);
    assert.match(verPop, /AI agreement only — workspace proof required/);
    assert.match(verPop, /10\. Educational Lessons/);
    assert.match(verPop, /Export \.md/);

    // 5. ChallengeDetailPanel unified tabs & Stage 4/3B compatibility
    const modelsFixture: PublicModelDescriptor[] = [
      {
        id: 'meta/llama:free',
        providerId: 'openrouter',
        displayName: 'Llama Free',
        tier: 'free',
        isFree: true,
        contextLength: 65536,
        capabilities: ['triage', 'reasoning'],
        enabled: true,
        notes: 'Fixture',
      },
    ];
    const archFixture: ArchitectureOverviewResponse = {
      stage: 'Stage 5',
      persistence: { driver: 'local-json-filesystem', durableAcrossRestarts: true },
      providers: [],
      models: modelsFixture,
      agentRoles: [],
      sandboxPolicy: {
        stageStatus: 'manual_sandbox_active',
        activeDriver: 'preview-sandbox',
        workspaceIsolated: true,
        networkRestricted: true,
        networkMode: 'offline',
        requireUserApprovalForAI: true,
        maxCommandTimeoutMs: 15000,
        maxOutputBytes: 262144,
        commandExecutionEnabled: false,
        manualTerminalEnabled: true,
      },
    };
    const catFixture: ModelsCatalogueResponse = {
      models: modelsFixture,
      totalCount: 1,
      filteredCount: 1,
      limit: 50,
      offset: 0,
      freeOnlyDefault: true,
      lastUpdatedAt: null,
      stale: false,
      providers: [],
    };
    const noop = async () => {};
    const detailHtml = renderToStaticMarkup(
      React.createElement(ChallengeDetailPanel, {
        challenge,
        architecture: archFixture,
        modelsCatalogue: catFixture,
        executionMode: 'guided',
        selectedModelId: 'auto',
        initialWorkspaceTab: 'intelligence',
        onAnalyze: noop,
        onBack: () => {},
        onEdit: () => {},
        onUpdate: noop,
        onDelete: noop,
        onUploadFile: noop,
        onDeleteFile: noop,
      })
    );
    assert.match(detailHtml, /Intelligence &amp; Plan/);
    assert.match(detailHtml, /Evidence &amp; Hypotheses/);
    assert.match(detailHtml, /AI Specialists/);
    assert.match(detailHtml, /Learning &amp; Hints/);
    assert.match(detailHtml, /Verification &amp; Reports/);
    assert.match(detailHtml, /Challenge Files/);
    assert.match(detailHtml, /Workspace Notes &amp; Flag Tracking/);
  });
});
