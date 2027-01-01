import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import {
  initializeEnvironmentConfig,
  persistEnvUpdates,
  validateAndFormatAllowedTargets,
  validateEnvironmentConfig,
} from '../config/environmentConfig.js';
import type { HostDetectorOptions } from '../config/hostEnvironmentDetector.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { SandboxPolicy } from '../interfaces/terminal.js';
import { checkDatabaseHealth } from '../../src/db/index.ts';
import {
  ProviderManagerError,
  type ProviderManagerService,
  type UpsertProviderInput,
} from '../providers/ProviderManagerService.js';
import {
  OpenRouterProvider,
  redactProviderSecrets,
} from '../providers/OpenRouterProvider.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import {
  getRequestTerminalAuth,
  type TerminalAccessController,
} from '../security/terminalAccessControl.js';
import { getArchitectureOverview } from '../services/architectureOverview.js';
import type { DualAgentOrchestratorService } from '../services/DualAgentOrchestratorService.js';
import { createIdleSpecialistRoster } from '../services/orchestratorRoster.js';
import {
  classifyOpenCodeConnectionMode,
  detectRuntimeEnvironment,
  type OpenCodeService,
} from '../services/OpenCodeService.js';
import type {
  IntegrationBadgeState,
  IntegrationStatusDashboard,
  OrchestratorArchitectureTelemetry,
} from '../../shared/types.js';
import {
  OpenCodeConfigError,
  type OpenCodeRuntimeManager,
} from '../services/OpenCodeRuntimeManager.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

export interface SystemRouterOptions {
  openCodeService?: OpenCodeService;
  openCodeRuntimeManager?: OpenCodeRuntimeManager;
  dualOrchestrator?: DualAgentOrchestratorService;
  terminalService?: SandboxTerminalService;
  accessController?: TerminalAccessController;
  providerManager?: ProviderManagerService;
  hostDetectorOptions?: HostDetectorOptions;
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
}

