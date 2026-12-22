import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  EnvConfigVariableReport,
  EnvVarConfigStatus,
  ExecutionHostReport,
  HostEnvironmentReport,
  SystemConfigDiagnostic,
  SystemConfigurationReport,
  TerminalAllowedTargetEntry,
  TerminalDriverKind,
  TerminalSecuritySettingsSummary,
  TerminalToolsSummary,
} from '../../shared/types.js';
import { RemoteExecutionClient } from '../execution/RemoteExecutionClient.js';
import {
  parseAuthorizedTargetsEnv,
  validateCompetitionTarget,
} from '../terminal/networkPolicy.js';
import {
  categorizeToolStatuses,
  PLANNED_CTF_TOOLS,
  probeHostToolAvailability,
} from '../terminal/toolAvailability.js';
import {
  buildExecutionIsolationStatus,
  detectHostEnvironment,
  type HostDetectorOptions,
} from './hostEnvironmentDetector.js';

const execFileAsync = promisify(execFile);

export const SECRET_MASK = '[CONFIGURED · HIDDEN]';

const SECRET_KEYS = new Set([
  'OPENROUTER_API_KEY',
  'TERMINAL_ACCESS_TOKEN',
  'OPENCODE_PASSWORD',
  'OPENCODE_API_KEY',
  'MODEL_PROVIDER_CONFIG',
  'GEMINI_API_KEY',
  'EXECUTION_SERVICE_TOKEN',
]);

export function isSecretEnvKey(key: string): boolean {
  return SECRET_KEYS.has(key) || key.startsWith('PROVIDER_API_KEY_');
}

export interface OpenCodeRuntimeProbeResult {
  cliPath?: string;
  cliVersion?: string;
  cliExecutableValid?: boolean;
  serverUrl?: string;
  serverHealthy?: boolean;
  serverAuthRequired?: boolean;
  serverVersion?: string;
}

export interface RuntimeProbesOptions {
  probeOpenCode?: (params: {
    rootDir?: string;
    env: NodeJS.ProcessEnv;
    existingCliPath?: string;
    existingServerUrl?: string;
    password?: string;
    probeLocalDaemon?: boolean;
  }) => Promise<OpenCodeRuntimeProbeResult>;
  probeExecutionService?: (params: {
    env: NodeJS.ProcessEnv;
    existingUrl?: string;
    token?: string;
    iamAuth?: boolean;
    probeLocalSidecar?: boolean;
  }) => Promise<{ serviceUrl?: string; report?: ExecutionHostReport }>;
}

const sourceTrackingByRoot = new Map<
  string,
  {
    autoConfiguredKeys: Set<string>;
    generatedKeys: Set<string>;
    openCodeProbe?: OpenCodeRuntimeProbeResult;
    executionHost?: ExecutionHostReport;
  }
>();

export interface EnvConfigInitOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  writeEnvFile?: boolean;
  hostDetectorOptions?: HostDetectorOptions;
  hostReportOverride?: HostEnvironmentReport;
  activeTerminalBackendOverride?: TerminalDriverKind;
  toolsSummaryOverride?: TerminalToolsSummary;
  executionHostOverride?: ExecutionHostReport;
  probes?: RuntimeProbesOptions;
}

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.replace(/\r\n/g, '\n').split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const eqIndex = rawLine.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = rawLine.slice(0, eqIndex).trim().replace(/^export\s+/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let rawVal = rawLine.slice(eqIndex + 1).trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1);
    } else {
      const commentIdx = rawVal.indexOf(' #');
      if (commentIdx !== -1) {
        rawVal = rawVal.slice(0, commentIdx).trim();
      }
    }

    result[key] = rawVal;
  }

  return result;
}

function formatEnvValue(value: string): string {
  if (/[\s#"'$]/.test(value)) {
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return value;
}

export async function upsertEnvFile(
  envFilePath: string,
  desiredEntries: Array<{ key: string; value: string; overwriteIfAuto?: boolean }>,
  templateExamplePath?: string,
  options?: { allowExplicitSecretOverwrite?: boolean }
): Promise<{ created: boolean; updatedKeys: string[] }> {
  let existingRaw = '';
  let created = false;

  try {
    existingRaw = await fs.readFile(envFilePath, 'utf-8');
  } catch {
    created = true;
    if (templateExamplePath) {
      try {
        existingRaw = await fs.readFile(templateExamplePath, 'utf-8');
      } catch {
        existingRaw = '';
      }
    }
  }

  const lines = existingRaw ? existingRaw.replace(/\r\n/g, '\n').split('\n') : [];
  const lineIndexByKey = new Map<string, number>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim().replace(/^export\s+/, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !lineIndexByKey.has(key)) {
      lineIndexByKey.set(key, i);
    }
  }

  const parsedExisting = parseDotEnv(existingRaw);
  const updatedKeys: string[] = [];

  for (const entry of desiredEntries) {
    const currentValue = parsedExisting[entry.key];
    const hasCurrentValue = currentValue !== undefined && currentValue.trim() !== '';

    // Never overwrite existing secrets or user-specified non-empty config unless explicitly requested
    if (
      hasCurrentValue &&
      (!entry.overwriteIfAuto || (isSecretEnvKey(entry.key) && !options?.allowExplicitSecretOverwrite))
    ) {
      continue;
    }

    const formattedLine = `${entry.key}=${formatEnvValue(entry.value)}`;
    const existingLineIdx = lineIndexByKey.get(entry.key);

    if (existingLineIdx !== undefined) {
      if (lines[existingLineIdx] !== formattedLine) {
        lines[existingLineIdx] = formattedLine;
        updatedKeys.push(entry.key);
      }
    } else {
      lines.push(formattedLine);
      lineIndexByKey.set(entry.key, lines.length - 1);
      updatedKeys.push(entry.key);
    }
  }

  const finalContent = lines.filter((l, idx) => idx < lines.length - 1 || l !== '').join('\n') + '\n';
  await fs.writeFile(envFilePath, finalContent, { encoding: 'utf-8', mode: 0o600 });
  await fs.chmod(envFilePath, 0o600).catch(() => {});

  return { created, updatedKeys };
}

export async function persistEnvUpdates(
  rootDir: string,
  entries: Array<{ key: string; value: string }>,
  options: { allowExplicitSecretOverwrite?: boolean } = {}
): Promise<{ created: boolean; updatedKeys: string[] }> {
  const resolvedRoot = path.resolve(rootDir);
  const envFilePath = path.join(resolvedRoot, '.env');
  const envExamplePath = path.join(resolvedRoot, '.env.example');
  return upsertEnvFile(
    envFilePath,
    entries.map((e) => ({ ...e, overwriteIfAuto: true })),
    envExamplePath,
    options
  );
}

export function validateAndFormatAllowedTargets(
  input:
    | string
    | Array<{ protocol?: string; host: string; port: number | string }>
):
  | { ok: true; targets: TerminalAllowedTargetEntry[]; serialized: string }
  | { ok: false; error: string } {
  const items: Array<{ protocol: string; host: string; port: number }> = [];

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return { ok: true, targets: [], serialized: '' };
    }
    const rawParts = trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    for (const part of rawParts) {
      if (part.includes('\\')) {
        return {
          ok: false,
          error: `Invalid target "${part}": backslashes are not permitted. Expected [tcp://|udp://]host:port.`,
        };
      }
      let protocol = 'tcp';
      let rest = part;
      if (rest.startsWith('udp://')) {
        protocol = 'udp';
        rest = rest.slice(6);
      } else if (rest.startsWith('tcp://')) {
        rest = rest.slice(6);
      }
      if (rest.includes('/')) {
        return {
          ok: false,
          error: `Invalid target "${part}": filesystem paths, URLs with path suffixes, and CIDR ranges are not allowed in TERMINAL_ALLOWED_TARGETS. Use host:port.`,
        };
      }
      const lastColon = rest.lastIndexOf(':');
      if (lastColon <= 0) {
        return {
          ok: false,
          error: `Invalid target "${part}": expected [tcp://|udp://]host:port.`,
        };
      }
      const host = rest.slice(0, lastColon);
      const portStr = rest.slice(lastColon + 1).trim();
      if (!/^\d+$/.test(portStr)) {
        return {
          ok: false,
          error: `Invalid port in "${part}": port must be an integer between 1 and 65535.`,
        };
      }
      items.push({ protocol, host, port: Number.parseInt(portStr, 10) });
    }
  } else {
    for (const raw of input) {
      if (!raw || typeof raw.host !== 'string') {
        return { ok: false, error: 'Each target must include a valid host string.' };
      }
      if (raw.host.includes('/') || raw.host.includes('\\')) {
        return {
          ok: false,
          error: `Invalid host "${raw.host}": filesystem paths and CIDR ranges are disallowed. Expected hostname or public IP.`,
        };
      }
      const portNum =
        typeof raw.port === 'number'
          ? raw.port
          : typeof raw.port === 'string' && /^\d+$/.test(raw.port.trim())
            ? Number.parseInt(raw.port.trim(), 10)
            : Number.NaN;
      items.push({
        protocol: (raw.protocol ?? 'tcp').trim().toLowerCase(),
        host: raw.host,
        port: portNum,
      });
    }
  }

  const deduped = new Map<string, TerminalAllowedTargetEntry>();
  try {
    for (const item of items) {
      const validated = validateCompetitionTarget({
        protocol: item.protocol as 'tcp' | 'udp',
        host: item.host,
        port: item.port,
      });
      const raw =
        validated.protocol === 'udp'
          ? `udp://${validated.host}:${validated.port}`
          : `${validated.host}:${validated.port}`;
      deduped.set(`${validated.protocol}:${validated.host}:${validated.port}`, {
        protocol: validated.protocol,
        host: validated.host,
        port: validated.port,
        raw,
      });
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid competition target.',
    };
  }

  const targets = Array.from(deduped.values());
  const serialized = targets.map((t) => t.raw).join(',');
  return { ok: true, targets, serialized };
}

