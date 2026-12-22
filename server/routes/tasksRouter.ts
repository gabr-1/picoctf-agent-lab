import express from 'express';
import {
  getRequestTerminalAuth,
  TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  DualTaskError,
  type DualAgentOrchestratorService,
} from '../services/DualAgentOrchestratorService.js';

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function createTasksRouter(
  dualOrchestrator: DualAgentOrchestratorService,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
  })
): express.Router {
  const router = express.Router();

  router.use(accessController.requireHttpAuth);

  router.post('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : undefined;

    if (!description && !workspaceId) {
      res.status(400).json({ error: 'description or workspaceId is required.' });
      return;
    }

    const officialLinks = Array.isArray(body.officialLinks)
      ? body.officialLinks
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .slice(0, 8)
      : undefined;

    try {
      const task = await dualOrchestrator.submitTask(
        {
          ...(typeof body.title === 'string' && body.title.trim()
            ? { title: body.title.trim().slice(0, 140) }
            : {}),
          description,
          ...(typeof body.instructions === 'string' && body.instructions.trim()
            ? { instructions: body.instructions.trim().slice(0, 4000) }
            : {}),
          ...(officialLinks ? { officialLinks } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(typeof body.modelChoice === 'string' && body.modelChoice.trim()
            ? { modelChoice: body.modelChoice.trim().slice(0, 160) }
            : {}),
          ...(typeof body.allowDuplicate === 'boolean'
            ? { allowDuplicate: body.allowDuplicate }
            : {}),
          ...(typeof body.isIteration === 'boolean'
            ? { isIteration: body.isIteration }
            : {}),
          ...(typeof body.preferredStack === 'string' && body.preferredStack.trim()
            ? { preferredStack: body.preferredStack.trim().slice(0, 120) }
            : {}),
        },
        auth
      );
      res.status(202).json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to submit task.' });
    }
  });

  router.get('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const limitParam = Number(req.query.limit ?? 30);
    const limit = Number.isFinite(limitParam) ? limitParam : 30;
    try {
      const tasks = await dualOrchestrator.listTasksForOwner(auth.ownerId, limit);
      res.json({ tasks });
    } catch {
      res.status(500).json({ error: 'Failed to list tasks.' });
    }
  });

  router.get('/:taskId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const task = await dualOrchestrator.getTaskForOwner(paramStr(req.params.taskId), auth.ownerId);
      res.json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to load task.' });
    }
  });

  router.get('/:taskId/artifact', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!rawPath) {
      res.status(400).json({ error: 'path query parameter is required.' });
      return;
    }
    try {
      const artifact = await dualOrchestrator.readTaskArtifact(
        paramStr(req.params.taskId),
        rawPath,
        auth.ownerId
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ artifact });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to read task artifact.' });
    }
  });

  router.post('/:taskId/clarify', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const answer =
      req.body && typeof req.body === 'object' && typeof req.body.answer === 'string'
        ? req.body.answer
        : '';
    try {
      const task = await dualOrchestrator.clarifyTask(
        paramStr(req.params.taskId),
        answer,
        auth
      );
      res.status(202).json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to submit clarification.' });
    }
  });

  router.post('/:taskId/retry', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const task = await dualOrchestrator.retryTask(paramStr(req.params.taskId), auth);
      res.status(202).json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to retry task.' });
    }
  });

  router.post('/:taskId/iterate', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const instruction =
      req.body && typeof req.body === 'object' && typeof req.body.instruction === 'string'
        ? req.body.instruction
        : '';
    try {
      const task = await dualOrchestrator.iterateTask(
        paramStr(req.params.taskId),
        instruction,
        auth
      );
      res.status(202).json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to submit follow-up instruction.' });
    }
  });

  router.post('/:taskId/cancel', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const task = await dualOrchestrator.cancelTask(paramStr(req.params.taskId), auth.ownerId);
      res.json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to cancel task.' });
    }
  });

  return router;
}
