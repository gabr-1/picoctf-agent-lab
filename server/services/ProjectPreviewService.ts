import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { ProjectPreviewState } from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';

const MAX_ACTIVE_PREVIEWS = 4;
const MAX_LOG_LINES = 80;
const STARTUP_TIMEOUT_MS = 10_000;

const SENSITIVE_PREVIEW_ENV = new Set([
  'OPENROUTER_API_KEY',
  'OPENCODE_PASSWORD',
  'OPENCODE_API_KEY',
  'EXECUTION_SERVICE_TOKEN',
  'TERMINAL_ACCESS_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'NODE_TEST_CONTEXT',
]);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

interface ActivePreviewHandle {
  workspaceId: string;
  ownerId: string;
  kind: 'static' | 'node-server';
  port: number;
  entrypoint: string;
  command: string;
  startedAt: string;
  logs: string[];
  staticServer?: http.Server;
  childProcess?: ChildProcess;
  status: ProjectPreviewState['status'];
  error?: string;
}

function appendLog(handle: ActivePreviewHandle, line: string): void {
  const cleaned = line.replace(/\r/g, '').trim();
  if (!cleaned) return;
  for (const part of cleaned.split('\n')) {
    const trimmed = part.trim().slice(0, 400);
    if (!trimmed) continue;
    handle.logs.push(trimmed);
    if (handle.logs.length > MAX_LOG_LINES) {
      handle.logs.shift();
    }
  }
}

