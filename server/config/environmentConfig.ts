import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  EnvConfigVariableReport,
  SystemConfigDiagnostic,
  SystemConfigurationReport,
  TerminalAllowedTargetEntry,
  TerminalDriverKind,
  TerminalSecuritySettingsSummary,
  WslEnvironmentReport,
} from '../../shared/types.js';
import {
  parseAuthorizedTargetsEnv,
  validateCompetitionTarget,
} from '../terminal/networkPolicy.js';
import { detectWslEnvironment, type WslDetectorOptions } from './wslDetector.js';

export const SECRET_MASK = '[CONFIGURED · HIDDEN]';

const SECRET_KEYS = new Set([
  'OPENROUTER_API_KEY',
  'TERMINAL_ACCESS_TOKEN',
  'OPENCODE_PASSWORD',
  'MODEL_PROVIDER_CONFIG',
  'GEMINI_API_KEY',
]);

export function isSecretEnvKey(key: string): boolean {
  return SECRET_KEYS.has(key) || key.startsWith('PROVIDER_API_KEY_');
}

const sourceTrackingByRoot = new Map<
  string,
  { autoConfiguredKeys: Set<string>; generatedKeys: Set<string> }
>();

export interface EnvConfigInitOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  writeEnvFile?: boolean;
  detectorOptions?: WslDetectorOptions;
  activeTerminalBackendOverride?: TerminalDriverKind;
  wslReportOverride?: WslEnvironmentReport;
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

const BLOCKED_WSL_SYSTEM_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
  '/mnt',
]);

export function validateWslWorkspaceRootPath(
  rawPath: string,
  _hostWorkspacesRoot?: string
): { ok: true; normalizedPath: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: 'WSL workspace root cannot be empty.' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, error: 'WSL workspace root contains invalid null characters.' };
  }
  if (trimmed.includes('\\')) {
    return {
      ok: false,
      error: 'WSL workspace root must use POSIX forward slashes (for example /mnt/c/.../workspaces or /home/user/...).',
    };
  }
  if (!trimmed.startsWith('/')) {
    return {
      ok: false,
      error: 'WSL workspace root must be an absolute Linux path starting with "/".',
    };
  }
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, error: 'Path traversal segments ("..") are not allowed in WSL_WORKSPACE_ROOT.' };
  }

  let normalized = path.posix.normalize(trimmed);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }

  if (BLOCKED_WSL_SYSTEM_ROOTS.has(normalized)) {
    return {
      ok: false,
      error: `Refusing to use protected system directory "${normalized}" as WSL_WORKSPACE_ROOT.`,
    };
  }

  const lower = normalized.toLowerCase();
  if (/^\/mnt\/[a-z]$/i.test(lower) || /^\/mnt\/[a-z]\/windows(?:\/|$)/i.test(lower)) {
    return {
      ok: false,
      error: `Refusing to use bare drive or Windows system path "${normalized}" as WSL_WORKSPACE_ROOT.`,
    };
  }

  return { ok: true, normalizedPath: normalized };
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

