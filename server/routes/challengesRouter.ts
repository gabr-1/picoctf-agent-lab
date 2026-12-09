import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { ChallengeStore } from '../interfaces/storage.js';
import {
  validateChallengeCreate,
  validateChallengeUpdate,
} from '../validation/challengeValidation.js';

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

export function createChallengesRouter(store: ChallengeStore): express.Router {
  const router = express.Router();

  router.get('/', async (_req, res) => {
    const challenges = await store.list();
    res.json({ challenges });
  });

  router.get('/:id', async (req, res) => {
    const challenge = await store.getById(paramStr(req.params.id));
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }
    res.json({ challenge });
  });

  router.post('/', async (req, res) => {
    const validated = validateChallengeCreate(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const challenge = await store.create(validated.data);
    res.status(201).json({ challenge });
  });

  router.patch('/:id', async (req, res) => {
    const validated = validateChallengeUpdate(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const updated = await store.update(paramStr(req.params.id), validated.data);
    if (!updated) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }
    res.json({ challenge: updated });
  });

  router.delete('/:id', async (req, res) => {
    const deleted = await store.delete(paramStr(req.params.id));
    if (!deleted) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }
    res.json({ deleted: true });
  });

  router.post('/:id/files', upload.single('file'), async (req, res) => {
    const challengeId = paramStr(req.params.id);
    const challenge = await store.getById(challengeId);
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded. Use multipart field "file".' });
      return;
    }

    try {
      const uploadedFile = await store.attachFile(challengeId, {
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
    const resolved = await store.resolveFileDownload(
      paramStr(req.params.id),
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
    const removed = await store.removeFile(
      paramStr(req.params.id),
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