function buildPreviewEnv(port: number, workspaceDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_PREVIEW_ENV.has(k) || k.startsWith('PROVIDER_API_KEY_')) continue;
    env[k] = v;
  }
  env.PORT = String(port);
  env.HOST = '127.0.0.1';
  env.NODE_ENV = 'development';
  env.HOME = workspaceDir;
  return env;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        probe.close();
        reject(new Error('Unable to allocate local preview port.'));
        return;
      }
      const { port } = addr;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.setTimeout(300);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('timeout', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function fileExists(target: string): Promise<boolean> {
  try {
    const st = await fs.lstat(target);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export class ProjectPreviewService {
  private readonly store: ChallengeStore;
  private builderManager?: BuilderWorkspaceManager;
  private readonly previews = new Map<string, ActivePreviewHandle>();

  constructor(store: ChallengeStore, options?: { builderManager?: BuilderWorkspaceManager }) {
    this.store = store;
    this.builderManager = options?.builderManager;
  }

  public setBuilderManager(builderManager: BuilderWorkspaceManager): void {
    this.builderManager = builderManager;
  }

  public getActivePreviewCount(): number {
    let count = 0;
    for (const handle of this.previews.values()) {
      if (handle.status === 'running') count += 1;
    }
    return count;
  }

  private async resolveWorkspaceDir(workspaceId: string): Promise<string | null> {
    if (this.builderManager && this.builderManager.isBuilderProjectId(workspaceId)) {
      return this.builderManager.resolveWorkspacePath(workspaceId);
    }
    return this.store.resolveWorkspacePath(workspaceId);
  }

  private toState(workspaceId: string, handle?: ActivePreviewHandle): ProjectPreviewState {
    if (!handle) {
      return {
        workspaceId,
        status: 'stopped',
        logs: [],
      };
    }
    return {
      workspaceId: handle.workspaceId,
      status: handle.status,
      kind: handle.kind,
      port: handle.port,
      previewPath: `/api/projects/${encodeURIComponent(handle.workspaceId)}/preview/live/`,
      entrypoint: handle.entrypoint,
      command: handle.command,
      startedAt: handle.startedAt,
      lastLog: handle.logs[handle.logs.length - 1],
      ...(handle.error ? { error: handle.error } : {}),
      logs: [...handle.logs],
    };
  }

  public getStatus(workspaceId: string, ownerId?: string): ProjectPreviewState {
    const handle = this.previews.get(workspaceId);
    if (!handle) {
      return { workspaceId, status: 'stopped', logs: [] };
    }
    if (ownerId && handle.ownerId !== ownerId) {
      return { workspaceId, status: 'stopped', logs: [] };
    }
    return this.toState(workspaceId, handle);
  }

  public async detectEntrypoint(workspaceDir: string): Promise<
    | { kind: 'static'; rootDir: string; entrypoint: string; command: string }
    | { kind: 'node-server'; scriptPath: string; entrypoint: string; command: string }
    | null
  > {
    const resolvedBase = path.resolve(workspaceDir);

    // 1. Prefer safe runnable Node server entrypoints when present
    const nodeCandidates = ['server.mjs', 'server.js', 'src/server.mjs', 'src/server.js', 'app.mjs'];
    for (const rel of nodeCandidates) {
      const full = path.resolve(resolvedBase, rel);
      if (full.startsWith(resolvedBase + path.sep) && (await fileExists(full))) {
        const content = await fs.readFile(full, 'utf-8').catch(() => '');
        if (/\b(?:listen|createServer|express)\b/.test(content)) {
          return {
            kind: 'node-server',
            scriptPath: full,
            entrypoint: rel,
            command: `node ${rel}`,
          };
        }
      }
    }

    // 2. Check package.json start script ONLY if it is a simple single `node <file>` invocation
    const pkgPath = path.join(resolvedBase, 'package.json');
    if (await fileExists(pkgPath)) {
      try {
        const raw = await fs.readFile(pkgPath, 'utf-8');
        const pkg = JSON.parse(raw) as { scripts?: { start?: string } };
        const startScript = pkg.scripts?.start?.trim() ?? '';
        const match = startScript.match(/^node\s+([a-zA-Z0-9_./-]+)$/);
        if (match && !match[1].includes('..') && !path.isAbsolute(match[1])) {
          const full = path.resolve(resolvedBase, match[1]);
          if (full.startsWith(resolvedBase + path.sep) && (await fileExists(full))) {
            return {
              kind: 'node-server',
              scriptPath: full,
              entrypoint: match[1],
              command: `node ${match[1]}`,
            };
          }
        }
      } catch {
        // Ignore malformed package.json
      }
    }

    // 3. Static web project (`dist/index.html`, `public/index.html`, or `index.html`)
    for (const rel of ['dist/index.html', 'public/index.html', 'index.html']) {
      const full = path.resolve(resolvedBase, rel);
      if (full.startsWith(resolvedBase + path.sep) && (await fileExists(full))) {
        return {
          kind: 'static',
          rootDir: path.dirname(full),
          entrypoint: rel,
          command: `static-serve ${path.posix.dirname(rel) === '.' ? '/' : path.posix.dirname(rel)}`,
        };
      }
    }

    return null;
  }

  public async startPreview(workspaceId: string, ownerId: string): Promise<ProjectPreviewState> {
    const existing = this.previews.get(workspaceId);
    if (existing && existing.ownerId === ownerId && existing.status === 'running') {
      return this.toState(workspaceId, existing);
    }

    // Stop any previous preview for this workspace
    await this.stopPreview(workspaceId, ownerId);

    // Enforce bounded active preview server limit by stopping the oldest
    if (this.previews.size >= MAX_ACTIVE_PREVIEWS) {
      const oldestKey = this.previews.keys().next().value;
      if (oldestKey) {
        const oldest = this.previews.get(oldestKey);
        if (oldest) await this.stopPreview(oldestKey, oldest.ownerId);
      }
    }

    const workspaceDir = await this.resolveWorkspaceDir(workspaceId);
    if (!workspaceDir) {
      return {
        workspaceId,
        status: 'failed',
        error: 'Project workspace directory was not found.',
        logs: [],
      };
    }

    const detected = await this.detectEntrypoint(workspaceDir);
    if (!detected) {
      return {
        workspaceId,
        status: 'unsupported',
        error:
          'No runnable web entrypoint (index.html, server.mjs, or server.js) was detected in this workspace yet.',
        logs: [],
      };
    }

    if (detected.kind === 'static') {
      const rootResolved = path.resolve(detected.rootDir);
      const server = http.createServer(async (req, res) => {
        try {
          const urlPath = (req.url ?? '/').split('?')[0];
          const decoded = decodeURIComponent(urlPath);
          const cleanRel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
          if (cleanRel.includes('\0') || cleanRel.includes('..') || cleanRel.includes('\\')) {
            res.statusCode = 400;
            res.end('Invalid path');
            return;
          }
          let target = path.resolve(rootResolved, cleanRel);
          if (!target.startsWith(rootResolved + path.sep) && target !== rootResolved) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }
          let stat = await fs.lstat(target).catch(() => null);
          if (!stat || stat.isSymbolicLink()) {
            // SPA fallback only for extension-less routes
            if (!path.extname(cleanRel)) {
              target = path.join(rootResolved, 'index.html');
              stat = await fs.lstat(target).catch(() => null);
            }
          }
          if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
            res.statusCode = 404;
            res.end('Not found');
            return;
          }
          const ext = path.extname(target).toLowerCase();
          res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'no-store');
          const content = await fs.readFile(target);
          res.statusCode = 200;
          res.end(content);
        } catch {
          res.statusCode = 500;
          res.end('Preview server error');
        }
      });

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        return {
          workspaceId,
          status: 'failed',
          error: 'Failed to bind local preview server.',
          logs: [],
        };
      }

      const handle: ActivePreviewHandle = {
        workspaceId,
        ownerId,
        kind: 'static',
        port: addr.port,
        entrypoint: detected.entrypoint,
        command: detected.command,
        startedAt: new Date().toISOString(),
        logs: [`Serving ${detected.entrypoint} on 127.0.0.1:${addr.port}`],
        staticServer: server,
        status: 'running',
      };
      this.previews.set(workspaceId, handle);
      return this.toState(workspaceId, handle);
    }

    // Spawn confined Node.js server with shell: false and stripped secrets
    const port = await allocateFreePort();
    const child = spawn(process.execPath, [detected.scriptPath], {
      cwd: workspaceDir,
      env: buildPreviewEnv(port, workspaceDir),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const handle: ActivePreviewHandle = {
      workspaceId,
      ownerId,
      kind: 'node-server',
      port,
      entrypoint: detected.entrypoint,
      command: detected.command,
      startedAt: new Date().toISOString(),
      logs: [`Starting ${detected.command} on 127.0.0.1:${port}...`],
      childProcess: child,
      status: 'starting',
    };
    this.previews.set(workspaceId, handle);

    child.stdout?.on('data', (chunk: Buffer) => {
      appendLog(handle, chunk.toString('utf-8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      appendLog(handle, chunk.toString('utf-8'));
    });
    child.once('error', (err) => {
      handle.status = 'failed';
      handle.error = `Preview process failed: ${err.message}`;
      appendLog(handle, handle.error);
    });
    child.once('exit', (code, signal) => {
      if (handle.status === 'running' || handle.status === 'starting') {
        handle.status = 'failed';
        handle.error = `Preview process exited (${signal ?? `code ${code ?? -1}`}).`;
        appendLog(handle, handle.error);
      }
    });

    const ready = await waitForPort(port, STARTUP_TIMEOUT_MS);
    if (!ready) {
      if (handle.status === 'starting') {
        handle.status = 'failed';
        handle.error = `Preview server did not bind port ${port} within ${STARTUP_TIMEOUT_MS / 1000}s.`;
        appendLog(handle, handle.error);
      }
      child.kill('SIGTERM');
      return this.toState(workspaceId, handle);
    }

    handle.status = 'running';
    appendLog(handle, `Preview server listening on 127.0.0.1:${port}`);
    return this.toState(workspaceId, handle);
  }

  public async stopPreview(workspaceId: string, ownerId?: string): Promise<ProjectPreviewState> {
    const handle = this.previews.get(workspaceId);
    if (!handle) {
      return { workspaceId, status: 'stopped', logs: [] };
    }
    if (ownerId && handle.ownerId !== ownerId) {
      return { workspaceId, status: 'stopped', logs: [] };
    }
    this.previews.delete(workspaceId);
    handle.status = 'stopped';

    if (handle.staticServer) {
      await new Promise<void>((resolve) => {
        handle.staticServer?.close(() => resolve());
      });
    }
    if (handle.childProcess && !handle.childProcess.killed) {
      handle.childProcess.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 120));
      if (handle.childProcess.exitCode === null) {
        handle.childProcess.kill('SIGKILL');
      }
    }
    return {
      workspaceId,
      status: 'stopped',
      logs: [...handle.logs, 'Preview server stopped.'],
    };
  }

  public async shutdownAll(): Promise<void> {
    const keys = Array.from(this.previews.keys());
    for (const k of keys) {
      const h = this.previews.get(k);
      await this.stopPreview(k, h?.ownerId);
    }
  }

  public proxyHttpRequest(
    workspaceId: string,
    ownerId: string,
    subPath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const handle = this.previews.get(workspaceId);
    if (!handle || handle.ownerId !== ownerId || handle.status !== 'running') {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Preview server is not currently running for this workspace.' }));
      return;
    }

    const cleanSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: handle.port,
        path: cleanSubPath,
        method: req.method ?? 'GET',
        headers: {
          ...(req.headers.accept ? { accept: req.headers.accept } : {}),
          ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
          ...(req.headers['content-length']
            ? { 'content-length': req.headers['content-length'] }
            : {}),
          host: `127.0.0.1:${handle.port}`,
        },
        timeout: 8000,
      },
      (proxyRes) => {
        res.statusCode = proxyRes.statusCode ?? 502;
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (lower === 'set-cookie' || lower === 'x-frame-options' || lower === 'content-security-policy') {
            continue;
          }
          res.setHeader(k, v);
        }
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Failed to reach running preview server.' }));
      }
    });

    req.pipe(proxyReq);
  }
}