export async function initializeEnvironmentConfig(
  options: EnvConfigInitOptions = {}
): Promise<SystemConfigurationReport> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const env = options.env ?? process.env;
  const writeEnvFile = options.writeEnvFile ?? true;
  const envFilePath = path.join(rootDir, '.env');
  const envExamplePath = path.join(rootDir, '.env.example');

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

  // Track which variables were already provided before auto-configuration
  const preExistingNonEmpty = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && v.trim() !== '') {
      preExistingNonEmpty.add(k);
    }
  }

  // Step 2: Determine & validate core DATA_DIR + workspaces directory
  if (!env.DATA_DIR || env.DATA_DIR.trim() === '') {
    env.DATA_DIR = './data';
  }
  const resolvedDataDir = path.resolve(rootDir, env.DATA_DIR.trim());
  const resolvedWorkspacesDir = path.join(resolvedDataDir, 'workspaces');
  let dataDirWritable = true;
  try {
    await fs.mkdir(resolvedWorkspacesDir, { recursive: true });
    await fs.access(resolvedWorkspacesDir);
  } catch {
    dataDirWritable = false;
  }

  // Step 3: Probe WSL2 + Ubuntu environment
  const wslReport =
    options.wslReportOverride ??
    (await detectWslEnvironment({
      ...options.detectorOptions,
      workspacePathHost: resolvedWorkspacesDir,
      env,
    }));

  const wslReady = Boolean(
    wslReport.wsl2Detected &&
      wslReport.ubuntuDetected &&
      wslReport.backendValidated &&
      wslReport.selectedDistro
  );

  // Step 4: Auto-populate safe non-secret defaults & locally generated terminal token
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

  if (!preExistingNonEmpty.has('DATA_DIR')) {
    autoConfiguredKeys.add('DATA_DIR');
  }
  setIfMissing('OPENROUTER_CACHE_TTL_MS', '300000');
  setIfMissing('ALLOW_PAID_MODEL_EXECUTION', 'false');
  setIfMissing('MAX_USD_BUDGET_PER_RUN', '0');
  setIfMissing('ENABLE_DOCKER_SANDBOX', 'false');

  if (wslReport.selectedDistro) {
    setIfMissing('WSL_DISTRO_NAME', wslReport.selectedDistro);
  }
  if (wslReport.workspacePathWsl) {
    setIfMissing('WSL_WORKSPACE_ROOT', wslReport.workspacePathWsl);
  }

  const autoDriver: TerminalDriverKind = wslReady ? 'wsl2-ubuntu' : 'preview-sandbox';
  if (!env.TERMINAL_DRIVER || env.TERMINAL_DRIVER.trim() === '' || env.TERMINAL_DRIVER.trim() === 'auto') {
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
  setIfMissing('OPENCODE_ENABLED', 'false');

  // Step 5: Persist safe auto-configured values and generated token to .env (0600, gitignored)
  if (writeEnvFile) {
    const entriesToPersist: Array<{ key: string; value: string; overwriteIfAuto?: boolean }> = [
      { key: 'DATA_DIR', value: env.DATA_DIR ?? './data' },
      { key: 'OPENROUTER_CACHE_TTL_MS', value: env.OPENROUTER_CACHE_TTL_MS ?? '300000' },
      { key: 'ALLOW_PAID_MODEL_EXECUTION', value: env.ALLOW_PAID_MODEL_EXECUTION ?? 'false' },
      { key: 'MAX_USD_BUDGET_PER_RUN', value: env.MAX_USD_BUDGET_PER_RUN ?? '0' },
      { key: 'ENABLE_DOCKER_SANDBOX', value: env.ENABLE_DOCKER_SANDBOX ?? 'false' },
      { key: 'TERMINAL_DRIVER', value: env.TERMINAL_DRIVER ?? autoDriver },
      { key: 'WSL_DISTRO_NAME', value: env.WSL_DISTRO_NAME ?? '' },
      { key: 'WSL_WORKSPACE_ROOT', value: env.WSL_WORKSPACE_ROOT ?? '' },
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
      { key: 'OPENCODE_ENABLED', value: env.OPENCODE_ENABLED ?? 'false' },
    ];

    try {
      await upsertEnvFile(envFilePath, entriesToPersist, envExamplePath);
      envFilePresent = true;
    } catch {
      // Do not crash startup if filesystem is read-only; diagnostics below will reflect this
    }
  }

  sourceTrackingByRoot.set(rootDir, { autoConfiguredKeys, generatedKeys });

  return buildConfigurationReport({
    rootDir,
    env,
    envFilePath: writeEnvFile || envFilePresent ? envFilePath : null,
    envFilePresent,
    dataDirWritable,
    resolvedWorkspacesDir,
    wslReport,
    autoConfiguredKeys,
    generatedKeys,
    activeTerminalBackendOverride: options.activeTerminalBackendOverride,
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
    await fs.access(resolvedWorkspacesDir);
  } catch {
    dataDirWritable = false;
  }

  const wslReport =
    options.wslReportOverride ??
    (await detectWslEnvironment({
      ...options.detectorOptions,
      workspacePathHost: resolvedWorkspacesDir,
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
    wslReport,
    autoConfiguredKeys: tracked?.autoConfiguredKeys ?? new Set(),
    generatedKeys: tracked?.generatedKeys ?? new Set(),
    activeTerminalBackendOverride: options.activeTerminalBackendOverride,
  });
}

async function buildConfigurationReport(params: {
  rootDir: string;
  env: NodeJS.ProcessEnv;
  envFilePath: string | null;
  envFilePresent: boolean;
  dataDirWritable: boolean;
  resolvedWorkspacesDir: string;
  wslReport: WslEnvironmentReport;
  autoConfiguredKeys: Set<string>;
  generatedKeys: Set<string>;
  activeTerminalBackendOverride?: TerminalDriverKind;
}): Promise<SystemConfigurationReport> {
  const { env, wslReport, autoConfiguredKeys, generatedKeys } = params;
  const envGitIgnored = await checkEnvGitIgnored(params.rootDir);
  const diagnostics: SystemConfigDiagnostic[] = [];
  const variables: EnvConfigVariableReport[] = [];

  const wslReady = Boolean(
    wslReport.wsl2Detected &&
      wslReport.ubuntuDetected &&
      wslReport.backendValidated &&
      wslReport.selectedDistro
  );

  // Determine effective active backend safely (Docker is disabled unless explicitly forced)
  const rawDriver = (env.TERMINAL_DRIVER ?? '').trim();
  const dockerEnabled = env.ENABLE_DOCKER_SANDBOX?.trim() === 'true';
  let activeTerminalBackend: TerminalDriverKind =
    params.activeTerminalBackendOverride ??
    (rawDriver === 'wsl2-ubuntu' && wslReady
      ? 'wsl2-ubuntu'
      : rawDriver === 'container' && dockerEnabled
        ? 'container-docker'
        : wslReady && (!rawDriver || rawDriver === 'auto')
          ? 'wsl2-ubuntu'
          : 'preview-sandbox');

  if (params.activeTerminalBackendOverride) {
    activeTerminalBackend = params.activeTerminalBackendOverride;
  }

  // Helper for source classification
  const sourceFor = (key: string): EnvConfigVariableReport['source'] => {
    if (generatedKeys.has(key)) return 'generated_local';
    if (autoConfiguredKeys.has(key)) return 'auto_configured';
    return 'existing_env';
  };

  // 1. DATA_DIR
  const dataDirVal = env.DATA_DIR?.trim() ?? '';
  variables.push({
    key: 'DATA_DIR',
    category: 'core',
    status: !dataDirVal || !params.dataDirWritable ? 'invalid_configuration' : 'automatically_configured',
    required: true,
    isSecret: false,
    hasValue: Boolean(dataDirVal),
    displayValue: dataDirVal || null,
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

  // 2. OPENROUTER_API_KEY
  const hasOpenRouterKey = Boolean(env.OPENROUTER_API_KEY?.trim());
  variables.push({
    key: 'OPENROUTER_API_KEY',
    category: 'ai_models',
    status: hasOpenRouterKey ? 'detected' : 'requires_user_input',
    required: false,
    isSecret: true,
    hasValue: hasOpenRouterKey,
    displayValue: hasOpenRouterKey ? SECRET_MASK : null,
    source: hasOpenRouterKey ? 'existing_env' : 'user_input_required',
    description: 'Optional OpenRouter API key for free/live AI model execution and catalogue discovery.',
    ...(!hasOpenRouterKey
      ? {
          diagnostic:
            'Not set. Deterministic investigation tools continue working; provide your key in Settings or .env to unlock OpenRouter AI models.',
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

  // 3. OPENROUTER_CACHE_TTL_MS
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

  // 7. ENABLE_DOCKER_SANDBOX (explicitly disabled for WSL2 architecture)
  const dockerRaw = env.ENABLE_DOCKER_SANDBOX?.trim();
  const dockerValid = isBooleanString(dockerRaw);
  variables.push({
    key: 'ENABLE_DOCKER_SANDBOX',
    category: 'terminal_wsl2',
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
    description: 'Obsolete Docker sandbox toggle; disabled in favor of WSL2 + Ubuntu or preview sandbox.',
    ...(dockerEnabled
      ? {
          diagnostic:
            'Docker sandboxing is deprecated under the WSL2 + Ubuntu architecture. Set ENABLE_DOCKER_SANDBOX=false unless intentionally testing legacy Docker mode.',
        }
      : {}),
  });
  if (dockerEnabled) {
    diagnostics.push({
      severity: 'warning',
      code: 'DOCKER_LEGACY_ENABLED',
      message: 'ENABLE_DOCKER_SANDBOX is true; Docker has been replaced by WSL2 + Ubuntu.',
      keys: ['ENABLE_DOCKER_SANDBOX'],
    });
  }

  // 8. TERMINAL_DRIVER
  const validDrivers = new Set(['wsl2-ubuntu', 'preview-sandbox', 'preview', 'container', 'auto']);
  let driverStatus: EnvConfigVariableReport['status'] = 'automatically_configured';
  let driverDiag: string | undefined;
  if (!rawDriver || !validDrivers.has(rawDriver)) {
    driverStatus = 'invalid_configuration';
    driverDiag = `Unsupported TERMINAL_DRIVER "${rawDriver}". Expected wsl2-ubuntu or preview-sandbox.`;
  } else if (rawDriver === 'wsl2-ubuntu' && !wslReady) {
    driverStatus = 'missing_dependency';
    driverDiag = `${wslReport.validationReason} Active fallback: ${activeTerminalBackend}.`;
    diagnostics.push({
      severity: 'warning',
      code: 'WSL2_DRIVER_FALLBACK',
      message: driverDiag,
      keys: ['TERMINAL_DRIVER', 'WSL_DISTRO_NAME'],
    });
  } else if (rawDriver === 'wsl2-ubuntu' && wslReady) {
    driverStatus = 'detected';
  } else if (rawDriver === 'container' && !dockerEnabled) {
    driverStatus = 'invalid_configuration';
    driverDiag = 'TERMINAL_DRIVER=container requires ENABLE_DOCKER_SANDBOX=true, which is disabled.';
    diagnostics.push({
      severity: 'warning',
      code: 'DOCKER_DRIVER_DISABLED',
      message: driverDiag,
      keys: ['TERMINAL_DRIVER', 'ENABLE_DOCKER_SANDBOX'],
    });
  }
  variables.push({
    key: 'TERMINAL_DRIVER',
    category: 'terminal_wsl2',
    status: driverStatus,
    required: true,
    isSecret: false,
    hasValue: Boolean(rawDriver),
    displayValue: rawDriver || null,
    source: wslReady && rawDriver === 'wsl2-ubuntu' ? 'detected' : sourceFor('TERMINAL_DRIVER'),
    description: 'Active terminal execution backend (wsl2-ubuntu when WSL2 + Ubuntu is ready, or preview-sandbox).',
    ...(driverDiag ? { diagnostic: driverDiag } : {}),
  });

  // 9. WSL_DISTRO_NAME
  const wslDistroVal = env.WSL_DISTRO_NAME?.trim() || '';
  const wslDistroStatus: EnvConfigVariableReport['status'] = wslReady
    ? 'detected'
    : wslDistroVal
      ? 'missing_dependency'
      : 'missing_dependency';
  variables.push({
    key: 'WSL_DISTRO_NAME',
    category: 'terminal_wsl2',
    status: wslDistroStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(wslDistroVal),
    displayValue: wslDistroVal || null,
    source: wslDistroVal ? (wslReady ? 'detected' : 'existing_env') : 'optional_disabled',
    description: 'Detected WSL2 Ubuntu distribution name used for workspace terminal execution.',
    ...(!wslReady
      ? {
          diagnostic: wslReport.validationReason,
        }
      : {}),
  });

  // 10. WSL_WORKSPACE_ROOT
  const wslWorkspaceVal = env.WSL_WORKSPACE_ROOT?.trim() || '';
  const wslWorkspaceCheck = wslWorkspaceVal
    ? validateWslWorkspaceRootPath(wslWorkspaceVal, params.resolvedWorkspacesDir)
    : null;
  let wslWorkspaceStatus: EnvConfigVariableReport['status'] = 'missing_dependency';
  let wslWorkspaceDiag: string | undefined = !wslReady
    ? 'Available automatically when running on Windows with WSL2 + Ubuntu.'
    : undefined;
  if (wslWorkspaceCheck && !wslWorkspaceCheck.ok) {
    wslWorkspaceStatus = 'invalid_configuration';
    wslWorkspaceDiag = wslWorkspaceCheck.error;
    diagnostics.push({
      severity: 'error',
      code: 'INVALID_WSL_WORKSPACE_ROOT',
      message: wslWorkspaceCheck.error,
      keys: ['WSL_WORKSPACE_ROOT'],
    });
  } else if (wslReady && wslWorkspaceVal) {
    wslWorkspaceStatus = 'detected';
  }
  variables.push({
    key: 'WSL_WORKSPACE_ROOT',
    category: 'terminal_wsl2',
    status: wslWorkspaceStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(wslWorkspaceVal),
    displayValue: wslWorkspaceVal || null,
    source: wslWorkspaceVal ? (wslReady ? 'detected' : 'existing_env') : 'optional_disabled',
    description: 'Linux mount path inside WSL2 corresponding to host challenge workspaces.',
    ...(wslWorkspaceDiag ? { diagnostic: wslWorkspaceDiag } : {}),
  });

  if (!wslReady) {
    diagnostics.push({
      severity: 'info',
      code: 'WSL2_UNAVAILABLE_ON_HOST',
      message: wslReport.validationReason,
      keys: ['WSL_DISTRO_NAME', 'WSL_WORKSPACE_ROOT', 'TERMINAL_DRIVER'],
    });
  } else if (wslReport.missingUtilities.length > 0) {
    diagnostics.push({
      severity: 'info',
      code: 'WSL2_OPTIONAL_UTILITIES_MISSING',
      message: `Optional CTF tools missing inside WSL2 (${wslReport.selectedDistro}): ${wslReport.missingUtilities.join(', ')}.`,
      keys: ['WSL_DISTRO_NAME'],
    });
  }

  // 11. TERMINAL_AUTH_REQUIRED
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

  // 12. TERMINAL_ACCESS_TOKEN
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

  // 13. TERMINAL_NETWORK_MODE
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

  // 14. TERMINAL_COMPETITION_MODE_ENABLED & TERMINAL_ALLOWED_TARGETS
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
    allowedTargetsDiag = 'Competition mode is enabled with no TERMINAL_ALLOWED_TARGETS; terminal fails closed to offline.';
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

  // 15. TERMINAL_REQUIRE_WS_ORIGIN & ALLOWED_WS_ORIGINS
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

  // 16. Stage 6 OpenCode Optional Variables (never invented; remain disabled until configured)
  const opencodeEnabledRaw = env.OPENCODE_ENABLED?.trim() ?? 'false';
  const opencodeEnabled = opencodeEnabledRaw.toLowerCase() === 'true';
  const opencodeServerUrl = env.OPENCODE_SERVER_URL?.trim() ?? '';
  const opencodeCliPath = env.OPENCODE_CLI_PATH?.trim() ?? '';
  const opencodeModel = env.OPENCODE_MODEL?.trim() ?? '';
  const opencodePassword = env.OPENCODE_PASSWORD?.trim() ?? '';

  variables.push({
    key: 'OPENCODE_ENABLED',
    category: 'opencode',
    status: !isBooleanString(opencodeEnabledRaw)
      ? 'invalid_configuration'
      : opencodeEnabled
        ? 'detected'
        : 'optional_disabled',
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeEnabledRaw),
    displayValue: opencodeEnabledRaw,
    source: opencodeEnabled ? 'existing_env' : 'optional_disabled',
    description: 'Enables optional Stage 6 OpenCode coding assistant integration.',
  });

  let serverUrlStatus: EnvConfigVariableReport['status'] = opencodeEnabled
    ? 'requires_user_input'
    : 'optional_disabled';
  let serverUrlDiag: string | undefined;
  const isLocalServer = isLocalhostUrl(opencodeServerUrl);

  if (opencodeServerUrl) {
    if (isValidHttpUrl(opencodeServerUrl)) {
      serverUrlStatus = 'detected';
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
  } else if (opencodeEnabled && !opencodeCliPath) {
    serverUrlDiag = 'Set OPENCODE_SERVER_URL (or OPENCODE_CLI_PATH) to activate OpenCode.';
  }

  variables.push({
    key: 'OPENCODE_SERVER_URL',
    category: 'opencode',
    status: serverUrlStatus,
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeServerUrl),
    displayValue: opencodeServerUrl || null,
    source: opencodeServerUrl ? 'existing_env' : opencodeEnabled ? 'user_input_required' : 'optional_disabled',
    description: 'Optional URL of a running local/remote OpenCode HTTP server.',
    ...(serverUrlDiag ? { diagnostic: serverUrlDiag } : {}),
  });

  const passwordStatus: EnvConfigVariableReport['status'] = opencodePassword
    ? 'detected'
    : opencodeEnabled && opencodeServerUrl && !isLocalServer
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
    source: opencodePassword
      ? 'existing_env'
      : opencodeEnabled && opencodeServerUrl && !isLocalServer
        ? 'user_input_required'
        : 'optional_disabled',
    description:
      'Optional server password for HTTP Basic Authentication (username: opencode). Required for remote server connections.',
  });

  variables.push({
    key: 'OPENCODE_CLI_PATH',
    category: 'opencode',
    status: opencodeCliPath ? 'detected' : 'optional_disabled',
    required: false,
    isSecret: false,
    hasValue: Boolean(opencodeCliPath),
    displayValue: opencodeCliPath || null,
    source: opencodeCliPath ? 'existing_env' : 'optional_disabled',
    description: 'Optional custom path to the OpenCode CLI binary.',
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

  // Legacy Docker variables — only surface if user has them in env (marked deprecated/disabled)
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
        source: 'deprecated_disabled',
        description: 'Legacy Docker container setting preserved for compatibility only; inactive under WSL2.',
        diagnostic: 'Docker sandboxing is disabled; this setting is not used.',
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
    workspaceBoundaryRoot: params.resolvedWorkspacesDir,
    aiCommandExecutionEnabled: false,
    targetFormatNote:
      'TERMINAL_ALLOWED_TARGETS permits only explicit competition endpoints ([tcp://|udp://]host:port) when restricted competition mode is opted in. Filesystem access stays confined to DATA_DIR/workspaces.',
  };

  const hasError = diagnostics.some((d) => d.severity === 'error');

  return {
    initializedAt: new Date().toISOString(),
    envFilePath: params.envFilePath,
    envFilePresent: params.envFilePresent,
    valid: !hasError,
    activeTerminalBackend,
    wsl: wslReport,
    terminalSecurity,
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
