import express from 'express';
import {
  EVIDENCE_RELATIONSHIP_TYPES,
  HYPOTHESIS_STATUSES,
  NOTEBOOK_EVIDENCE_CLASSIFICATIONS,
  SPECIALIST_ROLE_IDS,
  type EvidenceConfidenceLevel,
  type EvidenceRelationshipType,
  type EvidenceSourceType,
  type HypothesisStatus,
  type NotebookEvidenceClassification,
  type SpecialistRoleId,
} from '../../shared/types.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import type { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import {
  EvidenceWorkspaceError,
  type EvidenceSearchFilter,
  type EvidenceWorkspaceService,
} from '../services/EvidenceWorkspaceService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const CONFIDENCES = new Set(['low', 'medium', 'high']);
const SOURCE_TYPES = new Set([
  'challenge_field',
  'workspace_file',
  'terminal_history',
  'specialist_finding',
]);

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

function queryStr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

export function createEvidenceRouter(
  service: EvidenceWorkspaceService,
  accessController: TerminalAccessController,
  options?: { openCodeStore?: OpenCodeWorkspaceStore }
): express.Router {
  const router = express.Router();
  router.use(accessController.requireHttpAuth);
  router.use((req, res, next) => {
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
      const originCheck = accessController.validateHttpOrigin(req);
      if (!originCheck.ok) {
        res.status(403).json({ error: originCheck.reason || 'Untrusted request Origin.' });
        return;
      }
    }
    next();
  });

  router.get('/:challengeId', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }

    const filter: EvidenceSearchFilter = {};
    const q = queryStr(req.query.q);
    if (q) filter.q = q;

    const classification = queryStr(req.query.classification);
    if (classification) {
      if (!(NOTEBOOK_EVIDENCE_CLASSIFICATIONS as readonly string[]).includes(classification)) {
        res.status(400).json({ error: 'Invalid classification filter.' });
        return;
      }
      filter.classification = classification as NotebookEvidenceClassification;
    }

    const sourceType = queryStr(req.query.sourceType);
    if (sourceType) {
      if (!SOURCE_TYPES.has(sourceType)) {
        res.status(400).json({ error: 'Invalid sourceType filter.' });
        return;
      }
      filter.sourceType = sourceType as EvidenceSourceType;
    }

    const specialistRole = queryStr(req.query.specialistRole);
    if (specialistRole) {
      if (!(SPECIALIST_ROLE_IDS as readonly string[]).includes(specialistRole)) {
        res.status(400).json({ error: 'Invalid specialistRole filter.' });
        return;
      }
      filter.specialistRole = specialistRole as SpecialistRoleId;
    }

    const confidence = queryStr(req.query.confidence);
    if (confidence) {
      if (!CONFIDENCES.has(confidence)) {
        res.status(400).json({ error: 'Invalid confidence filter.' });
        return;
      }
      filter.confidence = confidence as EvidenceConfidenceLevel;
    }

    const fromDate = queryStr(req.query.fromDate);
    if (fromDate) filter.fromDate = fromDate;
    const toDate = queryStr(req.query.toDate);
    if (toDate) filter.toDate = toDate;
    const stepId = queryStr(req.query.stepId);
    if (stepId) filter.stepId = stepId;
    const hypothesisId = queryStr(req.query.hypothesisId);
    if (hypothesisId) filter.hypothesisId = hypothesisId;

    try {
      const auth = getRequestTerminalAuth(req);
      const workspace = await service.getWorkspace(challengeId, auth, filter);
      res.json(workspace);
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to load evidence workspace.' });
    }
  });

  router.post('/:challengeId/sync', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const runSync = await service.syncFromAgentRuns(challengeId, auth);
      const ocSync = options?.openCodeStore
        ? await service.syncFromOpenCodeSessions(challengeId, auth, options.openCodeStore)
        : { importedCount: 0, totalCount: runSync.totalCount };
      res.json({
        importedCount: runSync.importedCount + ocSync.importedCount,
        totalCount: ocSync.totalCount,
      });
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to sync evidence from agent runs and OpenCode sessions.' });
    }
  });

  router.post('/:challengeId/notes', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }
    if (typeof body.claim !== 'string' || !body.claim.trim()) {
      res.status(400).json({ error: 'claim must be a non-empty string.' });
      return;
    }
    if (
      body.classification !== undefined &&
      (typeof body.classification !== 'string' ||
        !(NOTEBOOK_EVIDENCE_CLASSIFICATIONS as readonly string[]).includes(body.classification))
    ) {
      res.status(400).json({ error: 'Invalid evidence classification.' });
      return;
    }
    if (
      body.confidence !== undefined &&
      (typeof body.confidence !== 'string' || !CONFIDENCES.has(body.confidence))
    ) {
      res.status(400).json({ error: 'Invalid confidence level.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const item = await service.addPersonalNote({
        challengeId,
        auth,
        claim: body.claim,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        classification: body.classification as NotebookEvidenceClassification | undefined,
        confidence: body.confidence as EvidenceConfidenceLevel | undefined,
        linkedStepIds: Array.isArray(body.linkedStepIds)
          ? body.linkedStepIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        linkedHypothesisIds: Array.isArray(body.linkedHypothesisIds)
          ? body.linkedHypothesisIds.filter((v): v is string => typeof v === 'string')
          : undefined,
      });
      res.status(201).json({ item });
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to add evidence note.' });
    }
  });

  router.patch('/:challengeId/items/:itemId', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const itemId = paramStr(req.params.itemId);
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(itemId)) {
      res.status(400).json({ error: 'Invalid identifier.' });
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }
    if (
      body.classification !== undefined &&
      (typeof body.classification !== 'string' ||
        !(NOTEBOOK_EVIDENCE_CLASSIFICATIONS as readonly string[]).includes(body.classification))
    ) {
      res.status(400).json({ error: 'Invalid classification.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const item = await service.updateEvidenceItem({
        challengeId,
        itemId,
        auth,
        notes: typeof body.notes === 'string' ? body.notes : undefined,
        classification: body.classification as NotebookEvidenceClassification | undefined,
        linkedStepIds: Array.isArray(body.linkedStepIds)
          ? body.linkedStepIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        linkedHypothesisIds: Array.isArray(body.linkedHypothesisIds)
          ? body.linkedHypothesisIds.filter((v): v is string => typeof v === 'string')
          : undefined,
      });
      res.json({ item });
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to update evidence item.' });
    }
  });

  router.post('/:challengeId/relationships', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }
    if (
      typeof body.fromItemId !== 'string' ||
      typeof body.toItemId !== 'string' ||
      typeof body.relationshipType !== 'string' ||
      !(EVIDENCE_RELATIONSHIP_TYPES as readonly string[]).includes(body.relationshipType)
    ) {
      res.status(400).json({
        error: 'fromItemId, toItemId, and valid relationshipType are required.',
      });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const relationship = await service.createRelationship({
        challengeId,
        auth,
        fromItemId: body.fromItemId,
        toItemId: body.toItemId,
        relationshipType: body.relationshipType as EvidenceRelationshipType,
        rationale: typeof body.rationale === 'string' ? body.rationale : undefined,
      });
      res.status(201).json({ relationship });
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to create evidence relationship.' });
    }
  });

  router.post('/:challengeId/hypotheses', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }
    if (typeof body.description !== 'string' || !body.description.trim()) {
      res.status(400).json({ error: 'description must be a non-empty string.' });
      return;
    }
    if (
      body.status !== undefined &&
      (typeof body.status !== 'string' ||
        !(HYPOTHESIS_STATUSES as readonly string[]).includes(body.status))
    ) {
      res.status(400).json({ error: 'Invalid hypothesis status.' });
      return;
    }
    if (
      body.confidence !== undefined &&
      (typeof body.confidence !== 'string' || !CONFIDENCES.has(body.confidence))
    ) {
      res.status(400).json({ error: 'Invalid hypothesis confidence.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const hypothesis = await service.createHypothesis({
        challengeId,
        auth,
        description: body.description,
        status: body.status as HypothesisStatus | undefined,
        confidence: body.confidence as EvidenceConfidenceLevel | undefined,
        supportingEvidenceIds: Array.isArray(body.supportingEvidenceIds)
          ? body.supportingEvidenceIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        contradictingEvidenceIds: Array.isArray(body.contradictingEvidenceIds)
          ? body.contradictingEvidenceIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        rationale: typeof body.rationale === 'string' ? body.rationale : undefined,
      });
      res.status(201).json({ hypothesis });
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to create hypothesis.' });
    }
  });

  router.patch('/:challengeId/hypotheses/:hypothesisId', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const hypothesisId = paramStr(req.params.hypothesisId);
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(hypothesisId)) {
      res.status(400).json({ error: 'Invalid identifier.' });
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }
    if (
      body.status !== undefined &&
      (typeof body.status !== 'string' ||
        !(HYPOTHESIS_STATUSES as readonly string[]).includes(body.status))
    ) {
      res.status(400).json({ error: 'Invalid hypothesis status.' });
      return;
    }
    if (
      body.confidence !== undefined &&
      (typeof body.confidence !== 'string' || !CONFIDENCES.has(body.confidence))
    ) {
      res.status(400).json({ error: 'Invalid hypothesis confidence.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const hypothesis = await service.updateHypothesis({
        challengeId,
        hypothesisId,
        auth,
        description: typeof body.description === 'string' ? body.description : undefined,
        status: body.status as HypothesisStatus | undefined,
        confidence: body.confidence as EvidenceConfidenceLevel | undefined,
        supportingEvidenceIds: Array.isArray(body.supportingEvidenceIds)
          ? body.supportingEvidenceIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        contradictingEvidenceIds: Array.isArray(body.contradictingEvidenceIds)
          ? body.contradictingEvidenceIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        rationale: typeof body.rationale === 'string' ? body.rationale : undefined,
      });
      res.json({ hypothesis });
    } catch (err) {
      if (err instanceof EvidenceWorkspaceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to update hypothesis.' });
    }
  });

  return router;
}
