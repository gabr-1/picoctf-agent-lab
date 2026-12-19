import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeEnvironmentConfig } from './server/config/environmentConfig.js';
import { OpenRouterProvider } from './server/providers/OpenRouterProvider.js';
import { ProviderManagerService } from './server/providers/ProviderManagerService.js';
import { ProviderRegistry } from './server/providers/ProviderRegistry.js';
import { createAgentsRouter } from './server/routes/agentsRouter.js';
import { createChallengesRouter } from './server/routes/challengesRouter.js';
import { createModelsRouter } from './server/routes/modelsRouter.js';
import { createSystemRouter } from './server/routes/systemRouter.js';
import { createTerminalRouter } from './server/routes/terminalRouter.js';
import { TerminalAccessController } from './server/security/terminalAccessControl.js';
import { AgentAnalysisService } from './server/services/AgentAnalysisService.js';
import { AgentOrchestratorService } from './server/services/AgentOrchestratorService.js';
import { AgentRunManager } from './server/services/AgentRunManager.js';
import { AdaptiveLearningService } from './server/services/AdaptiveLearningService.js';
import { ChallengeIntelligenceService } from './server/services/ChallengeIntelligenceService.js';
import { ChallengeInstanceDetectionService } from './server/services/ChallengeInstanceDetectionService.js';
import { ChallengeSolveService } from './server/services/ChallengeSolveService.js';
import { EvidenceWorkspaceService } from './server/services/EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './server/services/ModelUsageLedger.js';
import { VerificationEngineService } from './server/services/VerificationEngineService.js';
import { OpenCodeService } from './server/services/OpenCodeService.js';
import { createEvidenceRouter } from './server/routes/evidenceRouter.js';
import { createIntelligenceRouter } from './server/routes/intelligenceRouter.js';
import { createLearningRouter } from './server/routes/learningRouter.js';
import { createOpenCodeRouter } from './server/routes/openCodeRouter.js';
import { createSolveRouter } from './server/routes/solveRouter.js';
import { createVerificationRouter } from './server/routes/verificationRouter.js';
import { JsonFileChallengeStore } from './server/storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from './server/storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from './server/storage/Stage5WorkspaceStore.js';
import { SandboxTerminalService } from './server/terminal/SandboxTerminalService.js';
import { attachTerminalWebSocket } from './server/terminal/terminalWsGateway.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

async function startServer(): Promise<void> {
  const envReport = await initializeEnvironmentConfig({
    rootDir: __dirname,
    writeEnvFile: process.env.NODE_ENV !== 'test',
  });
  const DATA_DIR = path.resolve(__dirname, process.env.DATA_DIR || './data');

  const store = new JsonFileChallengeStore(DATA_DIR);
  await store.init();

  const providerRegistry = new ProviderRegistry();
  providerRegistry.registerProvider(new OpenRouterProvider());
  providerRegistry.loadFromEnvironment();

  const providerManager = new ProviderManagerService({
    rootDir: __dirname,
    registry: providerRegistry,
  });
  providerManager.syncRegistryFromConfig();

  const accessController = new TerminalAccessController();
  const analysisService = new AgentAnalysisService(store, providerRegistry);
  const workspacesRoot = path.join(DATA_DIR, 'workspaces');
  const terminalService = new SandboxTerminalService(store, DATA_DIR, workspacesRoot, {
    authRequired: accessController.isAuthRequired(),
  });
  await terminalService.init();

  const runManager = new AgentRunManager(DATA_DIR);
  await runManager.init();
  const usageLedger = new ModelUsageLedger(DATA_DIR);
  await usageLedger.init();

  const stage5Store = new Stage5WorkspaceStore(DATA_DIR);
  await stage5Store.init();

  const openCodeStore = new OpenCodeWorkspaceStore(DATA_DIR);
  await openCodeStore.init();

  const openCodeService = new OpenCodeService({
    store,
    openCodeStore,
    stage5Store,
  });
  void openCodeService.getHealthStatus(true).catch(() => {});

  const intelligenceService = new ChallengeIntelligenceService({
    store,
    workspaceStore: stage5Store,
    registry: providerRegistry,
    runManager,
    usageLedger,
    terminalService,
  });

  const evidenceWorkspaceService = new EvidenceWorkspaceService({
    store,
    workspaceStore: stage5Store,
    runManager,
  });

  const learningService = new AdaptiveLearningService({
    store,
    workspaceStore: stage5Store,
    registry: providerRegistry,
    usageLedger,
  });

  const verificationService = new VerificationEngineService({
    store,
    workspaceStore: stage5Store,
    registry: providerRegistry,
    runManager,
    usageLedger,
    terminalService,
  });

  const orchestratorService = new AgentOrchestratorService({
    store,
    registry: providerRegistry,
    runManager,
    usageLedger,
    terminalService,
  });

  const sandboxPolicy = terminalService.getPolicy();

  const app = express();
  const httpServer = http.createServer(app);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  const detectionService = new ChallengeInstanceDetectionService({
    store,
    registry: providerRegistry,
  });

  const solveService = new ChallengeSolveService({
    store,
    stage5Store,
    orchestratorService,
    verificationService,
    detectionService,
    evidenceWorkspaceService,
    openCodeService,
    terminalService,
    providerRegistry,
    dataDir: DATA_DIR,
  });
  await solveService.init();

  app.use(
    '/api/challenges',
    createChallengesRouter(store, accessController, {
      stage5Store,
      runManager,
      usageLedger,
      terminalService,
      openCodeStore,
      detectionService,
      solveService,
    })
  );
  app.use('/api/solve', createSolveRouter(solveService, accessController));
  app.use('/api/models', createModelsRouter(providerRegistry, accessController));
  app.use(
    '/api/agents',
    createAgentsRouter(analysisService, accessController, { orchestratorService })
  );
  app.use('/api/intelligence', createIntelligenceRouter(intelligenceService, accessController));
  app.use('/api/evidence', createEvidenceRouter(evidenceWorkspaceService, accessController));
  app.use('/api/learning', createLearningRouter(learningService, accessController));
  app.use('/api/verification', createVerificationRouter(verificationService, accessController));
  app.use('/api/opencode', createOpenCodeRouter(openCodeService, accessController));
  app.use('/api/terminal', createTerminalRouter(store, terminalService, accessController));
  app.use(
    '/api/system',
    createSystemRouter(store, providerRegistry, sandboxPolicy, {
      openCodeService,
      terminalService,
      accessController,
      providerManager,
      rootDir: __dirname,
    })
  );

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
    console.log(
      `PicoCTF Agent Lab server running on http://${HOST}:${PORT} (terminal=${terminalService.getActiveDriver().kind}, configValid=${envReport.valid})`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start PicoCTF Agent Lab server:', err);
  process.exit(1);
});
