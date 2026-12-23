import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BuilderCommandHistoryEntry,
  BuilderCommandResult,
  BuilderDiagnosticItem,
  BuilderEnvKeySummary,
  BuilderFileEntry,
  BuilderGitStatus,
  BuilderProjectMeta,
  BuilderProjectRecord,
  BuilderProjectTemplate,
  BuilderSearchMatch,
  GeneralTaskCategory,
} from '../../shared/types.js';
import type { ProjectRepository } from '../interfaces/repositories.js';
import {
  cleanupOrphanedTempFiles,
  readJsonArraySafe,
  writeJsonFileSafe,
} from '../storage/jsonFilePersistence.js';

const execFileAsync = promisify(execFile);

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_READ_BYTES = 512 * 1024;
const MAX_TEXT_WRITE_BYTES = 512 * 1024;
const MAX_HISTORY_ENTRIES = 120;
const MAX_LOG_ENTRIES = 120;
const COMMAND_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_CHARS = 16_000;

const IGNORED_NAMES = new Set(['node_modules', '.git']);

const SENSITIVE_ENV_KEYS = new Set([
  'OPENROUTER_API_KEY',
  'OPENCODE_PASSWORD',
  'OPENCODE_API_KEY',
  'EXECUTION_SERVICE_TOKEN',
  'TERMINAL_ACCESS_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'CTF_NETWORK_POLICY',
]);

function isSafeProjectId(id: string): boolean {
  return SAFE_ID_REGEX.test(id) && !id.startsWith('chal_') && !id.startsWith('starter-');
}

function sanitizeRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  const cleaned = rawPath.trim().replace(/^\/+/, '').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\')) return null;
  if (path.isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) return null;
  const normalized = path.posix.normalize(cleaned);
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('..') ||
    normalized.includes('/../') ||
    normalized.startsWith('/')
  ) {
    return null;
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === '.git' || seg === 'node_modules') {
      return null;
    }
    if (/^\.env(?:\.(?:local|production|development))?$/i.test(seg)) {
      return null;
    }
    if (seg.toLowerCase() === 'id_rsa' || seg.toLowerCase() === 'id_ed25519') {
      return null;
    }
  }
  if (normalized.length > 220) return null;
  return normalized;
}

function buildSafeChildEnv(workspaceDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEYS.has(key) || key.startsWith('PROVIDER_API_KEY_')) continue;
    env[key] = value;
  }
  env.HOME = workspaceDir;
  env.NODE_ENV = 'development';
  env.B345T_WORKSPACE_SCOPE = 'builder';
  return env;
}

function isValidProjectRecord(value: unknown): value is BuilderProjectRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Partial<BuilderProjectRecord>;
  return (
    typeof rec.id === 'string' &&
    isSafeProjectId(rec.id) &&
    typeof rec.title === 'string' &&
    typeof rec.ownerId === 'string'
  );
}

interface ProjectLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

