import express from 'express';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import {
  VerificationEngineError,
  type VerificationEngineService,
} from '../services/VerificationEngineService.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function paramStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? (val[0] ?? '') : (val ?? '');
}

export function createVerificationRouter(
  service: VerificationEngineService,
  accessController: TerminalAccessController
): express.Router {
  const router = express.Router();
  router.use(accessController.requireHttpAuth);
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

  router.get('/:challengeId', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const data = await service.getVerificationAndReports(challengeId, auth);
      res.json(data);
    } catch (err) {
      if (err instanceof VerificationEngineError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to load verification and reports.' });
    }
  });

  router.post('/:challengeId/verify', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.modelChoice !== undefined && typeof body.modelChoice !== 'string') {
      res.status(400).json({ error: 'modelChoice must be a string.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const assessment = await service.runIndependentVerification({
        challengeId,
        auth,
        modelChoice: typeof body.modelChoice === 'string' ? body.modelChoice : undefined,
        useAi: typeof body.useAi === 'boolean' ? body.useAi : undefined,
      });
      res.json({ assessment });
    } catch (err) {
      if (err instanceof VerificationEngineError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to run verification.' });
    }
  });

  router.post('/:challengeId/verify-flag', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.candidateFlag !== 'string' || !body.candidateFlag.trim()) {
      res.status(400).json({ error: 'candidateFlag must be a non-empty string.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const verification = await service.verifyCandidateFlag({
        challengeId,
        auth,
        candidateFlag: body.candidateFlag,
        candidateSource: typeof body.candidateSource === 'string' ? body.candidateSource : undefined,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        verification,
        trustedVerifierConfigured: service.hasTrustedFlagVerifier(challengeId),
      });
    } catch (err) {
      if (err instanceof VerificationEngineError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to verify candidate flag.' });
    }
  });

  router.post('/:challengeId/reports', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    if (!SAFE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const report = await service.generateSolutionReport({ challengeId, auth });
      res.status(201).json({ report });
    } catch (err) {
      if (err instanceof VerificationEngineError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to generate solution explanation report.' });
    }
  });

  router.get('/:challengeId/reports/:reportId/export', async (req, res) => {
    const challengeId = paramStr(req.params.challengeId);
    const reportId = paramStr(req.params.reportId);
    if (!SAFE_ID_REGEX.test(challengeId) || !SAFE_ID_REGEX.test(reportId)) {
      res.status(400).json({ error: 'Invalid identifier.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const { report, filename } = await service.getReportForExport({
        challengeId,
        reportId,
        auth,
      });
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(report.markdownExport);
    } catch (err) {
      if (err instanceof VerificationEngineError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Failed to export report.' });
    }
  });

  return router;
}
