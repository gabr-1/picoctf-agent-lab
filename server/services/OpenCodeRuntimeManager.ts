import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HostingCapabilitiesReport,
  OpenCodeApiProbeSummary,
  OpenCodeApplyConfigPayload,
  OpenCodeApplyConfigResult,
  OpenCodeAuthMutationResult,
  OpenCodeConfigBackupSummary,
  OpenCodeConfigIssue,
  OpenCodeModelStatus,
  OpenCodeNativeConfigDiagnostics,
  OpenCodeNativeModelOption,
  OpenCodeNativeProviderOption,
  OpenCodeRuntimeEnvironment,
  OpenCodeRuntimeState,
  OpenCodeRuntimeStatus,
  OpenCodeVerifyErrorCategory,
  OpenCodeVerifyModelResult,
} from '../../shared/types.js';

export class OpenCodeConfigError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'OpenCodeConfigError';
    this.statusCode = statusCode;
  }
}

function stripJsonc(raw: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas outside strings
  return out.replace(/,\s*([}\]])/g, '$1');
}

function isEmptyLegacyProviderEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return true;
  if (keys.length === 1 && keys[0] === 'options') {
    const opts = obj.options;
    return (
      opts !== null &&
      typeof opts === 'object' &&
      !Array.isArray(opts) &&
      Object.keys(opts as Record<string, unknown>).length === 0
    );
  }
  return false;
}

const execFileAsync = promisify(execFile);

export const PINNED_OPENCODE_VERSION = '1.19.6';
const DEFAULT_MAX_AUTO_RESTARTS = 5;
const STARTUP_WAIT_TIMEOUT_MS = 25_000;
const HEALTH_PROBE_TIMEOUT_MS = 3_000;
const SHUTDOWN_GRACE_MS = 2_500;
const MIN_BACKOFF_MS = 750;
const MAX_BACKOFF_MS = 10_000;
const SAFE_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VERIFY_MESSAGE_TIMEOUT_MS = 20_000;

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

function classifyVerificationError(
  rawError: string,
  httpStatus?: number
): OpenCodeVerifyErrorCategory {
  const lower = rawError.toLowerCase();
  if (
    httpStatus === 429 ||
    /rate[\s_-]*limit|usage[\s_-]*limit|free usage|quota|too many requests|exhausted|insufficient[\s_-]*credits/.test(
      lower
    )
  ) {
    return 'rate_limited';
  }
  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    /unauthorized|forbidden|invalid[\s_-]*api[\s_-]*key|api[\s_-]*key|expired|missing auth|authentication|credential|permission denied|unauthenticated/.test(
      lower
    )
  ) {
    return 'unauthenticated';
  }
  if (
    httpStatus === 404 ||
    /model[\s_-]*not[\s_-]*found|unknown model|deprecated|no endpoints|provider .* not connected|not available in/.test(
      lower
    )
  ) {
    return 'model_unavailable';
  }
  if (/timeout|timed out|abort|aborted/.test(lower)) {
    return 'timeout';
  }
  return 'upstream_error';
}

