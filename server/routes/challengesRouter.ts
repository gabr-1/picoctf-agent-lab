import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { Challenge } from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import {
  canAccessChallenge,
  getRequestTerminalAuth,
  TerminalAccessController,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import {
  validateChallengeCreate,
  validateChallengeUpdate,
} from '../validation/challengeValidation.js';
import type { AgentRunManager } from '../services/AgentRunManager.js';
import type { ModelUsageLedger } from '../services/ModelUsageLedger.js';
import type { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import type { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

export interface ChallengesRouterCleanupDeps {
  stage5Store?: Stage5WorkspaceStore;
  runManager?: AgentRunManager;
  usageLedger?: ModelUsageLedger;
  terminalService?: SandboxTerminalService;
  openCodeStore?: OpenCodeWorkspaceStore;
}

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

async function authorizeChallenge(
  store: ChallengeStore,
  challengeId: string,
  auth: TerminalAuthContext
): Promise<{ ok: true; challenge: Challenge } | { ok: false; status: number; error: string }> {
  const challenge = await store.getById(challengeId);
  if (!challenge) {
    return { ok: false, status: 404, error: 'Challenge not found.' };
  }
  if (!canAccessChallenge(challenge, auth)) {
    return { ok: false, status: 403, error: 'Cross-user challenge access denied.' };
  }
  if (!challenge.ownerId && (auth.via === 'local-dev' || auth.via === 'bearer-token') && store.adoptLegacyChallenge) {
    const adopted = await store.adoptLegacyChallenge(challenge.id, auth.ownerId);
    if (adopted) {
      return { ok: true, challenge: adopted };
    }
  }
  return { ok: true, challenge };
}

export function createChallengesRouter(
  store: ChallengeStore,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
    nodeEnv: 'development',
  }),
  cleanupDeps: ChallengesRouterCleanupDeps = {}
): express.Router {
  const router = express.Router();

  router.use(accessController.requireHttpAuth);

  router.get('/', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const all = await store.list();
    const challenges = all.filter((item) => canAccessChallenge(item, auth));
    res.json({ challenges });
  });

  router.get('/:id', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }
    res.json({ challenge: check.challenge });
  });

  router.post('/', async (req, res) => {
    const validated = validateChallengeCreate(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    // Derive ownerId strictly from server-verified auth context, never req.body
    const challenge = await store.create({
      ...validated.data,
      ownerId: auth.ownerId,
    });
    res.status(201).json({ challenge });
  });

  router.patch('/:id', async (req, res) => {
    const validated = validateChallengeUpdate(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const updated = await store.update(check.challenge.id, validated.data);
    if (!updated) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }
    res.json({ challenge: updated });
  });

  router.delete('/:id', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const challengeId = check.challenge.id;
    const deleted = await store.delete(challengeId);
    if (!deleted) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const deletedRunIds = cleanupDeps.runManager
      ? await cleanupDeps.runManager.deleteByChallenge(challengeId, auth.ownerId)
      : [];

    await Promise.all([
      cleanupDeps.stage5Store?.deleteRecord(auth.ownerId, challengeId),
      cleanupDeps.openCodeStore?.deleteChallengeData(challengeId, auth.ownerId),
      cleanupDeps.terminalService?.cleanupChallengeResources(challengeId, auth.ownerId),
      deletedRunIds.length > 0 && cleanupDeps.usageLedger
        ? cleanupDeps.usageLedger.deleteByRunIds(deletedRunIds, auth.ownerId)
        : Promise.resolve(0),
    ]);

    res.json({ deleted: true });
  });

  router.post('/:id/files', upload.single('file'), async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded. Use multipart field "file".' });
      return;
    }

    try {
      const uploadedFile = await store.attachFile(check.challenge.id, {
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        buffer: req.file.buffer,
      });
      res.status(201).json({ file: uploadedFile });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'File upload failed.';
      res.status(400).json({ error: message });
    }
  });

  router.get('/:id/files/:fileId/download', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const resolved = await store.resolveFileDownload(
      check.challenge.id,
      paramStr(req.params.fileId)
    );
    if (!resolved) {
      res.status(404).json({ error: 'Challenge file not found.' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(resolved.absolutePath, resolved.file.originalName, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to stream challenge file.' });
      }
    });
  });

  router.delete('/:id/files/:fileId', async (req, res) => {
    const auth = getRequestTerminalAuth(req);
    const check = await authorizeChallenge(store, paramStr(req.params.id), auth);
    if (!check.ok) {
      res.status(check.status).json({ error: check.error });
      return;
    }

    const removed = await store.removeFile(
      check.challenge.id,
      paramStr(req.params.fileId)
    );
    if (!removed) {
      res.status(404).json({ error: 'Challenge file not found.' });
      return;
    }
    res.json({ deleted: true });
  });

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'File exceeds the 25 MB upload limit.' });
        return;
      }
      res.status(400).json({ error: err.message });
      return;
    }
    next(err);
  });

  return router;
}
