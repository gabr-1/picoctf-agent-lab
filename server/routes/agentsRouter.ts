import express from 'express';
import type { AgentAnalyzeRequest, CreateAgentRunRequest } from '../../shared/types.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import { AgentAnalysisError, type AgentAnalysisService } from '../services/AgentAnalysisService.js';
import {
  AgentOrchestrationError,
  type AgentOrchestratorService,
} from '../services/AgentOrchestratorService.js';

const SAFE_CHALLENGE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_BODY_KEYS = new Set([
  'challengeId',
  'modelChoice',
  'userPrompt',
  'includeFiles',
  'maxOutputTokens',
]);
const ALLOWED_RUN_BODY_KEYS = new Set([
  'challengeId',
  'modelChoice',
  'userPrompt',
  'includeFiles',
  'maxOutputTokens',
  'allowDuplicate',
]);

export interface AgentsRouterOptions {
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  allowPaidTiers?: boolean;
  orchestratorService?: AgentOrchestratorService;
}

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function validateAnalyzeRequest(
  raw: unknown
): { ok: true; data: AgentAnalyzeRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      return { ok: false, error: `Unsupported field "${key}" in analysis request.` };
    }
  }

  if (
    typeof obj.challengeId !== 'string' ||
    !SAFE_CHALLENGE_ID_REGEX.test(obj.challengeId.trim())
  ) {
    return { ok: false, error: 'A valid challengeId is required.' };
  }

  let modelChoice = 'auto';
  if (obj.modelChoice !== undefined) {
    if (
      typeof obj.modelChoice !== 'string' ||
      obj.modelChoice.trim().length === 0 ||
      obj.modelChoice.trim().length > 200
    ) {
      return { ok: false, error: 'modelChoice must be "auto" or a valid model identifier.' };
    }
    modelChoice = obj.modelChoice.trim();
  }

  let userPrompt: string | undefined;
  if (obj.userPrompt !== undefined) {
    if (typeof obj.userPrompt !== 'string' || obj.userPrompt.length > 2000) {
      return { ok: false, error: 'userPrompt must be a string of 2000 characters or fewer.' };
    }
    userPrompt = obj.userPrompt;
  }

  let includeFiles = true;
  if (obj.includeFiles !== undefined) {
    if (typeof obj.includeFiles !== 'boolean') {
      return { ok: false, error: 'includeFiles must be a boolean.' };
    }
    includeFiles = obj.includeFiles;
  }

  let maxOutputTokens: number | undefined;
  if (obj.maxOutputTokens !== undefined) {
    if (
      typeof obj.maxOutputTokens !== 'number' ||
      !Number.isInteger(obj.maxOutputTokens) ||
      obj.maxOutputTokens < 128 ||
      obj.maxOutputTokens > 2048
    ) {
      return {
        ok: false,
        error: 'maxOutputTokens must be an integer between 128 and 2048.',
      };
    }
    maxOutputTokens = obj.maxOutputTokens;
  }

  return {
    ok: true,
    data: {
      challengeId: obj.challengeId.trim(),
      modelChoice,
      userPrompt,
      includeFiles,
      maxOutputTokens,
    },
  };
}

function validateCreateRunRequest(
  raw: unknown
): { ok: true; data: CreateAgentRunRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_RUN_BODY_KEYS.has(key)) {
      return { ok: false, error: `Unsupported field "${key}" in orchestration run request.` };
    }
  }

  const base = validateAnalyzeRequest({
    ...(obj.challengeId !== undefined ? { challengeId: obj.challengeId } : {}),
    ...(obj.modelChoice !== undefined ? { modelChoice: obj.modelChoice } : {}),
    ...(obj.userPrompt !== undefined ? { userPrompt: obj.userPrompt } : {}),
    ...(obj.includeFiles !== undefined ? { includeFiles: obj.includeFiles } : {}),
    ...(obj.maxOutputTokens !== undefined ? { maxOutputTokens: obj.maxOutputTokens } : {}),
  });
  if (!base.ok) {
    return base;
  }

  let allowDuplicate = false;
  if (obj.allowDuplicate !== undefined) {
    if (typeof obj.allowDuplicate !== 'boolean') {
      return { ok: false, error: 'allowDuplicate must be a boolean.' };
    }
    allowDuplicate = obj.allowDuplicate;
  }

  return {
    ok: true,
    data: {
      ...base.data,
      allowDuplicate,
    },
  };
}