function buildRecoveryAction(
  category: OpenCodeVerifyErrorCategory,
  providerID?: string
): string {
  const target = providerID ? `"${providerID}"` : 'your provider';
  switch (category) {
    case 'runtime_unavailable':
      return 'Start or restart the internal OpenCode runtime from Settings, then retry verification.';
    case 'unconfigured':
      return 'Connect a provider via OpenCode native auth and select an available model in opencode.jsonc.';
    case 'unauthenticated':
      return `Add or replace the API key for ${target} using OpenCode native auth below (or run "opencode auth login").`;
    case 'rate_limited':
      return `The provider ${target} rejected the request due to rate or usage limits. Wait for the limit to reset, authenticate a different provider (e.g., OpenRouter) via OpenCode native auth, or select another available model.`;
    case 'model_unavailable':
      return 'Refresh the live provider catalog, select an active model from a connected provider, and save opencode.jsonc.';
    case 'timeout':
      return `The model request to ${target} timed out. Check outbound network access, provider status, or choose a faster/authenticated model.`;
    case 'upstream_error':
    default:
      return `Inspect the provider error details for ${target} and retry, or switch to another authenticated provider/model.`;
  }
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
  private suppressAutoRestart = false;
  private inFlightRequests = 0;
  private lastSessionActivityAt: string | undefined;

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
  private lastConnectedProviders: string[] = [];
  private lastConfiguredModel: string | undefined;
  private lastModelAvailable = false;
  private lastSuccessfulModelResponseAt: string | undefined;
  private lastModelError: string | undefined;
  private lastApiProbes: OpenCodeApiProbeSummary = emptyApiProbes();
  private lastHostingReport: HostingCapabilitiesReport | null = null;
  private restartCount = 0;
  private stderrTail = '';
  private openRouterModel: string | undefined;
  private openRouterConfigWritten = false;
  private lastNativeCatalogFreeCount = 0;
  private lastNativeCatalogToolcallFreeCount = 0;
  private lastNativeFreeToolModels: Array<{ id: string; context: number; name: string }> = [];
  private lastVerificationResult: Omit<OpenCodeVerifyModelResult, 'diagnostics'> | undefined;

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
  private stabilityResetTimer: ReturnType<typeof setTimeout> | null = null;

  private clearStabilityResetTimer(): void {
    if (this.stabilityResetTimer) {
      clearTimeout(this.stabilityResetTimer);
      this.stabilityResetTimer = null;
    }
  }

  private scheduleRestartCountReset(): void {
    this.clearStabilityResetTimer();
    this.stabilityResetTimer = setTimeout(() => {
      this.stabilityResetTimer = null;
      if (this.state === 'running' && !this.shuttingDown) {
        this.restartCount = 0;
      }
    }, 60_000);
    this.stabilityResetTimer.unref?.();
  }

  private resetLiveRuntimeState(clearEndpoint = true): void {
    this.clearStabilityResetTimer();
    if (clearEndpoint) {
      this.activePort = undefined;
      this.activeServerUrl = undefined;
    }
    this.lastApiProbes = emptyApiProbes();
    this.lastConnectedProviders = [];
    this.lastOpenRouterProviderConnected = false;
    this.lastModelAvailable = false;
  }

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
              this.resetLiveRuntimeState(true);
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

  public getNativeConfigDir(): string {
    return path.join(this.runtimeHomeDir, 'config', 'opencode');
  }

  public getNativeConfigPath(): string {
    return path.join(this.getNativeConfigDir(), 'opencode.jsonc');
  }

  public getNativeBackupsDir(): string {
    return path.join(this.getNativeConfigDir(), 'backups');
  }

  public getAuthStorePath(): string {
    return path.join(this.runtimeHomeDir, 'data', 'opencode', 'auth.json');
  }

  private getOpenCodeLogPath(): string {
    return path.join(this.runtimeHomeDir, 'data', 'opencode', 'log', 'opencode.log');
  }

  private assertConfinedConfigPath(targetPath: string): string {
    const configDir = path.resolve(this.getNativeConfigDir());
    const resolved = path.resolve(targetPath);
    if (resolved !== configDir && !resolved.startsWith(`${configDir}${path.sep}`)) {
      throw new OpenCodeConfigError('Configuration path escaped the confined OpenCode config directory.', 400);
    }
    return resolved;
  }

  public getAuthCommandHint(): string {
    const homeDir = path.join(this.runtimeHomeDir, 'home');
    const dataHome = path.join(this.runtimeHomeDir, 'data');
    const configHome = path.join(this.runtimeHomeDir, 'config');
    const stateHome = path.join(this.runtimeHomeDir, 'state');
    const cacheHome = path.join(this.runtimeHomeDir, 'cache');
    const cliPath =
      this.resolvedBinary?.binPath ??
      path.join(this.rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    return `HOME="${homeDir}" XDG_DATA_HOME="${dataHome}" XDG_CONFIG_HOME="${configHome}" XDG_STATE_HOME="${stateHome}" XDG_CACHE_HOME="${cacheHome}" "${cliPath}" auth login`;
  }

  private getActiveHttpEndpoint(): { baseUrl: string; authHeader?: string } | null {
    if (this.state === 'running' && this.activeServerUrl) {
      const authHeader = `Basic ${Buffer.from(`opencode:${this.internalPassword}`).toString('base64')}`;
      return { baseUrl: this.activeServerUrl, authHeader };
    }
    const extUrl = (this.targetEnv.OPENCODE_SERVER_URL ?? '').trim().replace(/\/+$/, '');
    if (extUrl && this.state === 'external') {
      const password = (this.targetEnv.OPENCODE_PASSWORD ?? '').trim();
      const username = (this.targetEnv.OPENCODE_USERNAME ?? 'opencode').trim() || 'opencode';
      return {
        baseUrl: extUrl,
        ...(password
          ? { authHeader: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` }
          : {}),
      };
    }
    return null;
  }

  /**
   * Reads ONLY provider key names from OpenCode's isolated auth.json.
   * Secret values/tokens are never extracted, logged, or returned.
   */
  private async getCredentialedProviderIds(): Promise<string[]> {
    const authPath = this.getAuthStorePath();
    try {
      const raw = await fs.readFile(authPath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
      return Object.keys(parsed as Record<string, unknown>).filter(
        (key) => typeof key === 'string' && key.trim().length > 0
      );
    } catch {
      return [];
    }
  }

  private async ensureAuthStorePermissions(): Promise<void> {
    if (process.platform === 'win32') return;
    try {
      await fs.chmod(this.getAuthStorePath(), 0o600);
    } catch {
      // auth.json may not exist if all credentials were removed
    }
  }

  private async readRecentOpenCodeLogError(
    sinceMs: number,
    extraSecrets: string[] = []
  ): Promise<string | undefined> {
    const logPath = this.getOpenCodeLogPath();
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(logPath, 'r');
      const st = await handle.stat();
      if (st.size === 0) return undefined;
      const readLen = Math.min(st.size, 8192);
      const buf = Buffer.alloc(readLen);
      await handle.read(buf, 0, readLen, st.size - readLen);
      const lines = buf.toString('utf-8').split('\n').reverse();
      const secrets = [...this.getActiveSecrets(), ...extraSecrets].filter(Boolean);
      for (const line of lines) {
        if (!line.includes('level=ERROR') && !line.includes('AI_APICallError')) continue;
        const tsMatch = line.match(/timestamp=([^\s]+)/);
        if (tsMatch) {
          const parsedTs = Date.parse(tsMatch[1]);
          if (Number.isFinite(parsedTs) && parsedTs < sinceMs - 2000) continue;
        }
        const msgMatch = line.match(/(?:error|message)="([^"]+)"/) ?? line.match(/(?:error|message)=([^\s]+)/);
        const raw = (msgMatch?.[1] ?? line).trim();
        if (raw) {
          return redactRuntimeText(raw, secrets).slice(0, 240);
        }
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /**
   * Saves a provider API key via the official OpenCode server endpoint (PUT /auth/{providerID}).
   * Uses OpenCode's native isolated auth.json — never creates a second credential store.
   * Never logs, caches, or returns the raw API key.
   */
  public async setProviderCredential(
    rawProviderID: string,
    rawApiKey: string
  ): Promise<OpenCodeAuthMutationResult> {
    const providerID = typeof rawProviderID === 'string' ? rawProviderID.trim() : '';
    const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';

    if (!providerID || !SAFE_PROVIDER_ID_PATTERN.test(providerID)) {
      throw new OpenCodeConfigError('Invalid provider ID format.', 400);
    }
    if (!apiKey || apiKey.length < 6 || apiKey.length > 512 || /[\r\n\0]/.test(apiKey)) {
      throw new OpenCodeConfigError('A valid API key is required (6–512 characters, no newlines).', 400);
    }

    const endpoint = this.getActiveHttpEndpoint();
    if (!endpoint) {
      throw new OpenCodeConfigError(
        'OpenCode runtime is not running. Start OpenCode before saving native provider credentials.',
        503
      );
    }

    const secrets = [...this.getActiveSecrets(), apiKey];
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(endpoint.authHeader ? { Authorization: endpoint.authHeader } : {}),
    };

    try {
      const res = await this.fetchFn(
        `${endpoint.baseUrl}/auth/${encodeURIComponent(providerID)}`,
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ type: 'api', key: apiKey }),
          signal: AbortSignal.timeout(10_000),
        }
      );
      if (!res.ok) {
        const bodyText = redactRuntimeText(await res.text().catch(() => ''), secrets);
        throw new OpenCodeConfigError(
          `OpenCode rejected credentials for "${providerID}" (HTTP ${res.status})${bodyText ? `: ${bodyText.slice(0, 180)}` : ''}.`,
          res.status >= 400 && res.status < 500 ? 400 : 502
        );
      }
    } catch (err) {
      if (err instanceof OpenCodeConfigError) throw err;
      throw new OpenCodeConfigError(
        redactRuntimeText(
          err instanceof Error ? err.message : `Failed to store credentials for "${providerID}".`,
          secrets
        ),
        502
      );
    }

    await this.ensureAuthStorePermissions();
    const configuredRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(this.lastConfiguredModel);
    if (!configuredRef || configuredRef.providerID === providerID) {
      this.lastSuccessfulModelResponseAt = undefined;
      this.lastModelError = undefined;
      this.lastVerificationResult = undefined;
    }

    await this.probeRunningServer().catch(() => {});
    const diagnostics = await this.inspectNativeConfigDiagnostics();
    return {
      ok: true,
      providerID,
      action: 'set',
      message: `Saved "${providerID}" credentials to OpenCode's isolated auth.json store. Run Verify Model Response to test authentication.`,
      diagnostics,
    };
  }

  /**
   * Removes a provider credential via the official OpenCode server endpoint (DELETE /auth/{providerID}).
   */
  public async removeProviderCredential(
    rawProviderID: string
  ): Promise<OpenCodeAuthMutationResult> {
    const providerID = typeof rawProviderID === 'string' ? rawProviderID.trim() : '';
    if (!providerID || !SAFE_PROVIDER_ID_PATTERN.test(providerID)) {
      throw new OpenCodeConfigError('Invalid provider ID format.', 400);
    }

    const endpoint = this.getActiveHttpEndpoint();
    if (!endpoint) {
      throw new OpenCodeConfigError(
        'OpenCode runtime is not running. Start OpenCode before removing native provider credentials.',
        503
      );
    }

    const headers: Record<string, string> = endpoint.authHeader
      ? { Authorization: endpoint.authHeader }
      : {};

    try {
      const res = await this.fetchFn(
        `${endpoint.baseUrl}/auth/${encodeURIComponent(providerID)}`,
        {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(10_000),
        }
      );
      if (!res.ok) {
        const bodyText = redactRuntimeText(
          await res.text().catch(() => ''),
          this.getActiveSecrets()
        );
        throw new OpenCodeConfigError(
          `OpenCode failed to remove credentials for "${providerID}" (HTTP ${res.status})${bodyText ? `: ${bodyText.slice(0, 180)}` : ''}.`,
          res.status >= 400 && res.status < 500 ? 400 : 502
        );
      }
    } catch (err) {
      if (err instanceof OpenCodeConfigError) throw err;
      throw new OpenCodeConfigError(
        redactRuntimeText(
          err instanceof Error ? err.message : `Failed to remove credentials for "${providerID}".`,
          this.getActiveSecrets()
        ),
        502
      );
    }

    await this.ensureAuthStorePermissions();
    const configuredRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(this.lastConfiguredModel);
    if (!configuredRef || configuredRef.providerID === providerID) {
      this.lastSuccessfulModelResponseAt = undefined;
      this.lastModelError = undefined;
      this.lastVerificationResult = undefined;
    }

    await this.probeRunningServer().catch(() => {});
    const diagnostics = await this.inspectNativeConfigDiagnostics();
    return {
      ok: true,
      providerID,
      action: 'removed',
      message: `Removed "${providerID}" credentials from OpenCode's isolated auth.json store.`,
      diagnostics,
    };
  }

  private async readNativeConfigFileSafe(): Promise<{
    exists: boolean;
    validJson: boolean;
    data: Record<string, unknown> | null;
    parseError?: string;
  }> {
    const configPath = this.assertConfinedConfigPath(this.getNativeConfigPath());
    let raw: string;
    try {
      raw = await fs.readFile(configPath, 'utf-8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { exists: false, validJson: true, data: null };
      }
      return {
        exists: true,
        validJson: false,
        data: null,
        parseError: 'Unable to read opencode.jsonc.',
      };
    }
    try {
      const stripped = stripJsonc(raw);
      const parsed = JSON.parse(stripped) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          exists: true,
          validJson: false,
          data: null,
          parseError: 'opencode.jsonc root value must be a JSON object.',
        };
      }
      return { exists: true, validJson: true, data: parsed as Record<string, unknown> };
    } catch (err) {
      return {
        exists: true,
        validJson: false,
        data: null,
        parseError: redactRuntimeText(
          err instanceof Error ? err.message : 'Invalid JSON/JSONC syntax in opencode.jsonc.',
          this.getActiveSecrets()
        ),
      };
    }
  }

  private async listConfigBackups(): Promise<OpenCodeConfigBackupSummary[]> {
    const backupsDir = this.assertConfinedConfigPath(this.getNativeBackupsDir());
    let entries: string[];
    try {
      entries = await fs.readdir(backupsDir);
    } catch {
      return [];
    }
    const items: OpenCodeConfigBackupSummary[] = [];
    for (const name of entries) {
      if (!name.startsWith('opencode.jsonc.backup.') || !name.endsWith('.jsonc')) continue;
      if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
      try {
        const full = this.assertConfinedConfigPath(path.join(backupsDir, name));
        const st = await fs.stat(full);
        if (!st.isFile()) continue;
        items.push({
          fileName: name,
          createdAt: st.mtime.toISOString(),
          sizeBytes: st.size,
        });
      } catch {
        // Ignore unreadable entries
      }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20);
  }

  private async fetchLiveProviderCatalog(credentialedProviderIDs: string[]): Promise<{
    reachable: boolean;
    connected: string[];
    providers: OpenCodeNativeProviderOption[];
    liveConfiguredModel?: string;
  }> {
    const endpoint = this.getActiveHttpEndpoint();
    if (!endpoint) {
      return { reachable: false, connected: [], providers: [] };
    }
    const headers: Record<string, string> = endpoint.authHeader
      ? { Authorization: endpoint.authHeader }
      : {};

    let liveConfiguredModel: string | undefined;
    try {
      const cfgRes = await this.fetchFn(`${endpoint.baseUrl}/config`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      });
      const ctype = (cfgRes.headers.get('content-type') ?? '').toLowerCase();
      if (cfgRes.ok && ctype.includes('application/json')) {
        const cfgJson = (await cfgRes.json()) as { model?: unknown };
        if (typeof cfgJson.model === 'string' && cfgJson.model.trim()) {
          liveConfiguredModel = cfgJson.model.trim();
        }
      }
    } catch {
      // Non-fatal
    }

    try {
      const res = await this.fetchFn(`${endpoint.baseUrl}/provider`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!res.ok || !ctype.includes('application/json')) {
        return { reachable: false, connected: [], providers: [], liveConfiguredModel };
      }
      const json = (await res.json()) as {
        connected?: unknown;
        default?: Record<string, unknown>;
        all?: Array<{
          id?: unknown;
          name?: unknown;
          models?: Record<
            string,
            {
              id?: unknown;
              name?: unknown;
              status?: unknown;
              cost?: { input?: unknown; output?: unknown };
              limit?: { context?: unknown };
              capabilities?: { toolcall?: unknown; reasoning?: unknown };
              tool_call?: unknown;
              reasoning?: unknown;
            }
          >;
        }>;
      };

      const connected = Array.isArray(json.connected)
        ? [
            ...new Set(
              json.connected.filter(
                (item): item is string => typeof item === 'string' && item.trim().length > 0
              )
            ),
          ]
        : [];
      const defaultMap = json.default && typeof json.default === 'object' ? json.default : {};
      const allRaw = Array.isArray(json.all) ? json.all : [];
      const credSet = new Set(credentialedProviderIDs);

      const providers: OpenCodeNativeProviderOption[] = [];
      for (const rawProv of allRaw) {
        if (!rawProv || typeof rawProv.id !== 'string' || !rawProv.id.trim()) continue;
        const pid = rawProv.id.trim();
        const isConnected = connected.includes(pid);
        const models: OpenCodeNativeModelOption[] = [];

        if (rawProv.models && typeof rawProv.models === 'object') {
          for (const [modelKey, meta] of Object.entries(rawProv.models)) {
            if (!meta || typeof modelKey !== 'string' || !modelKey.trim()) continue;
            const modelID = modelKey.trim();
            const fullId = modelID.startsWith(`${pid}/`) ? modelID : `${pid}/${modelID}`;
            const status = typeof meta.status === 'string' ? meta.status : 'active';
            const costInput =
              typeof meta.cost?.input === 'number' && Number.isFinite(meta.cost.input)
                ? meta.cost.input
                : undefined;
            const costOutput =
              typeof meta.cost?.output === 'number' && Number.isFinite(meta.cost.output)
                ? meta.cost.output
                : undefined;
            const isFree = costInput === 0 && costOutput === 0;
            const contextLimit =
              typeof meta.limit?.context === 'number' && Number.isFinite(meta.limit.context)
                ? meta.limit.context
                : undefined;
            models.push({
              fullId,
              providerID: pid,
              modelID,
              name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : modelID,
              status,
              isFree,
              ...(costInput !== undefined ? { costInput } : {}),
              ...(costOutput !== undefined ? { costOutput } : {}),
              ...(contextLimit !== undefined ? { contextLimit } : {}),
              toolcall: meta.capabilities?.toolcall === true || meta.tool_call === true,
              reasoning: meta.capabilities?.reasoning === true || meta.reasoning === true,
            });
          }
        }

        // Sort free & active models first, then alphabetically by name
        models.sort((a, b) => {
          const aDep = a.status === 'deprecated' ? 1 : 0;
          const bDep = b.status === 'deprecated' ? 1 : 0;
          if (aDep !== bDep) return aDep - bDep;
          if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

        const defaultModelRaw = defaultMap[pid];
        providers.push({
          id: pid,
          name: typeof rawProv.name === 'string' && rawProv.name.trim() ? rawProv.name.trim() : pid,
          connected: isConnected,
          hasStoredCredential: credSet.has(pid),
          ...(typeof defaultModelRaw === 'string' && defaultModelRaw.trim()
            ? { defaultModel: defaultModelRaw.trim() }
            : {}),
          modelsCount: models.length,
          freeModelsCount: models.filter((m) => m.isFree && m.status !== 'deprecated').length,
          models,
        });
      }

      // Sort connected providers first, then providers with free models, then alphabetically
      providers.sort((a, b) => {
        if (a.connected !== b.connected) return a.connected ? -1 : 1;
        if (a.id === 'opencode' && b.id !== 'opencode') return -1;
        if (b.id === 'opencode' && a.id !== 'opencode') return 1;
        if (a.freeModelsCount > 0 && b.freeModelsCount === 0) return -1;
        if (b.freeModelsCount > 0 && a.freeModelsCount === 0) return 1;
        return a.name.localeCompare(b.name);
      });

      return { reachable: true, connected, providers, liveConfiguredModel };
    } catch {
      return { reachable: false, connected: [], providers: [], liveConfiguredModel };
    }
  }

  /**
   * Records the outcome of an actual OpenCode model request (never fabricated).
   */
  public recordModelResponseOutcome(ok: boolean, error?: string): void {
    if (ok) {
      this.lastSuccessfulModelResponseAt = new Date().toISOString();
      this.lastModelError = undefined;
    } else if (error) {
      this.lastModelError = redactRuntimeText(error, this.getActiveSecrets()).slice(0, 300);
    }
  }

  /**
   * Inspects OpenCode's native opencode.jsonc (sanitized metadata only, never raw secrets),
   * live /provider catalog, auth.json provider IDs, backups, and concrete config issues.
   */
  public async inspectNativeConfigDiagnostics(): Promise<OpenCodeNativeConfigDiagnostics> {
    const [configFile, credentialedProviderIDs, backups] = await Promise.all([
      this.readNativeConfigFileSafe(),
      this.getCredentialedProviderIds(),
      this.listConfigBackups(),
    ]);
    const catalog = await this.fetchLiveProviderCatalog(credentialedProviderIDs);

    const fileData = configFile.data ?? {};
    const fileModel =
      typeof fileData.model === 'string' && fileData.model.trim()
        ? fileData.model.trim()
        : undefined;
    const fileSmallModel =
      typeof fileData.small_model === 'string' && fileData.small_model.trim()
        ? fileData.small_model.trim()
        : undefined;
    const configuredModel =
      fileModel ??
      catalog.liveConfiguredModel ??
      ((this.targetEnv.OPENCODE_MODEL ?? '').trim() || undefined);

    const providerBlock =
      fileData.provider && typeof fileData.provider === 'object' && !Array.isArray(fileData.provider)
        ? (fileData.provider as Record<string, unknown>)
        : {};
    const configuredProviderIDs = Object.keys(providerBlock);
    const emptyLegacyProviderIDs = configuredProviderIDs.filter((id) =>
      isEmptyLegacyProviderEntry(providerBlock[id])
    );

    const permissionsSummary: Record<string, string> = {};
    if (
      fileData.permission &&
      typeof fileData.permission === 'object' &&
      !Array.isArray(fileData.permission)
    ) {
      for (const [k, v] of Object.entries(fileData.permission as Record<string, unknown>)) {
        if (typeof v === 'string') permissionsSummary[k] = v;
      }
    }

    // Never fall back to stale cached providers when the live server is unreachable
    const connectedProviders = catalog.reachable ? catalog.connected : [];
    const providerConfigured = connectedProviders.length > 0;
    const issues: OpenCodeConfigIssue[] = [];

    if (!configFile.validJson) {
      issues.push({
        code: 'PARSE_ERROR',
        severity: 'error',
        field: 'opencode.jsonc',
        message: `opencode.jsonc could not be parsed: ${configFile.parseError ?? 'invalid JSON/JSONC syntax'}. Back up the file before replacing it.`,
      });
    }

    for (const legacyId of emptyLegacyProviderIDs) {
      issues.push({
        code: 'LEGACY_EMPTY_PROVIDER',
        severity: 'warning',
        field: `provider.${legacyId}`,
        message: `Legacy empty provider block "${legacyId}: { options: {} }" is present in opencode.jsonc without credentials or custom options.`,
      });
    }

    let modelAvailable = false;
    let modelStatus: OpenCodeModelStatus;
    const configuredRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(configuredModel);

    if (!configuredModel) {
      modelStatus = 'unconfigured';
      issues.push({
        code: 'UNCONFIGURED',
        severity: 'warning',
        field: 'model',
        message:
          'No default model is configured in opencode.jsonc. Connect a provider via OpenCode native auth and select a model below.',
      });
      if (catalog.reachable) {
        modelAvailable = connectedProviders.some((pid) => {
          const prov = catalog.providers.find((p) => p.id === pid);
          return Boolean(prov && prov.models.some((m) => m.status !== 'deprecated'));
        });
      }
    } else if (!configuredRef) {
      modelStatus = 'invalid';
      issues.push({
        code: 'INVALID_MODEL',
        severity: 'error',
        field: 'model',
        message: `Configured model "${configuredModel}" is not a valid "<providerID>/<modelID>" identifier.`,
      });
    } else if (!catalog.reachable) {
      modelAvailable = false;
      modelStatus = 'unavailable';
      issues.push({
        code: 'PROVIDER_NOT_CONNECTED',
        severity: 'warning',
        field: 'runtime',
        message:
          'OpenCode runtime is not currently reachable to verify live provider/model availability.',
      });
    } else {
      const targetProvider = catalog.providers.find((p) => p.id === configuredRef.providerID);
      if (!connectedProviders.includes(configuredRef.providerID)) {
        // Every provider, including OpenCode's own hosted provider, must have
        // a native credential entry before it can be considered authenticated.
        const missingCred = !credentialedProviderIDs.includes(configuredRef.providerID);
        if (missingCred) {
          modelStatus = 'unauthenticated';
          issues.push({
            code: 'AUTH_MISSING',
            severity: 'error',
            field: `provider.${configuredRef.providerID}`,
            message: `Provider "${configuredRef.providerID}" is not authenticated in OpenCode's auth.json store. Add an API key below or run "opencode auth login".`,
          });
        } else {
          modelStatus = 'unavailable';
          issues.push({
            code: 'PROVIDER_NOT_CONNECTED',
            severity: 'error',
            field: 'model',
            message: `Configured provider "${configuredRef.providerID}" for model "${configuredModel}" is not connected in OpenCode.`,
          });
        }
      } else if (
        targetProvider &&
        targetProvider.models.length > 0 &&
        !targetProvider.models.some((m) => m.modelID === configuredRef.modelID)
      ) {
        modelStatus = 'unavailable';
        issues.push({
          code: 'MODEL_NOT_FOUND',
          severity: 'error',
          field: 'model',
          message: `Configured model "${configuredModel}" was not found in OpenCode's live "${configuredRef.providerID}" catalog (${targetProvider.models.length} models listed).`,
        });
      } else if (targetProvider) {
        const matchedModel = targetProvider.models.find((m) => m.modelID === configuredRef.modelID);
        if (matchedModel?.status === 'deprecated') {
          modelStatus = 'unavailable';
          issues.push({
            code: 'MODEL_DEPRECATED',
            severity: 'error',
            field: 'model',
            message: `Configured model "${configuredModel}" is marked deprecated by OpenCode.`,
          });
        } else {
          modelAvailable = true;
          modelStatus = 'catalog_only';
          if (
            configuredRef.providerID !== 'opencode' &&
            !credentialedProviderIDs.includes(configuredRef.providerID)
          ) {
            issues.push({
              code: 'AUTH_MISSING',
              severity: 'warning',
              field: `provider.${configuredRef.providerID}`,
              message: `No stored credential found in OpenCode's isolated auth.json for "${configuredRef.providerID}". If this provider requires an API key, configure it below or via "opencode auth login".`,
            });
          }
        }
      } else {
        modelAvailable = true;
        modelStatus = 'catalog_only';
      }
    }

    // Refine status using real verification history (never promote catalog_only to verified)
    if (
      modelAvailable &&
      configuredModel &&
      this.lastVerificationResult?.model === configuredModel &&
      !this.lastVerificationResult.ok
    ) {
      if (this.lastVerificationResult.errorCategory === 'rate_limited') {
        modelStatus = 'rate_limited';
        issues.push({
          code: 'RATE_LIMITED',
          severity: 'warning',
          field: 'model',
          message:
            this.lastVerificationResult.error ??
            `Last probe for "${configuredModel}" failed due to rate or usage limits.`,
        });
      } else if (this.lastVerificationResult.errorCategory === 'unauthenticated') {
        modelStatus = 'unauthenticated';
        issues.push({
          code: 'AUTH_EXPIRED',
          severity: 'error',
          field: configuredRef ? `provider.${configuredRef.providerID}` : 'model',
          message:
            this.lastVerificationResult.error ??
            `Authentication failed for "${configuredModel}". Update credentials in OpenCode's auth.json store.`,
        });
      }
    } else if (
      modelAvailable &&
      this.lastSuccessfulModelResponseAt &&
      (!this.lastVerificationResult ||
        this.lastVerificationResult.ok ||
        this.lastVerificationResult.model !== configuredModel)
    ) {
      modelStatus = 'verified';
    }

    const hasErrorIssue = issues.some((i) => i.severity === 'error');
    const recoveryRecommended =
      hasErrorIssue ||
      modelStatus === 'rate_limited' ||
      modelStatus === 'unauthenticated' ||
      (emptyLegacyProviderIDs.length > 0 && !modelAvailable);

    return {
      checkedAt: new Date().toISOString(),
      configPath: this.getNativeConfigPath(),
      authStorePath: this.getAuthStorePath(),
      runtimeReachable: catalog.reachable,
      configExists: configFile.exists,
      validJson: configFile.validJson,
      ...(configuredModel ? { configuredModel } : {}),
      ...(fileSmallModel ? { configuredSmallModel: fileSmallModel } : {}),
      configuredProviderIDs,
      emptyLegacyProviderIDs,
      connectedProviders,
      credentialedProviderIDs,
      permissionsSummary,
      providerConfigured,
      modelAvailable,
      modelStatus,
      setupRequired: !providerConfigured || !modelAvailable || modelStatus === 'unauthenticated',
      recoveryRecommended,
      issues,
      providers: catalog.providers,
      backups,
      authCommandHint: this.getAuthCommandHint(),
      ...(this.lastSuccessfulModelResponseAt
        ? { lastSuccessfulModelResponseAt: this.lastSuccessfulModelResponseAt }
        : {}),
      ...(this.lastModelError ? { lastModelError: this.lastModelError } : {}),
      ...(this.lastVerificationResult ? { lastVerificationResult: this.lastVerificationResult } : {}),
    };
  }

  /**
   * Creates a timestamped mode-0600 backup of opencode.jsonc strictly inside
   * data/opencode-runtime/config/opencode/backups/.
   */
  public async backupNativeConfig(): Promise<{
    backupCreated: boolean;
    backupFileName?: string;
    sizeBytes?: number;
  }> {
    const configPath = this.assertConfinedConfigPath(this.getNativeConfigPath());
    let raw: string;
    try {
      raw = await fs.readFile(configPath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { backupCreated: false };
      }
      throw new OpenCodeConfigError('Unable to read existing opencode.jsonc to create backup.', 500);
    }

    const backupsDir = this.assertConfinedConfigPath(this.getNativeBackupsDir());
    await fs.mkdir(backupsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = crypto.randomBytes(3).toString('hex');
    const fileName = `opencode.jsonc.backup.${stamp}.${suffix}.jsonc`;
    const backupPath = this.assertConfinedConfigPath(path.join(backupsDir, fileName));
    await fs.writeFile(backupPath, raw, { encoding: 'utf-8', mode: 0o600 });
    return {
      backupCreated: true,
      backupFileName: fileName,
      sizeBytes: Buffer.byteLength(raw, 'utf-8'),
    };
  }

  /**
   * Validates and applies a user-approved native provider/model selection to opencode.jsonc.
   * - Requires explicit confirmReplace === true.
   * - Strictly verifies providerID & modelID against OpenCode's LIVE /provider catalog.
   * - Enforces free-first guardrail (paid/unpriced models require allowPaid === true).
   * - Creates a timestamped backup before replacing an existing file.
   * - Preserves existing safety permissions and non-empty provider blocks.
   */
  public async applyNativeModelConfig(
    payload: OpenCodeApplyConfigPayload
  ): Promise<OpenCodeApplyConfigResult> {
    if (!payload || payload.confirmReplace !== true) {
      throw new OpenCodeConfigError(
        'Explicit confirmation (confirmReplace: true) is required before modifying opencode.jsonc.',
        400
      );
    }

    const providerID = typeof payload.providerID === 'string' ? payload.providerID.trim() : '';
    const modelID = typeof payload.modelID === 'string' ? payload.modelID.trim() : '';
    if (!providerID || !modelID || providerID.length > 80 || modelID.length > 160) {
      throw new OpenCodeConfigError('Both providerID and modelID are required.', 400);
    }
    if (/^(?:sk-|Bearer\s+)/i.test(providerID) || /^(?:sk-|Bearer\s+)/i.test(modelID)) {
      throw new OpenCodeConfigError('API keys or secret strings cannot be stored as model IDs.', 400);
    }

    const credentialedProviderIDs = await this.getCredentialedProviderIds();
    const catalog = await this.fetchLiveProviderCatalog(credentialedProviderIDs);
    if (!catalog.reachable) {
      throw new OpenCodeConfigError(
        'OpenCode runtime is not reachable. Start or restart OpenCode before changing native model configuration.',
        503
      );
    }

    const providerEntry = catalog.providers.find((p) => p.id === providerID);
    if (!providerEntry) {
      throw new OpenCodeConfigError(
        `Provider "${providerID}" was not found in OpenCode's live /provider catalog.`,
        400
      );
    }

    const modelEntry = providerEntry.models.find(
      (m) => m.modelID === modelID || m.fullId === modelID
    );
    if (!modelEntry) {
      throw new OpenCodeConfigError(
        `Model "${modelID}" was not found in OpenCode's live "${providerID}" catalog.`,
        400
      );
    }
    if (modelEntry.status === 'deprecated') {
      throw new OpenCodeConfigError(
        `Model "${modelEntry.fullId}" is marked deprecated by OpenCode and cannot be selected.`,
        400
      );
    }
    if (!modelEntry.isFree && payload.allowPaid !== true) {
      throw new OpenCodeConfigError(
        `Model "${modelEntry.fullId}" is not verified free ($0.00 input/output). Select a free model or explicitly allow paid models.`,
        400
      );
    }

    const existing = await this.readNativeConfigFileSafe();
    const backup = await this.backupNativeConfig();

    const nextConfig: Record<string, unknown> =
      existing.validJson && existing.data ? { ...existing.data } : {};

    if (!nextConfig.$schema) {
      nextConfig.$schema = 'https://opencode.ai/config.json';
    }

    // Preserve existing permissions while ensuring destructive capabilities stay restricted
    const existingPerm =
      nextConfig.permission &&
      typeof nextConfig.permission === 'object' &&
      !Array.isArray(nextConfig.permission)
        ? { ...(nextConfig.permission as Record<string, unknown>) }
        : {};
    if (typeof existingPerm.edit !== 'string') existingPerm.edit = 'ask';
    if (typeof existingPerm.bash !== 'string') existingPerm.bash = 'deny';
    if (typeof existingPerm.webfetch !== 'string') existingPerm.webfetch = 'deny';
    if (typeof existingPerm.external_directory !== 'string') {
      existingPerm.external_directory = 'deny';
    }
    nextConfig.permission = existingPerm;

    // Preserve non-empty provider blocks; only drop empty legacy stubs when explicitly requested
    if (
      payload.removeEmptyLegacyProviders === true &&
      nextConfig.provider &&
      typeof nextConfig.provider === 'object' &&
      !Array.isArray(nextConfig.provider)
    ) {
      const nextProviders: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(nextConfig.provider as Record<string, unknown>)) {
        if (!isEmptyLegacyProviderEntry(v)) {
          nextProviders[k] = v;
        }
      }
      if (Object.keys(nextProviders).length > 0) {
        nextConfig.provider = nextProviders;
      } else {
        delete nextConfig.provider;
      }
    }

    const appliedModel = modelEntry.fullId;
    const prevModel = typeof nextConfig.model === 'string' ? nextConfig.model : undefined;
    nextConfig.model = appliedModel;
    if (payload.setSmallModel !== false) {
      nextConfig.small_model = appliedModel;
    }

    const configDir = this.assertConfinedConfigPath(this.getNativeConfigDir());
    const configPath = this.assertConfinedConfigPath(this.getNativeConfigPath());
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });

    // Never carry over a previous model's verified response timestamp to a different model
    if (prevModel !== appliedModel) {
      this.lastSuccessfulModelResponseAt = undefined;
      this.lastModelError = undefined;
      this.lastVerificationResult = undefined;
    }
    this.lastConfiguredModel = appliedModel;

    // Restart managed OpenCode server so updated opencode.jsonc is cleanly loaded
    let restarted = false;
    if (this.state === 'running' && !this.isExternalUrlConfigured()) {
      await this.restart();
      restarted = true;
    } else if (this.state === 'external') {
      await this.probeRunningServer().catch(() => {});
    }

    const diagnostics = await this.inspectNativeConfigDiagnostics();
    return {
      ok: true,
      message: backup.backupCreated
        ? `Backed up previous config to ${backup.backupFileName} and saved native model ${appliedModel}.`
        : `Saved native model ${appliedModel}.`,
      backupCreated: backup.backupCreated,
      ...(backup.backupFileName ? { backupFileName: backup.backupFileName } : {}),
      restarted,
      appliedModel,
      diagnostics,
    };
  }

  /**
   * Executes a real, minimal, non-destructive model verification prompt via OpenCode's
   * native HTTP session API. Never fabricates success; always cleans up the temporary session.
   */
  public async verifyConfiguredModel(): Promise<OpenCodeVerifyModelResult> {
    const checkedAt = new Date().toISOString();
    const endpoint = this.getActiveHttpEndpoint();
    if (!endpoint) {
      const result: OpenCodeVerifyModelResult = {
        ok: false,
        checkedAt,
        latencyMs: 0,
        message: 'OpenCode runtime is not running. Start OpenCode before verifying a model.',
        error: 'Runtime not running.',
        errorCategory: 'runtime_unavailable',
        recoveryAction: buildRecoveryAction('runtime_unavailable'),
      };
      this.lastVerificationResult = result;
      return { ...result, diagnostics: await this.inspectNativeConfigDiagnostics() };
    }

    const preDiag = await this.inspectNativeConfigDiagnostics();
    const targetRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(preDiag.configuredModel);
    if (!preDiag.configuredModel || !targetRef) {
      const reason =
        preDiag.issues.find((i) => i.severity === 'error')?.message ??
        'No valid "<providerID>/<modelID>" model is configured in opencode.jsonc.';
      const result: OpenCodeVerifyModelResult = {
        ok: false,
        checkedAt,
        ...(preDiag.configuredModel ? { model: preDiag.configuredModel } : {}),
        latencyMs: 0,
        message: `Cannot verify model: ${reason}`,
        error: reason,
        errorCategory: 'unconfigured',
        recoveryAction: buildRecoveryAction('unconfigured'),
      };
      this.lastVerificationResult = result;
      return { ...result, diagnostics: preDiag };
    }

    if (!preDiag.modelAvailable) {
      const errIssue = preDiag.issues.find((i) => i.severity === 'error');
      const reason =
        errIssue?.message ??
        `Configured model "${preDiag.configuredModel}" is not available in OpenCode's live catalog.`;
      const errorCategory: OpenCodeVerifyErrorCategory =
        errIssue?.code === 'AUTH_MISSING' || errIssue?.code === 'AUTH_EXPIRED'
          ? 'unauthenticated'
          : preDiag.runtimeReachable === false
            ? 'runtime_unavailable'
            : 'model_unavailable';
      const result: OpenCodeVerifyModelResult = {
        ok: false,
        checkedAt,
        model: preDiag.configuredModel,
        latencyMs: 0,
        message: `Cannot verify model: ${reason}`,
        error: reason,
        errorCategory,
        recoveryAction: buildRecoveryAction(errorCategory, targetRef.providerID),
      };
      this.lastVerificationResult = result;
      return { ...result, diagnostics: preDiag };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(endpoint.authHeader ? { Authorization: endpoint.authHeader } : {}),
    };
    const startedMs = Date.now();
    let remoteSessionId: string | undefined;

    try {
      const createRes = await this.fetchFn(`${endpoint.baseUrl}/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: 'B345T44 Model Verification Probe',
          permission: [
            { permission: 'read', pattern: '*', action: 'deny' },
            { permission: 'glob', pattern: '*', action: 'deny' },
            { permission: 'grep', pattern: '*', action: 'deny' },
            { permission: 'list', pattern: '*', action: 'deny' },
            { permission: 'edit', pattern: '*', action: 'deny' },
            { permission: 'write', pattern: '*', action: 'deny' },
            { permission: 'patch', pattern: '*', action: 'deny' },
            { permission: 'bash', pattern: '*', action: 'deny' },
            { permission: 'webfetch', pattern: '*', action: 'deny' },
            { permission: 'external_directory', pattern: '*', action: 'deny' },
          ],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!createRes.ok) {
        throw new Error(`OpenCode /session returned HTTP ${createRes.status}.`);
      }
      const created = (await createRes.json()) as { id?: unknown };
      if (typeof created.id !== 'string' || !created.id.trim()) {
        throw new Error('OpenCode /session did not return a session ID.');
      }
      remoteSessionId = created.id.trim();

      const msgRes = await this.fetchFn(
        `${endpoint.baseUrl}/session/${encodeURIComponent(remoteSessionId)}/message`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            agent: 'plan',
            model: { providerID: targetRef.providerID, modelID: targetRef.modelID },
            parts: [{ type: 'text', text: 'Reply with exactly: OK' }],
          }),
          signal: AbortSignal.timeout(VERIFY_MESSAGE_TIMEOUT_MS),
        }
      );

      const latencyMs = Date.now() - startedMs;
      if (!msgRes.ok) {
        const bodyText = redactRuntimeText(
          await msgRes.text().catch(() => ''),
          this.getActiveSecrets()
        );
        const errMsg = `OpenCode model request returned HTTP ${msgRes.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}.`;
        const errorCategory = classifyVerificationError(errMsg, msgRes.status);
        this.recordModelResponseOutcome(false, errMsg);
        const result: OpenCodeVerifyModelResult = {
          ok: false,
          checkedAt: new Date().toISOString(),
          model: preDiag.configuredModel,
          latencyMs,
          message: `Verification failed for ${preDiag.configuredModel}.`,
          error: errMsg,
          errorCategory,
          recoveryAction: buildRecoveryAction(errorCategory, targetRef.providerID),
        };
        this.lastVerificationResult = result;
        return { ...result, diagnostics: await this.inspectNativeConfigDiagnostics() };
      }

      const payload = (await msgRes.json()) as {
        info?: {
          error?: { name?: unknown; data?: { message?: unknown; statusCode?: unknown } } | string;
        };
        parts?: Array<{ type?: unknown; text?: unknown }>;
      };

      const errObj = payload.info?.error;
      if (errObj) {
        const rawErr =
          typeof errObj === 'string'
            ? errObj
            : typeof errObj.data?.message === 'string'
              ? errObj.data.message
              : typeof errObj.name === 'string'
                ? errObj.name
                : 'Model returned an error.';
        const statusCode =
          typeof errObj === 'object' &&
          typeof errObj.data?.statusCode === 'number'
            ? errObj.data.statusCode
            : undefined;
        const redactedErr = redactRuntimeText(rawErr, this.getActiveSecrets()).slice(0, 240);
        const errorCategory = classifyVerificationError(redactedErr, statusCode);
        this.recordModelResponseOutcome(false, redactedErr);
        const result: OpenCodeVerifyModelResult = {
          ok: false,
          checkedAt: new Date().toISOString(),
          model: preDiag.configuredModel,
          latencyMs,
          message: `Model ${preDiag.configuredModel} returned an error during verification.`,
          error: redactedErr,
          errorCategory,
          recoveryAction: buildRecoveryAction(errorCategory, targetRef.providerID),
        };
        this.lastVerificationResult = result;
        return { ...result, diagnostics: await this.inspectNativeConfigDiagnostics() };
      }

      const responseText = (Array.isArray(payload.parts) ? payload.parts : [])
        .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
        .map((p) => (p.text as string).trim())
        .filter(Boolean)
        .join(' ')
        .trim();

      if (!responseText) {
        const logErr = await this.readRecentOpenCodeLogError(startedMs);
        const errMsg = logErr ?? 'OpenCode returned HTTP 200 with no assistant text response.';
        const errorCategory = logErr
          ? classifyVerificationError(logErr)
          : 'upstream_error';
        this.recordModelResponseOutcome(false, errMsg);
        const result: OpenCodeVerifyModelResult = {
          ok: false,
          checkedAt: new Date().toISOString(),
          model: preDiag.configuredModel,
          latencyMs,
          message: `No model output received from ${preDiag.configuredModel}.`,
          error: errMsg,
          errorCategory,
          recoveryAction: buildRecoveryAction(errorCategory, targetRef.providerID),
        };
        this.lastVerificationResult = result;
        return { ...result, diagnostics: await this.inspectNativeConfigDiagnostics() };
      }

      const preview = redactRuntimeText(responseText, this.getActiveSecrets()).slice(0, 120);
      this.recordModelResponseOutcome(true);
      const result: OpenCodeVerifyModelResult = {
        ok: true,
        checkedAt: new Date().toISOString(),
        model: preDiag.configuredModel,
        latencyMs,
        message: `Verified genuine model response from ${preDiag.configuredModel} in ${latencyMs}ms.`,
        responsePreview: preview,
      };
      this.lastVerificationResult = result;
      return { ...result, diagnostics: await this.inspectNativeConfigDiagnostics() };
    } catch (err) {
      const latencyMs = Date.now() - startedMs;
      const baseErr = redactRuntimeText(
        err instanceof Error ? err.message : 'Model verification request failed.',
        this.getActiveSecrets()
      ).slice(0, 240);
      // When OpenCode hangs on rate-limit/auth errors, surface the real error from opencode.log
      const logErr = await this.readRecentOpenCodeLogError(startedMs);
      const errMsg = logErr ? `${logErr} (request: ${baseErr})` : baseErr;
      const errorCategory = classifyVerificationError(logErr ?? baseErr);
      this.recordModelResponseOutcome(false, errMsg);
      const result: OpenCodeVerifyModelResult = {
        ok: false,
        checkedAt: new Date().toISOString(),
        model: preDiag.configuredModel,
        latencyMs,
        message: `Verification failed for ${preDiag.configuredModel}.`,
        error: errMsg,
        errorCategory,
        recoveryAction: buildRecoveryAction(errorCategory, targetRef.providerID),
      };
      this.lastVerificationResult = result;
      return { ...result, diagnostics: await this.inspectNativeConfigDiagnostics() };
    } finally {
      if (remoteSessionId) {
        await this.fetchFn(
          `${endpoint.baseUrl}/session/${encodeURIComponent(remoteSessionId)}`,
          {
            method: 'DELETE',
            headers: endpoint.authHeader ? { Authorization: endpoint.authHeader } : {},
            signal: AbortSignal.timeout(5_000),
          }
        ).catch(() => {});
      }
    }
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
    connectedProviders: string[];
    configuredModel?: string;
    providerConfigured: boolean;
    modelAvailable: boolean;
    setupRequired: boolean;
    nativeConfigPath: string;
    lastSuccessfulModelResponseAt?: string;
    lastModelError?: string;
    inFlightRequests: number;
    lastSessionActivityAt?: string;
    openRouterProviderConnected: boolean;
    openRouterModel?: string;
  } {
    const active =
      this.state === 'running' &&
      Boolean(this.activeServerUrl) &&
      Boolean(this.internalPassword);
    const providerConfigured = this.lastConnectedProviders.length > 0;
    const configuredModel =
      this.lastConfiguredModel ?? (this.targetEnv.OPENCODE_MODEL ?? '').trim() ?? undefined;
    const resolvedConfiguredModel = configuredModel || undefined;
    const modelAvailable = providerConfigured && this.lastModelAvailable;
    return {
      active,
      ...(active ? { serverUrl: this.activeServerUrl, password: this.internalPassword } : {}),
      ...(this.resolvedBinary ? { cliPath: this.resolvedBinary.binPath } : {}),
      ...(this.binaryVersion ? { version: this.binaryVersion } : {}),
      connectedProviders: [...this.lastConnectedProviders],
      ...(resolvedConfiguredModel ? { configuredModel: resolvedConfiguredModel } : {}),
      providerConfigured,
      modelAvailable,
      setupRequired: !providerConfigured,
      nativeConfigPath: this.getNativeConfigPath(),
      ...(this.lastSuccessfulModelResponseAt
        ? { lastSuccessfulModelResponseAt: this.lastSuccessfulModelResponseAt }
        : {}),
      ...(this.lastModelError ? { lastModelError: this.lastModelError } : {}),
      inFlightRequests: this.inFlightRequests,
      ...(this.lastSessionActivityAt ? { lastSessionActivityAt: this.lastSessionActivityAt } : {}),
      openRouterProviderConnected: this.lastOpenRouterProviderConnected,
      ...(resolvedConfiguredModel ? { openRouterModel: resolvedConfiguredModel } : {}),
    };
  }

  public beginModelRequest(): void {
    this.inFlightRequests += 1;
    this.lastSessionActivityAt = new Date().toISOString();
  }

  public endModelRequest(): void {
    this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
  }

  public recordSessionActivity(): void {
    this.lastSessionActivityAt = new Date().toISOString();
  }

  public getConfiguredOpenRouterModel(): string | undefined {
    return this.openRouterModel;
  }

  /**
   * Validates a native OpenCode `<providerID>/<modelID>` identifier.
   * Preserves all native providers (e.g., anthropic, openai, google, ollama, openrouter)
   * without forcing an `openrouter/` prefix. Rejects empty values, "auto", and secrets.
   */
  public static formatOpenCodeModelId(rawModelId: string | undefined): string | undefined {
    const trimmed = (rawModelId ?? '').trim();
    if (!trimmed || trimmed.length > 160) return undefined;
    if (/^(?:sk-|Bearer\s+)/i.test(trimmed)) return undefined;
    const lowered = trimmed.toLowerCase();
    if (lowered === 'auto' || lowered === 'openrouter/auto') return undefined;
    return trimmed;
  }

  /**
   * Splits a native OpenCode model identifier (`<providerID>/<modelID>`) into
   * OpenCode's native `{ providerID, modelID }` structure.
   * Preserves any native provider prefix (never forces `openrouter`).
   * Rejects empty strings, "auto", "openrouter/auto", bare IDs without a provider, and secrets.
   */
  public static splitOpenCodeModelRef(
    rawModelId: string | undefined
  ): { providerID: string; modelID: string } | undefined {
    const trimmed = (rawModelId ?? '').trim();
    if (!trimmed || trimmed.length > 160) return undefined;
    if (/^(?:sk-|Bearer\s+)/i.test(trimmed)) return undefined;
    const lowered = trimmed.toLowerCase();
    if (lowered === 'auto' || lowered === 'openrouter/auto') return undefined;
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return undefined;
    const providerID = trimmed.slice(0, slashIdx).trim();
    const modelID = trimmed.slice(slashIdx + 1).trim();
    if (!providerID || !modelID || modelID.toLowerCase() === 'auto') return undefined;
    return { providerID, modelID };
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
    const sorted = [...this.lastNativeFreeToolModels].sort((a, b) => b.context - a.context);
    for (const candidate of sorted) {
      const candidateId = candidate.id.startsWith('openrouter/')
        ? candidate.id
        : `openrouter/${candidate.id}`;
      const formatted = OpenCodeRuntimeManager.formatOpenCodeModelId(candidateId);
      if (formatted) return formatted;
    }
    return undefined;
  }

  private async writeManagedOpenCodeConfig(): Promise<void> {
    const configDir = path.join(this.runtimeHomeDir, 'config', 'opencode');
    const configPath = path.join(configDir, 'opencode.jsonc');
    await fs.mkdir(configDir, { recursive: true });

    // Preserve any existing native OpenCode configuration on disk so user-configured
    // providers and models are NEVER overwritten.
    try {
      await fs.access(configPath);
      this.openRouterConfigWritten = false;
      return;
    } catch {
      // File does not exist yet — create a minimal safe default without injecting Assistant keys.
    }

    const explicitEnvModel = OpenCodeRuntimeManager.formatOpenCodeModelId(
      this.targetEnv.OPENCODE_MODEL
    );
    const config: Record<string, unknown> = {
      $schema: 'https://opencode.ai/config.json',
      permission: {
        edit: 'ask',
        bash: 'deny',
        webfetch: 'deny',
        external_directory: 'deny',
      },
    };
    if (explicitEnvModel && OpenCodeRuntimeManager.splitOpenCodeModelRef(explicitEnvModel)) {
      config.model = explicitEnvModel;
      config.small_model = explicitEnvModel;
    }

    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    this.openRouterConfigWritten = false;
  }

  /**
   * Preserved for backwards compatibility. Does NOT overwrite OpenCode's native
   * provider configuration or inject the B345T 44 Assistant's OPENROUTER_API_KEY.
   */
  public async configureOpenRouterModel(
    rawModelId: string | undefined,
    _options?: { restartIfRunning?: boolean }
  ): Promise<boolean> {
    const formatted = OpenCodeRuntimeManager.formatOpenCodeModelId(rawModelId);
    if (!formatted) return false;
    const changed = formatted !== this.openRouterModel;
    this.openRouterModel = formatted;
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

    // Strict provider separation: do NOT inject the B345T 44 Assistant's OPENROUTER_API_KEY.
    // OpenCode uses solely its own native provider/model configuration (e.g. opencode.jsonc or auth login).

    // Never inherit NODE_TEST_CONTEXT so nested checks run cleanly
    delete safe.NODE_TEST_CONTEXT;
    return safe;
  }

  private async ensureRuntimeDirectories(): Promise<void> {
    await Promise.all([
      fs.mkdir(path.join(this.runtimeHomeDir, 'home'), { recursive: true }),
      fs.mkdir(path.join(this.runtimeHomeDir, 'data', 'opencode'), { recursive: true }),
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
    this.suppressAutoRestart = false;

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
      this.resetLiveRuntimeState(true);
      this.scheduleAutoRestart();
    });

    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.resetLiveRuntimeState(true);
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
        this.scheduleRestartCountReset();
        this.ensureHealthMonitor();
        return this.getStatus(false);
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    const reason =
      this.lastError ||
      'OpenCode server did not pass /global/health within startup timeout.';
    await this.killChildProcess();
    this.resetLiveRuntimeState(true);
    this.state = 'crashed';
    this.lastError = reason;

    return this.getStatus(false);
  }

  private scheduleAutoRestart(): void {
    if (!this.autoRestart || this.shuttingDown || this.suppressAutoRestart) return;
    if (this.restartCount >= this.maxAutoRestarts) {
      this.lastError = `${this.lastError ?? 'OpenCode server crashed.'} Reached max auto-restart limit (${this.maxAutoRestarts}).`;
      return;
    }
    this.restartCount += 1;
    const delay = Math.min(MIN_BACKOFF_MS * 2 ** (this.restartCount - 1), MAX_BACKOFF_MS);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.shuttingDown && !this.suppressAutoRestart) {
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
          if (r.ok && ctype.includes('application/json')) {
            probes.config = true;
            try {
              const cfgJson = (await r.json()) as { model?: unknown };
              if (typeof cfgJson.model === 'string' && cfgJson.model.trim()) {
                this.lastConfiguredModel = cfgJson.model.trim();
              } else {
                const envModel = (this.targetEnv.OPENCODE_MODEL ?? '').trim();
                this.lastConfiguredModel = envModel || undefined;
              }
            } catch {
              // Non-fatal config body parse error
            }
          } else {
            probes.config = false;
          }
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
              default?: Record<string, unknown>;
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
              ? json.connected.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
              : [];
            this.lastConnectedProviders = [...new Set(connectedList)];
            // Purely reflects OpenCode's native connected provider list (never Assistant's key)
            this.lastOpenRouterProviderConnected = this.lastConnectedProviders.includes('openrouter');

            const allProviders = Array.isArray(json.all) ? json.all : [];
            const defaultMap = json.default && typeof json.default === 'object' ? json.default : {};
            const configuredModelRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(
              this.lastConfiguredModel ?? this.targetEnv.OPENCODE_MODEL
            );

            let modelAvailable = false;
            if (this.lastConnectedProviders.length > 0) {
              if (configuredModelRef) {
                if (this.lastConnectedProviders.includes(configuredModelRef.providerID)) {
                  const matchedProvider = allProviders.find(
                    (p) => p?.id === configuredModelRef.providerID
                  );
                  if (matchedProvider?.models && typeof matchedProvider.models === 'object') {
                    const meta = matchedProvider.models[configuredModelRef.modelID];
                    modelAvailable = Boolean(meta && meta.status !== 'deprecated');
                  } else {
                    modelAvailable = true;
                  }
                }
              } else {
                for (const pid of this.lastConnectedProviders) {
                  if (typeof defaultMap[pid] === 'string' && defaultMap[pid]) {
                    modelAvailable = true;
                    break;
                  }
                  const matchedProvider = allProviders.find((p) => p?.id === pid);
                  if (matchedProvider?.models && typeof matchedProvider.models === 'object') {
                    const hasActive = Object.values(matchedProvider.models).some(
                      (m) => m && m.status !== 'deprecated'
                    );
                    if (hasActive) {
                      modelAvailable = true;
                      break;
                    }
                  }
                }
              }
            }
            this.lastModelAvailable = modelAvailable;

            // Read-only catalog stats for openrouter if present in OpenCode's own /provider catalog
            const orProvider = allProviders.find((p) => p?.id === 'openrouter');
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
            this.lastConnectedProviders = [];
            this.lastOpenRouterProviderConnected = false;
            this.lastModelAvailable = false;
          }
        } catch {
          probes.provider = false;
          this.lastConnectedProviders = [];
          this.lastOpenRouterProviderConnected = false;
          this.lastModelAvailable = false;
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
   * Decoupled from B345T 44 Assistant's OPENROUTER_API_KEY.
   * Refreshes status without restarting OpenCode or injecting external provider keys.
   */
  public async syncEnvironment(): Promise<OpenCodeRuntimeStatus> {
    return this.getStatus(false);
  }

  public async stop(): Promise<OpenCodeRuntimeStatus> {
    this.suppressAutoRestart = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    await this.killChildProcess();
    this.resetLiveRuntimeState(true);
    this.lastError = undefined;
    this.state = 'stopped';
    return this.getStatus(false);
  }

  public async restart(): Promise<OpenCodeRuntimeStatus> {
    this.restartCount = 0;
    this.suppressAutoRestart = false;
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
        this.resetLiveRuntimeState(true);
        this.lastError = 'Managed OpenCode server failed live /global/health probe.';
      }
    }

    const managedInternally = !this.isExternalUrlConfigured() && !this.isInternalRuntimeDisabled();
    const apiCompatible =
      this.lastApiProbes.globalHealth &&
      this.lastApiProbes.session &&
      this.lastApiProbes.config;

    const providerConfigured = this.lastConnectedProviders.length > 0;
    const configuredModel =
      this.lastConfiguredModel ?? ((this.targetEnv.OPENCODE_MODEL ?? '').trim() || undefined);
    const modelAvailable = providerConfigured && this.lastModelAvailable;
    const setupRequired = !providerConfigured;

    let reason: string;
    if (this.state === 'external') {
      reason = 'External OPENCODE_SERVER_URL is configured; internal runtime manager is standing by.';
    } else if (this.state === 'running' && apiCompatible) {
      if (!providerConfigured) {
        reason = `OpenCode v${this.binaryVersion ?? 'unknown'} runtime is running on 127.0.0.1:${this.activePort}, but no native provider is configured. Configure a provider in OpenCode's native config (opencode.jsonc) or via 'opencode auth login'.`;
      } else if (!modelAvailable) {
        reason = `OpenCode v${this.binaryVersion ?? 'unknown'} runtime is running with connected provider(s) (${this.lastConnectedProviders.join(', ')}), but no usable model is available${configuredModel ? ` for "${configuredModel}"` : ''}. Set a valid model in OpenCode's native config.`;
      } else if (this.lastSuccessfulModelResponseAt) {
        reason = `OpenCode v${this.binaryVersion ?? 'unknown'} runtime is running with native provider(s) (${this.lastConnectedProviders.join(', ')}) and a verified model response.`;
      } else {
        reason = `OpenCode v${this.binaryVersion ?? 'unknown'} runtime is running with native provider(s) (${this.lastConnectedProviders.join(', ')}) and model available${configuredModel ? ` (${configuredModel})` : ''}. No model response has been verified yet.`;
      }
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
      connectedProviders: [...this.lastConnectedProviders],
      ...(configuredModel ? { configuredModel } : {}),
      providerConfigured,
      modelAvailable,
      setupRequired,
      nativeConfigPath: this.getNativeConfigPath(),
      ...(this.lastSuccessfulModelResponseAt
        ? { lastSuccessfulModelResponseAt: this.lastSuccessfulModelResponseAt }
        : {}),
      ...(this.lastModelError ? { lastModelError: this.lastModelError } : {}),
      openRouterProviderConnected: this.lastOpenRouterProviderConnected,
      ...(configuredModel ? { openRouterModel: configuredModel } : {}),
      openRouterConfigWritten: this.openRouterConfigWritten,
      nativeCatalogFreeCount: this.lastNativeCatalogFreeCount,
      nativeCatalogToolcallFreeCount: this.lastNativeCatalogToolcallFreeCount,
      restartCount: this.restartCount,
      maxAutoRestarts: this.maxAutoRestarts,
      ...(this.credentialRotatedAt ? { credentialRotatedAt: this.credentialRotatedAt } : {}),
      ...(this.lastStartedAt ? { lastStartedAt: this.lastStartedAt } : {}),
      ...(this.lastHealthCheckAt ? { lastHealthCheckAt: this.lastHealthCheckAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      inFlightRequests: this.inFlightRequests,
      ...(this.lastSessionActivityAt ? { lastSessionActivityAt: this.lastSessionActivityAt } : {}),
      reason,
      hosting: this.lastHostingReport!,
    };
  }
}
