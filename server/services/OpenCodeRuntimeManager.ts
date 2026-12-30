import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HostingCapabilitiesReport,
  OpenCodeApiProbeSummary,
  OpenCodeRuntimeEnvironment,
  OpenCodeRuntimeState,
  OpenCodeRuntimeStatus,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export const PINNED_OPENCODE_VERSION = '1.19.6';
const DEFAULT_MAX_AUTO_RESTARTS = 5;
const STARTUP_WAIT_TIMEOUT_MS = 15_000;
const HEALTH_PROBE_TIMEOUT_MS = 3_000;
const SHUTDOWN_GRACE_MS = 2_500;
const MIN_BACKOFF_MS = 750;
const MAX_BACKOFF_MS = 10_000;

export interface OpenCodeRuntimeManagerOptions {
  rootDir: string;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  autoRestart?: boolean;
  maxAutoRestarts?: number;
  fetchFn?: typeof fetch;
  cliPathOverride?: string;
}

interface ResolvedBinary {
  binPath: string;
  source: 'pinned_dependency' | 'cached' | 'env_cli_path';
}

function detectEnvKind(env: NodeJS.ProcessEnv): OpenCodeRuntimeEnvironment {
  if (env.K_SERVICE?.startsWith('ais-') || env.AIS_ENV) {
    return 'ai-studio-preview';
  }
  if (env.K_SERVICE) {
    return 'cloud-run';
  }
  if (env.CLOUD_SHELL === 'true' || env.DEVSHELL_PROJECT_ID) {
    return 'cloud-shell';
  }
  return 'local';
}

