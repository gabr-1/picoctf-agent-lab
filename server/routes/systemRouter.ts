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
import {
  ProviderManagerError,
  type ProviderManagerService,
  type UpsertProviderInput,
} from '../providers/ProviderManagerService.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import type { TerminalAccessController } from '../security/terminalAccessControl.js';
import { getArchitectureOverview } from '../services/architectureOverview.js';
import type { OpenCodeService } from '../services/OpenCodeService.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';

export interface SystemRouterOptions {
  openCodeService?: OpenCodeService;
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

  router.get('/architecture', async (_req, res) => {
    const openCodeStatus = openCodeService
      ? await openCodeService.getHealthStatus(false).catch(() => undefined)
      : undefined;
    res.json(getArchitectureOverview(store, registry, sandboxPolicy, openCodeStatus));
  });

  const requireAuthIfConfigured: express.RequestHandler = (req, res, next) => {
    if (accessController) {
      accessController.requireHttpAuth(req, res, next);
      return;
    }
    next();
  };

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

  router.put('/config/terminal-security', requireAuthIfConfigured, async (req, res) => {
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

  router.post('/config/providers', requireAuthIfConfigured, async (req, res) => {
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

  router.put('/config/providers/:id', requireAuthIfConfigured, async (req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    try {
      const provider = await manager.updateProvider(
        req.params.id,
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

  router.delete('/config/providers/:id', requireAuthIfConfigured, async (req, res) => {
    const manager = ensureProviderManager(res);
    if (!manager) return;
    try {
      await manager.deleteProvider(req.params.id);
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
      const result = await manager.testProviderConnection(req.params.id);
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

  // ===== C. OpenCode Integration Configuration =====
  router.put('/config/opencode', requireAuthIfConfigured, async (req, res) => {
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

      if (clearPassword) {
        delete targetEnv.OPENCODE_PASSWORD;
        envUpdates.push({ key: 'OPENCODE_PASSWORD', value: '' });
      } else if (password) {
        targetEnv.OPENCODE_PASSWORD = password;
        envUpdates.push({ key: 'OPENCODE_PASSWORD', value: password });
      }

      await persistEnvUpdates(resolvedRootDir, envUpdates, { allowExplicitSecretOverwrite: true });

      if (openCodeService && typeof openCodeService.resetCache === 'function') {
        openCodeService.resetCache();
      }

      const report = await buildReport();
      res.json({ ok: true, report });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update OpenCode configuration.',
      });
    }
  });

  return router;
}