export function createAgentsRouter(
  analysisService: AgentAnalysisService,
  accessController: TerminalAccessController,
  options: AgentsRouterOptions = {}
): express.Router {
  const router = express.Router();
  const maxRequests = options.rateLimitMax ?? 10;
  const windowMs = options.rateLimitWindowMs ?? 60_000;
  const requestBuckets = new Map<string, number[]>();

  router.use(accessController.requireHttpAuth);

  function enforceRateLimit(req: express.Request, res: express.Response): boolean {
    const auth = getRequestTerminalAuth(req);
    const bucketKey = `${auth.ownerId}:${req.ip || 'local'}`;
    const now = Date.now();
    const recent = (requestBuckets.get(bucketKey) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'AI analysis rate limit exceeded. Please wait before retrying.',
      });
      return false;
    }
    recent.push(now);
    requestBuckets.set(bucketKey, recent);
    return true;
  }

  router.post('/analyze', async (req, res) => {
    const validated = validateAnalyzeRequest(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    if (!enforceRateLimit(req, res)) {
      return;
    }

    const auth = getRequestTerminalAuth(req);
    const abortController = new AbortController();
    const handleClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', handleClose);

    try {
      const result = await analysisService.analyzeChallenge({
        challengeId: validated.data.challengeId,
        ownerId: auth.ownerId,
        modelChoice: validated.data.modelChoice,
        userPrompt: validated.data.userPrompt,
        includeFiles: validated.data.includeFiles,
        maxOutputTokens: validated.data.maxOutputTokens,
        allowPaidTiers: options.allowPaidTiers,
        signal: abortController.signal,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof AgentAnalysisError) {
        res.status(err.statusCode).json({
          error: redactProviderSecrets(err.message),
          ...(err.taskCategory ? { taskCategory: err.taskCategory } : {}),
          ...(err.contextEstimate ? { contextEstimate: err.contextEstimate } : {}),
          ...(err.attempts && err.attempts.length > 0 ? { attempts: err.attempts } : {}),
        });
        return;
      }
      const safeMessage = redactProviderSecrets(
        err instanceof Error ? err.message : 'Unable to complete challenge analysis.'
      );
      res.status(502).json({ error: safeMessage });
    } finally {
      res.off('close', handleClose);
    }
  });

  // ===== STAGE 4: MULTI-AGENT ORCHESTRATION RUN ENDPOINTS =====

  router.post('/runs', async (req, res) => {
    const orchestrator = options.orchestratorService;
    if (!orchestrator) {
      res.status(503).json({ error: 'Multi-agent orchestration service is not configured.' });
      return;
    }

    const validated = validateCreateRunRequest(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    if (!enforceRateLimit(req, res)) {
      return;
    }

    const auth = getRequestTerminalAuth(req);
    try {
      const run = await orchestrator.startInvestigationRun({
        challengeId: validated.data.challengeId,
        auth,
        modelChoice: validated.data.modelChoice,
        userPrompt: validated.data.userPrompt,
        includeFiles: validated.data.includeFiles,
        maxOutputTokens: validated.data.maxOutputTokens,
        allowDuplicate: validated.data.allowDuplicate,
        allowPaidTiers: options.allowPaidTiers,
      });
      res.status(202).json({ run });
    } catch (err) {
      if (err instanceof AgentOrchestrationError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      const safeMessage = redactProviderSecrets(
        err instanceof Error ? err.message : 'Unable to start multi-agent orchestration run.'
      );
      res.status(500).json({ error: safeMessage });
    }
  });

  router.get('/runs', async (req, res) => {
    const orchestrator = options.orchestratorService;
    if (!orchestrator) {
      res.status(503).json({ error: 'Multi-agent orchestration service is not configured.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    const challengeId =
      typeof req.query.challengeId === 'string' && req.query.challengeId.trim()
        ? req.query.challengeId.trim()
        : undefined;
    if (challengeId && !SAFE_CHALLENGE_ID_REGEX.test(challengeId)) {
      res.status(400).json({ error: 'Invalid challengeId filter.' });
      return;
    }

    const limit =
      typeof req.query.limit === 'string' && Number.isFinite(Number(req.query.limit))
        ? Math.floor(Number(req.query.limit))
        : 20;
    const offset =
      typeof req.query.offset === 'string' && Number.isFinite(Number(req.query.offset))
        ? Math.floor(Number(req.query.offset))
        : 0;

    const list = await orchestrator.listRuns({
      ownerId: auth.ownerId,
      challengeId,
      limit,
      offset,
    });
    res.json(list);
  });

  router.get('/runs/:runId', async (req, res) => {
    const orchestrator = options.orchestratorService;
    if (!orchestrator) {
      res.status(503).json({ error: 'Multi-agent orchestration service is not configured.' });
      return;
    }

    const runId = paramStr(req.params.runId);
    if (!SAFE_RUN_ID_REGEX.test(runId)) {
      res.status(400).json({ error: 'Invalid run identifier.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    try {
      const run = await orchestrator.getRunForOwner(runId, auth.ownerId);
      res.json({ run });
    } catch (err) {
      if (err instanceof AgentOrchestrationError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Unable to fetch agent run.' });
    }
  });

  router.post('/runs/:runId/cancel', async (req, res) => {
    const orchestrator = options.orchestratorService;
    if (!orchestrator) {
      res.status(503).json({ error: 'Multi-agent orchestration service is not configured.' });
      return;
    }

    const runId = paramStr(req.params.runId);
    if (!SAFE_RUN_ID_REGEX.test(runId)) {
      res.status(400).json({ error: 'Invalid run identifier.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    try {
      const run = await orchestrator.cancelRunForOwner(runId, auth.ownerId);
      res.json({ run });
    } catch (err) {
      if (err instanceof AgentOrchestrationError) {
        res.status(err.statusCode).json({ error: redactProviderSecrets(err.message) });
        return;
      }
      res.status(500).json({ error: 'Unable to cancel agent run.' });
    }
  });

  return router;
}