function getTemplateFiles(template: BuilderProjectTemplate, title: string): Array<{ path: string; content: string }> {
  const safeTitle = title.replace(/[<>]/g, '');
  if (template === 'blank') {
    return [
      {
        path: 'README.md',
        content: `# ${safeTitle}\n\nCreated with B345T 44 AI Studio Builder.\n`,
      },
    ];
  }
  if (template === 'node-api') {
    return [
      {
        path: 'package.json',
        content: JSON.stringify(
          {
            name: safeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'builder-api',
            version: '1.0.0',
            type: 'module',
            scripts: {
              start: 'node server.mjs',
              test: 'node --test tests/api.test.mjs',
            },
          },
          null,
          2
        ),
      },
      {
        path: 'server.mjs',
        content: [
          "import http from 'node:http';",
          '',
          'const port = Number(process.env.PORT || 3001);',
          "const host = process.env.HOST || '127.0.0.1';",
          '',
          'export function createHandler() {',
          '  return (req, res) => {',
          "    const url = (req.url || '/').split('?')[0];",
          "    if (url === '/api/health') {",
          "      res.writeHead(200, { 'Content-Type': 'application/json' });",
          `      res.end(JSON.stringify({ ok: true, service: ${JSON.stringify(safeTitle)} }));`,
          '      return;',
          '    }',
          "    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });",
          `    res.end('<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title><style>body{font-family:system-ui;background:#0b1120;color:#e2e8f0;padding:40px;max-width:720px;margin:auto}code{background:#1e293b;padding:2px 6px;border-radius:4px}</style></head><body><h1>${safeTitle}</h1><p>Node.js API server running cleanly. Check <code>/api/health</code> for JSON status.</p></body></html>');`,
          '  };',
          '}',
          '',
          'if (import.meta.url === `file://${process.argv[1]}`) {',
          '  http.createServer(createHandler()).listen(port, host, () => {',
          '    console.log(`Server listening on http://${host}:${port}`);',
          '  });',
          '}',
          '',
        ].join('\n'),
      },
      {
        path: 'tests/api.test.mjs',
        content: [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { createHandler } from '../server.mjs';",
          '',
          "test('health endpoint returns ok', () => {",
          '  let status = 0;',
          '  let body = "";',
          '  const handler = createHandler();',
          '  handler(',
          "    { url: '/api/health' },",
          '    {',
          '      writeHead(code) { status = code; },',
          '      end(data) { body = String(data); },',
          '    }',
          '  );',
          '  assert.equal(status, 200);',
          '  assert.equal(JSON.parse(body).ok, true);',
          '});',
          '',
        ].join('\n'),
      },
      {
        path: '.env.example',
        content: 'PORT=3001\nHOST=127.0.0.1\n',
      },
    ];
  }
  if (template === 'react-vite') {
    return [
      {
        path: 'package.json',
        content: JSON.stringify(
          {
            name: safeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'builder-react-app',
            version: '1.0.0',
            private: true,
            type: 'module',
            scripts: {
              test: 'node --test tests/app.test.mjs',
              check: 'node --check src/main.js',
            },
          },
          null,
          2
        ),
      },
      {
        path: 'index.html',
        content: [
          '<!doctype html>',
          '<html lang="en">',
          '<head>',
          '  <meta charset="UTF-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
          `  <title>${safeTitle}</title>`,
          '  <link rel="stylesheet" href="./src/styles.css" />',
          '</head>',
          '<body>',
          '  <div id="app"></div>',
          '  <script type="module" src="./src/main.js"></script>',
          '</body>',
          '</html>',
          '',
        ].join('\n'),
      },
      {
        path: 'src/styles.css',
        content: [
          ':root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }',
          'body { margin: 0; background: #080d1a; color: #f1f5f9; }',
          '.shell { max-width: 820px; margin: 0 auto; padding: 48px 24px; }',
          '.card { background: #10182b; border: 1px solid #22304d; border-radius: 14px; padding: 24px; margin-top: 20px; }',
          'button { background: #0ea5e9; color: #04101f; border: 0; border-radius: 8px; padding: 10px 16px; font-weight: 600; cursor: pointer; }',
          'button:hover { background: #38bdf8; }',
          '.count { font-size: 2rem; font-weight: 700; margin: 12px 0; font-variant-numeric: tabular-nums; }',
          '',
        ].join('\n'),
      },
      {
        path: 'src/main.js',
        content: [
          `const title = ${JSON.stringify(safeTitle)};`,
          'let count = 0;',
          '',
          'const root = document.getElementById("app");',
          'export function render() {',
          '  if (!root) return;',
          '  root.innerHTML = `',
          '    <main class="shell">',
          '      <h1>${title}</h1>',
          '      <p>Interactive workspace app built in B345T 44 AI Studio Builder.</p>',
          '      <section class="card">',
          '        <div class="count">${count}</div>',
          '        <button id="inc-btn" type="button">Increment counter</button>',
          '      </section>',
          '    </main>',
          '  `;',
          '  const btn = document.getElementById("inc-btn");',
          '  btn?.addEventListener("click", () => { count += 1; render(); });',
          '}',
          'render();',
          '',
        ].join('\n'),
      },
      {
        path: 'tests/app.test.mjs',
        content: [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import fs from 'node:fs';",
          '',
          "test('index.html loads main module', () => {",
          "  const html = fs.readFileSync('index.html', 'utf-8');",
          "  assert.match(html, /src\\/main\\.js/);",
          '});',
          '',
        ].join('\n'),
      },
    ];
  }

  // Default: 'web'
  return [
    {
      path: 'package.json',
      content: JSON.stringify(
        {
          name: safeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'builder-web-app',
          version: '1.0.0',
          type: 'module',
          scripts: {
            test: 'node --test tests/site.test.mjs',
            check: 'node --check app.js',
          },
        },
        null,
        2
      ),
    },
    {
      path: 'index.html',
      content: [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="UTF-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
        `  <title>${safeTitle}</title>`,
        '  <link rel="stylesheet" href="./styles.css" />',
        '</head>',
        '<body>',
        '  <main class="container">',
        `    <h1>${safeTitle}</h1>`,
        '    <p class="lead">Live preview served directly from your isolated Builder workspace.</p>',
        '    <section class="panel">',
        '      <label for="task-input">Quick note</label>',
        '      <div class="row">',
        '        <input id="task-input" placeholder="Add an item..." />',
        '        <button id="add-btn" type="button">Add</button>',
        '      </div>',
        '      <ul id="task-list"></ul>',
        '    </section>',
        '  </main>',
        '  <script type="module" src="./app.js"></script>',
        '</body>',
        '</html>',
        '',
      ].join('\n'),
    },
    {
      path: 'styles.css',
      content: [
        '* { box-sizing: border-box; }',
        'body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #070c17; color: #e2e8f0; min-height: 100vh; }',
        '.container { max-width: 720px; margin: 0 auto; padding: 56px 24px; }',
        'h1 { margin: 0 0 8px; font-size: 2rem; letter-spacing: -0.02em; }',
        '.lead { margin: 0 0 28px; color: #94a3b8; }',
        '.panel { background: #0f172a; border: 1px solid #1e293b; border-radius: 14px; padding: 20px; }',
        'label { display: block; font-size: 0.8rem; color: #94a3b8; margin-bottom: 8px; }',
        '.row { display: flex; gap: 8px; }',
        'input { flex: 1; background: #020617; border: 1px solid #334155; color: #f8fafc; border-radius: 8px; padding: 10px 12px; }',
        'button { background: #06b6d4; color: #04101f; border: 0; border-radius: 8px; padding: 10px 18px; font-weight: 600; cursor: pointer; }',
        'button:hover { background: #22d3ee; }',
        'ul { list-style: none; padding: 0; margin: 16px 0 0; display: grid; gap: 8px; }',
        'li { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 10px 12px; font-size: 0.9rem; }',
        '',
      ].join('\n'),
    },
    {
      path: 'app.js',
      content: [
        'const input = document.getElementById("task-input");',
        'const btn = document.getElementById("add-btn");',
        'const list = document.getElementById("task-list");',
        '',
        'function addItem() {',
        '  const value = input?.value?.trim();',
        '  if (!value || !list) return;',
        '  const li = document.createElement("li");',
        '  li.textContent = value;',
        '  list.appendChild(li);',
        '  input.value = "";',
        '}',
        '',
        'btn?.addEventListener("click", addItem);',
        'input?.addEventListener("keydown", (e) => { if (e.key === "Enter") addItem(); });',
        '',
      ].join('\n'),
    },
    {
      path: 'tests/site.test.mjs',
      content: [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        '',
        "test('index.html has stylesheet and app script', () => {",
        "  const html = fs.readFileSync('index.html', 'utf-8');",
        "  assert.match(html, /styles\\.css/);",
        "  assert.match(html, /app\\.js/);",
        '});',
        '',
      ].join('\n'),
    },
  ];
}