function isBooleanString(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === 'true' || v === 'false';
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value.trim())) return null;
  const num = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(num) ? num : null;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLocalhostUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

function computeDefaultAllowedOrigins(env: NodeJS.ProcessEnv): string {
  const origins = new Set<string>(['http://localhost:3000', 'http://127.0.0.1:3000']);
  for (const candidate of [env.APP_URL, env.SHARED_APP_URL]) {
    if (candidate && isValidHttpUrl(candidate)) {
      origins.add(new URL(candidate.trim()).origin);
    }
  }
  return Array.from(origins).join(',');
}

async function checkEnvGitIgnored(rootDir: string): Promise<boolean> {
  try {
    const gitignore = await fs.readFile(path.join(rootDir, '.gitignore'), 'utf-8');
    const lines = gitignore
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    return lines.some((l) => l === '.env' || l === '/.env' || l === '*.env');
  } catch {
    return false;
  }
}

const VALID_NODE_ENVS = new Set(['development', 'production', 'test']);

function determineRuntimeNodeEnv(env: NodeJS.ProcessEnv): 'development' | 'production' {
  const kService = env.K_SERVICE?.trim() ?? '';
  const aisEnv = env.AIS_ENV?.trim() ?? '';
  if (kService && !kService.startsWith('ais-dev-') && !aisEnv) {
    return 'production';
  }
  return 'development';
}

async function checkExecutableAndVersion(
  binPath: string
): Promise<{ valid: boolean; version?: string }> {
  try {
    await fs.access(binPath, fsSync.constants.X_OK);
  } catch {
    return { valid: false };
  }
  try {
    const { stdout } = await execFileAsync(binPath, ['--version'], {
      timeout: 2000,
      shell: false,
    });
    const firstLine = String(stdout || '').trim().split('\n')[0]?.trim();
    return { valid: true, ...(firstLine ? { version: firstLine.slice(0, 64) } : {}) };
  } catch {
    return { valid: true };
  }
}

