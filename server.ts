import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProviderRegistry } from './server/providers/ProviderRegistry.js';
import { createChallengesRouter } from './server/routes/challengesRouter.js';
import { createSystemRouter } from './server/routes/systemRouter.js';
import { createTerminalRouter } from './server/routes/terminalRouter.js';
import { JsonFileChallengeStore } from './server/storage/JsonFileChallengeStore.js';
import { SandboxTerminalService } from './server/terminal/SandboxTerminalService.js';
import { attachTerminalWebSocket } from './server/terminal/terminalWsGateway.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));

async function startServer(): Promise<void> {
  const store = new JsonFileChallengeStore(DATA_DIR);
  await store.init();

  const providerRegistry = new ProviderRegistry();
  providerRegistry.loadFromEnvironment();

  const workspacesRoot = path.join(DATA_DIR, 'workspaces');
  const terminalService = new SandboxTerminalService(store, DATA_DIR, workspacesRoot);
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

  app.use('/api/challenges', createChallengesRouter(store));
  app.use('/api/terminal', createTerminalRouter(store, terminalService));
  app.use('/api/system', createSystemRouter(store, providerRegistry, sandboxPolicy));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  attachTerminalWebSocket(httpServer, terminalService);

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

  httpServer.listen(PORT, HOST, () => {
    console.log(`PicoCTF Agent Lab server running on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start PicoCTF Agent Lab server:', err);
  process.exit(1);
});