function parseAllowedBuilderCommand(rawCommand: string):
  | { ok: true; bin: string; args: string[]; category: 'test' | 'build' | 'lint' | 'inspect' | 'install' | 'other' }
  | { ok: false; reason: string } {
  const cmd = rawCommand.trim();
  if (!cmd || cmd.length > 260) {
    return { ok: false, reason: 'Command is empty or exceeds 260 characters.' };
  }
  if (/[;&|`$<>()\n\r]/.test(cmd)) {
    return { ok: false, reason: 'Shell chaining, redirection, and substitution are blocked in Builder terminal.' };
  }
  const tokens = cmd.split(/\s+/);
  const bin = tokens[0];
  const args = tokens.slice(1);

  if (bin === 'ls' || bin === 'pwd') {
    if (args.some((a) => a.includes('..') || a.startsWith('/'))) {
      return { ok: false, reason: 'Paths outside the project workspace are blocked.' };
    }
    return { ok: true, bin, args, category: 'inspect' };
  }

  if (bin === 'cat') {
    if (args.length < 1 || args.length > 4) {
      return { ok: false, reason: 'Usage: cat <relative-file>' };
    }
    if (!args.every((a) => sanitizeRelativePath(a) !== null)) {
      return { ok: false, reason: 'cat targets must be safe workspace-relative paths.' };
    }
    return { ok: true, bin, args, category: 'inspect' };
  }

  if (bin === 'node') {
    if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
      return { ok: true, bin: process.execPath, args, category: 'inspect' };
    }
    if (args[0] === '--test') {
      const rest = args.slice(1);
      if (rest.length === 0 || rest.every((t) => sanitizeRelativePath(t) !== null)) {
        return { ok: true, bin: process.execPath, args, category: 'test' };
      }
      return { ok: false, reason: 'node --test targets must be safe workspace-relative paths.' };
    }
    if (args[0] === '--check' && args.length === 2 && sanitizeRelativePath(args[1]) !== null) {
      return { ok: true, bin: process.execPath, args, category: 'lint' };
    }
    if (args.length === 1 && sanitizeRelativePath(args[0]) !== null) {
      return { ok: true, bin: process.execPath, args, category: 'other' };
    }
    return { ok: false, reason: 'Allowed node commands: --version, --check <file>, --test [files], or <script>.' };
  }

  if (bin === 'npm') {
    if (args.length === 1 && args[0] === 'test') {
      return { ok: true, bin, args, category: 'test' };
    }
    if (
      args.length === 2 &&
      args[0] === 'run' &&
      ['build', 'test', 'check', 'lint', 'typecheck'].includes(args[1])
    ) {
      return {
        ok: true,
        bin,
        args,
        category: args[1] === 'build' ? 'build' : args[1] === 'test' ? 'test' : 'lint',
      };
    }
    if (args[0] === 'list' || args[0] === 'ls') {
      return { ok: true, bin, args: ['ls', '--depth=0'], category: 'inspect' };
    }
    if (args[0] === 'install' || args[0] === 'ci') {
      const allowInstall = process.env.ALLOW_WORKSPACE_NPM_INSTALL?.toLowerCase() === 'true';
      if (!allowInstall) {
        return {
          ok: false,
          reason: 'Installing packages requires ALLOW_WORKSPACE_NPM_INSTALL=true in server policy.',
        };
      }
      const pkgs = args.slice(1).filter((a) => !a.startsWith('-'));
      const validPkgs = pkgs.every((p) => /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[a-z0-9.^~-]+)?$/i.test(p));
      if (!validPkgs) {
        return { ok: false, reason: 'Package names contain disallowed characters.' };
      }
      return { ok: true, bin, args, category: 'install' };
    }
    return { ok: false, reason: 'Allowed npm commands: test, ls, run build/test/check/lint/typecheck.' };
  }

  if (bin === 'npx') {
    if (args.length === 2 && args[0] === 'tsc' && args[1] === '--noEmit') {
      return { ok: true, bin, args, category: 'lint' };
    }
    return { ok: false, reason: 'Only npx tsc --noEmit is allowed automatically.' };
  }

  if (bin === 'python3') {
    if (args.length === 1 && args[0] === '--version') {
      return { ok: true, bin, args, category: 'inspect' };
    }
    if (args[0] === '-m' && args[1] === 'py_compile' && args.length >= 3) {
      if (args.slice(2).every((t) => sanitizeRelativePath(t) !== null)) {
        return { ok: true, bin, args, category: 'lint' };
      }
      return { ok: false, reason: 'py_compile targets must be safe relative paths.' };
    }
    if (args[0] === '-m' && args[1] === 'unittest') {
      return { ok: true, bin, args, category: 'test' };
    }
    if (args.length === 1 && sanitizeRelativePath(args[0]) !== null) {
      return { ok: true, bin, args, category: 'other' };
    }
    return { ok: false, reason: 'Allowed python3 commands: --version, -m py_compile, -m unittest, or <script>.' };
  }

  if (bin === 'git') {
    if (args.length >= 1 && ['status', 'diff', 'log'].includes(args[0])) {
      return { ok: true, bin, args: args.slice(0, 4), category: 'inspect' };
    }
    return { ok: false, reason: 'Only read-only git status, diff, and log commands are allowed.' };
  }

  return {
    ok: false,
    reason: `Command "${bin}" is outside the isolated Builder workspace command policy.`,
  };
}

export class BuilderWorkspaceManager {
  public readonly platform = 'builder' as const;
  private readonly dataDir: string;
  private readonly projectsRootDir: string;
  private readonly dbFilePath: string;
  private readonly historyDir: string;
  private readonly projectRepo?: ProjectRepository;
  private readonly logs = new Map<string, ProjectLogEntry[]>();
  private readonly lastTestResults = new Map<string, BuilderCommandResult>();
  private readonly lastBuildResults = new Map<string, BuilderCommandResult>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options?: { projectRepo?: ProjectRepository }) {
    this.dataDir = path.resolve(dataDir);
    this.projectsRootDir = path.resolve(this.dataDir, 'workspaces', 'projects');
    this.dbFilePath = path.join(this.dataDir, 'projects', 'projects.json');
    this.historyDir = path.join(this.dataDir, 'projects', 'terminal-history');
    this.projectRepo = options?.projectRepo;
  }

  public getRootPathLabel(): string {
    return 'data/workspaces/projects/{projectId}/';
  }

  public async init(): Promise<void> {
    await fs.mkdir(this.projectsRootDir, { recursive: true });
    await fs.mkdir(this.historyDir, { recursive: true });
    if (this.projectRepo) {
      // Lazy pool rule: do NOT probe PostgreSQL during server startup.
      return;
    }
    await fs.mkdir(path.dirname(this.dbFilePath), { recursive: true });
    await cleanupOrphanedTempFiles(path.dirname(this.dbFilePath), 'projects.json.');

    await this.enqueueWrite(async () => {
      const { exists, corrupted, items } = await readJsonArraySafe<BuilderProjectRecord>(
        this.dbFilePath,
        isValidProjectRecord
      );
      if (!exists || corrupted) {
        await writeJsonFileSafe(this.dbFilePath, items);
      }
    });
  }

  public isBuilderProjectId(id: string): boolean {
    return isSafeProjectId(id) && id.startsWith('prj_');
  }

  public appendLog(projectId: string, level: 'info' | 'warn' | 'error', message: string): void {
    const list = this.logs.get(projectId) ?? [];
    list.push({ timestamp: new Date().toISOString(), level, message: message.slice(0, 500) });
    if (list.length > MAX_LOG_ENTRIES) list.splice(0, list.length - MAX_LOG_ENTRIES);
    this.logs.set(projectId, list);
  }

  public async listProjects(ownerId?: string): Promise<BuilderProjectRecord[]> {
    if (this.projectRepo) {
      return this.projectRepo.listProjects(ownerId);
    }
    const { items } = await readJsonArraySafe<BuilderProjectRecord>(
      this.dbFilePath,
      isValidProjectRecord
    );
    return items
      .filter((p) => !ownerId || !p.ownerId || p.ownerId === ownerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public async getProject(projectId: string): Promise<BuilderProjectRecord | null> {
    if (!isSafeProjectId(projectId)) return null;
    if (this.projectRepo) {
      return this.projectRepo.getProjectById(projectId);
    }
    const { items } = await readJsonArraySafe<BuilderProjectRecord>(
      this.dbFilePath,
      isValidProjectRecord
    );
    return items.find((p) => p.id === projectId) ?? null;
  }

  public async createProject(input: {
    ownerId: string;
    title: string;
    description?: string;
    category?: GeneralTaskCategory;
    template?: BuilderProjectTemplate;
    techStack?: string[];
    seedTemplateFiles?: boolean;
  }): Promise<BuilderProjectRecord> {
    const now = new Date().toISOString();
    const id = `prj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const template: BuilderProjectTemplate = input.template ?? 'web';
    const title = (input.title || 'Untitled Project').trim().slice(0, 140);
    const defaultStack =
      template === 'node-api'
        ? ['Node.js', 'JavaScript (ESM)', 'node:test']
        : template === 'react-vite'
          ? ['HTML5', 'CSS3', 'JavaScript (ESM)', 'node:test']
          : template === 'web'
            ? ['HTML5', 'CSS3', 'JavaScript (ESM)']
            : [];

    const record: BuilderProjectRecord = {
      id,
      ownerId: input.ownerId,
      platform: 'builder',
      title,
      description: (input.description ?? '').trim().slice(0, 4000) || `Project workspace for ${title}.`,
      category: input.category ?? 'NEW_PROJECT',
      template,
      techStack: input.techStack?.length ? input.techStack.slice(0, 10) : defaultStack,
      buildStatus: 'files_generated_untested',
      createdAt: now,
      updatedAt: now,
    };

    if (this.projectRepo) {
      await this.projectRepo.upsertProject(record);
    } else {
      await this.enqueueWrite(async () => {
        const { items } = await readJsonArraySafe<BuilderProjectRecord>(
          this.dbFilePath,
          isValidProjectRecord
        );
        items.push(record);
        await writeJsonFileSafe(this.dbFilePath, items);
      });
    }

    const dir = await this.ensureWorkspaceDir(id);
    if (input.seedTemplateFiles) {
      for (const f of getTemplateFiles(template, title)) {
        const target = this.resolveInsideWorkspace(dir, f.path);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, f.content, 'utf-8');
      }
      this.appendLog(id, 'info', `Created project workspace from "${template}" template.`);
    } else {
      this.appendLog(id, 'info', `Initialized isolated Builder workspace ${id}.`);
    }

    return record;
  }

  public async updateProject(
    projectId: string,
    patch: Partial<
      Pick<
        BuilderProjectRecord,
        'title' | 'description' | 'category' | 'techStack' | 'buildStatus' | 'lastTaskStatus' | 'latestTaskId' | 'notes'
      >
    >
  ): Promise<BuilderProjectRecord | null> {
    if (!isSafeProjectId(projectId)) return null;
    if (this.projectRepo) {
      const cur = await this.projectRepo.getProjectById(projectId);
      if (!cur) return null;
      const next: BuilderProjectRecord = {
        ...cur,
        ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, 140) || cur.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 4000) } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.techStack !== undefined ? { techStack: patch.techStack.slice(0, 12) } : {}),
        ...(patch.buildStatus !== undefined ? { buildStatus: patch.buildStatus } : {}),
        ...(patch.lastTaskStatus !== undefined ? { lastTaskStatus: patch.lastTaskStatus } : {}),
        ...(patch.latestTaskId !== undefined ? { latestTaskId: patch.latestTaskId } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes.slice(0, 8000) } : {}),
        updatedAt: new Date().toISOString(),
      };
      return this.projectRepo.upsertProject(next);
    }
    let updated: BuilderProjectRecord | null = null;
    await this.enqueueWrite(async () => {
      const { items } = await readJsonArraySafe<BuilderProjectRecord>(
        this.dbFilePath,
        isValidProjectRecord
      );
      const idx = items.findIndex((p) => p.id === projectId);
      if (idx === -1) return;
      const cur = items[idx];
      updated = {
        ...cur,
        ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, 140) || cur.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 4000) } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.techStack !== undefined ? { techStack: patch.techStack.slice(0, 12) } : {}),
        ...(patch.buildStatus !== undefined ? { buildStatus: patch.buildStatus } : {}),
        ...(patch.lastTaskStatus !== undefined ? { lastTaskStatus: patch.lastTaskStatus } : {}),
        ...(patch.latestTaskId !== undefined ? { latestTaskId: patch.latestTaskId } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes.slice(0, 8000) } : {}),
        updatedAt: new Date().toISOString(),
      };
      items[idx] = updated;
      await writeJsonFileSafe(this.dbFilePath, items);
    });
    return updated;
  }

  public async renameProject(projectId: string, newTitle: string): Promise<BuilderProjectRecord | null> {
    const clean = newTitle.trim();
    if (!clean) throw new Error('Project name cannot be empty.');
    return this.updateProject(projectId, { title: clean });
  }

  public async deleteProject(projectId: string): Promise<boolean> {
    if (!isSafeProjectId(projectId)) return false;
    let deleted = false;
    if (this.projectRepo) {
      deleted = await this.projectRepo.deleteProject(projectId);
    } else {
      await this.enqueueWrite(async () => {
        const { items } = await readJsonArraySafe<BuilderProjectRecord>(
          this.dbFilePath,
          isValidProjectRecord
        );
        const next = items.filter((p) => p.id !== projectId);
        if (next.length !== items.length) {
          deleted = true;
          await writeJsonFileSafe(this.dbFilePath, next);
        }
      });
    }
    if (deleted) {
      const dir = this.resolveWorkspaceDir(projectId);
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(this.getHistoryPath(projectId), { force: true }).catch(() => {});
      this.logs.delete(projectId);
      this.lastTestResults.delete(projectId);
      this.lastBuildResults.delete(projectId);
    }
    return deleted;
  }

  public async resolveWorkspacePath(projectId: string): Promise<string | null> {
    const proj = await this.getProject(projectId);
    if (!proj) return null;
    return this.ensureWorkspaceDir(projectId);
  }

  private resolveWorkspaceDir(projectId: string): string {
    if (!isSafeProjectId(projectId)) {
      throw new Error('Invalid Builder project identifier.');
    }
    const resolved = path.resolve(this.projectsRootDir, projectId);
    if (!resolved.startsWith(this.projectsRootDir + path.sep)) {
      throw new Error('Builder workspace path escaped root directory.');
    }
    return resolved;
  }

  private resolveInsideWorkspace(workspaceDir: string, rawRelPath: string): string {
    const safeRel = sanitizeRelativePath(rawRelPath);
    if (!safeRel) {
      throw new Error('Invalid or disallowed workspace path.');
    }
    const base = path.resolve(workspaceDir);
    const target = path.resolve(base, safeRel);
    if (!target.startsWith(base + path.sep)) {
      throw new Error('Path escapes Builder project workspace.');
    }
    return target;
  }

  private async ensureWorkspaceDir(projectId: string): Promise<string> {
    const dir = this.resolveWorkspaceDir(projectId);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  public async listTree(projectId: string): Promise<BuilderFileEntry[]> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');

    const walk = async (dir: string, depth: number): Promise<BuilderFileEntry[]> => {
      if (depth > 8) return [];
      const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      const out: BuilderFileEntry[] = [];
      for (const entry of dirents) {
        if (IGNORED_NAMES.has(entry.name) || entry.isSymbolicLink()) continue;
        if (/^\.env(?:\.(?:local|production|development))?$/i.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const stat = await fs.lstat(full).catch(() => null);
        if (!stat || stat.isSymbolicLink()) continue;
        const rel = path.relative(base, full).split(path.sep).join('/');
        if (stat.isDirectory()) {
          const children = await walk(full, depth + 1);
          out.push({
            path: rel,
            name: entry.name,
            kind: 'folder',
            sizeBytes: 0,
            extension: '',
            updatedAt: stat.mtime.toISOString(),
            children,
          });
        } else if (stat.isFile()) {
          out.push({
            path: rel,
            name: entry.name,
            kind: 'file',
            sizeBytes: stat.size,
            extension: path.posix.extname(entry.name).toLowerCase(),
            updatedAt: stat.mtime.toISOString(),
          });
        }
      }
      return out.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    };

    return walk(base, 0);
  }

  public async listFilesFlat(projectId: string, maxFiles = 180): Promise<BuilderFileEntry[]> {
    const tree = await this.listTree(projectId);
    const flat: BuilderFileEntry[] = [];
    const visit = (nodes: BuilderFileEntry[]) => {
      for (const node of nodes) {
        if (flat.length >= maxFiles) return;
        if (node.kind === 'file') {
          flat.push({ ...node, children: undefined });
        } else if (node.children) {
          visit(node.children);
        }
      }
    };
    visit(tree);
    return flat;
  }

  public async readFile(
    projectId: string,
    rawRelPath: string
  ): Promise<{ path: string; content: string; sizeBytes: number; updatedAt: string }> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const safeRel = sanitizeRelativePath(rawRelPath);
    if (!safeRel) throw new Error('Invalid or disallowed file path.');
    const target = this.resolveInsideWorkspace(base, safeRel);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('File not found.');
    }
    if (stat.size > MAX_TEXT_READ_BYTES) {
      throw new Error('File exceeds 512 KB editor limit.');
    }
    const content = await fs.readFile(target, 'utf-8');
    return { path: safeRel, content, sizeBytes: stat.size, updatedAt: stat.mtime.toISOString() };
  }

  public async writeFile(
    projectId: string,
    rawRelPath: string,
    content: string
  ): Promise<{ path: string; sizeBytes: number; updatedAt: string }> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const safeRel = sanitizeRelativePath(rawRelPath);
    if (!safeRel) throw new Error('Invalid or disallowed file path.');
    const sizeBytes = Buffer.byteLength(content, 'utf-8');
    if (sizeBytes > MAX_TEXT_WRITE_BYTES) {
      throw new Error('File exceeds 512 KB write limit.');
    }
    const target = this.resolveInsideWorkspace(base, safeRel);
    const existing = await fs.lstat(target).catch(() => null);
    if (existing && existing.isSymbolicLink()) {
      throw new Error('Writing through symlinks is forbidden.');
    }
    if (existing && existing.isDirectory()) {
      throw new Error('Target path is a folder.');
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf-8');
    const stat = await fs.stat(target);
    await this.updateProject(projectId, {});
    this.appendLog(projectId, 'info', `Saved ${safeRel} (${sizeBytes} B).`);
    return { path: safeRel, sizeBytes, updatedAt: stat.mtime.toISOString() };
  }

  public async createFolder(projectId: string, rawRelPath: string): Promise<{ path: string }> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const safeRel = sanitizeRelativePath(rawRelPath);
    if (!safeRel) throw new Error('Invalid or disallowed folder path.');
    const target = this.resolveInsideWorkspace(base, safeRel);
    await fs.mkdir(target, { recursive: true });
    await this.updateProject(projectId, {});
    this.appendLog(projectId, 'info', `Created folder ${safeRel}/.`);
    return { path: safeRel };
  }

  public async renameEntry(
    projectId: string,
    fromRel: string,
    toRel: string
  ): Promise<{ from: string; to: string }> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const safeFrom = sanitizeRelativePath(fromRel);
    const safeTo = sanitizeRelativePath(toRel);
    if (!safeFrom || !safeTo) throw new Error('Invalid source or destination path.');
    const src = this.resolveInsideWorkspace(base, safeFrom);
    const dest = this.resolveInsideWorkspace(base, safeTo);
    const srcStat = await fs.lstat(src).catch(() => null);
    if (!srcStat || srcStat.isSymbolicLink()) throw new Error('Source entry not found.');
    const destStat = await fs.lstat(dest).catch(() => null);
    if (destStat) throw new Error('Destination path already exists.');
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.rename(src, dest);
    await this.updateProject(projectId, {});
    this.appendLog(projectId, 'info', `Renamed ${safeFrom} → ${safeTo}.`);
    return { from: safeFrom, to: safeTo };
  }

  public async deleteEntry(projectId: string, rawRelPath: string): Promise<boolean> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const safeRel = sanitizeRelativePath(rawRelPath);
    if (!safeRel) throw new Error('Invalid path.');
    const target = this.resolveInsideWorkspace(base, safeRel);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat || stat.isSymbolicLink()) return false;
    await fs.rm(target, { recursive: true, force: true });
    await this.updateProject(projectId, {});
    this.appendLog(projectId, 'info', `Deleted ${safeRel}.`);
    return true;
  }

  public async uploadFile(
    projectId: string,
    dirRel: string,
    fileName: string,
    buffer: Buffer
  ): Promise<{ path: string; sizeBytes: number }> {
    if (buffer.byteLength === 0) throw new Error('Uploaded file is empty.');
    if (buffer.byteLength > MAX_UPLOAD_BYTES) throw new Error('Uploaded file exceeds 10 MB limit.');
    const baseName = path.posix.basename(fileName.replace(/\\/g, '/')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const combined = dirRel ? `${dirRel.replace(/^\/+|\/+$/g, '')}/${baseName}` : baseName;
    const safeRel = sanitizeRelativePath(combined);
    if (!safeRel) throw new Error('Invalid upload target path.');
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const target = this.resolveInsideWorkspace(base, safeRel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, buffer);
    await this.updateProject(projectId, {});
    this.appendLog(projectId, 'info', `Uploaded ${safeRel} (${buffer.byteLength} B).`);
    return { path: safeRel, sizeBytes: buffer.byteLength };
  }

  public async resolveDownloadPath(
    projectId: string,
    rawRelPath: string
  ): Promise<{ absolutePath: string; fileName: string } | null> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) return null;
    const safeRel = sanitizeRelativePath(rawRelPath);
    if (!safeRel) return null;
    const target = this.resolveInsideWorkspace(base, safeRel);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    return { absolutePath: target, fileName: path.basename(target) };
  }

  public async exportProjectBundle(projectId: string): Promise<{
    project: BuilderProjectRecord;
    exportedAt: string;
    fileCount: number;
    files: Array<{ path: string; content: string; sizeBytes: number }>;
  }> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Builder project not found.');
    const flat = await this.listFilesFlat(projectId, 200);
    const files: Array<{ path: string; content: string; sizeBytes: number }> = [];
    let totalBytes = 0;
    for (const f of flat) {
      if (f.sizeBytes > 256 * 1024 || totalBytes + f.sizeBytes > 4 * 1024 * 1024) continue;
      try {
        const read = await this.readFile(projectId, f.path);
        files.push({ path: read.path, content: read.content, sizeBytes: read.sizeBytes });
        totalBytes += read.sizeBytes;
      } catch {
        // skip unreadable/binary
      }
    }
    return {
      project,
      exportedAt: new Date().toISOString(),
      fileCount: files.length,
      files,
    };
  }

  public async searchFiles(projectId: string, query: string): Promise<BuilderSearchMatch[]> {
    const needle = query.trim().toLowerCase();
    if (!needle || needle.length < 2) return [];
    const flat = await this.listFilesFlat(projectId, 160);
    const matches: BuilderSearchMatch[] = [];

    for (const f of flat) {
      if (matches.length >= 100) break;
      if (f.sizeBytes > 256 * 1024) continue;
      try {
        const read = await this.readFile(projectId, f.path);
        const lines = read.content.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < 100; i += 1) {
          const idx = lines[i].toLowerCase().indexOf(needle);
          if (idx >= 0) {
            matches.push({
              path: f.path,
              line: i + 1,
              column: idx + 1,
              preview: lines[i].trim().slice(0, 180),
            });
          }
        }
      } catch {
        // skip unreadable
      }
    }
    return matches;
  }

  public async runDiagnostics(projectId: string): Promise<BuilderDiagnosticItem[]> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');
    const flat = await this.listFilesFlat(projectId, 60);
    const diagnostics: BuilderDiagnosticItem[] = [];

    for (const file of flat) {
      if (file.sizeBytes > 256 * 1024) continue;
      const ext = file.extension;
      if (ext === '.json') {
        try {
          const read = await this.readFile(projectId, file.path);
          JSON.parse(read.content);
        } catch (err) {
          diagnostics.push({
            path: file.path,
            line: 1,
            column: 1,
            severity: 'error',
            source: 'json-parser',
            message: err instanceof Error ? err.message : 'Invalid JSON syntax.',
          });
        }
      } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
        const target = this.resolveInsideWorkspace(base, file.path);
        try {
          await execFileAsync(process.execPath, ['--check', target], {
            cwd: base,
            env: buildSafeChildEnv(base),
            timeout: 4000,
            maxBuffer: 64 * 1024,
          });
        } catch (err: unknown) {
          const stderr = (err as { stderr?: string }).stderr ?? '';
          const lineMatch = stderr.match(/:(\d+)/);
          const firstLine = stderr
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => /SyntaxError|Error|Unexpected/i.test(l));
          diagnostics.push({
            path: file.path,
            line: lineMatch ? Number(lineMatch[1]) || 1 : 1,
            column: 1,
            severity: 'error',
            source: 'node --check',
            message: (firstLine || stderr.trim() || 'JavaScript syntax error.').slice(0, 220),
          });
        }
      } else if (ext === '.html' || ext === '.htm') {
        try {
          const read = await this.readFile(projectId, file.path);
          if (!/<\/?[a-z]/i.test(read.content)) {
            diagnostics.push({
              path: file.path,
              line: 1,
              column: 1,
              severity: 'warning',
              source: 'html-check',
              message: 'HTML file does not contain recognizable markup tags.',
            });
          }
        } catch {
          // ignore
        }
      }
    }

    return diagnostics;
  }

  private getHistoryPath(projectId: string): string {
    if (!isSafeProjectId(projectId)) throw new Error('Invalid project ID.');
    return path.join(this.historyDir, `${projectId}.json`);
  }

  public async getCommandHistory(projectId: string): Promise<BuilderCommandHistoryEntry[]> {
    const histPath = this.getHistoryPath(projectId);
    const { items } = await readJsonArraySafe<BuilderCommandHistoryEntry>(
      histPath,
      (v): v is BuilderCommandHistoryEntry =>
        Boolean(v && typeof v === 'object' && typeof (v as BuilderCommandHistoryEntry).command === 'string')
    );
    return items.slice(-MAX_HISTORY_ENTRIES).reverse();
  }

  private async appendCommandHistory(projectId: string, entry: BuilderCommandHistoryEntry): Promise<void> {
    const histPath = this.getHistoryPath(projectId);
    const { items } = await readJsonArraySafe<BuilderCommandHistoryEntry>(
      histPath,
      (v): v is BuilderCommandHistoryEntry =>
        Boolean(v && typeof v === 'object' && typeof (v as BuilderCommandHistoryEntry).command === 'string')
    );
    items.push(entry);
    if (items.length > MAX_HISTORY_ENTRIES) {
      items.splice(0, items.length - MAX_HISTORY_ENTRIES);
    }
    await writeJsonFileSafe(histPath, items);
  }

  public async executeCommand(projectId: string, rawCommand: string): Promise<BuilderCommandResult> {
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder project not found.');

    const executedAt = new Date().toISOString();
    const cwdLabel = `workspaces/projects/${projectId}`;
    const parsed = parseAllowedBuilderCommand(rawCommand);
    if (!parsed.ok) {
      const blocked: BuilderCommandResult = {
        command: rawCommand.trim(),
        exitCode: -1,
        stdout: '',
        stderr: parsed.reason,
        durationMs: 0,
        status: 'blocked',
        cwdLabel,
        executedAt,
        blockedReason: parsed.reason,
      };
      await this.appendCommandHistory(projectId, {
        id: `cmd_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
        command: blocked.command,
        exitCode: -1,
        status: 'blocked',
        durationMs: 0,
        executedAt,
      }).catch(() => {});
      this.appendLog(projectId, 'warn', `Blocked command "${blocked.command}": ${parsed.reason}`);
      return blocked;
    }

    const started = Date.now();
    let result: BuilderCommandResult;
    try {
      const { stdout, stderr } = await execFileAsync(parsed.bin, parsed.args, {
        cwd: base,
        env: buildSafeChildEnv(base),
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
      });
      result = {
        command: rawCommand.trim(),
        exitCode: 0,
        stdout: String(stdout ?? '').slice(0, MAX_OUTPUT_CHARS),
        stderr: String(stderr ?? '').slice(0, MAX_OUTPUT_CHARS),
        durationMs: Math.max(1, Date.now() - started),
        status: 'passed',
        cwdLabel,
        executedAt,
      };
    } catch (err: unknown) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const exitCode = typeof e.code === 'number' ? e.code : 1;
      result = {
        command: rawCommand.trim(),
        exitCode,
        stdout: String(e.stdout ?? '').slice(0, MAX_OUTPUT_CHARS),
        stderr: String(e.stderr ?? e.message ?? 'Command failed.').slice(0, MAX_OUTPUT_CHARS),
        durationMs: Math.max(1, Date.now() - started),
        status: 'failed',
        cwdLabel,
        executedAt,
      };
    }

    await this.appendCommandHistory(projectId, {
      id: `cmd_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
      command: result.command,
      exitCode: result.exitCode,
      status: result.status,
      durationMs: result.durationMs,
      executedAt,
    }).catch(() => {});

    if (parsed.category === 'test') {
      this.lastTestResults.set(projectId, result);
      await this.updateProject(projectId, {
        buildStatus: result.status === 'passed' ? 'verified_passing' : 'build_failed',
      });
    } else if (parsed.category === 'build') {
      this.lastBuildResults.set(projectId, result);
      await this.updateProject(projectId, {
        buildStatus: result.status === 'passed' ? 'verified_passing' : 'build_failed',
      });
    }

    this.appendLog(
      projectId,
      result.status === 'passed' ? 'info' : 'error',
      `$ ${result.command} → exit ${result.exitCode} (${result.durationMs}ms)`
    );
    return result;
  }

  public async getProjectMeta(projectId: string): Promise<BuilderProjectMeta> {
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Builder project not found.');
    const base = await this.resolveWorkspacePath(projectId);
    if (!base) throw new Error('Builder workspace directory not found.');

    // Dependencies from package.json
    let dependencies: BuilderProjectMeta['dependencies'] = {
      hasPackageJson: false,
      scripts: {},
      dependencies: {},
      devDependencies: {},
    };
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(base, 'package.json'), 'utf-8')) as {
        name?: string;
        version?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      dependencies = {
        hasPackageJson: true,
        name: pkg.name,
        version: pkg.version,
        scripts: pkg.scripts ?? {},
        dependencies: pkg.dependencies ?? {},
        devDependencies: pkg.devDependencies ?? {},
      };
    } catch {
      // No valid package.json
    }

    // Safe environment config keys ONLY (.env.example)
    const envConfig: BuilderEnvKeySummary[] = [];
    for (const candidate of ['.env.example', '.env.sample']) {
      try {
        const raw = await fs.readFile(path.join(base, candidate), 'utf-8');
        const keys: BuilderEnvKeySummary['keys'] = [];
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq <= 0) continue;
          const key = trimmed.slice(0, eq).trim();
          if (/^[A-Z0-9_]{1,64}$/i.test(key)) {
            keys.push({ key, hasDefault: trimmed.slice(eq + 1).trim().length > 0 });
          }
        }
        envConfig.push({ file: candidate, keys });
      } catch {
        // missing
      }
    }

    // Git status (read-only, only inside project workspace if .git exists)
    let git: BuilderGitStatus = {
      available: true,
      initialized: false,
      changes: [],
      summary: 'Git is not initialized in this project workspace.',
    };
    const hasGitDir = await fs.lstat(path.join(base, '.git')).then((s) => s.isDirectory()).catch(() => false);
    if (hasGitDir) {
      try {
        const { stdout } = await execFileAsync('git', ['status', '--short', '--branch'], {
          cwd: base,
          env: buildSafeChildEnv(base),
          timeout: 4000,
          maxBuffer: 64 * 1024,
        });
        const lines = stdout.split(/\r?\n/).filter(Boolean);
        const branchLine = lines[0]?.startsWith('## ') ? lines[0].slice(3).trim() : undefined;
        const changeLines = branchLine ? lines.slice(1) : lines;
        const changes = changeLines.slice(0, 50).map((l) => ({
          status: l.slice(0, 2).trim() || 'M',
          path: l.slice(3).trim(),
        }));
        git = {
          available: true,
          initialized: true,
          branch: branchLine,
          changes,
          summary: changes.length === 0 ? 'Working tree clean.' : `${changes.length} changed file(s).`,
        };
      } catch {
        git = {
          available: false,
          initialized: true,
          changes: [],
          summary: 'Git CLI unavailable in runtime.',
        };
      }
    }

    const diagnostics = await this.runDiagnostics(projectId).catch(() => []);
    return {
      projectId,
      rootPathLabel: `data/workspaces/projects/${projectId}/`,
      buildStatus: project.buildStatus,
      dependencies,
      envConfig,
      git,
      logs: [...(this.logs.get(projectId) ?? [])].reverse().slice(0, 60),
      diagnosticsCount: {
        errors: diagnostics.filter((d) => d.severity === 'error').length,
        warnings: diagnostics.filter((d) => d.severity === 'warning').length,
      },
      lastTestResult: this.lastTestResults.get(projectId),
      lastBuildResult: this.lastBuildResults.get(projectId),
    };
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(task);
    this.writeQueue = next.catch(() => {});
    return next;
  }
}
