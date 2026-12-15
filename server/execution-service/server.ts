import express from 'express';
import { createExecutionAuthMiddleware, type ExecutionAuthOptions } from './auth.js';
import { ExecutionHostManager, type ExecutionHostManagerOptions } from './ExecutionHostManager.js';
import { createExecutionServiceRouter } from './routes.js';

export interface ExecutionServiceAppOptions {
  auth?: ExecutionAuthOptions;
  manager?: ExecutionHostManagerOptions;
  hostManagerInstance?: ExecutionHostManager;
}

export function createExecutionServiceApp(
  options: ExecutionServiceAppOptions = {}
): {
  app: express.Express;
  manager: ExecutionHostManager;
} {
  const app = express();
  const manager = options.hostManagerInstance ?? new ExecutionHostManager(options.manager);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '50mb' }));

  // Root unauthenticated ping for Cloud Run health checks
  app.get('/ping', (_req, res) => {
    res.json({ ok: true, service: 'picoctf-execution-service' });
  });

  // Auth middleware
  const authMiddleware = createExecutionAuthMiddleware(options.auth);
  app.use(authMiddleware);

  const router = createExecutionServiceRouter(manager);
  app.use('/api/execution', router);
  app.use('/', router);

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({ error: 'Endpoint not found on execution service.' });
  });

  return { app, manager };
}
