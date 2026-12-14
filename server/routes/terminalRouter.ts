import express from 'express';
import type { ChallengeStore } from '../interfaces/storage.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function createTerminalRouter(
  store: ChallengeStore,
  terminalService: SandboxTerminalService,
  accessController: TerminalAccessController
): express.Router {
  const router = express.Router();

  router.use(accessController.requireHttpAuth);

  router.get('/status', (_req, res) => {
    res.json(terminalService.getStatus());
  });

  router.post('/ws-ticket', async (req, res) => {
    const challengeId =
      typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
    if (!challengeId) {
      res.status(400).json({ error: 'Missing challengeId.' });
      return;
    }

    const challenge = await store.getById(challengeId);
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    if (challenge.ownerId && challenge.ownerId !== auth.ownerId) {
      res.status(403).json({ error: 'Cross-user challenge access denied.' });
      return;
    }

    const ticket = accessController.issueWsTicket({
      ownerId: auth.ownerId,
      challengeId,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    });

    res.status(201).json({
      ticket,
      expiresInMs: 30_000,
    });
  });

  router.get('/:challengeId/history', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const challenge = await store.getById(challengeId);
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    if (challenge.ownerId && challenge.ownerId !== auth.ownerId) {
      res.status(403).json({ error: 'Cross-user challenge access denied.' });
      return;
    }

    const history = await terminalService.getHistory(challengeId, auth.ownerId);
    res.json({ history });
  });

  router.get('/:challengeId/policy', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const challenge = await store.getById(challengeId);
    if (!challenge) {
      res.status(404).json({ error: 'Challenge not found.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    if (challenge.ownerId && challenge.ownerId !== auth.ownerId) {
      res.status(403).json({ error: 'Cross-user challenge access denied.' });
      return;
    }

    await terminalService.enforceChallengeTargetLifecycle(challengeId);
    res.json(terminalService.getChallengeNetworkPolicySummary(challengeId));
  });

  return router;
}
