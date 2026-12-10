import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenRouterProvider } from './server/providers/OpenRouterProvider.js';
import { ProviderRegistry } from './server/providers/ProviderRegistry.js';
import { createAgentsRouter } from './server/routes/agentsRouter.js';
import { createChallengesRouter } from './server/routes/challengesRouter.js';
import { createModelsRouter } from './server/routes/modelsRouter.js';
import { createSystemRouter } from './server/routes/systemRouter.js';
import { createTerminalRouter } from './server/routes/terminalRouter.js';
import { TerminalAccessController } from './server/security/terminalAccessControl.js';
import { AgentAnalysisService } from './server/services/AgentAnalysisService.js';
import { AgentRunManager } from './server/services/AgentRunManager.js';
import { AgentOrchestratorService } from './server/services/AgentOrchestratorService.js';
import { ModelUsageLedger } from './server/services/ModelUsageLedger.js';
import { LocalInstallationIdentity } from './server/services/LocalInstallationIdentity.js';
import { JsonFileChallengeStore } from './server/storage/JsonFileChallengeStore.js';
import { SandboxTerminalService } from './server/terminal/SandboxTerminalService.js';
import { attachTerminalWebSocket } from './server/terminal/terminalWsGateway.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
// Local development is loopback-only by default. Set HOST explicitly to expose this local app.
const HOST = process.env.HOST?.trim() || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));

async function startServer(): Promise<void> {
  const identity = await LocalInstallationIdentity.load(DATA_DIR);
  const store = new JsonFileChallengeStore(DATA_DIR);
  await store.init();
  const adoptedCount = await store.adoptOwnerless(identity.ownerId);
  if (adoptedCount > 0) console.log(`Adopted ${adoptedCount} legacy ownerless challenge(s) into this local installation.`);

  const providerRegistry = new ProviderRegistry();
  providerRegistry.registerProvider(new OpenRouterProvider());
  providerRegistry.loadFromEnvironment();

  const accessController = new TerminalAccessController({ localOwnerId: identity.ownerId });
  const analysisService = new AgentAnalysisService(store, providerRegistry);
  const budgetRaw = Number(process.env.AI_RUN_BUDGET_USD);
  const budgetUsd = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : undefined;
  const runManager = new AgentRunManager(DATA_DIR, identity.ownerId);
  const usageLedger = new ModelUsageLedger(DATA_DIR, providerRegistry, budgetUsd);
  const orchestrator = new AgentOrchestratorService(runManager, usageLedger, analysisService, store, identity.ownerId);
  await orchestrator.init();
  const workspacesRoot = path.join(DATA_DIR, 'workspaces');
  const terminalService = new SandboxTerminalService(store, DATA_DIR, workspacesRoot, {
    authRequired: accessController.isAuthRequired(),
  });
  await terminalService.init();

  const sandboxPolicy = terminalService.getPolicy();

  const app = express();
  const httpServer = http.createServer(app);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.use('/api/challenges', createChallengesRouter(store, accessController, identity.ownerId));
  app.use('/api/models', createModelsRouter(providerRegistry, accessController));
  app.use('/api/agents', createAgentsRouter(analysisService, accessController, { allowPaidTiers: false }, orchestrator, identity.ownerId));
  app.use('/api/terminal', createTerminalRouter(store, terminalService, accessController));
  app.use('/api/system', createSystemRouter(store, providerRegistry, sandboxPolicy));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  attachTerminalWebSocket(httpServer, terminalService, accessController);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const handleShutdown = () => {
    void terminalService.shutdown().finally(() => {
      httpServer.close(() => process.exit(0));
    });
  };
  process.once('SIGTERM', handleShutdown);
  process.once('SIGINT', handleShutdown);

  httpServer.listen(PORT, HOST, () => {
    console.log(`PicoCTF Agent Lab server running on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PicoCTF Agent Lab server:', err);
  process.exit(1);
});
