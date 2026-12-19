import express from 'express';
import {
  getRequestTerminalAuth,
  TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  ChallengeSolveError,
  type ChallengeSolveService,
} from '../services/ChallengeSolveService.js';

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function createSolveRouter(
  solveService: ChallengeSolveService,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
  })
): express.Router {
  const router = express.Router();

  router.use(accessController.requireHttpAuth);

  router.post('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';

    if (!challengeId) {
      res.status(400).json({ error: 'challengeId is required.' });
      return;
    }

    const officialLinks = Array.isArray(body.officialLinks)
      ? body.officialLinks
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .slice(0, 8)
      : undefined;

    try {
      const solveRun = await solveService.startSolve(
        {
          challengeId,
          ...(typeof body.objective === 'string' && body.objective.trim()
            ? { objective: body.objective.trim().slice(0, 2000) }
            : {}),
          ...(typeof body.instructions === 'string' && body.instructions.trim()
            ? { instructions: body.instructions.trim().slice(0, 4000) }
            : {}),
          ...(officialLinks ? { officialLinks } : {}),
          ...(typeof body.modelChoice === 'string' && body.modelChoice.trim()
            ? { modelChoice: body.modelChoice.trim() }
            : {}),
          ...(typeof body.allowDuplicate === 'boolean'
            ? { allowDuplicate: body.allowDuplicate }
            : {}),
        },
        auth
      );
      res.status(202).json({ solveRun });
    } catch (err) {
      if (err instanceof ChallengeSolveError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to start automated challenge solve.' });
    }
  });

  router.get('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const limitParam = Number(req.query.limit ?? 25);
    const limit = Number.isFinite(limitParam) ? limitParam : 25;
    try {
      const solveRuns = await solveService.listSolvesForOwner(auth.ownerId, limit);
      res.json({ solveRuns });
    } catch {
      res.status(500).json({ error: 'Failed to list solve runs.' });
    }
  });

  router.get('/challenge/:challengeId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const solveRun = await solveService.getLatestSolveForChallenge(
        paramStr(req.params.challengeId),
        auth
      );
      res.json({ solveRun });
    } catch (err) {
      if (err instanceof ChallengeSolveError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to load solve status.' });
    }
  });

  router.get('/:solveId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const solveRun = await solveService.getSolveForOwner(paramStr(req.params.solveId), auth.ownerId);
      res.json({ solveRun });
    } catch (err) {
      if (err instanceof ChallengeSolveError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to load solve run.' });
    }
  });

  router.post('/:solveId/retry', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const solveRun = await solveService.retrySolveForOwner(
        paramStr(req.params.solveId),
        auth
      );
      res.status(202).json({ solveRun });
    } catch (err) {
      if (err instanceof ChallengeSolveError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to retry solve run.' });
    }
  });

  router.post('/:solveId/cancel', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const solveRun = await solveService.cancelSolveForOwner(
        paramStr(req.params.solveId),
        auth.ownerId
      );
      res.json({ solveRun });
    } catch (err) {
      if (err instanceof ChallengeSolveError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to cancel solve run.' });
    }
  });

  return router;
}