async function defaultProbeOpenCode(params: {
  rootDir?: string;
  env: NodeJS.ProcessEnv;
  existingCliPath?: string;
  existingServerUrl?: string;
  password?: string;
  probeLocalDaemon?: boolean;
}): Promise<OpenCodeRuntimeProbeResult> {
  const result: OpenCodeRuntimeProbeResult = {};
  const ext = process.platform === 'win32' ? '.exe' : '';
  const platformPkgMap: Record<string, string> = {
    'linux:x64': 'opencode-linux-x64',
    'linux:arm64': 'opencode-linux-arm64',
    'darwin:arm64': 'opencode-darwin-arm64',
    'darwin:x64': 'opencode-darwin-x64',
    'win32:x64': 'opencode-windows-x64',
  };
  const platformPkg = platformPkgMap[`${process.platform}:${process.arch}`];
  const resolvedRoot = params.rootDir ? path.resolve(params.rootDir) : process.cwd();

  // 1. CLI detection (prefer existing valid CLI, then pinned node_modules binary, then PATH/standard locations)
  const candidates: string[] = [];
  const existingCli = params.existingCliPath?.trim();
  if (existingCli) {
    candidates.push(existingCli);
  }
  if (platformPkg) {
    candidates.push(path.join(resolvedRoot, 'node_modules', platformPkg, 'bin', `opencode${ext}`));
  }
  candidates.push(path.join(resolvedRoot, 'node_modules', '.bin', `opencode${ext}`));
  try {
    const { stdout } = await execFileAsync('which', ['opencode'], {
      timeout: 1500,
      shell: false,
    });
    const whichPath = String(stdout || '').trim().split('\n')[0]?.trim();
    if (whichPath) candidates.push(whichPath);
  } catch {
    // Not in PATH
  }
  const homeDir = params.env.HOME || os.homedir();
  candidates.push(
    '/usr/local/bin/opencode',
    '/usr/bin/opencode',
    path.join(homeDir, '.opencode', 'bin', 'opencode'),
    path.join(homeDir, '.local', 'bin', 'opencode'),
    path.join(homeDir, '.npm-global', 'bin', 'opencode')
  );

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const checked = await checkExecutableAndVersion(candidate);
    if (checked.valid) {
      result.cliPath = candidate;
      result.cliExecutableValid = true;
      if (checked.version) result.cliVersion = checked.version;
      break;
    }
  }
  if (!result.cliPath && existingCli) {
    result.cliPath = existingCli;
    result.cliExecutableValid = false;
  }

  // 2. HTTP Server detection (respect existing valid URL; only probe localhost daemon in live runtime, never invent URLs)
  const existingUrl = params.existingServerUrl?.trim().replace(/\/+$/, '');
  const urlToProbe =
    existingUrl && isValidHttpUrl(existingUrl)
      ? existingUrl
      : !existingUrl && params.probeLocalDaemon
        ? 'http://127.0.0.1:4096'
        : '';

  if (urlToProbe) {
    if (existingUrl) {
      result.serverUrl = existingUrl;
    }
    const headers: Record<string, string> = {};
    if (params.password?.trim()) {
      headers.Authorization = `Basic ${Buffer.from(`opencode:${params.password.trim()}`).toString('base64')}`;
    }
    for (const healthPath of ['/global/health', '/health']) {
      try {
        const res = await fetch(`${urlToProbe}${healthPath}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(900),
        });
        if (res.ok) {
          result.serverUrl = urlToProbe;
          result.serverHealthy = true;
          try {
            const json = (await res.json()) as { version?: unknown };
            if (typeof json.version === 'string' && json.version.trim()) {
              result.serverVersion = json.version.trim();
            }
          } catch {
            // Non-JSON 200 OK still indicates reachable OpenCode server
          }
          break;
        }
        if (res.status === 401) {
          const wwwAuth = res.headers.get('www-authenticate') ?? '';
          if (existingUrl || /opencode|basic/i.test(wwwAuth)) {
            result.serverUrl = urlToProbe;
            result.serverHealthy = false;
            result.serverAuthRequired = true;
          }
          break;
        }
      } catch {
        // Unreachable
      }
    }
  }

  return result;
}

async function defaultProbeExecutionService(params: {
  env: NodeJS.ProcessEnv;
  existingUrl?: string;
  token?: string;
  iamAuth?: boolean;
  probeLocalSidecar?: boolean;
}): Promise<{ serviceUrl?: string; report?: ExecutionHostReport }> {
  const existingUrl = params.existingUrl?.trim().replace(/\/+$/, '');
  if (existingUrl) {
    if (!isValidHttpUrl(existingUrl)) {
      return { serviceUrl: existingUrl };
    }
    const client = new RemoteExecutionClient({
      serviceUrl: existingUrl,
      token: params.token,
      iamAuth: params.iamAuth,
      timeoutMs: 2500,
    });
    const report = await client.checkConnection();
    return { serviceUrl: existingUrl, report };
  }

  if (!params.probeLocalSidecar) {
    return {};
  }

  const sidecarPort = params.env.EXECUTION_SERVICE_PORT?.trim() || '5000';
  const candidateUrl = `http://127.0.0.1:${sidecarPort}`;
  try {
    const client = new RemoteExecutionClient({
      serviceUrl: candidateUrl,
      token: params.token,
      iamAuth: params.iamAuth,
      timeoutMs: 1200,
    });
    const report = await client.checkConnection();
    // Only auto-assign EXECUTION_SERVICE_URL when authenticated health + approved test execution genuinely confirm CONNECTED
    if (report.state === 'CONNECTED') {
      return { serviceUrl: candidateUrl, report };
    }
  } catch {
    // Not running locally
  }
  return {};
}

export async function initializeEnvironmentConfig(
  options: EnvConfigInitOptions = {}
): Promise<SystemConfigurationReport> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const env = options.env ?? process.env;
  const writeEnvFile = options.writeEnvFile ?? true;
  const envFilePath = path.join(rootDir, '.env');
  const envExamplePath = path.join(rootDir, '.env.example');
  const isLiveProcessEnv = options.env === undefined || options.env === process.env;

  // Step 1: Load existing .env if present (never overwriting pre-set process.env vars)
  let envFilePresent = false;
  try {
    const rawEnv = await fs.readFile(envFilePath, 'utf-8');
    envFilePresent = true;
    const existingDotEnv = parseDotEnv(rawEnv);
    for (const [k, v] of Object.entries(existingDotEnv)) {
      if ((env[k] === undefined || env[k] === '') && v !== '') {
        env[k] = v;
      }
    }
  } catch {
    // .env will be created below when writeEnvFile is enabled
  }

  const preExistingNonEmpty = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && v.trim() !== '') {
      preExistingNonEmpty.add(k);
    }
  }

  const generatedKeys = new Set<string>();
  const autoConfiguredKeys = new Set<string>();

  const setIfMissing = (key: string, value: string, isGeneratedSecret = false) => {
    const current = env[key]?.trim();
    if (!current) {
      env[key] = value;
      if (isGeneratedSecret) {
        generatedKeys.add(key);
      } else {
        autoConfiguredKeys.add(key);
      }
    }
  };

  // Step 2: Determine & validate NODE_ENV and DATA_DIR + workspaces directory
  setIfMissing('NODE_ENV', determineRuntimeNodeEnv(env));

  if (!env.DATA_DIR || env.DATA_DIR.trim() === '') {
    env.DATA_DIR = './data';
  }
  if (!preExistingNonEmpty.has('DATA_DIR')) {
    autoConfiguredKeys.add('DATA_DIR');
  }
  const resolvedDataDir = path.resolve(rootDir, env.DATA_DIR.trim());
  const resolvedWorkspacesDir = path.join(resolvedDataDir, 'workspaces');
  let dataDirWritable = true;
  try {
    await fs.mkdir(resolvedWorkspacesDir, { recursive: true });
    await fs.access(resolvedWorkspacesDir, fsSync.constants.R_OK | fsSync.constants.W_OK);
  } catch {
    dataDirWritable = false;
  }

  // Step 3: Probe Google Cloud Shell / Linux host runtime environment
  const hostEnvironment =
    options.hostReportOverride ??
    (await detectHostEnvironment({
      ...options.hostDetectorOptions,
      rootDir,
      workspacesRoot: resolvedWorkspacesDir,
      env,
    }));

  // Step 4: Probe OpenCode installation & daemon (preserving existing Basic Auth / connection settings)
  const openCodeProbeFn = options.probes?.probeOpenCode ?? defaultProbeOpenCode;
  const openCodeProbe = await openCodeProbeFn({
    rootDir,
    env,
    existingCliPath: env.OPENCODE_CLI_PATH,
    existingServerUrl: env.OPENCODE_SERVER_URL,
    password: env.OPENCODE_PASSWORD,
    probeLocalDaemon: isLiveProcessEnv,
  });

  if (!preExistingNonEmpty.has('OPENCODE_CLI_PATH') && openCodeProbe.cliPath) {
    env.OPENCODE_CLI_PATH = openCodeProbe.cliPath;
    autoConfiguredKeys.add('OPENCODE_CLI_PATH');
  }
  if (!preExistingNonEmpty.has('OPENCODE_SERVER_URL') && openCodeProbe.serverUrl) {
    env.OPENCODE_SERVER_URL = openCodeProbe.serverUrl;
    autoConfiguredKeys.add('OPENCODE_SERVER_URL');
  }

  const hasUsableOpenCode = Boolean(
    (env.OPENCODE_CLI_PATH?.trim() && openCodeProbe.cliExecutableValid !== false) ||
      (env.OPENCODE_SERVER_URL?.trim() &&
        (openCodeProbe.serverHealthy || openCodeProbe.serverAuthRequired))
  );
  const internalRuntimeExplicitlyDisabled =
    (env.OPENCODE_INTERNAL_RUNTIME ?? '').trim().toLowerCase() === 'false';

  if (
    !internalRuntimeExplicitlyDisabled &&
    hasUsableOpenCode &&
    !env.OPENCODE_SERVER_URL?.trim()
  ) {
    if (!preExistingNonEmpty.has('OPENCODE_INTERNAL_RUNTIME')) {
      env.OPENCODE_INTERNAL_RUNTIME = 'true';
      autoConfiguredKeys.add('OPENCODE_INTERNAL_RUNTIME');
    }
    // Auto-heal legacy .env state where OPENCODE_ENABLED=false remained from external-only setup
    if (
      !preExistingNonEmpty.has('OPENCODE_ENABLED') ||
      env.OPENCODE_ENABLED?.trim().toLowerCase() === 'false'
    ) {
      env.OPENCODE_ENABLED = 'true';
      autoConfiguredKeys.add('OPENCODE_ENABLED');
    }
  } else if (!preExistingNonEmpty.has('OPENCODE_ENABLED')) {
    env.OPENCODE_ENABLED = hasUsableOpenCode ? 'true' : 'false';
    autoConfiguredKeys.add('OPENCODE_ENABLED');
  }

  // Step 5: Probe separately deployed Cloud Shell / Linux Execution Service (never invent URLs)
  let probedExecutionHost = options.executionHostOverride;
  if (!probedExecutionHost) {
    const hasCustomExecProbe = Boolean(options.probes?.probeExecutionService);
    const shouldProbeExec =
      hasCustomExecProbe ||
      (isLiveProcessEnv && (Boolean(env.EXECUTION_SERVICE_URL?.trim()) || !options.hostReportOverride));

    if (shouldProbeExec) {
      const execProbeFn = options.probes?.probeExecutionService ?? defaultProbeExecutionService;
      const execProbe = await execProbeFn({
        env,
        existingUrl: env.EXECUTION_SERVICE_URL,
        token: env.EXECUTION_SERVICE_TOKEN?.trim() || undefined,
        iamAuth: env.EXECUTION_SERVICE_IAM_AUTH?.trim() === 'true',
        probeLocalSidecar: isLiveProcessEnv && !env.EXECUTION_SERVICE_URL?.trim(),
      });
      if (!preExistingNonEmpty.has('EXECUTION_SERVICE_URL') && execProbe.serviceUrl) {
        env.EXECUTION_SERVICE_URL = execProbe.serviceUrl;
        autoConfiguredKeys.add('EXECUTION_SERVICE_URL');
      }
      if (execProbe.report) {
        probedExecutionHost = execProbe.report;
      }
    }
  }

  // Step 6: Auto-populate safe non-secret defaults & locally generated terminal token
  setIfMissing('OPENROUTER_CACHE_TTL_MS', '300000');
  setIfMissing('ALLOW_PAID_MODEL_EXECUTION', 'false');
  setIfMissing('MAX_USD_BUDGET_PER_RUN', '0');
  setIfMissing('ENABLE_DOCKER_SANDBOX', 'false');

  const autoDriver: TerminalDriverKind =
    probedExecutionHost?.state === 'CONNECTED'
      ? 'remote-sandbox'
      : hostEnvironment.recommendedDriver;
  if (
    !env.TERMINAL_DRIVER ||
    env.TERMINAL_DRIVER.trim() === '' ||
    env.TERMINAL_DRIVER.trim() === 'auto'
  ) {
    env.TERMINAL_DRIVER = autoDriver;
    autoConfiguredKeys.add('TERMINAL_DRIVER');
  }

  setIfMissing('TERMINAL_NETWORK_MODE', 'offline');
  setIfMissing('TERMINAL_COMPETITION_MODE_ENABLED', 'false');
  setIfMissing('TERMINAL_REQUIRE_WS_ORIGIN', 'true');
  setIfMissing('ALLOWED_WS_ORIGINS', computeDefaultAllowedOrigins(env));

  const isProd = env.NODE_ENV?.trim() === 'production';
  setIfMissing('TERMINAL_AUTH_REQUIRED', isProd ? 'true' : 'false');
  setIfMissing('TERMINAL_ACCESS_TOKEN', crypto.randomBytes(32).toString('hex'), true);

  // Step 7: Persist safe non-secret auto-configured values and local terminal token to .env (0600, gitignored)
  // User-managed secrets (OPENCODE_PASSWORD, OPENCODE_API_KEY, OPENROUTER_API_KEY, EXECUTION_SERVICE_TOKEN) are NEVER fabricated.
  if (writeEnvFile) {
    const entriesToPersist: Array<{ key: string; value: string; overwriteIfAuto?: boolean }> = [
      { key: 'NODE_ENV', value: env.NODE_ENV ?? 'development' },
      { key: 'DATA_DIR', value: env.DATA_DIR ?? './data' },
      { key: 'OPENROUTER_CACHE_TTL_MS', value: env.OPENROUTER_CACHE_TTL_MS ?? '300000' },
      { key: 'ALLOW_PAID_MODEL_EXECUTION', value: env.ALLOW_PAID_MODEL_EXECUTION ?? 'false' },
      { key: 'MAX_USD_BUDGET_PER_RUN', value: env.MAX_USD_BUDGET_PER_RUN ?? '0' },
      { key: 'ENABLE_DOCKER_SANDBOX', value: env.ENABLE_DOCKER_SANDBOX ?? 'false' },
      { key: 'TERMINAL_DRIVER', value: env.TERMINAL_DRIVER ?? autoDriver },
      { key: 'TERMINAL_AUTH_REQUIRED', value: env.TERMINAL_AUTH_REQUIRED ?? 'false' },
      { key: 'TERMINAL_ACCESS_TOKEN', value: env.TERMINAL_ACCESS_TOKEN ?? '' },
      { key: 'TERMINAL_NETWORK_MODE', value: env.TERMINAL_NETWORK_MODE ?? 'offline' },
      { key: 'TERMINAL_REQUIRE_WS_ORIGIN', value: env.TERMINAL_REQUIRE_WS_ORIGIN ?? 'true' },
      {
        key: 'TERMINAL_COMPETITION_MODE_ENABLED',
        value: env.TERMINAL_COMPETITION_MODE_ENABLED ?? 'false',
      },
      { key: 'TERMINAL_ALLOWED_TARGETS', value: env.TERMINAL_ALLOWED_TARGETS ?? '' },
      { key: 'ALLOWED_WS_ORIGINS', value: env.ALLOWED_WS_ORIGINS ?? computeDefaultAllowedOrigins(env) },
      {
        key: 'OPENCODE_ENABLED',
        value: env.OPENCODE_ENABLED ?? 'false',
        overwriteIfAuto: autoConfiguredKeys.has('OPENCODE_ENABLED'),
      },
      ...(env.OPENCODE_INTERNAL_RUNTIME?.trim()
        ? [
            {
              key: 'OPENCODE_INTERNAL_RUNTIME',
              value: env.OPENCODE_INTERNAL_RUNTIME.trim(),
              overwriteIfAuto: autoConfiguredKeys.has('OPENCODE_INTERNAL_RUNTIME'),
            },
          ]
        : []),
      ...(env.OPENCODE_CLI_PATH?.trim()
        ? [{ key: 'OPENCODE_CLI_PATH', value: env.OPENCODE_CLI_PATH.trim() }]
        : []),
      ...(env.OPENCODE_SERVER_URL?.trim()
        ? [{ key: 'OPENCODE_SERVER_URL', value: env.OPENCODE_SERVER_URL.trim() }]
        : []),
      ...(env.EXECUTION_SERVICE_URL?.trim()
        ? [{ key: 'EXECUTION_SERVICE_URL', value: env.EXECUTION_SERVICE_URL.trim() }]
        : []),
    ];

    try {
      await upsertEnvFile(envFilePath, entriesToPersist, envExamplePath);
      envFilePresent = true;
    } catch {
      // Do not crash startup if filesystem is read-only; diagnostics below will reflect this
    }
  }

  sourceTrackingByRoot.set(rootDir, {
    autoConfiguredKeys,
    generatedKeys,
    openCodeProbe,
    executionHost: probedExecutionHost,
  });

  return buildConfigurationReport({
    rootDir,
    env,
    envFilePath: writeEnvFile || envFilePresent ? envFilePath : null,
    envFilePresent,
    dataDirWritable,
    resolvedWorkspacesDir,
    hostEnvironment,
    autoConfiguredKeys,
    generatedKeys,
    openCodeProbe,
    activeTerminalBackendOverride: options.activeTerminalBackendOverride,
    toolsSummaryOverride: options.toolsSummaryOverride,
    executionHostOverride: probedExecutionHost,
  });
}

