import express from 'express';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { SandboxPolicy } from '../interfaces/terminal.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { getArchitectureOverview } from '../services/architectureOverview.js';

export function createSystemRouter(
  store: ChallengeStore,
  registry: ProviderRegistry,
  sandboxPolicy: SandboxPolicy
): express.Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      stage: 1,
      persistenceDriver: store.driverName,
    });
  });

  router.get('/architecture', (_req, res) => {
    res.json(getArchitectureOverview(store, registry, sandboxPolicy));
  });

  return router;
}
