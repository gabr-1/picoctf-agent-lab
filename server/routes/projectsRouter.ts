import express from 'express';
import {
  getRequestTerminalAuth,
  TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  DualTaskError,
  type DualAgentOrchestratorService,
} from '../services/DualAgentOrchestratorService.js';
import type { ProjectPreviewService } from '../services/ProjectPreviewService.js';

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function createProjectsRouter(
  dualOrchestrator: DualAgentOrchestratorService,
  previewService: ProjectPreviewService,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
  })
): express.Router {
  const router = express.Router();

  router.use(accessController.requireHttpAuth);

  router.get('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const projects = await dualOrchestrator.listProjectsForOwner(auth.ownerId);
      res.json({ projects });
    } catch {
      res.status(500).json({ error: 'Failed to list projects.' });
    }
  });

  router.get('/:workspaceId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const project = await dualOrchestrator.getProjectForOwner(
        paramStr(req.params.workspaceId),
        auth
      );
      res.json({ project });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to load project workspace.' });
    }
  });

  router.get('/:workspaceId/file', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!rawPath) {
      res.status(400).json({ error: 'path query parameter is required.' });
      return;
    }
    try {
      const file = await dualOrchestrator.readProjectFile(
        paramStr(req.params.workspaceId),
        rawPath,
        auth
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ file });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to read project file.' });
    }
  });

  router.post('/:workspaceId/files', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const filePath = typeof body.path === 'string' ? body.path : '';
    const content = typeof body.content === 'string' ? body.content : '';
    if (!filePath) {
      res.status(400).json({ error: 'path is required.' });
      return;
    }
    try {
      const saved = await dualOrchestrator.writeProjectFile(
        paramStr(req.params.workspaceId),
        filePath,
        content,
        auth
      );
      res.status(201).json({ file: saved });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to write project file.' });
    }
  });

  router.post('/:workspaceId/iterate', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const instruction =
      req.body && typeof req.body === 'object' && typeof req.body.instruction === 'string'
        ? req.body.instruction
        : '';
    try {
      const task = await dualOrchestrator.iterateWorkspace(
        paramStr(req.params.workspaceId),
        instruction,
        auth
      );
      res.status(202).json({ task });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to submit project update.' });
    }
  });

  router.get('/:workspaceId/preview/status', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    try {
      await dualOrchestrator.getProjectForOwner(workspaceId, auth);
      res.json({ preview: previewService.getStatus(workspaceId, auth.ownerId) });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to read preview status.' });
    }
  });

  router.post('/:workspaceId/preview/start', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    try {
      await dualOrchestrator.getProjectForOwner(workspaceId, auth);
      const preview = await previewService.startPreview(workspaceId, auth.ownerId);
      res.json({ preview });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to start project preview.' });
    }
  });

  router.post('/:workspaceId/preview/stop', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    try {
      await dualOrchestrator.getProjectForOwner(workspaceId, auth);
      const preview = await previewService.stopPreview(workspaceId, auth.ownerId);
      res.json({ preview });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to stop project preview.' });
    }
  });

  // Same-origin reverse proxy to actual running workspace preview server
  router.all('/:workspaceId/preview/live', (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const queryIdx = req.originalUrl.indexOf('?');
    const qs = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
    previewService.proxyHttpRequest(workspaceId, auth.ownerId, `/${qs}`, req, res);
  });

  router.all('/:workspaceId/preview/live/*', (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const prefix = `/preview/live`;
    const idx = req.url.indexOf(prefix);
    const subPath = idx >= 0 ? req.url.slice(idx + prefix.length) || '/' : '/';
    previewService.proxyHttpRequest(workspaceId, auth.ownerId, subPath, req, res);
  });

  router.delete('/:workspaceId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    try {
      const deleted = await dualOrchestrator.deleteProjectForOwner(
        paramStr(req.params.workspaceId),
        auth
      );
      if (!deleted) {
        res.status(404).json({ error: 'Project workspace not found.' });
        return;
      }
      res.json({ deleted: true });
    } catch (err) {
      if (err instanceof DualTaskError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to delete project workspace.' });
    }
  });

  return router;
}