export function createSystemRouter(
  store: ChallengeStore,
  registry: ProviderRegistry,
  sandboxPolicy: SandboxPolicy,
  openCodeServiceOrOptions?: OpenCodeService | SystemRouterOptions
): express.Router {
  const options: SystemRouterOptions =
    openCodeServiceOrOptions && 'getCachedHealthStatus' in openCodeServiceOrOptions
      ? { openCodeService: openCodeServiceOrOptions }
      : (openCodeServiceOrOptions ?? {});

  const {
    openCodeService,
    openCodeRuntimeManager,
    dualOrchestrator,
    terminalService,
    accessController,
    providerManager,
    hostDetectorOptions,
    env: targetEnv = process.env,
    rootDir = process.cwd(),
  } = options;

  const resolvedRootDir = path.resolve(rootDir);
  const router = express.Router();

  const buildReport = async () => {
    const termStatus = terminalService?.getStatus();
    return validateEnvironmentConfig({
      rootDir: resolvedRootDir,
      env: targetEnv,
      hostDetectorOptions,
      activeTerminalBackendOverride:
        terminalService?.getActiveDriver().kind ?? sandboxPolicy.activeDriver,
      hostReportOverride: hostDetectorOptions ? undefined : (termStatus?.hostEnvironment ?? undefined),
      toolsSummaryOverride: termStatus?.toolSummary,
      executionHostOverride: termStatus?.executionHost,
    });
  };

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      stage: 6,
      persistenceDriver: store.driverName,
      activeTerminalDriver:
        terminalService?.getActiveDriver().kind ?? sandboxPolicy.activeDriver,
      openCode: openCodeService ? openCodeService.getCachedHealthStatus() : undefined,
    });
  });

  // On-demand database health check (never called eagerly during server startup)
  router.get('/db-health', async (_req, res) => {
    const result = await checkDatabaseHealth();
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.configured && !result.connected ? 503 : 200).json(result);
  });

  const requireAuthIfConfigured: express.RequestHandler = (req, res, next) => {
    if (accessController) {
      accessController.requireHttpAuth(req, res, next);
      return;
    }
    next();
  };

  router.get('/architecture', async (req, res) => {
    const [openCodeStatus, openCodeRuntime] = await Promise.all([
      openCodeService ? openCodeService.getHealthStatus(false).catch(() => undefined) : Promise.resolve(undefined),
      openCodeRuntimeManager ? openCodeRuntimeManager.getStatus(false).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const auth = getRequestTerminalAuth(req);
    const orchestratorTelemetry = dualOrchestrator?.getOrchestratorArchitectureTelemetry(
      auth.ownerId,
      {
        openCodeRuntime: openCodeRuntime ?? null,
        openCodeHealth: openCodeStatus ?? null,
      }
    );
    const termStatus = terminalService?.getStatus();
    res.json(
      getArchitectureOverview(
        store,
        registry,
        sandboxPolicy,
        openCodeStatus,
        undefined,
        termStatus?.executionHost,
        orchestratorTelemetry
      )
    );
  });

  router.get('/orchestration', requireAuthIfConfigured, async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true';
      const auth = getRequestTerminalAuth(req);
      const [openCodeStatus, openCodeRuntime] = await Promise.all([
        openCodeService ? openCodeService.getHealthStatus(refresh).catch(() => null) : Promise.resolve(null),
        openCodeRuntimeManager ? openCodeRuntimeManager.getStatus(refresh).catch(() => null) : Promise.resolve(null),
        refresh ? registry.refreshAllProviders(true).catch(() => null) : Promise.resolve(null),
      ]);

      if (dualOrchestrator) {
        const telemetry = dualOrchestrator.getOrchestratorArchitectureTelemetry(auth.ownerId, {
          openCodeRuntime,
          openCodeHealth: openCodeStatus,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json(telemetry);
        return;
      }

      const orSummary = registry.listProviderCatalogueStatuses().find((p) => p.id === 'openrouter');
      const orConfigured = Boolean((targetEnv.OPENROUTER_API_KEY ?? '').trim() || orSummary?.configured);
      const runtimeState = openCodeRuntime?.state ?? (openCodeStatus?.available ? 'running' : 'stopped');
      const fallbackTelemetry: OrchestratorArchitectureTelemetry = {
        checkedAt: new Date().toISOString(),
        orchestratorState:
          runtimeState === 'crashed' || runtimeState === 'unavailable' || runtimeState === 'stopped'
            ? 'degraded'
            : 'idle',
        autonomousMode: true,
        manualEngagementRequired: false,
        activeTasksCount: 0,
        totalTasksCount: 0,
        openCodeRuntime: {
          state: runtimeState,
          installed: Boolean(openCodeRuntime?.installed ?? openCodeStatus?.available),
          apiCompatible: Boolean(openCodeRuntime?.apiCompatible ?? openCodeStatus?.apiCompatible),
          managedInternally: Boolean(
            openCodeRuntime?.managedInternally ?? openCodeStatus?.managedInternally
          ),
          ...(openCodeRuntime?.binaryVersion || openCodeStatus?.version
            ? { version: openCodeRuntime?.binaryVersion ?? openCodeStatus?.version }
            : {}),
          reason:
            openCodeRuntime?.reason ??
            openCodeStatus?.reason ??
            'OpenCode runtime diagnostics unavailable.',
        },
        openRouter: {
          configured: orConfigured,
          modelsCount: orSummary?.modelsCount ?? 0,
        },
        activeRun: null,
        idleRoster: createIdleSpecialistRoster(),
        recentTasks: [],
      };
      res.setHeader('Cache-Control', 'no-store');
      res.json(fallbackTelemetry);
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Failed to load orchestrator telemetry.'
        ),
      });
    }
  });

  const requireSameOriginIfConfigured: express.RequestHandler = (req, res, next) => {
    if (accessController) {
      const check = accessController.validateHttpOrigin(req);
      if (!check.ok) {
        res.status(403).json({ error: check.reason || 'Untrusted request Origin.' });
        return;
      }
    }
    next();
  };

  router.get('/config', requireAuthIfConfigured, async (_req, res) => {
    try {
      const report = await buildReport();
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Failed to read system configuration status.',
      });
    }
  });

  router.post('/config/validate', requireAuthIfConfigured, async (_req, res) => {
    try {
      if (terminalService) {
        await terminalService.init();
      }
      const termStatus = terminalService?.getStatus();
      const report = await initializeEnvironmentConfig({
        rootDir: resolvedRootDir,
        env: targetEnv,
        writeEnvFile: false,
        hostDetectorOptions,
        activeTerminalBackendOverride:
          terminalService?.getActiveDriver().kind ?? sandboxPolicy.activeDriver,
        hostReportOverride: hostDetectorOptions ? undefined : (termStatus?.hostEnvironment ?? undefined),
        toolsSummaryOverride: termStatus?.toolSummary,
        executionHostOverride: termStatus?.executionHost,
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Failed to re-validate environment configuration.',
      });
    }
  });

  // ===== A. Terminal Security Configuration =====

  router.post(
    '/config/terminal-token/regenerate',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      try {
        const newToken = crypto.randomBytes(32).toString('hex');
        await persistEnvUpdates(
          resolvedRootDir,
          [{ key: 'TERMINAL_ACCESS_TOKEN', value: newToken }],
          { allowExplicitSecretOverwrite: true }
        );
        targetEnv.TERMINAL_ACCESS_TOKEN = newToken;
        accessController?.setConfiguredToken(newToken);

        const report = await buildReport();
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: true, token: newToken, report });
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Failed to regenerate terminal access token.',
        });
      }
    }
  );

  router.post(
    '/config/terminal-token/copy',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    (_req, res) => {
      const currentToken =
        accessController?.getConfiguredToken() ||
        targetEnv.TERMINAL_ACCESS_TOKEN?.trim() ||
        '';
      if (!currentToken) {
        res
          .status(404)
          .json({ error: 'No TERMINAL_ACCESS_TOKEN is currently configured.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, token: currentToken });
    }
  );

  router.put(
    '/config/terminal-security',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
    try {
      const rawTargets = req.body?.allowedTargets;
      if (rawTargets !== undefined && typeof rawTargets !== 'string' && !Array.isArray(rawTargets)) {
        res.status(400).json({
          error: 'allowedTargets must be a comma-separated host:port string or target array.',
        });
        return;
      }

      const validation = validateAndFormatAllowedTargets(rawTargets ?? '');
      if (!validation.ok) {
        res.status(400).json({ error: validation.error });
        return;
      }

      await persistEnvUpdates(resolvedRootDir, [
        { key: 'TERMINAL_ALLOWED_TARGETS', value: validation.serialized },
      ]);
      if (validation.serialized) {
        targetEnv.TERMINAL_ALLOWED_TARGETS = validation.serialized;
      } else {
        delete targetEnv.TERMINAL_ALLOWED_TARGETS;
      }

      const report = await buildReport();
      res.json({
        ok: true,
        allowedTargets: validation.targets,
        report,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Failed to update terminal allowed targets.',
      });
    }
  });

  // ===== A2. Linux Execution Service Configuration & Testing =====

  router.post(
    '/config/execution-service/test',
    requireAuthIfConfigured,
    async (req, res) => {
      try {
        const client = terminalService?.getExecutionClient();
        if (req.body?.serviceUrl && client) {
          client.setConfig(req.body.serviceUrl, req.body.token);
        }
        const executionHost = terminalService
          ? await terminalService.recheckExecutionService()
          : client
            ? await client.checkConnection()
            : null;
        const report = await buildReport();
        res.json({
          ok: executionHost?.state === 'CONNECTED',
          executionHost,
          report,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to test execution service connection.',
        });
      }
    }
  );

  router.put(
    '/config/execution-service',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      try {
        const serviceUrl =
          typeof req.body?.serviceUrl === 'string' ? req.body.serviceUrl.trim() : '';
        const token =
          typeof req.body?.token === 'string' ? req.body.token.trim() : undefined;

        if (serviceUrl) {
          try {
            const parsed = new URL(serviceUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              res.status(400).json({ error: 'EXECUTION_SERVICE_URL must start with http:// or https://.' });
              return;
            }
          } catch {
            res.status(400).json({ error: 'Invalid EXECUTION_SERVICE_URL format.' });
            return;
          }
        }

        const updates: Array<{ key: string; value: string }> = [
          { key: 'EXECUTION_SERVICE_URL', value: serviceUrl },
        ];
        if (token !== undefined) {
          updates.push({ key: 'EXECUTION_SERVICE_TOKEN', value: token });
        }

        await persistEnvUpdates(resolvedRootDir, updates, {
          allowExplicitSecretOverwrite: true,
        });
        if (serviceUrl) {
          targetEnv.EXECUTION_SERVICE_URL = serviceUrl;
        } else {
          delete targetEnv.EXECUTION_SERVICE_URL;
        }
        if (token !== undefined) {
          if (token) targetEnv.EXECUTION_SERVICE_TOKEN = token;
          else delete targetEnv.EXECUTION_SERVICE_TOKEN;
        }

        const client = terminalService?.getExecutionClient();
        if (client) {
          client.setConfig(serviceUrl, token);
          if (terminalService) {
            await terminalService.recheckExecutionService();
          }
        }

        const report = await buildReport();
        res.json({ ok: true, report });
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Failed to update execution service configuration.',
        });
      }
    }
  );

  // ===== B. Visual Model Provider Manager =====

  const ensureProviderManager = (res: express.Response): ProviderManagerService | null => {
    if (!providerManager) {
      res.status(503).json({ error: 'Model provider manager is not initialized.' });
      return null;
    }
    return providerManager;
  };

  router.get('/config/providers', requireAuthIfConfigured, (_req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    res.json(manager.listManagedProviders());
  });

  router.post(
    '/config/providers',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    try {
      const provider = await manager.createProvider((req.body ?? {}) as UpsertProviderInput);
      res.status(201).json({ provider, state: manager.listManagedProviders() });
    } catch (err) {
      if (err instanceof ProviderManagerError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to create provider.',
      });
    }
  });

  router.put(
    '/config/providers/:id',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    try {
      const provider = await manager.updateProvider(
        String(req.params.id),
        (req.body ?? {}) as UpsertProviderInput
      );
      res.json({ provider, state: manager.listManagedProviders() });
    } catch (err) {
      if (err instanceof ProviderManagerError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update provider.',
      });
    }
  });

  router.delete(
    '/config/providers/:id',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    try {
      await manager.deleteProvider(String(req.params.id));
      res.json({ deleted: true, state: manager.listManagedProviders() });
    } catch (err) {
      if (err instanceof ProviderManagerError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to delete provider.',
      });
    }
  });

  router.post('/config/providers/:id/test', requireAuthIfConfigured, async (req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    try {
      const result = await manager.testProviderConnection(String(req.params.id));
      res.json({ result, state: manager.listManagedProviders() });
    } catch (err) {
      if (err instanceof ProviderManagerError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to test provider connection.',
      });
    }
  });

  // ===== C. OpenCode Integration Configuration & Connection Test =====
  router.put(
    '/config/opencode',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      try {
        const body = req.body ?? {};
        const enabled = Boolean(body.enabled);
        const serverUrl = typeof body.serverUrl === 'string' ? body.serverUrl.trim() : '';
        const cliPath = typeof body.cliPath === 'string' ? body.cliPath.trim() : '';
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        const clearPassword = Boolean(body.clearPassword);
        const password = typeof body.password === 'string' ? body.password.trim() : '';

        if (serverUrl) {
          try {
            const parsed = new URL(serverUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              res.status(400).json({ error: 'OPENCODE_SERVER_URL must start with http:// or https://.' });
              return;
            }
          } catch {
            res.status(400).json({ error: 'Invalid OPENCODE_SERVER_URL format.' });
            return;
          }
        }

        const envUpdates: Array<{ key: string; value: string }> = [
          { key: 'OPENCODE_ENABLED', value: enabled ? 'true' : 'false' },
          { key: 'OPENCODE_SERVER_URL', value: serverUrl },
          { key: 'OPENCODE_CLI_PATH', value: cliPath },
          { key: 'OPENCODE_MODEL', value: model },
        ];

        targetEnv.OPENCODE_ENABLED = enabled ? 'true' : 'false';
        if (serverUrl) targetEnv.OPENCODE_SERVER_URL = serverUrl;
        else delete targetEnv.OPENCODE_SERVER_URL;

        if (cliPath) targetEnv.OPENCODE_CLI_PATH = cliPath;
        else delete targetEnv.OPENCODE_CLI_PATH;

        if (model) targetEnv.OPENCODE_MODEL = model;
        else delete targetEnv.OPENCODE_MODEL;

        // Empty password NEVER overwrites an existing stored password unless clearPassword is explicitly true
        if (clearPassword) {
          delete targetEnv.OPENCODE_PASSWORD;
          envUpdates.push({ key: 'OPENCODE_PASSWORD', value: '' });
        } else if (password) {
          targetEnv.OPENCODE_PASSWORD = password;
          envUpdates.push({ key: 'OPENCODE_PASSWORD', value: password });
        }

        let persistedToEnv = false;
        try {
          await persistEnvUpdates(resolvedRootDir, envUpdates, { allowExplicitSecretOverwrite: true });
          persistedToEnv = true;
        } catch {
          persistedToEnv = false;
        }

        if (openCodeService && typeof openCodeService.resetCache === 'function') {
          openCodeService.resetCache();
        }

        const report = await buildReport();
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: true, persistedToEnv, report });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to update OpenCode configuration.'
          ),
        });
      }
    }
  );

  router.post(
    '/config/opencode/test',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const overrideUrl =
          typeof body.serverUrl === 'string' && body.serverUrl.trim()
            ? body.serverUrl.trim().replace(/\/+$/, '')
            : undefined;
        const overridePassword =
          typeof body.password === 'string' && body.password.trim()
            ? body.password.trim()
            : undefined;
        const hasOverrides = Boolean(overrideUrl || overridePassword);

        if (overrideUrl) {
          let parsed: URL;
          try {
            parsed = new URL(overrideUrl);
          } catch {
            res.status(400).json({ ok: false, error: 'Invalid OpenCode server URL format.' });
            return;
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            res.status(400).json({
              ok: false,
              error: 'OpenCode server URL must start with http:// or https://.',
            });
            return;
          }
        }

        if (!hasOverrides && openCodeService) {
          const status = await openCodeService.getHealthStatus(true);
          res.setHeader('Cache-Control', 'no-store');
          res.json({
            ok: status.available,
            status,
            message: status.reason,
          });
          return;
        }

        // Transient draft test without overwriting saved env or service state
        const targetUrl = (overrideUrl ?? targetEnv.OPENCODE_SERVER_URL ?? '').trim().replace(/\/+$/, '');
        const passwordToUse = overridePassword ?? targetEnv.OPENCODE_PASSWORD?.trim() ?? '';
        const checkedAt = new Date().toISOString();
        const connectionMode = classifyOpenCodeConnectionMode(targetUrl);
        const runtimeEnvironment = detectRuntimeEnvironment();

        if (!targetUrl) {
          res.setHeader('Cache-Control', 'no-store');
          res.json({
            ok: false,
            status: {
              enabled: true,
              available: false,
              mode: 'unavailable',
              reason: 'Enter an OpenCode server URL before testing the connection.',
              aiCommandExecutionEnabled: false,
              autoApplyDisabled: true,
              checkedAt,
              connectionMode,
              runtimeEnvironment,
              authConfigured: Boolean(passwordToUse),
            },
            message: 'Enter an OpenCode server URL before testing the connection.',
          });
          return;
        }

        const safeUrl = (() => {
          try {
            const p = new URL(targetUrl);
            return `${p.protocol}//${p.host}`;
          } catch {
            return targetUrl;
          }
        })();

        const headers: Record<string, string> = {};
        if (passwordToUse) {
          headers.Authorization = `Basic ${Buffer.from(`opencode:${passwordToUse}`).toString('base64')}`;
        }

        let authStatus: number | null = null;
        for (const healthPath of ['/global/health', '/health']) {
          try {
            const probeRes = await fetch(`${targetUrl}${healthPath}`, {
              method: 'GET',
              headers,
              signal: AbortSignal.timeout(3000),
            });
            if (probeRes.ok) {
              let version: string | undefined;
              try {
                const json = (await probeRes.json()) as { version?: unknown };
                if (typeof json.version === 'string' && json.version.trim()) {
                  version = json.version.trim();
                }
              } catch {
                // Non-JSON 200 OK
              }
              const message = `Connected to OpenCode server (${safeUrl})${version ? ` v${version}` : ''}.`;
              res.setHeader('Cache-Control', 'no-store');
              res.json({
                ok: true,
                status: {
                  enabled: true,
                  available: true,
                  mode: 'http-server',
                  serverUrl: safeUrl,
                  ...(version ? { version } : {}),
                  reason: message,
                  aiCommandExecutionEnabled: false,
                  autoApplyDisabled: true,
                  checkedAt,
                  connectionMode,
                  runtimeEnvironment,
                  authConfigured: Boolean(passwordToUse),
                },
                message,
              });
              return;
            }
            if (probeRes.status === 401 || probeRes.status === 403) {
              authStatus = probeRes.status;
              break;
            }
          } catch {
            // Try next path
          }
        }

        const reason =
          authStatus === 401 || authStatus === 403
            ? !passwordToUse
              ? `OpenCode server (${safeUrl}) rejected unauthenticated request (HTTP ${authStatus}). Supply OPENCODE_PASSWORD (username: opencode).`
              : `OpenCode server (${safeUrl}) rejected HTTP Basic Authentication credentials (HTTP ${authStatus}).`
            : `Unable to reach OpenCode server at ${safeUrl}. Verify the URL, running server, and network reachability.`;

        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: false,
          status: {
            enabled: true,
            available: false,
            mode: 'unavailable',
            serverUrl: safeUrl,
            reason,
            aiCommandExecutionEnabled: false,
            autoApplyDisabled: true,
            checkedAt,
            connectionMode,
            runtimeEnvironment,
            authConfigured: Boolean(passwordToUse),
          },
          message: reason,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to test OpenCode connection.'
          ),
        });
      }
    }
  );

  // ===== D. OpenRouter Key Management & Connection Test =====
  router.post(
    '/config/openrouter/key',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      const apiKey =
        req.body && typeof req.body === 'object' && typeof req.body.apiKey === 'string'
          ? req.body.apiKey.trim()
          : '';
      if (!apiKey) {
        res.status(400).json({
          error: 'API key is required. Empty input never overwrites an existing saved key.',
        });
        return;
      }

      try {
        targetEnv.OPENROUTER_API_KEY = apiKey;
        let persistedToEnv = false;
        try {
          await persistEnvUpdates(
            resolvedRootDir,
            [{ key: 'OPENROUTER_API_KEY', value: apiKey }],
            { allowExplicitSecretOverwrite: true }
          );
          persistedToEnv = true;
        } catch {
          persistedToEnv = false;
        }

        const newProvider = new OpenRouterProvider({ apiKey });
        registry.registerProvider(newProvider);
        const refreshResult = await registry.refreshAllProviders(true).catch(() => ({
          warnings: [] as string[],
        }));
        // Strict provider separation: B345T 44 Assistant's OPENROUTER_API_KEY does not restart or reconfigure OpenCode.
        const report = await buildReport();
        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: true,
          configured: true,
          persistedToEnv,
          modelsCount: newProvider.listModels().length,
          warnings: refreshResult.warnings.map((w) => redactProviderSecrets(w)),
          message: persistedToEnv
            ? 'OpenRouter API key saved securely to backend .env.'
            : 'OpenRouter API key saved in backend memory (use environment variable for restart persistence in read-only deployments).',
          report,
        });
      } catch (err) {
        res.status(502).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to save OpenRouter API key.'
          ),
        });
      }
    }
  );

  router.delete(
    '/config/openrouter/key',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      try {
        delete targetEnv.OPENROUTER_API_KEY;
        let persistedToEnv = false;
        try {
          await persistEnvUpdates(
            resolvedRootDir,
            [{ key: 'OPENROUTER_API_KEY', value: '' }],
            { allowExplicitSecretOverwrite: true }
          );
          persistedToEnv = true;
        } catch {
          persistedToEnv = false;
        }

        registry.registerProvider(new OpenRouterProvider({ apiKey: '' }));
        // Strict provider separation: clearing Assistant's OPENROUTER_API_KEY does not affect OpenCode.
        const report = await buildReport();
        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: true,
          configured: false,
          persistedToEnv,
          message: 'OpenRouter API key cleared from backend.',
          report,
        });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to clear OpenRouter API key.'
          ),
        });
      }
    }
  );

  router.post(
    '/config/openrouter/test',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      try {
        const draftKey =
          req.body && typeof req.body === 'object' && typeof req.body.apiKey === 'string'
            ? req.body.apiKey.trim()
            : '';

        if (draftKey) {
          const tempProvider = new OpenRouterProvider({ apiKey: draftKey });
          const result = await tempProvider.testConnection();
          res.setHeader('Cache-Control', 'no-store');
          res.json({ ok: result.ok, result });
          return;
        }

        if (providerManager) {
          const result = await providerManager.testProviderConnection('openrouter');
          res.setHeader('Cache-Control', 'no-store');
          res.json({ ok: result.ok, result, state: providerManager.listManagedProviders() });
          return;
        }

        const existing = registry.getProvider('openrouter');
        if (existing && 'testConnection' in existing && typeof existing.testConnection === 'function') {
          const result = await existing.testConnection();
          res.setHeader('Cache-Control', 'no-store');
          res.json({ ok: result.ok, result });
          return;
        }

        const fallback = new OpenRouterProvider({
          apiKey: targetEnv.OPENROUTER_API_KEY?.trim() || undefined,
        });
        const result = await fallback.testConnection();
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: result.ok, result });
      } catch (err) {
        res.status(502).json({
          ok: false,
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'OpenRouter connection test failed.'
          ),
        });
      }
    }
  );

  // ===== E. Model & Spending Budget Settings =====
  router.put(
    '/config/models-budget',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const updates: Array<{ key: string; value: string }> = [];

        if (body.freeOnly !== undefined) {
          if (typeof body.freeOnly !== 'boolean') {
            res.status(400).json({ error: 'freeOnly must be a boolean.' });
            return;
          }
          const allowPaidVal = body.freeOnly ? 'false' : 'true';
          targetEnv.ALLOW_PAID_MODEL_EXECUTION = allowPaidVal;
          updates.push({ key: 'ALLOW_PAID_MODEL_EXECUTION', value: allowPaidVal });
        }

        if (body.maxUsdBudgetPerRun !== undefined) {
          const n = Number(body.maxUsdBudgetPerRun);
          if (!Number.isFinite(n) || n < 0 || n > 100) {
            res.status(400).json({
              error: 'MAX_USD_BUDGET_PER_RUN must be a finite number between 0 and 100 USD.',
            });
            return;
          }
          const formatted = String(n);
          targetEnv.MAX_USD_BUDGET_PER_RUN = formatted;
          updates.push({ key: 'MAX_USD_BUDGET_PER_RUN', value: formatted });
        }

        if (body.maxModelCallsPerRun !== undefined) {
          const n = Number(body.maxModelCallsPerRun);
          if (!Number.isInteger(n) || n < 1 || n > 50) {
            res.status(400).json({
              error: 'MAX_MODEL_CALLS_PER_RUN must be an integer between 1 and 50.',
            });
            return;
          }
          const formatted = String(n);
          targetEnv.MAX_MODEL_CALLS_PER_RUN = formatted;
          updates.push({ key: 'MAX_MODEL_CALLS_PER_RUN', value: formatted });
        }

        if (body.defaultModel !== undefined) {
          if (typeof body.defaultModel !== 'string') {
            res.status(400).json({ error: 'defaultModel must be a string.' });
            return;
          }
          const clean = body.defaultModel.trim() || 'auto';
          if (clean.length > 160 || /[\r\n]/.test(clean)) {
            res.status(400).json({ error: 'Invalid defaultModel value.' });
            return;
          }
          targetEnv.OPENROUTER_DEFAULT_MODEL = clean;
          updates.push({ key: 'OPENROUTER_DEFAULT_MODEL', value: clean });
        }

        if (updates.length === 0) {
          res.status(400).json({ error: 'No valid model or spending settings supplied.' });
          return;
        }

        let persistedToEnv = false;
        try {
          await persistEnvUpdates(resolvedRootDir, updates);
          persistedToEnv = true;
        } catch {
          persistedToEnv = false;
        }

        const report = await buildReport();
        res.json({
          ok: true,
          persistedToEnv,
          message: persistedToEnv
            ? 'Model and spending limits saved and applied immediately.'
            : 'Model and spending limits applied in memory (writable .env unavailable in this deployment).',
          report,
        });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to save model and spending settings.'
          ),
        });
      }
    }
  );

  // ===== Internal OpenCode Runtime & Unified Integration Status Dashboard =====
  router.get('/integrations/status', requireAuthIfConfigured, async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true';
      const checkedAt = new Date().toISOString();
      const initialOrSummary = registry.listProviderCatalogueStatuses().find((p) => p.id === 'openrouter');
      const shouldRefreshProviders =
        refresh ||
        (process.env.NODE_ENV !== 'test' &&
          Boolean((targetEnv.OPENROUTER_API_KEY ?? '').trim() || initialOrSummary?.configured) &&
          (initialOrSummary?.modelsCount ?? 0) === 0 &&
          !initialOrSummary?.lastError);

      const [ocHealth, rtStatus, challenges] = await Promise.all([
        openCodeService ? openCodeService.getHealthStatus(refresh).catch(() => null) : null,
        openCodeRuntimeManager ? openCodeRuntimeManager.getStatus(refresh).catch(() => null) : null,
        store.list().catch(() => []),
        shouldRefreshProviders ? registry.refreshAllProviders(refresh).catch(() => null) : null,
      ]);

      const orSummary = registry.listProviderCatalogueStatuses().find((p) => p.id === 'openrouter');
      const managedOr = providerManager
        ?.listManagedProviders()
        .providers.find((p) => p.id === 'openrouter');
      const orAuthInvalid = Boolean(managedOr && (managedOr.status === 'invalid' || managedOr.lastTestOk === false));
      const orConfigured = Boolean((targetEnv.OPENROUTER_API_KEY ?? '').trim() || orSummary?.configured);
      const orModelsCount = orSummary?.modelsCount ?? 0;
      const orConnected = Boolean(orConfigured && orModelsCount > 0 && !orSummary?.lastError && !orAuthInvalid);
      const selectedModel = (targetEnv.OPENROUTER_DEFAULT_MODEL ?? 'auto').trim() || 'auto';
      let selectedModelPricingStatus: IntegrationStatusDashboard['openRouter']['selectedModelPricingStatus'] = 'auto';
      if (selectedModel !== 'auto') {
        const match = registry
          .listPublicModels({ includeDisabled: true })
          .find((m) => m.id === selectedModel);
        if (match?.pricing) {
          selectedModelPricingStatus =
            match.pricing.promptPerMillionUsd === 0 && match.pricing.completionPerMillionUsd === 0
              ? 'verified_free'
              : 'paid';
        } else {
          selectedModelPricingStatus = 'unpriced';
        }
      }

      const freeOnlyDefault =
        (targetEnv.ALLOW_PAID_MODEL_EXECUTION ?? 'false').trim().toLowerCase() !== 'true';
      const maxUsdRaw = Number(targetEnv.MAX_USD_BUDGET_PER_RUN ?? '0');
      const maxCallsRaw = Number(targetEnv.MAX_MODEL_CALLS_PER_RUN ?? '8');

      const ocInstalled = Boolean(rtStatus?.installed);
      const ocConfigured = Boolean(rtStatus?.authConfigured || ocHealth?.authConfigured);
      // When the internal runtime manager is attached, trust its live state — never let a
      // stale cached OpenCodeService health check report "connected" while bootstrapping/crashed/stopped.
      const ocRunning = rtStatus
        ? rtStatus.state === 'running' ||
          (rtStatus.state === 'external' &&
            Boolean(ocHealth?.available && ocHealth.mode === 'http-server'))
        : Boolean(ocHealth?.available && ocHealth.mode === 'http-server');
      const ocConnected = rtStatus
        ? (rtStatus.state === 'running' && rtStatus.apiProbes.globalHealth) ||
          (rtStatus.state === 'external' && Boolean(ocHealth?.available))
        : Boolean(ocHealth?.available);
      const ocConnectedProviders = ocRunning
        ? (rtStatus?.connectedProviders ?? ocHealth?.connectedProviders ?? [])
        : [];
      const ocConfiguredModel = rtStatus?.configuredModel ?? ocHealth?.configuredModel ?? ocHealth?.model;
      const ocProviderConfigured = ocRunning && ocConnectedProviders.length > 0;
      const ocModelAvailable = ocRunning && Boolean(rtStatus?.modelAvailable ?? ocHealth?.modelAvailable);
      const ocSetupRequired = !ocRunning || !ocProviderConfigured || !ocModelAvailable;
      const ocLastVerifiedResponse =
        rtStatus?.lastSuccessfulModelResponseAt ?? ocHealth?.lastSuccessfulModelResponseAt;
      const ocLastModelError = rtStatus?.lastModelError ?? ocHealth?.lastModelError;
      const ocTested = Boolean(ocLastVerifiedResponse);
      // Never mark OpenCode as tested_successfully merely because its HTTP server is running
      const ocBadge: IntegrationBadgeState = ocTested
        ? 'tested_successfully'
        : ocRunning && ocProviderConfigured && ocModelAvailable
          ? 'connected'
          : ocRunning && ocProviderConfigured
            ? 'configured'
            : ocRunning
              ? 'running'
              : ocConfigured && ocInstalled
                ? 'configured'
                : ocInstalled
                  ? 'installed'
                  : 'unavailable';

      const orAuthTested = Boolean(managedOr?.lastTestOk === true);
      const orBadge: IntegrationBadgeState =
        orAuthInvalid
          ? 'unavailable'
          : orConnected && orAuthTested
            ? 'tested_successfully'
            : orConnected
              ? 'connected'
              : orConfigured
                ? 'configured'
                : 'unavailable';

      const termDriver = terminalService?.getActiveDriver().kind ?? sandboxPolicy.activeDriver;
      const termAvailable = Boolean(termDriver);
      const storageWritable = rtStatus?.hosting.persistentStorage.supported ?? true;
      const previewAvailable = rtStatus?.hosting.previewProxy.supported ?? false;

      const hosting = rtStatus?.hosting ?? {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        runtimeEnvironment: detectRuntimeEnvironment(),
        childProcesses: { supported: true, detail: 'Not probed yet.' },
        nativeBinaryExecution: { supported: false, detail: 'Runtime manager not attached.' },
        persistentStorage: { supported: storageWritable, detail: 'Using default data store.' },
        backgroundProcesses: { supported: false, detail: 'Runtime manager not attached.' },
        workspaceConfinement: { supported: true, detail: 'Workspace path guards active.' },
        previewProxy: { supported: previewAvailable, detail: 'Not probed yet.' },
        restartRecovery: { supported: false, detail: 'Runtime manager not attached.' },
        allRequiredSupported: false,
        missingCapabilities: ['OpenCodeRuntimeManager not attached'],
        checkedAt,
      };

      const dashboard: IntegrationStatusDashboard = {
        checkedAt,
        openCode: {
          badge: ocBadge,
          installed: ocInstalled,
          configured: ocConfigured,
          running: ocRunning,
          connected: ocConnected,
          testedSuccessfully: ocTested,
          managedInternally: Boolean(rtStatus?.managedInternally ?? ocHealth?.managedInternally),
          version: rtStatus?.binaryVersion ?? ocHealth?.version,
          apiCompatible: Boolean(rtStatus?.apiCompatible ?? ocHealth?.apiCompatible),
          apiProbes: rtStatus?.apiProbes ?? {
            globalHealth: ocConnected,
            session: false,
            config: false,
            provider: false,
            apiInfo: 'unreachable',
            unauthenticatedRejected: false,
          },
          serverUrl: rtStatus?.serverUrl ?? ocHealth?.serverUrl,
          authMode: rtStatus?.authMode ?? (ocHealth?.authConfigured ? 'configured' : 'none'),
          connectedProviders: ocConnectedProviders,
          ...(ocConfiguredModel ? { configuredModel: ocConfiguredModel } : {}),
          providerConfigured: ocProviderConfigured,
          modelAvailable: ocModelAvailable,
          setupRequired: ocSetupRequired,
          ...(rtStatus?.nativeConfigPath ?? ocHealth?.nativeConfigPath
            ? { nativeConfigPath: rtStatus?.nativeConfigPath ?? ocHealth?.nativeConfigPath }
            : {}),
          ...(ocLastVerifiedResponse
            ? { lastSuccessfulModelResponseAt: ocLastVerifiedResponse }
            : {}),
          ...(ocLastModelError ? { lastModelError: ocLastModelError } : {}),
          openRouterProviderConnected: Boolean(
            rtStatus?.openRouterProviderConnected ?? ocHealth?.openRouterProviderConnected
          ),
          ...(rtStatus?.state ? { state: rtStatus.state } : {}),
          inFlightRequests: rtStatus?.inFlightRequests ?? ocHealth?.inFlightRequests ?? 0,
          ...(rtStatus?.lastSessionActivityAt ?? ocHealth?.lastSessionActivityAt
            ? {
                lastSessionActivityAt:
                  rtStatus?.lastSessionActivityAt ?? ocHealth?.lastSessionActivityAt,
              }
            : {}),
          restartCount: rtStatus?.restartCount ?? 0,
          credentialRotatedAt: rtStatus?.credentialRotatedAt,
          lastHealthCheckAt: rtStatus?.lastHealthCheckAt ?? ocHealth?.checkedAt,
          reason: rtStatus?.reason ?? ocHealth?.reason ?? 'OpenCode status unavailable.',
        },
        openRouter: {
          badge: orBadge,
          configured: orConfigured,
          connected: orConnected,
          testedSuccessfully: Boolean(orConnected && orAuthTested),
          modelsCount: orModelsCount,
          selectedModel,
          selectedModelPricingStatus,
          freeOnlyDefault,
          maxUsdBudgetPerRun: Number.isFinite(maxUsdRaw) && maxUsdRaw >= 0 ? maxUsdRaw : 0,
          maxModelCallsPerRun: Number.isFinite(maxCallsRaw) && maxCallsRaw >= 1 ? Math.round(maxCallsRaw) : 8,
          lastUpdatedAt: orSummary?.lastUpdatedAt ?? null,
          reason: orAuthInvalid
            ? managedOr?.statusDetail || 'B345T 44 Assistant OPENROUTER_API_KEY was rejected by OpenRouter (HTTP 401). Update the Assistant key in Settings.'
            : orConnected && orAuthTested
              ? `B345T 44 Assistant connected and authenticated with OpenRouter (${orModelsCount} models catalogued).`
              : orConnected
                ? `B345T 44 Assistant OpenRouter catalogue loaded (${orModelsCount} models). Test API key in Settings to verify authentication.`
                : orConfigured
                  ? orSummary?.lastError || 'B345T 44 Assistant OPENROUTER_API_KEY configured; refresh or test connection to verify.'
                  : 'B345T 44 Assistant OPENROUTER_API_KEY is not configured in backend settings (does not affect CTF Agent / OpenCode).',
        },
        workspaceStorage: {
          badge: storageWritable ? 'tested_successfully' : 'unavailable',
          driver: store.driverName,
          writable: storageWritable,
          workspaceCount: challenges.length,
          detail: hosting.persistentStorage.detail,
        },
        terminal: {
          badge: termAvailable ? 'running' : 'unavailable',
          driver: termDriver,
          available: termAvailable,
          detail: termAvailable
            ? `Workspace-confined terminal driver active (${termDriver}).`
            : 'Terminal driver unavailable in this host.',
        },
        preview: {
          badge: previewAvailable ? 'tested_successfully' : 'unavailable',
          available: previewAvailable,
          detail: hosting.previewProxy.detail,
        },
        hosting,
      };

      res.setHeader('Cache-Control', 'no-store');
      res.json(dashboard);
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Failed to inspect integration status.'
        ),
      });
    }
  });

  router.post(
    '/integrations/opencode/start',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const runtime = await openCodeRuntimeManager.start();
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: runtime.state === 'running' || runtime.state === 'external', runtime });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to start internal OpenCode runtime.'
          ),
        });
      }
    }
  );

  router.post(
    '/integrations/opencode/stop',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const runtime = await openCodeRuntimeManager.stop();
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: runtime.state === 'stopped', runtime });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to stop internal OpenCode runtime.'
          ),
        });
      }
    }
  );

  router.post(
    '/integrations/opencode/restart',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const runtime = await openCodeRuntimeManager.restart();
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json({ ok: runtime.state === 'running', runtime });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to restart internal OpenCode runtime.'
          ),
        });
      }
    }
  );

  router.post(
    '/integrations/opencode/rotate-credentials',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const runtime = await openCodeRuntimeManager.rotateCredentials();
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: runtime.state === 'running' || runtime.state === 'external',
          message: 'Internal OpenCode credentials rotated and server restarted cleanly.',
          runtime,
        });
      } catch (err) {
        res.status(500).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to rotate internal OpenCode credentials.'
          ),
        });
      }
    }
  );

  router.get('/integrations/opencode/config', requireAuthIfConfigured, async (_req, res) => {
    if (!openCodeRuntimeManager) {
      res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
      return;
    }
    try {
      const diagnostics = await openCodeRuntimeManager.inspectNativeConfigDiagnostics();
      res.setHeader('Cache-Control', 'no-store');
      res.json(diagnostics);
    } catch (err) {
      const status = err instanceof OpenCodeConfigError ? err.statusCode : 500;
      res.status(status).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Failed to inspect OpenCode native configuration.'
        ),
      });
    }
  });

  router.post(
    '/integrations/opencode/config/backup',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const backup = await openCodeRuntimeManager.backupNativeConfig();
        const diagnostics = await openCodeRuntimeManager.inspectNativeConfigDiagnostics();
        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: backup.backupCreated,
          ...backup,
          message: backup.backupCreated
            ? `Backup created: ${backup.backupFileName}`
            : 'No existing opencode.jsonc file found to back up.',
          diagnostics,
        });
      } catch (err) {
        const status = err instanceof OpenCodeConfigError ? err.statusCode : 500;
        res.status(status).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to back up OpenCode native configuration.'
          ),
        });
      }
    }
  );

  router.put(
    '/integrations/opencode/config',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const result = await openCodeRuntimeManager.applyNativeModelConfig({
          providerID: typeof body.providerID === 'string' ? body.providerID : '',
          modelID: typeof body.modelID === 'string' ? body.modelID : '',
          setSmallModel: body.setSmallModel !== false,
          removeEmptyLegacyProviders: body.removeEmptyLegacyProviders === true,
          allowPaid: body.allowPaid === true,
          confirmReplace: body.confirmReplace === true,
        });
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json(result);
      } catch (err) {
        const status = err instanceof OpenCodeConfigError ? err.statusCode : 500;
        res.status(status).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to update OpenCode native configuration.'
          ),
        });
      }
    }
  );

  router.post(
    '/integrations/opencode/verify-model',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (_req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      try {
        const result = await openCodeRuntimeManager.verifyConfiguredModel();
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json(result);
      } catch (err) {
        const status = err instanceof OpenCodeConfigError ? err.statusCode : 500;
        res.status(status).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to verify OpenCode native model.'
          ),
        });
      }
    }
  );

  router.post(
    '/integrations/opencode/auth',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const providerID = typeof body.providerID === 'string' ? body.providerID : '';
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      try {
        const result = await openCodeRuntimeManager.setProviderCredential(providerID, apiKey);
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json(result);
      } catch (err) {
        const status = err instanceof OpenCodeConfigError ? err.statusCode : 500;
        const rawMessage =
          err instanceof Error ? err.message : 'Failed to save OpenCode provider credential.';
        const scrubbed =
          apiKey.trim().length >= 6
            ? rawMessage.split(apiKey.trim()).join('[REDACTED_SECRET]')
            : rawMessage;
        res.setHeader('Cache-Control', 'no-store');
        res.status(status).json({
          error: redactProviderSecrets(scrubbed),
        });
      }
    }
  );

  router.delete(
    '/integrations/opencode/auth/:providerID',
    requireAuthIfConfigured,
    requireSameOriginIfConfigured,
    async (req, res) => {
      if (!openCodeRuntimeManager) {
        res.status(400).json({ error: 'Internal OpenCode runtime manager is not active.' });
        return;
      }
      const providerID =
        typeof req.params.providerID === 'string' ? req.params.providerID : '';
      try {
        const result = await openCodeRuntimeManager.removeProviderCredential(providerID);
        openCodeService?.resetCache();
        res.setHeader('Cache-Control', 'no-store');
        res.json(result);
      } catch (err) {
        const status = err instanceof OpenCodeConfigError ? err.statusCode : 500;
        res.setHeader('Cache-Control', 'no-store');
        res.status(status).json({
          error: redactProviderSecrets(
            err instanceof Error ? err.message : 'Failed to remove OpenCode provider credential.'
          ),
        });
      }
    }
  );

  router.get('/platforms', requireAuthIfConfigured, async (req, res) => {
    if (!dualOrchestrator) {
      res.status(503).json({ error: 'Dual-platform orchestrator is not attached.' });
      return;
    }
    try {
      const auth = getRequestTerminalAuth(req);
      const [openCodeRuntime, openCodeHealth] = await Promise.all([
        openCodeRuntimeManager ? openCodeRuntimeManager.getStatus(false).catch(() => null) : null,
        openCodeService ? openCodeService.getHealthStatus(false).catch(() => null) : null,
      ]);
      const telemetry = await dualOrchestrator.getDualPlatformTelemetry(auth.ownerId, {
        openCodeRuntime,
        openCodeHealth,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(telemetry);
    } catch (err) {
      res.status(500).json({
        error: redactProviderSecrets(
          err instanceof Error ? err.message : 'Failed to load dual-platform status.'
        ),
      });
    }
  });

  return router;
}
