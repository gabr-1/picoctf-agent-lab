import express, { type NextFunction, type Request, type Response } from 'express';
import type { AssistantStreamEvent } from '../../shared/types.js';
import { persistEnvUpdates } from '../config/environmentConfig.js';
import { ProviderExecutionError, redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import type { AssistantModelSelector } from '../services/AssistantModelSelector.js';
import type { AssistantService } from '../services/AssistantService.js';

interface RateBucket {
  count: number;
  resetAt: number;
}

function createSlidingRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, RateBucket>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const existing = buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      if (buckets.size > 2_000) {
        for (const [k, v] of buckets.entries()) {
          if (now >= v.resetAt) buckets.delete(k);
        }
      }
      next();
      return;
    }
    if (existing.count >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many requests to B345T 44 Assistant. Please wait ${retryAfterSec}s before trying again.`,
      });
      return;
    }
    existing.count += 1;
    next();
  };
}

export interface AssistantRouterOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  chatRateLimitPerMinute?: number;
}

export function createAssistantRouter(
  assistantService: AssistantService,
  selector: AssistantModelSelector,
  accessController: TerminalAccessController,
  options: AssistantRouterOptions = {}
): express.Router {
  const router = express.Router();
  const targetEnv = options.env ?? process.env;
  const requireAuth = accessController.requireHttpAuth;
  const requireSameOrigin = (req: Request, res: Response, next: NextFunction): void => {
    const check = accessController.validateHttpOrigin(req);
    if (!check.ok) {
      res.status(403).json({ error: check.reason ?? 'Cross-origin request blocked.' });
      return;
    }
    next();
  };
  const chatLimiter = createSlidingRateLimiter(options.chatRateLimitPerMinute ?? 20, 60_000);
  const readLimiter = createSlidingRateLimiter(90, 60_000);

  router.get('/status', requireAuth, readLimiter, async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true';
      const status = await assistantService.getStatus(refresh, getRequestTerminalAuth(req));
      res.setHeader('Cache-Control', 'no-store');
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Unable to load assistant status.'
        ),
      });
    }
  });

  router.get('/models', requireAuth, readLimiter, async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true';
      const result = await assistantService.listAvailableModels(refresh);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Unable to load conversational models.'
        ),
      });
    }
  });

  router.post('/config', requireAuth, requireSameOrigin, async (req, res) => {
    try {
      const body = req.body as { selectedModelId?: unknown };
      const rawModel =
        typeof body?.selectedModelId === 'string' && body.selectedModelId.trim()
          ? body.selectedModelId.trim()
          : 'auto';

      if (rawModel.length > 160 || /[\s\r\n]/.test(rawModel)) {
        res.status(400).json({ error: 'Invalid model identifier format.' });
        return;
      }

      if (rawModel !== 'auto') {
        const selection = await selector.selectModels(false);
        const allowed = selection.candidates.find((c) => c.id === rawModel);
        if (!allowed) {
          res.status(400).json({
            error:
              'Selected model is not currently available or violates the active Free-Only / $0.00 spending policy.',
          });
          return;
        }
      }

      targetEnv.ASSISTANT_OPENROUTER_MODEL = rawModel === 'auto' ? '' : rawModel;
      if (options.rootDir && process.env.NODE_ENV !== 'test') {
        await persistEnvUpdates(options.rootDir, [
          {
            key: 'ASSISTANT_OPENROUTER_MODEL',
            value: rawModel === 'auto' ? '' : rawModel,
          },
        ]).catch(() => {});
      }

      const status = await assistantService.getStatus(false, getRequestTerminalAuth(req));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, status });
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Unable to save assistant model configuration.'
        ),
      });
    }
  });

  router.get('/conversations', requireAuth, readLimiter, async (_req, res) => {
    try {
      await assistantService.ensureHydrated();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ conversations: assistantService.listConversations() });
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Unable to load conversations.'
        ),
      });
    }
  });

  router.post('/conversations', requireAuth, requireSameOrigin, chatLimiter, async (req, res) => {
    try {
      const body = req.body as { title?: unknown } | undefined;
      const title = typeof body?.title === 'string' ? body.title.slice(0, 120) : undefined;
      const conversation = await assistantService.createConversation(title);
      res.status(201).json({ conversation });
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Unable to create conversation.'
        ),
      });
    }
  });

  router.get('/conversations/:id', requireAuth, readLimiter, async (req, res) => {
    try {
      await assistantService.ensureHydrated();
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const conversation = assistantService.getConversation(id);
      if (!conversation) {
        res.status(404).json({ error: 'Conversation not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ conversation });
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Unable to load conversation.'
        ),
      });
    }
  });

  router.delete('/conversations/:id', requireAuth, requireSameOrigin, async (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const deleted = await assistantService.deleteConversation(id);
    if (!deleted) {
      res.status(404).json({ error: 'Conversation not found.' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/conversations/:id/messages', requireAuth, requireSameOrigin, chatLimiter, async (req, res) => {
    const body = req.body as { content?: unknown; stream?: unknown } | undefined;
    const content = typeof body?.content === 'string' ? body.content : '';
    const wantsStream =
      body?.stream === true ||
      req.query.stream === 'true' ||
      (req.headers.accept ?? '').includes('text/event-stream');

    const abortController = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const conversationId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const auth = getRequestTerminalAuth(req);

    if (!wantsStream) {
      try {
        const result = await assistantService.sendMessage({
          conversationId,
          content,
          auth,
          signal: abortController.signal,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json(result);
      } catch (err) {
        const status = err instanceof ProviderExecutionError ? err.statusCode : 500;
        res.status(status).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Unable to generate assistant response.'
          ),
        });
      }
      return;
    }

    // Server-Sent Events streaming response
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: AssistantStreamEvent) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      await assistantService.sendMessage({
        conversationId,
        content,
        auth,
        signal: abortController.signal,
        onEvent: writeEvent,
      });
    } catch (err) {
      if (!res.writableEnded) {
        writeEvent({
          type: 'error',
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Unable to generate assistant response.'
          ),
        });
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}
