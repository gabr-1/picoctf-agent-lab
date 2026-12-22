import express, { type Request } from 'express';
import type { ModelCapability, ModelsRefreshResponse } from '../../shared/types.js';
import { persistEnvUpdates } from '../config/environmentConfig.js';
import type { CatalogueQueryOptions } from '../interfaces/models.js';
import { OpenRouterProvider, redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';

const VALID_CAPABILITIES = new Set<ModelCapability>([
  'triage',
  'coding',
  'reasoning',
  'verification',
  'vision',
]);

const PROVIDER_ID_REGEX = /^[a-z0-9_-]{1,40}$/;

export interface ModelsRouterOptions {
  refreshRateLimitMax?: number;
  refreshRateLimitWindowMs?: number;
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
}

function getSingleQueryParam(req: Request, name: string): { ok: true; value?: string } | { ok: false; error: string } {
  const raw = req.query[name];
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (Array.isArray(raw)) {
    return { ok: false, error: `Query parameter "${name}" must not be repeated.` };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Query parameter "${name}" must be a string.` };
  }
  return { ok: true, value: raw };
}

function parseCatalogueQuery(
  req: Request
): { ok: true; options: CatalogueQueryOptions } | { ok: false; error: string } {
  const searchParam = getSingleQueryParam(req, 'search');
  if (!searchParam.ok) return searchParam;
  const qParam = getSingleQueryParam(req, 'q');
  if (!qParam.ok) return qParam;

  const rawSearch = searchParam.value ?? qParam.value;
  if (rawSearch !== undefined && rawSearch.length > 100) {
    return { ok: false, error: 'Search query must be 100 characters or fewer.' };
  }

  const freeOnlyParam = getSingleQueryParam(req, 'freeOnly');
  if (!freeOnlyParam.ok) return freeOnlyParam;
  let freeOnly = true;
  if (freeOnlyParam.value !== undefined) {
    if (freeOnlyParam.value === 'true') {
      freeOnly = true;
    } else if (freeOnlyParam.value === 'false') {
      freeOnly = false;
    } else {
      return { ok: false, error: 'Query parameter "freeOnly" must be "true" or "false".' };
    }
  }

  const capabilityParam = getSingleQueryParam(req, 'capability');
  if (!capabilityParam.ok) return capabilityParam;
  let capability: ModelCapability | undefined;
  if (capabilityParam.value !== undefined && capabilityParam.value.trim() !== '') {
    const cleanCap = capabilityParam.value.trim() as ModelCapability;
    if (!VALID_CAPABILITIES.has(cleanCap)) {
      return {
        ok: false,
        error: `Unsupported capability filter "${capabilityParam.value}".`,
      };
    }
    capability = cleanCap;
  }

  const providerParam = getSingleQueryParam(req, 'providerId');
  if (!providerParam.ok) return providerParam;
  let providerId: string | undefined;
  if (providerParam.value !== undefined && providerParam.value.trim() !== '') {
    const cleanProvider = providerParam.value.trim();
    if (!PROVIDER_ID_REGEX.test(cleanProvider)) {
      return { ok: false, error: 'Invalid "providerId" query parameter.' };
    }
    providerId = cleanProvider;
  }

  const limitParam = getSingleQueryParam(req, 'limit');
  if (!limitParam.ok) return limitParam;
  let limit = 50;
  if (limitParam.value !== undefined) {
    if (!/^\d+$/.test(limitParam.value.trim())) {
      return { ok: false, error: 'Query parameter "limit" must be an integer between 1 and 100.' };
    }
    const parsedLimit = Number.parseInt(limitParam.value.trim(), 10);
    if (parsedLimit < 1 || parsedLimit > 100) {
      return { ok: false, error: 'Query parameter "limit" must be between 1 and 100.' };
    }
    limit = parsedLimit;
  }

  const offsetParam = getSingleQueryParam(req, 'offset');
  if (!offsetParam.ok) return offsetParam;
  let offset = 0;
  if (offsetParam.value !== undefined) {
    if (!/^\d+$/.test(offsetParam.value.trim())) {
      return { ok: false, error: 'Query parameter "offset" must be a non-negative integer.' };
    }
    offset = Number.parseInt(offsetParam.value.trim(), 10);
  }

  return {
    ok: true,
    options: {
      search: rawSearch?.trim() || undefined,
      freeOnly,
      capability,
      providerId,
      limit,
      offset,
    },
  };
}

export function createModelsRouter(
  registry: ProviderRegistry,
  accessController: TerminalAccessController,
  options: ModelsRouterOptions = {}
): express.Router {
  const router = express.Router();
  const maxRefreshes = options.refreshRateLimitMax ?? 5;
  const windowMs = options.refreshRateLimitWindowMs ?? 60_000;
  const refreshBuckets = new Map<string, number[]>();

  router.use(accessController.requireHttpAuth);

  router.post('/key', async (req, res) => {
    const originCheck = accessController.validateHttpOrigin(req);
    if (!originCheck.ok) {
      res.status(403).json({ error: originCheck.reason || 'Untrusted request Origin.' });
      return;
    }

    const apiKey =
      req.body && typeof req.body === 'object' && typeof req.body.apiKey === 'string'
        ? req.body.apiKey.trim()
        : '';
    if (!apiKey) {
      res.status(400).json({ error: 'API key is required. Empty input never overwrites an existing key.' });
      return;
    }

    const targetEnv = options.env ?? process.env;

    try {
      targetEnv.OPENROUTER_API_KEY = apiKey;
      let persistedToEnv = false;
      if (options.rootDir) {
        try {
          await persistEnvUpdates(
            options.rootDir,
            [{ key: 'OPENROUTER_API_KEY', value: apiKey }],
            { allowExplicitSecretOverwrite: true }
          );
          persistedToEnv = true;
        } catch {
          persistedToEnv = false;
        }
      }
      const newProvider = new OpenRouterProvider({ apiKey });
      registry.registerProvider(newProvider);
      const refreshResult = await registry.refreshAllProviders(true);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        configured: newProvider.isConfigured(),
        persistedToEnv,
        message: persistedToEnv
          ? 'OpenRouter API key saved securely on backend.'
          : 'OpenRouter API key active in backend memory (restart persistence requires writable .env or backend env var).',
        modelsCount: newProvider.listModels().length,
        warnings: refreshResult.warnings.map((w) => redactProviderSecrets(w)),
      });
    } catch (err) {
      res.status(502).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Failed to configure API key.'
        ),
      });
    }
  });

  router.delete('/key', async (req, res) => {
    const originCheck = accessController.validateHttpOrigin(req);
    if (!originCheck.ok) {
      res.status(403).json({ error: originCheck.reason || 'Untrusted request Origin.' });
      return;
    }

    const targetEnv = options.env ?? process.env;
    try {
      delete targetEnv.OPENROUTER_API_KEY;
      let persistedToEnv = false;
      if (options.rootDir) {
        try {
          await persistEnvUpdates(
            options.rootDir,
            [{ key: 'OPENROUTER_API_KEY', value: '' }],
            { allowExplicitSecretOverwrite: true }
          );
          persistedToEnv = true;
        } catch {
          persistedToEnv = false;
        }
      }
      const unconfigured = new OpenRouterProvider({ apiKey: '' });
      registry.registerProvider(unconfigured);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        configured: false,
        persistedToEnv,
        message: 'OpenRouter API key cleared from backend.',
      });
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Failed to clear API key.'
        ),
      });
    }
  });

  router.get('/', async (req, res) => {
    const parsed = parseCatalogueQuery(req);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    try {
      await registry.ensureCataloguePopulated();
      const catalogue = registry.queryModels(parsed.options);
      res.json(catalogue);
    } catch (err) {
      const safeMessage = redactProviderSecrets(
        err instanceof Error ? err.message : 'Unable to load model catalogue.'
      );
      res.status(502).json({ error: safeMessage });
    }
  });

  router.post('/refresh', async (req, res) => {
    const parsedQuery = parseCatalogueQuery(req);
    if (!parsedQuery.ok) {
      res.status(400).json({ error: parsedQuery.error });
      return;
    }

    const bodyProviderId =
      req.body && typeof req.body === 'object' && typeof req.body.providerId === 'string'
        ? req.body.providerId.trim()
        : undefined;
    if (bodyProviderId && !PROVIDER_ID_REGEX.test(bodyProviderId)) {
      res.status(400).json({ error: 'Invalid providerId.' });
      return;
    }

    const auth = getRequestTerminalAuth(req);
    const bucketKey = `${auth.ownerId}:${req.ip || 'local'}`;
    const now = Date.now();
    const recent = (refreshBuckets.get(bucketKey) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRefreshes) {
      const oldest = recent[0];
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'Model catalogue refresh rate limit exceeded. Please wait before refreshing again.',
      });
      return;
    }
    recent.push(now);
    refreshBuckets.set(bucketKey, recent);

    try {
      let refreshed = false;
      let fromCache = false;
      let warnings: string[] = [];

      if (bodyProviderId) {
        const single = await registry.refreshProviderModels(bodyProviderId, true);
        if (!single) {
          res.status(404).json({ error: `Refreshable provider "${bodyProviderId}" was not found.` });
          return;
        }
        refreshed = single.ok && !single.fromCache;
        fromCache = single.fromCache;
        warnings = single.error ? [single.error] : [];
      } else {
        const all = await registry.refreshAllProviders(true);
        refreshed = all.refreshed;
        fromCache = all.fromCache;
        warnings = all.warnings;
      }

      const catalogue = registry.queryModels(parsedQuery.options);
      const responsePayload: ModelsRefreshResponse = {
        ...catalogue,
        refreshed,
        fromCache,
        warnings: warnings.map((w) => redactProviderSecrets(w)),
      };
      res.json(responsePayload);
    } catch (err) {
      const safeMessage = redactProviderSecrets(
        err instanceof Error ? err.message : 'Unable to refresh model catalogue.'
      );
      res.status(502).json({ error: safeMessage });
    }
  });

  return router;
}