export async function validateEnvironmentConfig(
  options: EnvConfigInitOptions = {}
): Promise<SystemConfigurationReport> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const env = options.env ?? process.env;
  const envFilePath = path.join(rootDir, '.env');
  let envFilePresent = false;
  try {
    await fs.access(envFilePath);
    envFilePresent = true;
  } catch {
    // Missing .env file handled in returned report
  }

  const dataDirRaw = env.DATA_DIR?.trim() || './data';
  const resolvedWorkspacesDir = path.join(path.resolve(rootDir, dataDirRaw), 'workspaces');
  let dataDirWritable = true;
  try {
    await fs.access(resolvedWorkspacesDir, fsSync.constants.R_OK | fsSync.constants.W_OK);
  } catch {
    dataDirWritable = false;
  }

  const hostEnvironment =
    options.hostReportOverride ??
    (await detectHostEnvironment({
      ...options.hostDetectorOptions,
      rootDir,
      workspacesRoot: resolvedWorkspacesDir,
      env,
    }));

  const tracked = sourceTrackingByRoot.get(rootDir);

  return buildConfigurationReport({
    rootDir,
    env,
    envFilePath: envFilePresent ? envFilePath : null,
    envFilePresent,
    dataDirWritable,
    resolvedWorkspacesDir,
    hostEnvironment,
    autoConfiguredKeys: tracked?.autoConfiguredKeys ?? new Set(),
    generatedKeys: tracked?.generatedKeys ?? new Set(),
    openCodeProbe: tracked?.openCodeProbe,
    activeTerminalBackendOverride: options.activeTerminalBackendOverride,
    toolsSummaryOverride: options.toolsSummaryOverride,
    executionHostOverride: options.executionHostOverride ?? tracked?.executionHost,
  });
}

