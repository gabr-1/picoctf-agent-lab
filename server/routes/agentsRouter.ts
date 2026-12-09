import express from 'express';
import type { AgentAnalyzeRequest } from '../../shared/types.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import { AgentAnalysisError, type AgentAnalysisService } from '../services/AgentAnalysisService.js';

const SAFE_CHALLENGE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_BODY_KEYS = new Set([
  'challengeId',
  'modelChoice',
  'userPrompt',
  'includeFiles',
  'maxOutputTokens',
]);

export interface AgentsRouterOptions {
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  allowPaidTiers?: boolean;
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

  router.post('/analyze', async (req, res) => {
    const validated = validateAnalyzeRequest(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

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
      return;
    }
    recent.push(now);
    requestBuckets.set(bucketKey, recent);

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

  return router;
}
