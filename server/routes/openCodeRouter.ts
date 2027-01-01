import express from 'express';
import {
  getRequestTerminalAuth,
  TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  OpenCodeService,
  OpenCodeServiceError,
} from '../services/OpenCodeService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function sanitizeClientRequestId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return undefined;
  return /^[a-zA-Z0-9._:-]+$/.test(trimmed) ? trimmed : undefined;
}

function handleError(res: express.Response, err: unknown): void {
  if (err instanceof OpenCodeServiceError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : 'OpenCode workspace request failed.';
  res.status(500).json({ error: message });
}

export function createOpenCodeRouter(
  service: OpenCodeService,
  accessController: TerminalAccessController = new TerminalAccessController({
    authRequired: false,
    nodeEnv: 'development',
  })
): express.Router {
  const router = express.Router();
  router.use(accessController.requireHttpAuth);

  router.get('/status', async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true';
      const status = await service.getHealthStatus(refresh);
      const runtime = service.getRuntimeManager()
        ? await service.getRuntimeManager()!.getStatus(refresh)
        : undefined;
      res.json({ status, ...(runtime ? { runtime } : {}) });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.use((req, res, next) => {
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
      const originCheck = accessController.validateHttpOrigin(req);
      if (!originCheck.ok) {
        res.status(403).json({ error: originCheck.reason || 'Untrusted request Origin.' });
        return;
      }
    }
    next();
  });

  router.use('/:challengeId', (req, res, next) => {
    const cid = paramStr(req.params.challengeId);
    if (cid !== 'status' && cid.startsWith('prj_')) {
      res.status(403).json({
        error: 'Cross-platform access blocked: Builder workspaces belong in AI Studio Builder.',
      });
      return;
    }
    if (cid !== 'status' && !SAFE_ID_REGEX.test(cid)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    next();
  });

  router.get('/:challengeId', async (req, res) => {
    try {
      const auth = getRequestTerminalAuth(req);
      const refresh = req.query.refresh === 'true';
      const workspace = await service.getWorkspace(
        paramStr(req.params.challengeId),
        auth,
        refresh
      );
      res.json(workspace);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:challengeId/sessions', async (req, res) => {
    try {
      const auth = getRequestTerminalAuth(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const agent =
        body.agent === 'build' || body.agent === 'plan' ? body.agent : undefined;
      const session = await service.createSession({
        challengeId: paramStr(req.params.challengeId),
        auth,
        title: typeof body.title === 'string' ? body.title : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        agent,
      });
      res.status(201).json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/:challengeId/sessions/:sessionId', async (req, res) => {
    const sessionId = paramStr(req.params.sessionId);
    if (!SAFE_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const result = await service.deleteSession({
        challengeId: paramStr(req.params.challengeId),
        sessionId,
        auth,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:challengeId/sessions/:sessionId/messages', async (req, res) => {
    const sessionId = paramStr(req.params.sessionId);
    if (!SAFE_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const prompt = typeof body.prompt === 'string' ? body.prompt : '';
      const agent =
        body.agent === 'build' || body.agent === 'plan' ? body.agent : undefined;
      const result = await service.sendMessage({
        challengeId: paramStr(req.params.challengeId),
        sessionId,
        auth,
        prompt,
        model: typeof body.model === 'string' ? body.model : undefined,
        agent,
        clientRequestId: sanitizeClientRequestId(body.clientRequestId),
      });
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:challengeId/sessions/:sessionId/messages/stream', async (req, res) => {
    const sessionId = paramStr(req.params.sessionId);
    if (!SAFE_ID_REGEX.test(sessionId)) {
      res.status(400).json({ error: 'Invalid sessionId.' });
      return;
    }
    const auth = getRequestTerminalAuth(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    const agent =
      body.agent === 'build' || body.agent === 'plan' ? body.agent : undefined;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await service.sendMessage({
        challengeId: paramStr(req.params.challengeId),
        sessionId,
        auth,
        prompt,
        model: typeof body.model === 'string' ? body.model : undefined,
        agent,
        clientRequestId: sanitizeClientRequestId(body.clientRequestId),
        onChunk: (chunk) => writeEvent('chunk', { text: chunk }),
      });
      writeEvent('done', result);
      res.end();
    } catch (err) {
      const statusCode = err instanceof OpenCodeServiceError ? err.statusCode : 500;
      const error = err instanceof Error ? err.message : 'Streaming OpenCode message failed.';
      writeEvent('error', { statusCode, error });
      res.end();
    }
  });

  router.post('/:challengeId/proposals/:proposalId/approve', async (req, res) => {
    const proposalId = paramStr(req.params.proposalId);
    if (!SAFE_ID_REGEX.test(proposalId)) {
      res.status(400).json({ error: 'Invalid proposalId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const outcome = await service.approveProposal({
        challengeId: paramStr(req.params.challengeId),
        proposalId,
        auth,
        decisionNote: typeof body.decisionNote === 'string' ? body.decisionNote : undefined,
      });
      res.json(outcome);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:challengeId/proposals/:proposalId/reject', async (req, res) => {
    const proposalId = paramStr(req.params.proposalId);
    if (!SAFE_ID_REGEX.test(proposalId)) {
      res.status(400).json({ error: 'Invalid proposalId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const outcome = await service.rejectProposal({
        challengeId: paramStr(req.params.challengeId),
        proposalId,
        auth,
        decisionNote: typeof body.decisionNote === 'string' ? body.decisionNote : undefined,
      });
      res.json(outcome);
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