async function buildConfigurationReport(params: {
  rootDir: string;
  env: NodeJS.ProcessEnv;
  envFilePath: string | null;
  envFilePresent: boolean;
  dataDirWritable: boolean;
  resolvedWorkspacesDir: string;
  hostEnvironment: HostEnvironmentReport;
  autoConfiguredKeys: Set<string>;
  generatedKeys: Set<string>;
  openCodeProbe?: OpenCodeRuntimeProbeResult;
  activeTerminalBackendOverride?: TerminalDriverKind;
  toolsSummaryOverride?: TerminalToolsSummary;
  executionHostOverride?: ExecutionHostReport;
}): Promise<SystemConfigurationReport> {
  const { env, hostEnvironment, autoConfiguredKeys, generatedKeys } = params;
  const envGitIgnored = await checkEnvGitIgnored(params.rootDir);
  const diagnostics: SystemConfigDiagnostic[] = [];
  const variables: EnvConfigVariableReport[] = [];

  const isLinuxHost = hostEnvironment.platform === 'linux';
  const rawDriver = (env.TERMINAL_DRIVER ?? '').trim();
  const dockerEnabled = env.ENABLE_DOCKER_SANDBOX?.trim() === 'true';

  let activeTerminalBackend: TerminalDriverKind =
    params.activeTerminalBackendOverride ??
    (rawDriver === 'remote-sandbox' && params.executionHostOverride?.state === 'CONNECTED'
      ? 'remote-sandbox'
      : rawDriver === 'cloud-shell-process' && isLinuxHost
        ? 'cloud-shell-process'
        : rawDriver === 'linux-process' && isLinuxHost
          ? 'linux-process'
          : rawDriver === 'container' && dockerEnabled
            ? 'container-docker'
            : rawDriver === 'preview-sandbox' || rawDriver === 'preview'
              ? 'preview-sandbox'
              : !rawDriver || rawDriver === 'auto'
                ? hostEnvironment.recommendedDriver
                : isLinuxHost
                  ? hostEnvironment.recommendedDriver
                  : 'preview-sandbox');

  if (params.activeTerminalBackendOverride) {
    activeTerminalBackend = params.activeTerminalBackendOverride;
  }

  const isolation = buildExecutionIsolationStatus({
    driver: activeTerminalBackend,
    isCloudShell: hostEnvironment.isCloudShell,
    isContainer: hostEnvironment.isContainer,
  });

  // Helper for source classification
  const sourceFor = (key: string): EnvConfigVariableReport['source'] => {
    if (generatedKeys.has(key)) return 'generated_local';
    if (autoConfiguredKeys.has(key)) return 'auto_configured';
    return 'existing_env';
  };

  // 0. NODE_ENV (agent-managed)
  const nodeEnvVal = env.NODE_ENV?.trim() ?? '';
  const nodeEnvValid = VALID_NODE_ENVS.has(nodeEnvVal);
  variables.push({
    key: 'NODE_ENV',
    category: 'core',
    status: nodeEnvValid ? 'automatically_configured' : 'invalid_configuration',
    required: true,
    isSecret: false,
    hasValue: Boolean(nodeEnvVal),
    displayValue: nodeEnvVal || null,
    assignmentPolicy: 'agent_managed',
    source: sourceFor('NODE_ENV'),
    description: 'Node.js runtime mode (development, production, or test), determined from deployment environment.',
    ...(!nodeEnvValid
      ? { diagnostic: `Invalid NODE_ENV "${nodeEnvVal}". Expected development, production, or test.` }
      : {}),
  });
  if (!nodeEnvValid) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_NODE_ENV',
      message: `NODE_ENV "${nodeEnvVal}" is invalid. Expected development, production, or test.`,
      keys: ['NODE_ENV'],
    });
  }

  // 1. DATA_DIR (agent-managed)
  const dataDirVal = env.DATA_DIR?.trim() ?? '';
  variables.push({
    key: 'DATA_DIR',
    category: 'core',
    status: !dataDirVal || !params.dataDirWritable ? 'invalid_configuration' : 'automatically_configured',
    required: true,
    isSecret: false,
    hasValue: Boolean(dataDirVal),
    displayValue: dataDirVal || null,
    assignmentPolicy: 'agent_managed',
    source: sourceFor('DATA_DIR'),
    description: 'Local filesystem directory for challenges, staged workspace artifacts, and terminal history.',
    ...(!params.dataDirWritable
      ? { diagnostic: 'Workspace directory under DATA_DIR is not writable.' }
      : {}),
  });
  if (!params.dataDirWritable) {
    diagnostics.push({
      severity: 'error',
      code: 'DATA_DIR_UNWRITABLE',
      message: 'Configured DATA_DIR workspace path is missing or not writable.',
      keys: ['DATA_DIR'],
    });
  }

  // 2. OPENROUTER_API_KEY (user-managed secret)
  const hasOpenRouterKey = Boolean(env.OPENROUTER_API_KEY?.trim());
  variables.push({
    key: 'OPENROUTER_API_KEY',
    category: 'ai_models',
    status: hasOpenRouterKey ? 'detected' : 'requires_user_input',
    required: false,
    isSecret: true,
    hasValue: hasOpenRouterKey,
    displayValue: hasOpenRouterKey ? SECRET_MASK : null,
    assignmentPolicy: 'user_managed',
    source: hasOpenRouterKey ? 'existing_env' : 'user_input_required',
    description: 'User-provisioned OpenRouter API key when OpenRouter models are selected.',
    ...(!hasOpenRouterKey
      ? {
          diagnostic:
            'Left for user provisioning. Deterministic investigation tools continue working; supply your key in Settings or .env when selecting OpenRouter.',
        }
      : {}),
  });
  if (!hasOpenRouterKey) {
    diagnostics.push({
      severity: 'info',
      code: 'OPENROUTER_KEY_MISSING',
      message:
        'OPENROUTER_API_KEY is not set. Optional: enter your key in Settings or .env if you want live OpenRouter model calls.',
      keys: ['OPENROUTER_API_KEY'],
    });
  }

  // 3. OPENROUTER_CACHE_TTL_MS (agent-managed)
  const ttlRaw = env.OPENROUTER_CACHE_TTL_MS?.trim();
  const ttlNum = parsePositiveInt(ttlRaw);
  const ttlValid = ttlNum !== null && ttlNum >= 1000 && ttlNum <= 86_400_000;
  variables.push({
    key: 'OPENROUTER_CACHE_TTL_MS',
    category: 'ai_models',
    status: ttlValid ? 'automatically_configured' : 'invalid_configuration',
    required: false,
    isSecret: false,
    hasValue: Boolean(ttlRaw),
    displayValue: ttlRaw ?? null,
    assignmentPolicy: 'agent_managed',
    source: sourceFor('OPENROUTER_CACHE_TTL_MS'),
    description: 'Model catalogue cache lifetime in milliseconds (1000–86400000).',
    ...(!ttlValid ? { diagnostic: 'Must be an integer between 1000 and 86400000.' } : {}),
  });
  if (!ttlValid) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_CACHE_TTL',
      message: 'OPENROUTER_CACHE_TTL_MS must be an integer between 1000 and 86400000.',
      keys: ['OPENROUTER_CACHE_TTL_MS'],
    });
  }

  // 4. ALLOW_PAID_MODEL_EXECUTION
  const allowPaidRaw = env.ALLOW_PAID_MODEL_EXECUTION?.trim();
  const allowPaidValid = isBooleanString(allowPaidRaw);
  const allowPaidEnabled = allowPaidRaw?.toLowerCase() === 'true';
  variables.push({
    key: 'ALLOW_PAID_MODEL_EXECUTION',
    category: 'ai_models',
    status: !allowPaidValid ? 'invalid_configuration' : 'automatically_configured',
    required: true,
    isSecret: false,
    hasValue: Boolean(allowPaidRaw),
    displayValue: allowPaidRaw ?? null,
    source: sourceFor('ALLOW_PAID_MODEL_EXECUTION'),
    description: 'Safety guard keeping paid AI model tiers disabled by default.',
    ...(allowPaidEnabled
      ? { diagnostic: 'Paid model execution is currently enabled. Keep false unless intended.' }
      : {}),
  });

  // 5. MAX_USD_BUDGET_PER_RUN
  const budgetRaw = env.MAX_USD_BUDGET_PER_RUN?.trim();
  const budgetNum = budgetRaw !== undefined && budgetRaw !== '' ? Number(budgetRaw) : Number.NaN;
  const budgetValid = Number.isFinite(budgetNum) && budgetNum >= 0;
  variables.push({
    key: 'MAX_USD_BUDGET_PER_RUN',
    category: 'ai_models',
    status: budgetValid ? 'automatically_configured' : 'invalid_configuration',
    required: false,
    isSecret: false,
    hasValue: Boolean(budgetRaw),
    displayValue: budgetRaw ?? null,
    source: sourceFor('MAX_USD_BUDGET_PER_RUN'),
    description: 'Maximum USD spend allowed per orchestration run (0 enforces zero-spend default).',
    ...(!budgetValid ? { diagnostic: 'Must be a finite non-negative number.' } : {}),
  });
  if (!budgetValid) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_MAX_USD_BUDGET',
      message: 'MAX_USD_BUDGET_PER_RUN must be a finite number >= 0.',
      keys: ['MAX_USD_BUDGET_PER_RUN'],
    });
  }

  // 5b. MAX_MODEL_CALLS_PER_RUN
  const maxCallsRaw = env.MAX_MODEL_CALLS_PER_RUN?.trim() ?? '8';
  const maxCallsNum = parsePositiveInt(maxCallsRaw);
  const maxCallsValid = maxCallsNum !== null && maxCallsNum >= 1 && maxCallsNum <= 50;
  variables.push({
    key: 'MAX_MODEL_CALLS_PER_RUN',
    category: 'ai_models',
    status: maxCallsValid ? (env.MAX_MODEL_CALLS_PER_RUN?.trim() ? 'detected' : 'automatically_configured') : 'invalid_configuration',
    required: false,
    isSecret: false,
    hasValue: Boolean(maxCallsRaw),
    displayValue: maxCallsRaw,
    assignmentPolicy: 'agent_managed',
    source: env.MAX_MODEL_CALLS_PER_RUN?.trim() ? sourceFor('MAX_MODEL_CALLS_PER_RUN') : 'auto_configured',
    description: 'Maximum AI model calls allowed per autonomous run (1–50, default 8).',
    ...(!maxCallsValid ? { diagnostic: 'Must be an integer between 1 and 50.' } : {}),
  });
  if (!maxCallsValid) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_MAX_MODEL_CALLS',
      message: 'MAX_MODEL_CALLS_PER_RUN must be an integer between 1 and 50.',
      keys: ['MAX_MODEL_CALLS_PER_RUN'],
    });
  }

  // 5c. OPENROUTER_DEFAULT_MODEL (routing preference)
  const defaultModelRaw = env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto';
  variables.push({
    key: 'OPENROUTER_DEFAULT_MODEL',
    category: 'ai_models',
    status: env.OPENROUTER_DEFAULT_MODEL?.trim() ? 'detected' : 'automatically_configured',
    required: false,
    isSecret: false,
    hasValue: Boolean(defaultModelRaw),
    displayValue: defaultModelRaw,
    assignmentPolicy: 'agent_managed',
    source: env.OPENROUTER_DEFAULT_MODEL?.trim() ? 'existing_env' : 'auto_configured',
    description: 'Preferred model routing mode ("auto" free-first routing or explicit model ID).',
  });

  // 6. MODEL_PROVIDER_CONFIG (optional, masked if present)
  const providerConfigRaw = env.MODEL_PROVIDER_CONFIG?.trim();
  let providerConfigStatus: EnvConfigVariableReport['status'] = 'optional_disabled';
  let providerConfigDiag: string | undefined;
  if (providerConfigRaw) {
    try {
      const parsed = JSON.parse(providerConfigRaw) as unknown;
      const isValidArray = Array.isArray(parsed);
      const isValidStructured =
        Boolean(parsed) &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (Array.isArray((parsed as { providers?: unknown }).providers) ||
          Array.isArray((parsed as { models?: unknown }).models));
      if (isValidArray || isValidStructured) {
        providerConfigStatus = 'detected';
      } else {
        providerConfigStatus = 'invalid_configuration';
        providerConfigDiag =
          'MODEL_PROVIDER_CONFIG must parse to an array of models or a structured { providers, models } configuration object.';
      }
    } catch {
      providerConfigStatus = 'invalid_configuration';
      providerConfigDiag = 'MODEL_PROVIDER_CONFIG contains invalid JSON.';
    }
  }
  variables.push({
    key: 'MODEL_PROVIDER_CONFIG',
    category: 'ai_models',
    status: providerConfigStatus,
    required: false,
    isSecret: true,
    hasValue: Boolean(providerConfigRaw),
    displayValue: providerConfigRaw ? SECRET_MASK : null,
    source: providerConfigRaw ? 'existing_env' : 'optional_disabled',
    description: 'Managed model providers and custom catalogue configuration (edited visually in Settings).',
    ...(providerConfigDiag ? { diagnostic: providerConfigDiag } : {}),
  });
  if (providerConfigStatus === 'invalid_configuration') {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_MODEL_PROVIDER_CONFIG',
      message: providerConfigDiag || 'Invalid MODEL_PROVIDER_CONFIG JSON.',
      keys: ['MODEL_PROVIDER_CONFIG'],
    });
  }

  // 7. ENABLE_DOCKER_SANDBOX
  const dockerRaw = env.ENABLE_DOCKER_SANDBOX?.trim();
  const dockerValid = isBooleanString(dockerRaw);
  variables.push({
    key: 'ENABLE_DOCKER_SANDBOX',
    category: 'terminal_env',
    status: !dockerValid
      ? 'invalid_configuration'
      : dockerEnabled
        ? 'detected'
        : 'automatically_configured',
    required: true,
    isSecret: false,
    hasValue: Boolean(dockerRaw),
    displayValue: dockerRaw ?? null,
    source: dockerEnabled ? 'existing_env' : sourceFor('ENABLE_DOCKER_SANDBOX'),
    description: 'Optional Docker container isolation toggle (disabled by default in Cloud Shell / preview environments).',
    ...(dockerEnabled
      ? {
          diagnostic:
            'ENABLE_DOCKER_SANDBOX is true; Docker daemon availability is required when TERMINAL_DRIVER=container.',
        }
      : {}),
  });

  // 8. TERMINAL_DRIVER (agent-managed)
  const validDrivers = new Set([
    'cloud-shell-process',
    'linux-process',
    'remote-sandbox',
    'preview-sandbox',
    'preview',
    'container',
    'auto',
  ]);
  let driverStatus: EnvConfigVariableReport['status'] = 'automatically_configured';
  let driverDiag: string | undefined;
  if (!rawDriver || !validDrivers.has(rawDriver)) {
    driverStatus = 'invalid_configuration';
    driverDiag = `Unsupported TERMINAL_DRIVER "${rawDriver}". Expected cloud-shell-process, linux-process, remote-sandbox, auto, container, or preview-sandbox.`;
  } else if ((rawDriver === 'cloud-shell-process' || rawDriver === 'linux-process') && !isLinuxHost) {
    driverStatus = 'missing_dependency';
    driverDiag = `${rawDriver} requires a Linux / Google Cloud Shell host. Falling back to ${activeTerminalBackend}.`;
    diagnostics.push({
      severity: 'warning',
      code: 'LINUX_DRIVER_FALLBACK',
      message: driverDiag,
      keys: ['TERMINAL_DRIVER'],
    });
  } else if (rawDriver === 'remote-sandbox' && params.executionHostOverride?.state !== 'CONNECTED') {
    driverStatus = 'missing_dependency';
    driverDiag =
      'TERMINAL_DRIVER=remote-sandbox requires an authenticated, CONNECTED EXECUTION_SERVICE_URL. Falling back to host driver.';
  } else if (rawDriver === 'container' && !dockerEnabled) {
    driverStatus = 'invalid_configuration';
    driverDiag = 'TERMINAL_DRIVER=container requires ENABLE_DOCKER_SANDBOX=true.';
    diagnostics.push({
      severity: 'warning',
      code: 'DOCKER_DRIVER_DISABLED',
      message: driverDiag,
      keys: ['TERMINAL_DRIVER', 'ENABLE_DOCKER_SANDBOX'],
    });
  } else if (rawDriver === 'cloud-shell-process' || rawDriver === 'linux-process' || rawDriver === 'remote-sandbox') {
    driverStatus = autoConfiguredKeys.has('TERMINAL_DRIVER') ? 'automatically_configured' : 'detected';
  }
  variables.push({
    key: 'TERMINAL_DRIVER',
    category: 'terminal_env',
    status: driverStatus,
    required: true,
    isSecret: false,
    hasValue: Boolean(rawDriver),
    displayValue: rawDriver || null,
    assignmentPolicy: 'agent_managed',
    source: autoConfiguredKeys.has('TERMINAL_DRIVER')
      ? 'auto_configured'
      : rawDriver === 'cloud-shell-process' || rawDriver === 'linux-process' || rawDriver === 'remote-sandbox'
        ? 'detected'
        : sourceFor('TERMINAL_DRIVER'),
    description:
      'Active terminal execution backend (cloud-shell-process / linux-process on Cloud Shell & Linux, remote-sandbox with Execution Service, container with Docker, or preview-sandbox).',
    ...(driverDiag ? { diagnostic: driverDiag } : {}),
  });

  // 9. TERMINAL_AUTH_REQUIRED
  const authReqRaw = env.TERMINAL_AUTH_REQUIRED?.trim();
  const authReqValid = isBooleanString(authReqRaw);
  const isProd = env.NODE_ENV?.trim() === 'production';
  const authProdViolation = isProd && authReqRaw?.toLowerCase() === 'false';
  variables.push({
    key: 'TERMINAL_AUTH_REQUIRED',
    category: 'security',
    status: !authReqValid || authProdViolation ? 'invalid_configuration' : 'automatically_configured',
    required: true,
    isSecret: false,
    hasValue: Boolean(authReqRaw),
    displayValue: authReqRaw ?? null,
    source: sourceFor('TERMINAL_AUTH_REQUIRED'),
    description: 'Controls whether terminal & workspace HTTP/WS routes require bearer token authentication.',
    ...(authProdViolation
      ? { diagnostic: 'TERMINAL_AUTH_REQUIRED cannot be false in production.' }
      : {}),
  });
  if (authProdViolation) {
    diagnostics.push({
      severity: 'error',
      code: 'AUTH_DISABLED_IN_PRODUCTION',
      message: 'TERMINAL_AUTH_REQUIRED must be true when NODE_ENV=production.',
      keys: ['TERMINAL_AUTH_REQUIRED'],
    });
  }

  // 10. TERMINAL_ACCESS_TOKEN
  const tokenVal = env.TERMINAL_ACCESS_TOKEN?.trim() ?? '';
  const tokenStrong = tokenVal.length >= 24;
  variables.push({
    key: 'TERMINAL_ACCESS_TOKEN',
    category: 'security',
    status: tokenStrong ? 'automatically_configured' : tokenVal ? 'invalid_configuration' : 'requires_user_input',
    required: isProd || authReqRaw?.toLowerCase() === 'true',
    isSecret: true,
    hasValue: Boolean(tokenVal),
    displayValue: tokenVal ? SECRET_MASK : null,
    source: tokenVal ? sourceFor('TERMINAL_ACCESS_TOKEN') : 'user_input_required',
    description: 'High-entropy secret for bearer/WebSocket terminal authentication (stored locally in .env only).',
    ...(!tokenStrong && tokenVal
      ? { diagnostic: 'TERMINAL_ACCESS_TOKEN is shorter than 24 characters; replace with a stronger token.' }
      : {}),
  });
  if (tokenVal && !tokenStrong) {
    diagnostics.push({
      severity: 'warning',
      code: 'WEAK_TERMINAL_TOKEN',
      message: 'TERMINAL_ACCESS_TOKEN should be at least 24 characters long.',
      keys: ['TERMINAL_ACCESS_TOKEN'],
    });
  }

  // 11. TERMINAL_NETWORK_MODE
  const netMode = env.TERMINAL_NETWORK_MODE?.trim() ?? '';
  const netModeValid = netMode === 'offline' || netMode === 'restricted-competition';
  variables.push({
    key: 'TERMINAL_NETWORK_MODE',
    category: 'security',
    status: netModeValid ? 'automatically_configured' : 'invalid_configuration',
    required: true,
    isSecret: false,
    hasValue: Boolean(netMode),
    displayValue: netMode || null,
    source: sourceFor('TERMINAL_NETWORK_MODE'),
    description: 'Controls sandbox egress policy (offline by default).',
    ...(!netModeValid ? { diagnostic: 'Expected offline or restricted-competition.' } : {}),
  });

  // 12. TERMINAL_COMPETITION_MODE_ENABLED & TERMINAL_ALLOWED_TARGETS
  const compRaw = env.TERMINAL_COMPETITION_MODE_ENABLED?.trim();
  const compEnabled = compRaw?.toLowerCase() === 'true';
  variables.push({
    key: 'TERMINAL_COMPETITION_MODE_ENABLED',
    category: 'security',
    status: isBooleanString(compRaw) ? 'automatically_configured' : 'invalid_configuration',
    required: true,
    isSecret: false,
    hasValue: Boolean(compRaw),
    displayValue: compRaw ?? null,
    source: sourceFor('TERMINAL_COMPETITION_MODE_ENABLED'),
    description: 'Explicit opt-in gate for competition allowlisted endpoints (false keeps network offline).',
  });

  const allowedTargetsRaw = env.TERMINAL_ALLOWED_TARGETS?.trim() ?? '';
  let allowedTargetsStatus: EnvConfigVariableReport['status'] = allowedTargetsRaw
    ? 'detected'
    : 'optional_disabled';
  let allowedTargetsDiag: string | undefined;
  if (allowedTargetsRaw) {
    try {
      parseAuthorizedTargetsEnv(allowedTargetsRaw);
    } catch (err) {
      allowedTargetsStatus = 'invalid_configuration';
      allowedTargetsDiag = err instanceof Error ? err.message : 'Invalid target specification.';
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_ALLOWED_TARGETS',
        message: allowedTargetsDiag,
        keys: ['TERMINAL_ALLOWED_TARGETS'],
      });
    }
  } else if (compEnabled && netMode === 'restricted-competition') {
    allowedTargetsStatus = 'requires_user_input';
    allowedTargetsDiag =
      'Competition mode is enabled with no TERMINAL_ALLOWED_TARGETS; terminal fails closed to offline.';
  }
  variables.push({
    key: 'TERMINAL_ALLOWED_TARGETS',
    category: 'security',
    status: allowedTargetsStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(allowedTargetsRaw),
    displayValue: allowedTargetsRaw || null,
    source: allowedTargetsRaw ? 'existing_env' : 'optional_disabled',
    description: 'Explicit host:port allowlist used only when restricted competition mode is opted in.',
    ...(allowedTargetsDiag ? { diagnostic: allowedTargetsDiag } : {}),
  });

  // 13. TERMINAL_REQUIRE_WS_ORIGIN & ALLOWED_WS_ORIGINS
  const reqOriginRaw = env.TERMINAL_REQUIRE_WS_ORIGIN?.trim();
  variables.push({
    key: 'TERMINAL_REQUIRE_WS_ORIGIN',
    category: 'security',
    status: isBooleanString(reqOriginRaw) ? 'automatically_configured' : 'invalid_configuration',
    required: true,
    isSecret: false,
    hasValue: Boolean(reqOriginRaw),
    displayValue: reqOriginRaw ?? null,
    source: sourceFor('TERMINAL_REQUIRE_WS_ORIGIN'),
    description: 'Requires valid browser Origin verification during terminal WebSocket upgrade.',
  });

  const wsOriginsRaw = env.ALLOWED_WS_ORIGINS?.trim() ?? '';
  const originList = wsOriginsRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const invalidOrigin = originList.find((o) => !isValidHttpUrl(o));
  variables.push({
    key: 'ALLOWED_WS_ORIGINS',
    category: 'security',
    status:
      originList.length === 0 || Boolean(invalidOrigin)
        ? 'invalid_configuration'
        : 'automatically_configured',
    required: true,
    isSecret: false,
    hasValue: Boolean(wsOriginsRaw),
    displayValue: wsOriginsRaw || null,
    source: sourceFor('ALLOWED_WS_ORIGINS'),
    description: 'Allowed HTTP/HTTPS browser origins permitted to open terminal WebSockets.',
    ...(invalidOrigin ? { diagnostic: `Invalid origin URL: ${invalidOrigin}` } : {}),
  });
  if (invalidOrigin) {
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_WS_ORIGIN',
      message: `ALLOWED_WS_ORIGINS contains invalid URL: ${invalidOrigin}`,
      keys: ['ALLOWED_WS_ORIGINS'],
    });
  }

  // 13b. Separately Deployable Linux Execution Service Variables
  const execUrl = env.EXECUTION_SERVICE_URL?.trim() ?? '';
  const execHostReport = params.executionHostOverride;
  let execUrlStatus: EnvVarConfigStatus = 'optional_disabled';
  let execUrlDiag: string | undefined;

  if (execUrl) {
    if (isValidHttpUrl(execUrl)) {
      if (execHostReport && execHostReport.state !== 'CONNECTED') {
        execUrlStatus =
          execHostReport.state === 'AUTHENTICATION_FAILED'
            ? 'invalid_configuration'
            : 'missing_dependency';
        execUrlDiag = `Configured URL could not be verified as CONNECTED (state=${execHostReport.state}): ${execHostReport.statusDetail}`;
      } else {
        execUrlStatus = autoConfiguredKeys.has('EXECUTION_SERVICE_URL')
          ? 'automatically_configured'
          : 'detected';
        if (execHostReport?.state === 'CONNECTED') {
          execUrlDiag = `Authenticated health check and approved execution test verified (${execHostReport.driverDisplayName} on ${execHostReport.runtimeOs}).`;
        }
      }
    } else {
      execUrlStatus = 'invalid_configuration';
      execUrlDiag = 'EXECUTION_SERVICE_URL must be a valid http:// or https:// URL.';
      diagnostics.push({
        severity: 'error',
        code: 'EXECUTION_SERVICE_URL_INVALID',
        message: 'EXECUTION_SERVICE_URL must be a valid http:// or https:// URL.',
        keys: ['EXECUTION_SERVICE_URL'],
      });
    }
  } else {
    execUrlDiag =
      'Not auto-assigned: no separate Cloud Shell or Linux Execution Service endpoint passed an authenticated health check from this runtime (never fabricated).';
  }

  variables.push({
    key: 'EXECUTION_SERVICE_URL',
    category: 'terminal_env',
    status: execUrlStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(execUrl),
    displayValue: execUrl || null,
    assignmentPolicy: 'agent_managed',
    source: execUrl
      ? autoConfiguredKeys.has('EXECUTION_SERVICE_URL')
        ? 'auto_configured'
        : 'existing_env'
      : 'optional_disabled',
    description: 'URL of the separately deployed Linux execution service (e.g. Cloud Run or Cloud Shell microservice).',
    ...(execUrlDiag ? { diagnostic: execUrlDiag } : {}),
  });

  const execToken = env.EXECUTION_SERVICE_TOKEN?.trim() ?? '';
  const execIamAuth = env.EXECUTION_SERVICE_IAM_AUTH?.trim() ?? '';
  variables.push({
    key: 'EXECUTION_SERVICE_TOKEN',
    category: 'security',
    status: execToken
      ? 'detected'
      : execUrl && execIamAuth.toLowerCase() !== 'true'
        ? 'requires_user_input'
        : 'optional_disabled',
    required: false,
    isSecret: true,
    hasValue: Boolean(execToken),
    displayValue: execToken ? SECRET_MASK : null,
    assignmentPolicy: 'user_managed',
    source: execToken
      ? 'existing_env'
      : execUrl && execIamAuth.toLowerCase() !== 'true'
        ? 'user_input_required'
        : 'optional_disabled',
    description: 'User-provisioned Bearer token when token authentication is used for the Linux execution service.',
    ...(!execToken
      ? {
          diagnostic:
            execUrl && execIamAuth.toLowerCase() !== 'true'
              ? 'Left for user provisioning (required when authenticating to the execution service via Bearer token instead of Cloud Run IAM).'
              : 'Left for user provisioning when token authentication is used.',
        }
      : {}),
  });

  variables.push({
    key: 'EXECUTION_SERVICE_IAM_AUTH',
    category: 'security',
    status: execIamAuth ? 'detected' : 'optional_disabled',
    required: false,
    isSecret: false,
    hasValue: Boolean(execIamAuth),
    displayValue: execIamAuth || null,
    source: execIamAuth ? 'existing_env' : 'optional_disabled',
    description: 'Enables automatic Google Cloud IAM service-to-service authentication (OIDC tokens) on Cloud Run.',
  });

  // 14. Stage 6 OpenCode Variables
  const opencodeEnabledRaw = env.OPENCODE_ENABLED?.trim() ?? 'false';
  const opencodeEnabled = opencodeEnabledRaw.toLowerCase() === 'true';
  const opencodeServerUrl = env.OPENCODE_SERVER_URL?.trim() ?? '';
  const opencodeCliPath = env.OPENCODE_CLI_PATH?.trim() ?? '';
  const opencodeModel = env.OPENCODE_MODEL?.trim() ?? '';
  const opencodePassword = env.OPENCODE_PASSWORD?.trim() ?? '';
  const opencodeApiKey = env.OPENCODE_API_KEY?.trim() ?? '';
  const probe = params.openCodeProbe;

  const internalManagedExpected =
    (env.OPENCODE_INTERNAL_RUNTIME ?? '').trim().toLowerCase() !== 'false' &&
    !opencodeServerUrl &&
    Boolean(opencodeCliPath && probe?.cliExecutableValid !== false);

  variables.push({
    key: 'OPENCODE_ENABLED',
    category: 'opencode',
    status: !isBooleanString(opencodeEnabledRaw)
      ? 'invalid_configuration'
      : opencodeEnabled
        ? autoConfiguredKeys.has('OPENCODE_ENABLED')
          ? 'automatically_configured'
          : 'detected'
        : 'optional_disabled',
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeEnabledRaw),
    displayValue: opencodeEnabledRaw,
    assignmentPolicy: 'agent_managed',
    source: autoConfiguredKeys.has('OPENCODE_ENABLED')
      ? 'auto_configured'
      : opencodeEnabled
        ? 'existing_env'
        : 'optional_disabled',
    description: 'Controls internal OpenCode runtime enablement.',
  });

  let serverUrlStatus: EnvConfigVariableReport['status'] = internalManagedExpected
    ? 'automatically_configured'
    : 'optional_disabled';
  let serverUrlDiag: string | undefined;
  const isLocalServer = isLocalhostUrl(opencodeServerUrl);

  if (opencodeServerUrl) {
    if (isValidHttpUrl(opencodeServerUrl)) {
      serverUrlStatus = autoConfiguredKeys.has('OPENCODE_SERVER_URL')
        ? 'automatically_configured'
        : 'detected';
      if (probe?.serverHealthy) {
        serverUrlDiag = `Reachable OpenCode HTTP server verified${probe.serverVersion ? ` (v${probe.serverVersion})` : ''}.`;
      } else if (probe?.serverAuthRequired) {
        serverUrlDiag = 'OpenCode HTTP server responded with 401 Basic Auth challenge; OPENCODE_PASSWORD is required.';
      }
      if (!isLocalServer && opencodeEnabled && !opencodePassword) {
        diagnostics.push({
          severity: 'warning',
          code: 'MISSING_OPENCODE_REMOTE_CREDENTIALS',
          message: 'Remote OpenCode server requires OPENCODE_PASSWORD for HTTP Basic Authentication.',
          keys: ['OPENCODE_PASSWORD'],
        });
      }
      if (isLocalServer && (Boolean(env.K_SERVICE) || Boolean(process.env.K_SERVICE))) {
        diagnostics.push({
          severity: 'info',
          code: 'OPENCODE_LOCALHOST_SANDBOX_NOTICE',
          message:
            'Localhost OpenCode URL configured. Note: In AI Studio preview or Cloud Run, localhost refers to this container, not Google Cloud Shell. Cloud Shell localhost is not directly reachable.',
          keys: ['OPENCODE_SERVER_URL'],
        });
      }
    } else {
      serverUrlStatus = 'invalid_configuration';
      serverUrlDiag = 'OPENCODE_SERVER_URL must start with http:// or https://.';
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_OPENCODE_URL',
        message: serverUrlDiag,
        keys: ['OPENCODE_SERVER_URL'],
      });
    }
  } else if (internalManagedExpected) {
    serverUrlDiag =
      'Managed internally by B345T 44 on an isolated 127.0.0.1 loopback port with auto-generated credentials.';
  } else {
    serverUrlDiag =
      'Not auto-assigned: no live OpenCode HTTP server detected at http://127.0.0.1:4096 in this container (and Cloud Shell localhost is isolated from this container).';
  }

  variables.push({
    key: 'OPENCODE_SERVER_URL',
    category: 'opencode',
    status: serverUrlStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeServerUrl),
    displayValue: opencodeServerUrl || null,
    assignmentPolicy: 'agent_managed',
    source: opencodeServerUrl
      ? autoConfiguredKeys.has('OPENCODE_SERVER_URL')
        ? 'auto_configured'
        : 'existing_env'
      : internalManagedExpected
        ? 'auto_configured'
        : 'optional_disabled',
    description: 'Internal loopback URL managed automatically by B345T 44 (or optional remote override).',
    ...(serverUrlDiag ? { diagnostic: serverUrlDiag } : {}),
  });

  const passwordStatus: EnvConfigVariableReport['status'] = opencodePassword
    ? 'detected'
    : internalManagedExpected
      ? 'automatically_configured'
      : opencodeEnabled && opencodeServerUrl && !isLocalServer
        ? 'requires_user_input'
        : probe?.serverAuthRequired
          ? 'requires_user_input'
          : 'optional_disabled';

  variables.push({
    key: 'OPENCODE_PASSWORD',
    category: 'opencode',
    status: passwordStatus,
    required: false,
    isSecret: true,
    hasValue: Boolean(opencodePassword),
    displayValue: opencodePassword ? SECRET_MASK : null,
    assignmentPolicy: internalManagedExpected ? 'agent_managed' : 'user_managed',
    source: opencodePassword
      ? 'existing_env'
      : internalManagedExpected
        ? 'generated_local'
        : passwordStatus === 'requires_user_input'
          ? 'user_input_required'
          : 'optional_disabled',
    description:
      'Internal HTTP Basic Authentication password generated automatically in backend memory at runtime.',
    ...(!opencodePassword
      ? {
          diagnostic: internalManagedExpected
            ? 'Auto-generated internally in backend memory per boot; never stored in browser or .env.'
            : passwordStatus === 'requires_user_input'
              ? 'Left for user provisioning: required for Basic Auth against the configured OpenCode server.'
              : 'Left for user provisioning when OpenCode Basic Authentication is used.',
        }
      : {}),
  });

  const openCodeApiKeyNeeded = Boolean(opencodeEnabled && !opencodeServerUrl);
  variables.push({
    key: 'OPENCODE_API_KEY',
    category: 'opencode',
    status: opencodeApiKey
      ? 'detected'
      : openCodeApiKeyNeeded
        ? 'requires_user_input'
        : 'optional_disabled',
    required: false,
    isSecret: true,
    hasValue: Boolean(opencodeApiKey),
    displayValue: opencodeApiKey ? SECRET_MASK : null,
    assignmentPolicy: 'user_managed',
    source: opencodeApiKey
      ? 'existing_env'
      : openCodeApiKeyNeeded
        ? 'user_input_required'
        : 'optional_disabled',
    description:
      'User-provisioned OpenCode upstream LLM API key (only required when OpenCode CLI connects directly without a pre-authenticated server).',
    ...(!opencodeApiKey
      ? {
          diagnostic: openCodeApiKeyNeeded
            ? 'Left for user provisioning (required only when OpenCode CLI authenticates directly to an external LLM provider).'
            : 'Left for user provisioning; only required when direct OpenCode LLM API auth is used.',
        }
      : {}),
  });

  let cliStatus: EnvConfigVariableReport['status'] = 'optional_disabled';
  let cliDiag: string | undefined;
  if (opencodeCliPath) {
    if (probe?.cliExecutableValid === false) {
      cliStatus = 'invalid_configuration';
      cliDiag = `Configured OPENCODE_CLI_PATH (${opencodeCliPath}) does not exist or is not executable.`;
    } else {
      cliStatus = autoConfiguredKeys.has('OPENCODE_CLI_PATH')
        ? 'automatically_configured'
        : 'detected';
      if (probe?.cliVersion) {
        cliDiag = `Verified OpenCode CLI executable (${probe.cliVersion}).`;
      }
    }
  } else {
    cliDiag =
      'Not auto-assigned: opencode binary was not found in PATH or standard install locations in this runtime.';
  }

  variables.push({
    key: 'OPENCODE_CLI_PATH',
    category: 'opencode',
    status: cliStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeCliPath),
    displayValue: opencodeCliPath || null,
    assignmentPolicy: 'agent_managed',
    source: opencodeCliPath
      ? autoConfiguredKeys.has('OPENCODE_CLI_PATH')
        ? 'auto_configured'
        : 'existing_env'
      : 'optional_disabled',
    description: 'Path to the OpenCode CLI binary (auto-detected from host PATH when installed).',
    ...(cliDiag ? { diagnostic: cliDiag } : {}),
  });

  variables.push({
    key: 'OPENCODE_MODEL',
    category: 'opencode',
    status: opencodeModel ? 'detected' : opencodeEnabled ? 'requires_user_input' : 'optional_disabled',
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeModel),
    displayValue: opencodeModel || null,
    source: opencodeModel ? 'existing_env' : opencodeEnabled ? 'user_input_required' : 'optional_disabled',
    description: 'Optional default model identifier passed to OpenCode sessions.',
  });

  // Optional Docker container configuration
  for (const legacyKey of ['SANDBOX_DOCKER_IMAGE', 'SANDBOX_CONTAINER_USER']) {
    const legacyVal = env[legacyKey]?.trim();
    if (legacyVal) {
      variables.push({
        key: legacyKey,
        category: 'legacy',
        status: 'optional_disabled',
        required: false,
        isSecret: false,
        hasValue: true,
        displayValue: legacyVal,
        source: dockerEnabled ? 'existing_env' : 'deprecated_disabled',
        description: 'Docker container sandbox parameter (used only when ENABLE_DOCKER_SANDBOX=true).',
      });
    }
  }

  if (!envGitIgnored) {
    diagnostics.push({
      severity: 'error',
      code: 'ENV_NOT_GITIGNORED',
      message: '.gitignore must exclude .env so local tokens and secrets are never committed.',
      keys: ['TERMINAL_ACCESS_TOKEN', 'OPENROUTER_API_KEY'],
    });
  }

  let parsedAllowedTargets: TerminalAllowedTargetEntry[] = [];
  if (allowedTargetsRaw && allowedTargetsStatus !== 'invalid_configuration') {
    try {
      parsedAllowedTargets = parseAuthorizedTargetsEnv(allowedTargetsRaw).map((t) => ({
        protocol: t.protocol,
        host: t.host,
        port: t.port,
        raw: t.protocol === 'udp' ? `udp://${t.host}:${t.port}` : `${t.host}:${t.port}`,
      }));
    } catch {
      parsedAllowedTargets = [];
    }
  }

  const effectiveAuthRequired =
    isProd ||
    authReqRaw?.toLowerCase() === 'true' ||
    (authReqRaw?.toLowerCase() !== 'false' && Boolean(tokenVal));

  const terminalSecurity: TerminalSecuritySettingsSummary = {
    tokenConfigured: tokenStrong,
    tokenSource: tokenVal ? sourceFor('TERMINAL_ACCESS_TOKEN') : 'user_input_required',
    authRequired: effectiveAuthRequired,
    networkMode: netMode === 'restricted-competition' ? 'restricted-competition' : 'offline',
    competitionModeEnabled: compEnabled,
    allowedTargets: parsedAllowedTargets,
    workspaceBoundaryRoot: hostEnvironment.workspaceRoot,
    aiCommandExecutionEnabled: false,
    targetFormatNote:
      'TERMINAL_ALLOWED_TARGETS permits only explicit competition endpoints ([tcp://|udp://]host:port) when restricted competition mode is opted in. Filesystem access stays confined to DATA_DIR/workspaces.',
  };

  let toolsSummary = params.toolsSummaryOverride;
  if (!toolsSummary) {
    const hostAvailability = await probeHostToolAvailability().catch(() => ({} as Record<string, boolean>));
    const mappedTools = PLANNED_CTF_TOOLS.map((tool) => {
      const hostInstalled = Boolean(hostAvailability[tool.name]);
      if (activeTerminalBackend === 'preview-sandbox') {
        const previewBuiltins = new Set([
          'ls',
          'pwd',
          'cd',
          'cat',
          'head',
          'tail',
          'wc',
          'find',
          'grep',
          'file',
          'strings',
          'xxd',
          'hexdump',
          'base64',
          'sha256sum',
          'md5sum',
          'stat',
        ]);
        const available = previewBuiltins.has(tool.name);
        return {
          name: tool.name,
          category: tool.category,
          description: tool.description,
          hostInstalled,
          availableInActiveDriver: available,
          status: available ? ('installed' as const) : ('disabled' as const),
          availabilityNote: available
            ? 'Built-in preview sandbox command.'
            : 'Disabled in preview-sandbox mode.',
        };
      }
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled,
        availableInActiveDriver: hostInstalled,
        status: hostInstalled ? ('installed' as const) : ('missing' as const),
        availabilityNote: hostInstalled
          ? 'Installed on host runtime and executable via workspace-confined spawn.'
          : 'Not installed in current runtime environment.',
      };
    });
    toolsSummary = categorizeToolStatuses(mappedTools);
  }

  const hasError = diagnostics.some((d) => d.severity === 'error');

  return {
    initializedAt: new Date().toISOString(),
    envFilePath: params.envFilePath,
    envFilePresent: params.envFilePresent,
    valid: !hasError,
    activeTerminalBackend,
    hostEnvironment,
    nodeVersion: hostEnvironment.nodeVersion,
    workspaceRoot: hostEnvironment.workspaceRoot,
    isolation,
    toolsSummary,
    terminalSecurity,
    executionHost: params.executionHostOverride ?? undefined,
    variables,
    diagnostics,
    securityInvariants: {
      secretsExposedToFrontend: false,
      envGitIgnored,
      dockerDisabled: !dockerEnabled,
      externalNetworkDisabledByDefault: netMode === 'offline' && !compEnabled,
      paidModelsDisabledByDefault: !allowPaidEnabled,
      aiCommandExecutionDisabled: true,
      explicitUserApprovalRequired: true,
    },
  };
}
