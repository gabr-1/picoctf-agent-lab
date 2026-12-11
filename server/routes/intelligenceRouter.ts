import express from 'express';
import {
  INVESTIGATION_STEP_STATUSES,
  type InvestigationStepStatus,
} from '../../shared/types.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  ChallengeIntelligenceError,
  type ChallengeIntelligenceService,
} from '../services/ChallengeIntelligenceService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

export function createIntelligenceRouter(
  service: ChallengeIntelligenceService,
  accessController: TerminalAccessController
): express.Router {
  const router = express.Router();
  router.use(accessController.requireHttpAuth);

  router.get('/:challengeId', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const data = await service.getIntelligence(challengeId, auth);
      res.json(data);
    } catch (err) {
      if (err instanceof ChallengeIntelligenceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to load challenge intelligence.' });
    }
  });

  router.post('/:challengeId/profile', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.modelChoice !== undefined && typeof body.modelChoice !== 'string') {
      res.status(400).json({ error: 'modelChoice must be a string.' });
      return;
    }
    if (body.useAi !== undefined && typeof body.useAi !== 'boolean') {
      res.status(400).json({ error: 'useAi must be a boolean.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const profile = await service.generateProfile({
        challengeId,
        auth,
        modelChoice: typeof body.modelChoice === 'string' ? body.modelChoice : undefined,
        useAi: typeof body.useAi === 'boolean' ? body.useAi : undefined,
      });
      res.json({ profile });
    } catch (err) {
      if (err instanceof ChallengeIntelligenceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to generate challenge profile.' });
    }
  });

  router.post('/:challengeId/plan', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.overwriteExisting !== undefined && typeof body.overwriteExisting !== 'boolean') {
      res.status(400).json({ error: 'overwriteExisting must be a boolean.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const plan = await service.generatePlan({
        challengeId,
        auth,
        overwriteExisting: body.overwriteExisting === true,
      });
      res.json({ plan });
    } catch (err) {
      if (err instanceof ChallengeIntelligenceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to create investigation plan.' });
    }
  });

  router.patch('/:challengeId/plan/steps/:stepId', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const stepId = paramStr(req.params.stepId);
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(stepId)) {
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
        !(INVESTIGATION_STEP_STATUSES as readonly string[]).includes(body.status))
    ) {
      res.status(400).json({ error: 'Invalid investigation step status.' });
      return;
    }
    if (body.userObservations !== undefined && typeof body.userObservations !== 'string') {
      res.status(400).json({ error: 'userObservations must be a string.' });
      return;
    }
    if (
      body.linkEvidenceId !== undefined &&
      (typeof body.linkEvidenceId !== 'string' || !SAFE_ID_REGEX.test(body.linkEvidenceId))
    ) {
      res.status(400).json({ error: 'Invalid linkEvidenceId.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const plan = await service.updateStep({
        challengeId,
        stepId,
        auth,
        status: body.status as InvestigationStepStatus | undefined,
        userObservations:
          typeof body.userObservations === 'string' ? body.userObservations : undefined,
        linkEvidenceId:
          typeof body.linkEvidenceId === 'string' ? body.linkEvidenceId : undefined,
      });
      res.json({ plan });
    } catch (err) {
      if (err instanceof ChallengeIntelligenceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to update investigation step.' });
    }
  });

  router.post('/:challengeId/plan/adapt', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const result = await service.adaptPlanFromEvidence({ challengeId, auth });
      res.json(result);
    } catch (err) {
      if (err instanceof ChallengeIntelligenceError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to adapt investigation plan.' });
    }
  });

  return router;
}
