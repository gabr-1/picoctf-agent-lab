import express from 'express';
import type { ProgressiveHintLevel } from '../../shared/types.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  AdaptiveLearningError,
  type AdaptiveLearningService,
} from '../services/AdaptiveLearningService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

export function createLearningRouter(
  service: AdaptiveLearningService,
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
      const state = await service.getLearningState(challengeId, auth);
      res.json(state);
    } catch (err) {
      if (err instanceof AdaptiveLearningError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to load learning state.' });
    }
  });

  router.post('/:challengeId/chat', async (req, res) => {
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
    if (typeof body.question !== 'string' || !body.question.trim()) {
      res.status(400).json({ error: 'question must be a non-empty string.' });
      return;
    }
    if (body.modelChoice !== undefined && typeof body.modelChoice !== 'string') {
      res.status(400).json({ error: 'modelChoice must be a string.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const result = await service.askQuestion({
        challengeId,
        auth,
        question: body.question,
        modelChoice: typeof body.modelChoice === 'string' ? body.modelChoice : undefined,
        useAi: typeof body.useAi === 'boolean' ? body.useAi : undefined,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof AdaptiveLearningError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to process learning assistant question.' });
    }
  });

  router.post('/:challengeId/hints/reveal', async (req, res) => {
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
    if (body.level !== 1 && body.level !== 2 && body.level !== 3 && body.level !== 4) {
      res.status(400).json({ error: 'Hint level must be an integer 1, 2, 3, or 4.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const result = await service.revealHint({
        challengeId,
        auth,
        level: body.level as ProgressiveHintLevel,
        modelChoice: typeof body.modelChoice === 'string' ? body.modelChoice : undefined,
        useAi: typeof body.useAi === 'boolean' ? body.useAi : undefined,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof AdaptiveLearningError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to reveal progressive hint.' });
    }
  });

  router.post('/:challengeId/concepts', async (req, res) => {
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
    if (typeof body.concept !== 'string' || !body.concept.trim() || typeof body.needsReview !== 'boolean') {
      res.status(400).json({ error: 'concept (string) and needsReview (boolean) are required.' });
      return;
    }

    try {
      const auth = getRequestTerminalAuth(req);
      const learningProgress = await service.updateConceptStatus({
        challengeId,
        auth,
        concept: body.concept,
        needsReview: body.needsReview,
      });
      res.json({ learningProgress });
    } catch (err) {
      if (err instanceof AdaptiveLearningError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to update concept status.' });
    }
  });

  return router;
}
