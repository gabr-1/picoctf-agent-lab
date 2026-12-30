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
import { AnalystRouterService } from './server/services/AnalystRouterService.js';
import { BuildAgentService } from './server/services/BuildAgentService.js';
import { BuilderWorkspaceManager } from './server/services/BuilderWorkspaceManager.js';
import { ChallengeSolveService } from './server/services/ChallengeSolveService.js';
import { CtfWorkspaceManager } from './server/services/CtfWorkspaceManager.js';
import { DualAgentOrchestratorService } from './server/services/DualAgentOrchestratorService.js';
import { EvidenceWorkspaceService } from './server/services/EvidenceWorkspaceService.js';
import { ModelUsageLedger } from './server/services/ModelUsageLedger.js';
import { RemoteChallengeAccessService } from './server/services/RemoteChallengeAccessService.js';
import { VerificationEngineService } from './server/services/VerificationEngineService.js';
import { OpenCodeExecutionService } from './server/services/OpenCodeExecutionService.js';
import { OpenCodeRuntimeManager } from './server/services/OpenCodeRuntimeManager.js';
import { OpenCodeService } from './server/services/OpenCodeService.js';
import { OpenRouterPlanningService } from './server/services/OpenRouterPlanningService.js';
import { ProjectPreviewService } from './server/services/ProjectPreviewService.js';
import { createAssistantRouter } from './server/routes/assistantRouter.js';
import { createEvidenceRouter } from './server/routes/evidenceRouter.js';
import { createIntelligenceRouter } from './server/routes/intelligenceRouter.js';
import { createLearningRouter } from './server/routes/learningRouter.js';
import { createOpenCodeRouter } from './server/routes/openCodeRouter.js';
import { createProjectsRouter } from './server/routes/projectsRouter.js';
import { createSolveRouter } from './server/routes/solveRouter.js';
import { createTasksRouter } from './server/routes/tasksRouter.js';
import { createVerificationRouter } from './server/routes/verificationRouter.js';
import { createUsersRouter } from './server/routes/usersRouter.js';
import { AssistantContextService } from './server/services/AssistantContextService.js';
import { AssistantModelSelector } from './server/services/AssistantModelSelector.js';
import { AssistantService } from './server/services/AssistantService.js';
import { AssistantConversationStore } from './server/storage/AssistantConversationStore.js';
import { JsonFileChallengeStore } from './server/storage/JsonFileChallengeStore.js';
import { OpenCodeWorkspaceStore } from './server/storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from './server/storage/Stage5WorkspaceStore.js';
import { PostgresAgentRunStore } from './server/storage/postgres/PostgresAgentRunStore.ts';
import { PostgresChallengeStore } from './server/storage/postgres/PostgresChallengeStore.ts';
import { PostgresModelUsageStore } from './server/storage/postgres/PostgresModelUsageStore.ts';
import {
  PostgresAssistantConversationRepository,
  PostgresProjectRepository,
  PostgresSolveRunRepository,
  PostgresTaskHistoryRepository,
  PostgresUserRepository,
  PostgresWorkspaceMetadataRepository,
} from './server/storage/postgres/PostgresRepositories.ts';
import type { ChallengeStore } from './server/interfaces/storage.js';
import { closePool, hasPostgresConfig } from './src/db/index.ts';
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

  const usePostgres = process.env.NODE_ENV !== 'test' && hasPostgresConfig();
  const userRepo = usePostgres ? new PostgresUserRepository() : null;
  const projectRepo = usePostgres ? new PostgresProjectRepository() : undefined;
  const taskRepo = usePostgres ? new PostgresTaskHistoryRepository() : undefined;
  const solveRepo = usePostgres ? new PostgresSolveRunRepository() : undefined;
  const metadataRepo = usePostgres ? new PostgresWorkspaceMetadataRepository() : undefined;
  const assistantRepo = usePostgres ? new PostgresAssistantConversationRepository() : undefined;

  const store: ChallengeStore = usePostgres
    ? new PostgresChallengeStore(DATA_DIR, { workspacesSubdir: 'challenges' })
    : new JsonFileChallengeStore(DATA_DIR, { workspacesSubdir: 'challenges' });
  await store.init();

  const builderManager = new BuilderWorkspaceManager(DATA_DIR, { projectRepo });
  await builderManager.init();

  const remoteAccessService = new RemoteChallengeAccessService();
  const ctfManager = new CtfWorkspaceManager({
    store,
    dataDir: DATA_DIR,
    remoteAccessService,
    metadataRepo,
  });
  await ctfManager.init();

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
  const ctfWorkspacesRoot = path.join(DATA_DIR, 'workspaces', 'challenges');
  const terminalService = new SandboxTerminalService(store, DATA_DIR, ctfWorkspacesRoot, {
    authRequired: accessController.isAuthRequired(),
  });
  await terminalService.init();

  const runManager = (usePostgres
    ? new PostgresAgentRunStore()
    : new AgentRunManager(DATA_DIR)) as unknown as AgentRunManager;
  await runManager.init();
  const usageLedger = (usePostgres
    ? new PostgresModelUsageStore()
    : new ModelUsageLedger(DATA_DIR)) as unknown as ModelUsageLedger;
  await usageLedger.init();

  const stage5Store = new Stage5WorkspaceStore(DATA_DIR, { metadataRepo });
  await stage5Store.init();

  const openCodeStore = new OpenCodeWorkspaceStore(DATA_DIR, { metadataRepo });
  await openCodeStore.init();

  const openCodeRuntimeManager = new OpenCodeRuntimeManager({
    rootDir: __dirname,
    dataDir: DATA_DIR,
    env: process.env,
  });

  const openCodeService = new OpenCodeService({
    store,
    openCodeStore,
    stage5Store,
    runtimeManager: openCodeRuntimeManager,
    builderManager,
  });

  const planningService = new OpenRouterPlanningService({
    registry: providerRegistry,
    usageLedger,
  });

  const executionService = new OpenCodeExecutionService({
    openCodeService,
  });

  const syncOpenCodeModelFromCatalogue = () => {
    const nativeFreeModel = openCodeRuntimeManager.selectVerifiedFreeOpenRouterModel();
    if (nativeFreeModel) {
      void openCodeRuntimeManager
        .configureOpenRouterModel(nativeFreeModel, { restartIfRunning: false })
        .catch(() => {});
      return;
    }
    if (!planningService.hasExecutableProvider()) return;
    const selectedModel = planningService.selectEligibleModelId({
      workspace: {
        id: 'runtime-sync',
        title: 'Runtime Coding Model Sync',
        category: 'General Skills',
        difficulty: 'easy',
        points: 0,
        status: 'in_progress',
        source: 'B345T 44',
        description: 'Select verified free OpenRouter coding model for internal OpenCode runtime.',
        notes: '',
        flagFormat: '',
        submittedFlag: '',
        files: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      prompt: 'Autonomous software engineering, file editing, debugging, and unit testing.',
      preferredModel: process.env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto',
    });
    if (selectedModel) {
      void openCodeRuntimeManager
        .configureOpenRouterModel(selectedModel, { restartIfRunning: false })
        .catch(() => {});
    }
  };

  if (process.env.NODE_ENV !== 'test') {
    void providerRegistry
      .refreshAllProviders(false)
      .then(() => {
        syncOpenCodeModelFromCatalogue();
      })
      .catch(() => {});
  }

  const startOpenCodeInBackground = () => {
    if (process.env.NODE_ENV === 'test') {
      void openCodeService.getHealthStatus(true).catch(() => {});
      return;
    }
    syncOpenCodeModelFromCatalogue();
    void openCodeRuntimeManager
      .start()
      .then((rt) => {
        syncOpenCodeModelFromCatalogue();
        console.log(
          `[OpenCodeRuntime] state=${rt.state} installed=${rt.installed} version=${rt.binaryVersion ?? 'none'} url=${rt.serverUrl ?? 'none'} model=${openCodeRuntimeManager.getConfiguredOpenRouterModel() ?? rt.openRouterModel ?? 'unset'} nativeFreeModels=${rt.nativeCatalogToolcallFreeCount ?? 0}`
        );
        openCodeService.resetCache();
        return openCodeService.getHealthStatus(true);
      })
      .catch((err) => {
        console.warn(
          '[OpenCodeRuntime] automatic startup issue:',
          err instanceof Error ? err.message : String(err)
        );
      });
  };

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
    solveRepo,
    dataDir: DATA_DIR,
  });
  await solveService.init();

  const analystRouter = new AnalystRouterService({
    store,
    registry: providerRegistry,
    usageLedger,
  });

  const buildAgent = new BuildAgentService({
    store,
    stage5Store,
    registry: providerRegistry,
    openCodeService,
    planningService,
    executionService,
    terminalService,
    usageLedger,
    builderManager,
  });

  const previewService = new ProjectPreviewService(store, { builderManager });

  const assistantStore = new AssistantConversationStore(DATA_DIR, { repo: assistantRepo });
  await assistantStore.init();
  const assistantModelSelector = new AssistantModelSelector(providerRegistry, process.env);

  const dualOrchestratorRef: { current?: DualAgentOrchestratorService } = {};

  const assistantContextService = new AssistantContextService({
    store,
    registry: providerRegistry,
    get dualOrchestrator() {
      return dualOrchestratorRef.current;
    },
    openCodeService,
    openCodeRuntimeManager,
    terminalService,
    env: process.env,
  });
  const assistantService = new AssistantService({
    store: assistantStore,
    selector: assistantModelSelector,
    contextService: assistantContextService,
    registry: providerRegistry,
    usageLedger,
  });

  const dualOrchestrator = new DualAgentOrchestratorService({
    store,
    analystRouter,
    buildAgent,
    solveService,
    providerRegistry,
    planningService,
    executionService,
    terminalService,
    previewService,
    builderManager,
    ctfManager,
    assistantService,
    taskRepo,
    dataDir: DATA_DIR,
  });
  dualOrchestratorRef.current = dualOrchestrator;
  await dualOrchestrator.init();

  app.use('/api/users', createUsersRouter(userRepo));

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
      ctfManager,
    })
  );

  app.use(
    '/api/assistant',
    createAssistantRouter(assistantService, assistantModelSelector, accessController, {
      rootDir: __dirname,
      env: process.env,
    })
  );
  app.use(
    '/api/projects',
    createProjectsRouter(dualOrchestrator, previewService, accessController, {
      builderManager,
    })
  );
  app.use('/api/tasks', createTasksRouter(dualOrchestrator, accessController));
  app.use('/api/solve', createSolveRouter(solveService, accessController));
  app.use('/api/models', createModelsRouter(providerRegistry, accessController, { rootDir: __dirname }));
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
      openCodeRuntimeManager,
      dualOrchestrator,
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

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceExitTimer = setTimeout(() => {
      process.exit(0);
    }, 4000);
    forceExitTimer.unref?.();
    httpServer.closeAllConnections?.();
    void Promise.allSettled([
      openCodeRuntimeManager.shutdown(),
      previewService.shutdownAll(),
      terminalService.shutdown(),
      closePool(),
    ]).finally(() => {
      httpServer.close(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
    });
  };
  process.once('SIGTERM', handleShutdown);
  process.once('SIGINT', handleShutdown);

  httpServer.on('error', (err) => {
    console.error('B345T 44 HTTP server error:', err);
  });

  process.on('unhandledRejection', (reason) => {
    console.error(
      'B345T 44 unhandled promise rejection:',
      reason instanceof Error ? reason.stack ?? reason.message : String(reason)
    );
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(
      `B345T 44 server running on http://${HOST}:${PORT} (persistence=${store.driverName}, terminal=${terminalService.getActiveDriver().kind}, configValid=${envReport.valid})`
    );
    // Start OpenCode asynchronously after port 3000 is ready so heavy cold-start
    // CPU/RAM does not delay or destabilize server pre-warming.
    setTimeout(startOpenCodeInBackground, 250).unref?.();
  });
}

startServer().catch((err) => {
  console.error('Failed to start B345T 44 server:', err);
  process.exit(1);
});
