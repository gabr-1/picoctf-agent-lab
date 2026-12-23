import express from 'express';
import multer from 'multer';
import type { BuilderProjectTemplate } from '../../shared/types.js';
import {
  getRequestTerminalAuth,
  TerminalAccessController,
} from '../security/terminalAccessControl.js';
import type { BuilderWorkspaceManager } from '../services/BuilderWorkspaceManager.js';
import {
  DualTaskError,
  type DualAgentOrchestratorService,
} from '../services/DualAgentOrchestratorService.js';
import type { ProjectPreviewService } from '../services/ProjectPreviewService.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

async function ensureBuilderOwner(
  builderManager: BuilderWorkspaceManager | undefined,
  workspaceId: string,
  ownerId: string
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!builderManager) {
    return { ok: false, status: 503, error: 'Builder workspace manager is not attached.' };
  }
  if (!builderManager.isBuilderProjectId(workspaceId)) {
    return {
      ok: false,
      status: 403,
      error: 'Cross-platform access blocked: CTF workspaces belong in Challenge Lab.',
    };
  }
  const project = await builderManager.getProject(workspaceId);
  if (!project) {
    return { ok: false, status: 404, error: 'Project workspace not found.' };
  }
  if (project.ownerId && project.ownerId !== ownerId) {
    return { ok: false, status: 403, error: 'Cross-user workspace access denied.' };
  }
  return { ok: true };
}

export function createProjectsRouter(
  dualOrchestrator: DualAgentOrchestratorService,
  previewService: ProjectPreviewService,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
  }),
  options?: { builderManager?: BuilderWorkspaceManager }
): express.Router {
  const router = express.Router();
  const builderManager = options?.builderManager;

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

  router.post('/', async (req, res) => {
    if (!builderManager) {
      res.status(503).json({ error: 'Builder workspace manager is not attached.' });
      return;
    }
    const auth = getRequestTerminalAuth(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      res.status(400).json({ error: 'Project title is required.' });
      return;
    }
    const rawTemplate = typeof body.template === 'string' ? body.template : 'web';
    const template: BuilderProjectTemplate =
      rawTemplate === 'blank' || rawTemplate === 'web' || rawTemplate === 'react-vite' || rawTemplate === 'node-api'
        ? rawTemplate
        : 'web';
    try {
      const project = await builderManager.createProject({
        ownerId: auth.ownerId,
        title,
        description: typeof body.description === 'string' ? body.description : undefined,
        template,
        seedTemplateFiles: body.seedTemplateFiles !== false,
      });
      res.status(201).json({ project });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create project.' });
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

  router.patch('/:workspaceId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const updated = await builderManager!.updateProject(workspaceId, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(typeof body.notes === 'string' ? { notes: body.notes } : {}),
      });
      res.json({ project: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update project.' });
    }
  });

  router.get('/:workspaceId/tree', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    try {
      const tree = await builderManager!.listTree(workspaceId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list files.' });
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

  router.post('/:workspaceId/folders', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const folderPath = typeof req.body?.path === 'string' ? req.body.path : '';
    try {
      const created = await builderManager!.createFolder(workspaceId, folderPath);
      res.status(201).json({ folder: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create folder.' });
    }
  });

  router.post('/:workspaceId/rename', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const from = typeof req.body?.from === 'string' ? req.body.from : '';
    const to = typeof req.body?.to === 'string' ? req.body.to : '';
    try {
      const renamed = await builderManager!.renameEntry(workspaceId, from, to);
      res.json({ renamed });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to rename entry.' });
    }
  });

  router.delete('/:workspaceId/file', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const targetPath =
      typeof req.query.path === 'string'
        ? req.query.path
        : typeof req.body?.path === 'string'
          ? req.body.path
          : '';
    if (!targetPath) {
      res.status(400).json({ error: 'path is required.' });
      return;
    }
    try {
      const deleted = await builderManager!.deleteEntry(workspaceId, targetPath);
      res.json({ deleted });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete entry.' });
    }
  });

  router.get('/:workspaceId/search', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    try {
      const matches = await builderManager!.searchFiles(workspaceId, q);
      res.json({ matches });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Search failed.' });
    }
  });

  router.post('/:workspaceId/upload', upload.single('file'), async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded. Use multipart field "file".' });
      return;
    }
    const dirRel = typeof req.body?.dir === 'string' ? req.body.dir : '';
    try {
      const saved = await builderManager!.uploadFile(
        workspaceId,
        dirRel,
        req.file.originalname,
        req.file.buffer
      );
      res.status(201).json({ file: saved });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
    }
  });

  router.get('/:workspaceId/download', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    const resolved = await builderManager!.resolveDownloadPath(workspaceId, rawPath);
    if (!resolved) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(resolved.absolutePath, resolved.fileName);
  });

  router.get('/:workspaceId/export', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    try {
      const bundle = await builderManager!.exportProjectBundle(workspaceId);
      const safeName = bundle.project.title.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) || workspaceId;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}-export.json"`);
      res.send(JSON.stringify(bundle, null, 2));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Export failed.' });
    }
  });

  router.get('/:workspaceId/diagnostics', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    try {
      const diagnostics = await builderManager!.runDiagnostics(workspaceId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ diagnostics });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Diagnostics failed.' });
    }
  });

  router.get('/:workspaceId/meta', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    try {
      const meta = await builderManager!.getProjectMeta(workspaceId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ meta });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load project metadata.' });
    }
  });

  router.post('/:workspaceId/terminal/exec', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const command = typeof req.body?.command === 'string' ? req.body.command : '';
    try {
      const result = await builderManager!.executeCommand(workspaceId, command);
      res.json({ result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Command execution failed.' });
    }
  });

  router.get('/:workspaceId/terminal/history', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const workspaceId = paramStr(req.params.workspaceId);
    const check = await ensureBuilderOwner(builderManager, workspaceId, auth.ownerId);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    const history = await builderManager!.getCommandHistory(workspaceId);
    res.json({ history });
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