function getPlatformBinaryPackage(): string | null {
  const { platform, arch } = process;
  if (platform === 'linux' && arch === 'x64') return 'opencode-linux-x64';
  if (platform === 'linux' && arch === 'arm64') return 'opencode-linux-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'opencode-darwin-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'opencode-darwin-arm64';
  if (platform === 'win32' && arch === 'x64') return 'opencode-windows-x64';
  if (platform === 'win32' && arch === 'arm64') return 'opencode-windows-arm64';
  return null;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await fs.access(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        server.close(() => reject(new Error('Failed to allocate loopback port.')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function redactRuntimeText(input: string, secrets: string[]): string {
  let out = input;
  for (const s of secrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED_SECRET]');
    }
  }
  return out
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '[REDACTED_SECRET]')
    .slice(0, 400);
}

function emptyApiProbes(): OpenCodeApiProbeSummary {
  return {
    globalHealth: false,
    session: false,
    config: false,
    provider: false,
    apiInfo: 'unreachable',
    unauthenticatedRejected: false,
  };
}

function isCompatibleOpenCodeVersion(version: string | undefined): boolean {
  if (!version) return false;
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 1;
}

export class OpenCodeRuntimeManager {
  private readonly rootDir: string;
  private readonly dataDir: string;
  private readonly runtimeHomeDir: string;
  private readonly binaryCacheDir: string;
  private readonly targetEnv: NodeJS.ProcessEnv;
  private readonly autoRestart: boolean;
  private readonly maxAutoRestarts: number;
  private readonly fetchFn: typeof fetch;
  private readonly cliPathOverride?: string;

  private state: OpenCodeRuntimeState = 'stopped';
  private child: ChildProcess | null = null;
  private startPromise: Promise<OpenCodeRuntimeStatus> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;

  private resolvedBinary: ResolvedBinary | null = null;
  private binaryVersion: string | undefined;
  private activePort: number | undefined;
  private activeServerUrl: string | undefined;
  private internalPassword: string;
  private credentialRotatedAt: string | undefined;
  private lastStartedAt: string | undefined;
  private lastHealthCheckAt: string | undefined;
  private lastError: string | undefined;
  private lastOpenRouterProviderConnected = false;
  private lastApiProbes: OpenCodeApiProbeSummary = emptyApiProbes();
  private lastHostingReport: HostingCapabilitiesReport | null = null;
  private restartCount = 0;
  private stderrTail = '';
  private lastSyncedOpenRouterKeyHash = '';
  private openRouterModel: string | undefined;
  private openRouterConfigWritten = false;
  private lastNativeCatalogFreeCount = 0;
  private lastNativeCatalogToolcallFreeCount = 0;
  private lastNativeFreeToolModels: Array<{ id: string; context: number; name: string }> = [];

  constructor(options: OpenCodeRuntimeManagerOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.dataDir = path.resolve(options.dataDir);
    this.runtimeHomeDir = path.join(this.dataDir, 'opencode-runtime');
    this.binaryCacheDir = path.join(
      this.runtimeHomeDir,
      'bin',
      `${process.platform}-${process.arch}`
    );
    this.targetEnv = options.env ?? process.env;
    this.autoRestart = options.autoRestart ?? true;
    this.maxAutoRestarts = options.maxAutoRestarts ?? DEFAULT_MAX_AUTO_RESTARTS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.cliPathOverride = options.cliPathOverride;
    // Generate a cryptographically strong internal password strictly in memory
    this.internalPassword = crypto.randomBytes(32).toString('base64url');
  }

  private isExternalUrlConfigured(): boolean {
    const raw = (this.targetEnv.OPENCODE_SERVER_URL ?? '').trim();
    return raw.length > 0;
  }

  private isInternalRuntimeDisabled(): boolean {
    const raw = (this.targetEnv.OPENCODE_INTERNAL_RUNTIME ?? '').trim().toLowerCase();
    if (raw === 'false' || raw === '0' || raw === 'off') return true;
    return false;
  }

  private healthMonitorTimer: ReturnType<typeof setInterval> | null = null;

  private ensureHealthMonitor(): void {
    if (this.healthMonitorTimer || this.shuttingDown) return;
    this.healthMonitorTimer = setInterval(() => {
      if (this.shuttingDown || this.isExternalUrlConfigured() || this.isInternalRuntimeDisabled()) {
        return;
      }
      if (this.state === 'running' && this.child && this.child.exitCode === null) {
        void this.probeRunningServer()
          .then((probes) => {
            if (!probes.globalHealth && !this.shuttingDown && this.state === 'running') {
              this.state = 'crashed';
              this.lastError = 'Internal OpenCode health check failed; scheduling recovery.';
              void this.killChildProcess().then(() => this.scheduleAutoRestart());
            }
          })
          .catch(() => {});
      }
    }, 30_000);
    this.healthMonitorTimer.unref?.();
  }

  private getActiveSecrets(): string[] {
    return [
      this.internalPassword,
      this.targetEnv.OPENROUTER_API_KEY ?? '',
      this.targetEnv.OPENCODE_PASSWORD ?? '',
      this.targetEnv.TERMINAL_ACCESS_TOKEN ?? '',
    ].filter(Boolean);
  }

  private hashKey(key: string | undefined): string {
    if (!key || !key.trim()) return '';
    return crypto.createHash('sha256').update(key.trim()).digest('hex').slice(0, 16);
  }

  /**
   * Returns connection details for backend-internal OpenCodeService calls.
   * Never exposed directly to frontend responses.
   */
  public getManagedConnection(): {
    active: boolean;
    serverUrl?: string;
    password?: string;
    cliPath?: string;
    version?: string;
    openRouterProviderConnected: boolean;
    openRouterModel?: string;
  } {
    const active =
      this.state === 'running' &&
      Boolean(this.activeServerUrl) &&
      Boolean(this.internalPassword);
    return {
      active,
      ...(active ? { serverUrl: this.activeServerUrl, password: this.internalPassword } : {}),
      ...(this.resolvedBinary ? { cliPath: this.resolvedBinary.binPath } : {}),
      ...(this.binaryVersion ? { version: this.binaryVersion } : {}),
      openRouterProviderConnected: this.lastOpenRouterProviderConnected,
      ...(this.openRouterModel ? { openRouterModel: this.openRouterModel } : {}),
    };
  }

  public getConfiguredOpenRouterModel(): string | undefined {
    return this.openRouterModel;
  }

  /**
   * Formats a verified OpenRouter model ID into OpenCode's native provider/model format.
   * Rejects empty values and accidental secret strings.
   */
  public static formatOpenCodeModelId(rawModelId: string | undefined): string | undefined {
    const trimmed = (rawModelId ?? '').trim();
    if (!trimmed || trimmed.length > 160) return undefined;
    if (/^sk-or-v1-|^Bearer\s+/i.test(trimmed)) return undefined;
    const lowered = trimmed.toLowerCase();
    if (lowered === 'auto' || lowered === 'openrouter/auto') return undefined;
    if (trimmed.startsWith('openrouter/')) return trimmed;
    return `openrouter/${trimmed}`;
  }

  /**
   * Splits a model identifier into OpenCode's native `{ providerID, modelID }` structure.
   * Rejects empty strings, "auto", "openrouter/auto", and accidental secret tokens.
   */
  public static splitOpenCodeModelRef(
    rawModelId: string | undefined
  ): { providerID: string; modelID: string } | undefined {
    const trimmed = (rawModelId ?? '').trim();
    if (!trimmed || trimmed.length > 160) return undefined;
    if (/^sk-or-v1-|^Bearer\s+/i.test(trimmed)) return undefined;
    const lowered = trimmed.toLowerCase();
    if (lowered === 'auto' || lowered === 'openrouter/auto') return undefined;
    if (trimmed.startsWith('openrouter/')) {
      const modelID = trimmed.slice('openrouter/'.length).trim();
      if (!modelID || modelID.toLowerCase() === 'auto') return undefined;
      return { providerID: 'openrouter', modelID };
    }
    return { providerID: 'openrouter', modelID: trimmed };
  }

  public getVerifiedFreeNativeModels(): Array<{ id: string; context: number; name: string }> {
    return [...this.lastNativeFreeToolModels];
  }

  /**
   * Selects a verified zero-cost (`input: 0, output: 0`) tool-calling model from
   * OpenCode's own native `/provider` OpenRouter catalog, never falling back to a paid default.
   */
  public selectVerifiedFreeOpenRouterModel(): string | undefined {
    if (this.lastNativeFreeToolModels.length === 0) return undefined;
    // Prefer largest context window among concrete verified zero-cost tool-calling models
    // (skip meta-routers like "openrouter/auto" which could route to paid models).
    const sorted = [...this.lastNativeFreeToolModels].sort((a, b) => b.context - a.context);
    for (const candidate of sorted) {
      const formatted = OpenCodeRuntimeManager.formatOpenCodeModelId(candidate.id);
      if (formatted) return formatted;
    }
    return undefined;
  }

  private async writeManagedOpenCodeConfig(): Promise<void> {
    const configDir = path.join(this.runtimeHomeDir, 'config', 'opencode');
    const configPath = path.join(configDir, 'opencode.jsonc');
    await fs.mkdir(configDir, { recursive: true });

    const explicitEnvModel = OpenCodeRuntimeManager.formatOpenCodeModelId(
      this.targetEnv.OPENCODE_MODEL
    );
    const effectiveModel = explicitEnvModel ?? this.openRouterModel;
    const hasOpenRouterKey = Boolean((this.targetEnv.OPENROUTER_API_KEY ?? '').trim());

    // Reference OPENROUTER_API_KEY via OpenCode's native env substitution syntax so
    // the raw secret is NEVER written to disk in opencode.jsonc or any project file.
    // Global permissions stay restrictive; per-session rulesets unlock native workspace
    // edits solely for isolated Builder project sessions.
    const config: Record<string, unknown> = {
      $schema: 'https://opencode.ai/config.json',
      permission: {
        edit: 'ask',
        bash: 'deny',
        webfetch: 'deny',
        external_directory: 'deny',
      },
      provider: {
        openrouter: {
          options: {
            ...(hasOpenRouterKey ? { apiKey: '{env:OPENROUTER_API_KEY}' } : {}),
          },
        },
      },
    };
    if (effectiveModel) {
      config.model = effectiveModel;
      config.small_model = effectiveModel;
    }

    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    this.openRouterConfigWritten = true;
    this.openRouterModel = effectiveModel;
  }

  /**
   * Dynamically configures OpenCode's native OpenRouter coding model without user file edits.
   * Restarts the managed server only if the active model changed while running.
   */
  public async configureOpenRouterModel(
    rawModelId: string | undefined,
    options?: { restartIfRunning?: boolean }
  ): Promise<boolean> {
    const formatted = OpenCodeRuntimeManager.formatOpenCodeModelId(rawModelId);
    if (!formatted) return false;
    const changed = formatted !== this.openRouterModel;
    this.openRouterModel = formatted;
    await this.writeManagedOpenCodeConfig().catch(() => {});
    if (
      changed &&
      (options?.restartIfRunning ?? false) &&
      this.state === 'running' &&
      !this.isExternalUrlConfigured()
    ) {
      await this.restart().catch(() => {});
    }
    return changed;
  }

  public async probeHostingCapabilities(): Promise<HostingCapabilitiesReport> {
    const runtimeEnvironment = detectEnvKind(this.targetEnv);
    const missingCapabilities: string[] = [];

    // 1. Node child process check
    let childOk = false;
    let childDetail: string;
    try {
      const { stdout } = await execFileAsync(process.execPath, ['-e', 'console.log("ok")'], {
        timeout: 3_000,
        shell: false,
      });
      childOk = stdout.trim() === 'ok';
      childDetail = childOk
        ? `Node.js child_process active (${process.version}).`
        : 'Unexpected child process output.';
    } catch (err) {
      childDetail = err instanceof Error ? err.message : 'Child process execution blocked.';
    }
    if (!childOk) missingCapabilities.push('Node.js child processes');

    // 2. Native binary detection & execution
    const bin = await this.resolveNativeBinary();
    let nativeOk = false;
    let nativeDetail = 'Pinned OpenCode native executable not found.';
    if (bin) {
      const ver = await this.verifyBinaryVersion(bin.binPath);
      if (ver) {
        nativeOk = true;
        nativeDetail = `Native OpenCode binary verified (${ver}) via ${bin.source}.`;
      } else {
        nativeDetail = `Found ${bin.source} binary, but execution verification failed.`;
      }
    }
    if (!nativeOk) missingCapabilities.push('Native OpenCode binary execution');

    // 3. Persistent writable storage check
    let storageOk = false;
    let storageDetail: string;
    const probeFile = path.join(this.dataDir, `.b345t_storage_probe_${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fs.mkdir(this.dataDir, { recursive: true });
      await fs.writeFile(probeFile, 'ok', 'utf-8');
      const readBack = await fs.readFile(probeFile, 'utf-8');
      await fs.unlink(probeFile);
      storageOk = readBack === 'ok';
      storageDetail = storageOk
        ? runtimeEnvironment === 'ai-studio-preview'
          ? 'Writable container storage detected (note: preview filesystem may reset on container recycle).'
          : 'Writable persistent workspace storage verified.'
        : 'Storage read-back mismatch.';
    } catch (err) {
      storageDetail = err instanceof Error ? err.message : 'Unable to write to DATA_DIR.';
      await fs.unlink(probeFile).catch(() => {});
    }
    if (!storageOk) missingCapabilities.push('Writable workspace storage');

    // 4. Loopback preview port binding
    let previewOk = false;
    let previewDetail: string;
    try {
      const port = await allocateLoopbackPort();
      previewOk = port > 0;
      previewDetail = `Loopback preview port binding supported (tested 127.0.0.1:${port}) via same-origin proxy.`;
    } catch (err) {
      previewDetail = err instanceof Error ? err.message : 'Loopback port binding failed.';
    }
    if (!previewOk) missingCapabilities.push('Preview loopback ports');

    // 5. Background processes & restart recovery
    const bgOk = childOk && nativeOk;
    const bgDetail = bgOk
      ? 'Managed background OpenCode subprocess supported within this Node.js runtime.'
      : 'Requires child process and native binary support.';
    const restartOk = childOk;
    const restartDetail = restartOk
      ? 'Automatic crash detection and bounded exponential-backoff restarts available.'
      : 'Cannot recover child processes without spawn support.';

    const allRequiredSupported = missingCapabilities.length === 0;
    const recommendedAlternative = allRequiredSupported
      ? undefined
      : 'Use a free Linux VPS/container host with Node.js 20+, writable disk, and outbound HTTPS (e.g., Oracle Cloud Always Free VM, Hugging Face Spaces Docker, or a local Docker container) — no paid Cloud Run required.';

    this.lastHostingReport = {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      runtimeEnvironment,
      childProcesses: { supported: childOk, detail: childDetail },
      nativeBinaryExecution: { supported: nativeOk, detail: nativeDetail },
      persistentStorage: { supported: storageOk, detail: storageDetail },
      backgroundProcesses: { supported: bgOk, detail: bgDetail },
      workspaceConfinement: {
        supported: storageOk,
        detail: 'Path normalization, symlink rejection, secret stripping, and restricted bash/webfetch permissions enforced.',
      },
      previewProxy: { supported: previewOk, detail: previewDetail },
      restartRecovery: { supported: restartOk, detail: restartDetail },
      allRequiredSupported,
      missingCapabilities,
      ...(recommendedAlternative ? { recommendedAlternative } : {}),
      checkedAt: new Date().toISOString(),
    };
    return this.lastHostingReport;
  }

  private async resolveNativeBinary(): Promise<ResolvedBinary | null> {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const candidates: Array<{ path: string; source: ResolvedBinary['source'] }> = [];

    const explicitCli = (this.cliPathOverride ?? this.targetEnv.OPENCODE_CLI_PATH ?? '').trim();
    if (explicitCli) {
      candidates.push({ path: explicitCli, source: 'env_cli_path' });
    }

    // 1. Pinned platform-specific optional dependency installed by npm
    const platformPkg = getPlatformBinaryPackage();
    if (platformPkg) {
      candidates.push({
        path: path.join(this.rootDir, 'node_modules', platformPkg, 'bin', `opencode${ext}`),
        source: 'pinned_dependency',
      });
    }

    // 2. Pinned wrapper package bin inside node_modules
    candidates.push({
      path: path.join(this.rootDir, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
      source: 'pinned_dependency',
    });
    candidates.push({
      path: path.join(this.rootDir, 'node_modules', '.bin', `opencode${ext}`),
      source: 'pinned_dependency',
    });

    // 3. Cached binary inside DATA_DIR/opencode-runtime/bin
    candidates.push({
      path: path.join(this.binaryCacheDir, `opencode${ext}`),
      source: 'cached',
    });

    for (const candidate of candidates) {
      if (await isExecutableFile(candidate.path)) {
        return { binPath: candidate.path, source: candidate.source };
      }
    }
    return null;
  }

  private async verifyBinaryVersion(binPath: string): Promise<string | null> {
    try {
      const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
        cwd: this.rootDir,
        env: this.buildSanitizedSpawnEnv(),
        timeout: 8_000,
        maxBuffer: 128 * 1024,
        shell: false,
      });
      const text = (stdout || stderr || '').trim().split('\n')[0]?.trim() ?? '';
      return text ? text.slice(0, 48) : null;
    } catch {
      return null;
    }
  }

  private buildSanitizedSpawnEnv(): Record<string, string> {
    const safe: Record<string, string> = {};
    for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'NODE_ENV']) {
      const val = this.targetEnv[key];
      if (typeof val === 'string' && val.length > 0) {
        safe[key] = val;
      }
    }
    // Isolate OpenCode runtime state & cache cleanly under DATA_DIR/opencode-runtime
    const homeDir = path.join(this.runtimeHomeDir, 'home');
    safe.HOME = homeDir;
    safe.XDG_DATA_HOME = path.join(this.runtimeHomeDir, 'data');
    safe.XDG_CONFIG_HOME = path.join(this.runtimeHomeDir, 'config');
    safe.XDG_STATE_HOME = path.join(this.runtimeHomeDir, 'state');
    safe.XDG_CACHE_HOME = path.join(this.runtimeHomeDir, 'cache');

    // Enforce HTTP Basic Auth with internal auto-generated credential
    safe.OPENCODE_SERVER_USERNAME = 'opencode';
    safe.OPENCODE_SERVER_PASSWORD = this.internalPassword;

    // Enforce workspace safety permissions (no unrestricted shell execution or external web fetch)
    safe.OPENCODE_PERMISSION = JSON.stringify({
      edit: 'ask',
      bash: 'deny',
      webfetch: 'deny',
    });

    // Pass OpenRouter API key only (zero duplicate AI provider key required!)
    const openRouterKey = (this.targetEnv.OPENROUTER_API_KEY ?? '').trim();
    if (openRouterKey) {
      safe.OPENROUTER_API_KEY = openRouterKey;
    }

    // Never inherit NODE_TEST_CONTEXT so nested checks run cleanly
    delete safe.NODE_TEST_CONTEXT;
    return safe;
  }

  private async ensureRuntimeDirectories(): Promise<void> {
    await Promise.all([
      fs.mkdir(path.join(this.runtimeHomeDir, 'home'), { recursive: true }),
      fs.mkdir(path.join(this.runtimeHomeDir, 'data'), { recursive: true }),
      fs.mkdir(path.join(this.runtimeHomeDir, 'config'), { recursive: true }),
      fs.mkdir(path.join(this.runtimeHomeDir, 'state'), { recursive: true }),
      fs.mkdir(path.join(this.runtimeHomeDir, 'cache'), { recursive: true }),
      fs.mkdir(path.join(this.dataDir, 'workspaces'), { recursive: true }),
    ]);
    await this.writeManagedOpenCodeConfig().catch(() => {});
  }

  public async start(): Promise<OpenCodeRuntimeStatus> {
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<OpenCodeRuntimeStatus> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.shuttingDown = false;

    if (this.isExternalUrlConfigured()) {
      this.state = 'external';
      this.lastError = undefined;
      return this.getStatus(false);
    }

    if (this.isInternalRuntimeDisabled()) {
      this.state = 'stopped';
      this.lastError = undefined;
      return this.getStatus(false);
    }

    // Already running & healthy — never spawn duplicate processes
    if (this.child && this.child.exitCode === null && this.state === 'running') {
      const ok = await this.probeRunningServer();
      if (ok.globalHealth) {
        return this.getStatus(false);
      }
    }

    this.state = 'bootstrapping';
    await this.ensureRuntimeDirectories();
    const resolved = await this.resolveNativeBinary();
    if (!resolved) {
      this.resolvedBinary = null;
      this.binaryVersion = undefined;
      this.state = 'not_installed';
      this.lastError = `OpenCode native CLI binary (${PINNED_OPENCODE_VERSION}) was not found in node_modules or cache. Run npm install to install the pinned opencode-ai dependency.`;
      return this.getStatus(false);
    }

    const version = await this.verifyBinaryVersion(resolved.binPath);
    if (!version) {
      this.resolvedBinary = resolved;
      this.binaryVersion = undefined;
      this.state = 'unavailable';
      this.lastError = `Detected OpenCode binary at ${resolved.source}, but running --version failed. Native binary execution may be restricted by the hosting environment.`;
      return this.getStatus(false);
    }

    this.resolvedBinary = resolved;
    this.binaryVersion = version;

    // Cache binary metadata (avoid duplicating the 200MB binary inside DATA_DIR when already in node_modules)
    await fs
      .writeFile(
        path.join(this.runtimeHomeDir, 'binary-manifest.json'),
        JSON.stringify(
          {
            version,
            source: resolved.source,
            platform: process.platform,
            arch: process.arch,
            verifiedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf-8'
      )
      .catch(() => {});

    // Stop any stale managed child before launching a fresh one
    await this.killChildProcess();

    let port: number;
    try {
      port = await allocateLoopbackPort();
    } catch (err) {
      this.state = 'unavailable';
      this.lastError =
        err instanceof Error ? err.message : 'Unable to allocate local loopback port for OpenCode.';
      return this.getStatus(false);
    }

    this.state = 'starting';
    this.activePort = port;
    this.activeServerUrl = `http://127.0.0.1:${port}`;
    this.stderrTail = '';
    this.lastError = undefined;
    this.lastSyncedOpenRouterKeyHash = this.hashKey(this.targetEnv.OPENROUTER_API_KEY);

    if (this.shuttingDown) {
      this.state = 'stopped';
      return this.getStatus(false);
    }

    const workspaceCwd = path.join(this.dataDir, 'workspaces');
    const child = spawn(
      resolved.binPath,
      ['serve', '--pure', '--hostname', '127.0.0.1', '--port', String(port)],
      {
        cwd: workspaceCwd,
        env: this.buildSanitizedSpawnEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      }
    );

    this.child = child;
    this.lastStartedAt = new Date().toISOString();

    child.stdout?.on('data', () => {
      // Discard verbose stdout logs to prevent memory bloat and secret leaks
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = redactRuntimeText(chunk.toString('utf-8'), this.getActiveSecrets());
      this.stderrTail = `${this.stderrTail}\n${text}`.slice(-1200).trim();
    });

    child.once('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.state = 'crashed';
      this.lastError = redactRuntimeText(err.message, this.getActiveSecrets());
      this.lastApiProbes = emptyApiProbes();
      this.lastOpenRouterProviderConnected = false;
      this.scheduleAutoRestart();
    });

    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.lastApiProbes = emptyApiProbes();
      this.lastOpenRouterProviderConnected = false;
      if (this.shuttingDown || this.state === 'stopping') {
        this.state = 'stopped';
        return;
      }
      this.state = 'crashed';
      this.lastError = `OpenCode server exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
        this.stderrTail ? `: ${this.stderrTail.slice(-200)}` : ''
      }`;
      this.scheduleAutoRestart();
    });

    // Wait for real HTTP health response (JSON { healthy: true })
    const deadline = Date.now() + STARTUP_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.child !== child || child.exitCode !== null) {
        break;
      }
      const probes = await this.probeRunningServer();
      if (probes.globalHealth) {
        this.state = 'running';
        this.lastError = undefined;
        this.ensureHealthMonitor();
        return this.getStatus(false);
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    const reason =
      this.lastError ||
      'OpenCode server did not pass /global/health within startup timeout.';
    await this.killChildProcess();
    this.state = 'crashed';
    this.lastError = reason;

    return this.getStatus(false);
  }

  private scheduleAutoRestart(): void {
    if (!this.autoRestart || this.shuttingDown) return;
    if (this.restartCount >= this.maxAutoRestarts) {
      this.lastError = `${this.lastError ?? 'OpenCode server crashed.'} Reached max auto-restart limit (${this.maxAutoRestarts}).`;
      return;
    }
    this.restartCount += 1;
    const delay = Math.min(MIN_BACKOFF_MS * 2 ** (this.restartCount - 1), MAX_BACKOFF_MS);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.shuttingDown) {
        void this.start().catch(() => {});
      }
    }, delay);
    this.restartTimer.unref?.();
  }

  private async probeRunningServer(): Promise<OpenCodeApiProbeSummary> {
    const probes = emptyApiProbes();
    const baseUrl = this.activeServerUrl;
    if (!baseUrl) {
      this.lastApiProbes = probes;
      this.lastOpenRouterProviderConnected = false;
      this.lastHealthCheckAt = new Date().toISOString();
      return probes;
    }

    const authHeader = `Basic ${Buffer.from(`opencode:${this.internalPassword}`).toString('base64')}`;

    // 1. Authenticated /global/health FIRST (MUST be JSON { healthy: true })
    try {
      const health = await this.fetchFn(`${baseUrl}/global/health`, {
        method: 'GET',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      });
      probes.globalHealthStatus = health.status;
      const ctype = (health.headers.get('content-type') ?? '').toLowerCase();
      if (health.ok && ctype.includes('application/json')) {
        const json = (await health.json()) as { healthy?: unknown; version?: unknown };
        probes.globalHealth = json.healthy === true;
        if (typeof json.version === 'string' && json.version.trim()) {
          this.binaryVersion = json.version.trim();
        }
      }
    } catch {
      probes.globalHealth = false;
    }

    if (!probes.globalHealth) {
      this.lastApiProbes = probes;
      this.lastOpenRouterProviderConnected = false;
      this.lastHealthCheckAt = new Date().toISOString();
      return probes;
    }

    // 2. Now that server is confirmed listening, probe unauthenticated rejection,
    //    /session, /config, /provider, and /api/info in parallel
    await Promise.all([
      (async () => {
        try {
          const unauth = await this.fetchFn(`${baseUrl}/global/health`, {
            method: 'GET',
            signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
          });
          probes.unauthenticatedRejected = unauth.status === 401 || unauth.status === 403;
        } catch {
          probes.unauthenticatedRejected = false;
        }
      })(),
      (async () => {
        try {
          const r = await this.fetchFn(`${baseUrl}/session`, {
            method: 'GET',
            headers: { Authorization: authHeader },
            signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
          });
          const ctype = (r.headers.get('content-type') ?? '').toLowerCase();
          probes.session = r.ok && ctype.includes('application/json');
        } catch {
          probes.session = false;
        }
      })(),
      (async () => {
        try {
          const r = await this.fetchFn(`${baseUrl}/config`, {
            method: 'GET',
            headers: { Authorization: authHeader },
            signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
          });
          const ctype = (r.headers.get('content-type') ?? '').toLowerCase();
          probes.config = r.ok && ctype.includes('application/json');
        } catch {
          probes.config = false;
        }
      })(),
      (async () => {
        try {
          const r = await this.fetchFn(`${baseUrl}/provider`, {
            method: 'GET',
            headers: { Authorization: authHeader },
            signal: AbortSignal.timeout(10_000),
          });
          const ctype = (r.headers.get('content-type') ?? '').toLowerCase();
          if (r.ok && ctype.includes('application/json')) {
            probes.provider = true;
            const json = (await r.json()) as {
              connected?: unknown;
              all?: Array<{
                id?: unknown;
                models?: Record<
                  string,
                  {
                    name?: unknown;
                    status?: unknown;
                    cost?: { input?: unknown; output?: unknown };
                    limit?: { context?: unknown };
                    capabilities?: { toolcall?: unknown };
                    tool_call?: unknown;
                  }
                >;
              }>;
            };
            const connectedList = Array.isArray(json.connected)
              ? json.connected.filter((item): item is string => typeof item === 'string')
              : [];
            this.lastOpenRouterProviderConnected =
              Boolean((this.targetEnv.OPENROUTER_API_KEY ?? '').trim()) &&
              connectedList.includes('openrouter');

            // Discover verified zero-cost OpenRouter models from OpenCode's own native catalog
            const orProvider = Array.isArray(json.all)
              ? json.all.find((p) => p?.id === 'openrouter')
              : undefined;
            if (orProvider?.models && typeof orProvider.models === 'object') {
              let freeCount = 0;
              const freeToolModels: Array<{ id: string; context: number; name: string }> = [];
              for (const [modelId, meta] of Object.entries(orProvider.models)) {
                if (!meta || meta.status === 'deprecated') continue;
                const loweredId = modelId.toLowerCase();
                if (loweredId === 'auto' || loweredId === 'openrouter/auto') continue;
                const inputCost = meta.cost?.input;
                const outputCost = meta.cost?.output;
                if (inputCost === 0 && outputCost === 0) {
                  freeCount += 1;
                  if (meta.capabilities?.toolcall === true || meta.tool_call === true) {
                    freeToolModels.push({
                      id: modelId,
                      context: typeof meta.limit?.context === 'number' ? meta.limit.context : 0,
                      name: typeof meta.name === 'string' ? meta.name : modelId,
                    });
                  }
                }
              }
              this.lastNativeCatalogFreeCount = freeCount;
              this.lastNativeCatalogToolcallFreeCount = freeToolModels.length;
              this.lastNativeFreeToolModels = freeToolModels;
            }
          } else {
            this.lastOpenRouterProviderConnected = false;
          }
        } catch {
          probes.provider = false;
          this.lastOpenRouterProviderConnected = false;
        }
      })(),
      (async () => {
        try {
          const r = await this.fetchFn(`${baseUrl}/api/info`, {
            method: 'GET',
            headers: { Authorization: authHeader },
            signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
          });
          const ctype = (r.headers.get('content-type') ?? '').toLowerCase();
          if (r.ok && ctype.includes('application/json')) {
            probes.apiInfo = 'json';
          } else if (r.ok && ctype.includes('text/html')) {
            probes.apiInfo = 'html_spa';
          } else {
            probes.apiInfo = 'unreachable';
          }
        } catch {
          probes.apiInfo = 'unreachable';
        }
      })(),
    ]);

    this.lastApiProbes = probes;
    this.lastHealthCheckAt = new Date().toISOString();
    return probes;
  }

  public async rotateCredentials(): Promise<OpenCodeRuntimeStatus> {
    this.internalPassword = crypto.randomBytes(32).toString('base64url');
    this.credentialRotatedAt = new Date().toISOString();
    if (this.isExternalUrlConfigured() || this.isInternalRuntimeDisabled()) {
      return this.getStatus(false);
    }
    return this.restart();
  }

  /**
   * Restarts managed OpenCode server cleanly when backend OPENROUTER_API_KEY changes
   * so OpenCode immediately inherits the updated key with zero duplicate user input.
   */
  public async syncEnvironment(): Promise<OpenCodeRuntimeStatus> {
    const nextHash = this.hashKey(this.targetEnv.OPENROUTER_API_KEY);
    if (nextHash !== this.lastSyncedOpenRouterKeyHash) {
      if (this.state === 'running' && !this.isExternalUrlConfigured()) {
        return this.restart();
      }
      this.lastSyncedOpenRouterKeyHash = nextHash;
    }
    return this.getStatus(false);
  }

  public async restart(): Promise<OpenCodeRuntimeStatus> {
    this.restartCount = 0;
    await this.killChildProcess();
    this.state = 'stopped';
    return this.start();
  }

  private async killChildProcess(): Promise<void> {
    const proc = this.child;
    this.child = null;
    if (!proc || proc.exitCode !== null) return;

    this.state = 'stopping';
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore already exited
        }
        resolve();
      }, SHUTDOWN_GRACE_MS);

      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });

      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.healthMonitorTimer) {
      clearInterval(this.healthMonitorTimer);
      this.healthMonitorTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    await this.killChildProcess();
    this.state = 'stopped';
  }

  public async getStatus(forceProbe = false): Promise<OpenCodeRuntimeStatus> {
    if (!this.lastHostingReport || forceProbe) {
      await this.probeHostingCapabilities();
    }

    if (forceProbe && this.state === 'running' && this.child && this.child.exitCode === null) {
      const probes = await this.probeRunningServer();
      if (!probes.globalHealth) {
        this.state = 'crashed';
        this.lastError = 'Managed OpenCode server failed live /global/health probe.';
      }
    }

    const managedInternally = !this.isExternalUrlConfigured() && !this.isInternalRuntimeDisabled();
    const apiCompatible =
      this.lastApiProbes.globalHealth &&
      this.lastApiProbes.session &&
      this.lastApiProbes.config;

    let reason: string;
    if (this.state === 'external') {
      reason = 'External OPENCODE_SERVER_URL is configured; internal runtime manager is standing by.';
    } else if (this.state === 'running' && apiCompatible) {
      reason = `Internal OpenCode v${this.binaryVersion ?? 'unknown'} server is running locally on 127.0.0.1:${this.activePort} with auto-generated HTTP Basic Auth.${
        this.lastOpenRouterProviderConnected
          ? ' OpenRouter provider connected automatically.'
          : ' Waiting for OPENROUTER_API_KEY in backend settings to connect OpenRouter provider.'
      }`;
    } else if (this.state === 'running') {
      reason = `Internal OpenCode server responded on 127.0.0.1:${this.activePort}, waiting for full API compatibility verification.`;
    } else if (this.state === 'starting' || this.state === 'bootstrapping') {
      reason = 'Starting internal OpenCode runtime...';
    } else if (this.state === 'not_installed') {
      reason = this.lastError ?? 'Pinned opencode-ai native binary is not installed.';
    } else if (this.state === 'crashed' || this.state === 'unavailable') {
      reason = this.lastError ?? 'Internal OpenCode runtime is currently unavailable.';
    } else {
      reason = 'Internal OpenCode runtime is stopped.';
    }

    return {
      state: this.state,
      managedInternally,
      installed: Boolean(this.resolvedBinary && this.binaryVersion),
      binarySource: this.resolvedBinary?.source ?? 'missing',
      ...(this.binaryVersion ? { binaryVersion: this.binaryVersion } : {}),
      compatibleVersion: isCompatibleOpenCodeVersion(this.binaryVersion),
      ...(this.state === 'running' && this.activeServerUrl
        ? { serverUrl: this.activeServerUrl, port: this.activePort, pid: this.child?.pid }
        : {}),
      authMode: managedInternally
        ? 'auto_generated'
        : this.targetEnv.OPENCODE_PASSWORD
          ? 'configured'
          : 'none',
      authConfigured: managedInternally ? true : Boolean(this.targetEnv.OPENCODE_PASSWORD),
      apiCompatible,
      apiProbes: { ...this.lastApiProbes },
      openRouterProviderConnected: this.lastOpenRouterProviderConnected,
      ...(this.openRouterModel ? { openRouterModel: this.openRouterModel } : {}),
      openRouterConfigWritten: this.openRouterConfigWritten,
      nativeCatalogFreeCount: this.lastNativeCatalogFreeCount,
      nativeCatalogToolcallFreeCount: this.lastNativeCatalogToolcallFreeCount,
      restartCount: this.restartCount,
      maxAutoRestarts: this.maxAutoRestarts,
      ...(this.credentialRotatedAt ? { credentialRotatedAt: this.credentialRotatedAt } : {}),
      ...(this.lastStartedAt ? { lastStartedAt: this.lastStartedAt } : {}),
      ...(this.lastHealthCheckAt ? { lastHealthCheckAt: this.lastHealthCheckAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      reason,
      hosting: this.lastHostingReport!,
    };
  }
}
