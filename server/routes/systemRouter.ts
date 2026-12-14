import express from 'express';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { SandboxPolicy } from '../interfaces/terminal.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { getArchitectureOverview } from '../services/architectureOverview.js';
import type { OpenCodeService } from '../services/OpenCodeService.js';

export function createSystemRouter(
  store: ChallengeStore,
  registry: ProviderRegistry,
  sandboxPolicy: SandboxPolicy,
  openCodeService?: OpenCodeService
): express.Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      stage: 6,
      persistenceDriver: store.driverName,
      openCode: openCodeService ? openCodeService.getCachedHealthStatus() : undefined,
    });
  });

  router.get('/architecture', async (_req, res) => {
    const openCodeStatus = openCodeService
      ? await openCodeService.getHealthStatus(false).catch(() => undefined)
      : undefined;
    res.json(getArchitectureOverview(store, registry, sandboxPolicy, openCodeStatus));
  });

  return router;
}
