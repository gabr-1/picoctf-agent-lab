import express from 'express';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function createTerminalRouter(
  store: ChallengeStore,
  terminalService: SandboxTerminalService
): express.Router {
  const router = express.Router();

  router.get('/status', (_req, res) => {
    res.json(terminalService.getStatus());
  });

  router.get('/:challengeId/history', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const challenge = await store.getById(challengeId);
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const history = await terminalService.getHistory(challengeId);
    res.json({ history });
  });

  return router;
}
