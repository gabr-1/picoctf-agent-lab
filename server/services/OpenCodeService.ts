import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  Challenge,
  OpenCodeConnectionMode,
  OpenCodeHealthStatus,
  OpenCodeMessage,
  OpenCodePatchChange,
  OpenCodeProposal,
  OpenCodeRuntimeEnvironment,
  OpenCodeSession,
  OpenCodeToolCallSummary,
  OpenCodeWorkspaceResponse,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import {
  canAccessChallenge,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';
import { OpenCodeWorkspaceStore } from '../storage/OpenCodeWorkspaceStore.js';
import { Stage5WorkspaceStore } from '../storage/Stage5WorkspaceStore.js';
import {
  auditWorkspaceSymlinks,
  measureWorkspaceBytes,
  resolveConfinedWorkspacePath,
} from '../terminal/workspacePathGuard.js';
import { OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import type { BuilderWorkspaceManager } from './BuilderWorkspaceManager.js';

const execFileAsync = promisify(execFile);

const MAX_PROMPT_CHARS = 12_000;
const MAX_CONTEXT_FILE_CHARS = 3_500;
const MAX_TOTAL_CONTEXT_CHARS = 12_000;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_WORKSPACE_BYTES = 100 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_OPENCODE_CALL_TIMEOUT_MS = 120_000;

function getOpenCodeCallTimeoutMs(): number {
  const raw = Number(process.env.OPENCODE_CALL_TIMEOUT_MS ?? '');
  if (Number.isFinite(raw) && raw >= 5_000 && raw <= 300_000) return raw;
  return DEFAULT_OPENCODE_CALL_TIMEOUT_MS;
}

export interface OpenCodePermissionRule {
  permission: string;
  pattern: string;
  action: 'allow' | 'ask' | 'deny';
}

/**
 * Per-session native OpenCode permission rulesets matching v1.19.6 OpenAPI schema.
 * Builder unlocks native workspace file tools directly inside the isolated project dir.
 * CTF stays read-only/human-approval strictly separated from Builder.
 */
export function buildSessionPermissionRuleset(isBuildProject: boolean): OpenCodePermissionRule[] {
  if (isBuildProject) {
    return [
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'glob', pattern: '*', action: 'allow' },
      { permission: 'grep', pattern: '*', action: 'allow' },
      { permission: 'list', pattern: '*', action: 'allow' },
      { permission: 'todowrite', pattern: '*', action: 'allow' },
      { permission: 'edit', pattern: '*', action: 'allow' },
      { permission: 'write', pattern: '*', action: 'allow' },
      { permission: 'patch', pattern: '*', action: 'allow' },
      { permission: 'bash', pattern: '*', action: 'deny' },
      { permission: 'webfetch', pattern: '*', action: 'deny' },
      { permission: 'external_directory', pattern: '*', action: 'deny' },
    ];
  }
  return [
    { permission: 'read', pattern: '*', action: 'allow' },
    { permission: 'glob', pattern: '*', action: 'allow' },
    { permission: 'grep', pattern: '*', action: 'allow' },
    { permission: 'list', pattern: '*', action: 'allow' },
    { permission: 'todowrite', pattern: '*', action: 'allow' },
    { permission: 'edit', pattern: '*', action: 'ask' },
    { permission: 'write', pattern: '*', action: 'ask' },
    { permission: 'patch', pattern: '*', action: 'ask' },
    { permission: 'bash', pattern: '*', action: 'deny' },
    { permission: 'webfetch', pattern: '*', action: 'deny' },
    { permission: 'external_directory', pattern: '*', action: 'deny' },
  ];
}

export class OpenCodeServiceError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'OpenCodeServiceError';
    this.statusCode = statusCode;
  }
}

export interface OpenCodeCliRunnerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type OpenCodeCliRunner = (params: {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}) => Promise<OpenCodeCliRunnerResult>;

export interface OpenCodeServiceOptions {
  store: ChallengeStore;
  openCodeStore: OpenCodeWorkspaceStore;
  stage5Store?: Stage5WorkspaceStore;
  enabled?: boolean;
  serverUrl?: string;
  password?: string;
  cliPath?: string;
  defaultModel?: string;
  fetchFn?: typeof fetch;
  cliRunner?: OpenCodeCliRunner;
  retryDelayMs?: number;
  runtimeManager?: OpenCodeRuntimeManager;
  builderManager?: BuilderWorkspaceManager;
}

function sanitizeServerUrlForStatus(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

export function classifyOpenCodeConnectionMode(serverUrl?: string): OpenCodeConnectionMode {
  if (!serverUrl || !serverUrl.trim()) {
    return 'unconfigured';
  }
  try {
    const parsed = new URL(serverUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    ) {
      return 'local';
    }
    return 'remote';
  } catch {
    return 'unconfigured';
  }
}

export function detectRuntimeEnvironment(): OpenCodeRuntimeEnvironment {
  if (process.env.K_SERVICE?.startsWith('ais-') || process.env.AIS_ENV) {
    return 'ai-studio-preview';
  }
  if (process.env.K_SERVICE) {
    return 'cloud-run';
  }
  if (process.env.CLOUD_SHELL === 'true' || process.env.DEVSHELL_PROJECT_ID) {
    return 'cloud-shell';
  }
  return 'local';
}

function redactAllSecrets(input: string): string {
  let out = redactProviderSecrets(input);
  const secrets = [
    process.env.OPENROUTER_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.TERMINAL_ACCESS_TOKEN,
    process.env.OPENCODE_PASSWORD,
    process.env.OPENCODE_API_KEY,
    process.env.EXECUTION_SERVICE_TOKEN,
    process.env.MODEL_PROVIDER_CONFIG,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED_SECRET]');
  }
  out = out.replace(/\b(sk-[a-zA-Z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '[REDACTED_SECRET]');
  return out;
}

function buildSanitizedCliEnv(): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP']) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      safe[key] = val;
    }
  }
  // Force OpenCode CLI to deny shell execution, web fetch, and automatic file writes
  safe.OPENCODE_PERMISSION = JSON.stringify({
    edit: 'ask',
    bash: 'deny',
    webfetch: 'deny',
  });
  return safe;
}

async function defaultCliRunner(params: {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<OpenCodeCliRunnerResult> {
  try {
    const { stdout, stderr } = await execFileAsync(params.bin, params.args, {
      cwd: params.cwd,
      env: params.env,
      timeout: params.timeoutMs,
      maxBuffer: 512 * 1024,
      shell: false,
    });
    return {
      stdout: typeof stdout === 'string' ? stdout : String(stdout),
      stderr: typeof stderr === 'string' ? stderr : String(stderr),
      exitCode: 0,
    };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: string | number;
    };
    return {
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : e.message,
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

export function validateProposedRelativePath(rawPath: string): {
  ok: true;
  relativePath: string;
} | {
  ok: false;
  reason: string;
} {
  let clean = rawPath.trim().replace(/^["'`]|["'`]$/g, '');
  if (!clean) {
    return { ok: false, reason: 'Empty file path rejected.' };
  }
  if (clean.includes('\0') || clean.includes('\\') || /^[a-zA-Z]:/.test(clean)) {
    return { ok: false, reason: `Unsafe path syntax rejected: "${clean}".` };
  }
  if (clean === '/workspace' || clean === '.') {
    return { ok: false, reason: 'Patch must target a file inside /workspace, not the root directory.' };
  }
  if (clean.startsWith('/workspace/')) {
    clean = clean.slice('/workspace/'.length);
  } else if (clean.startsWith('/')) {
    return { ok: false, reason: `Absolute host path "${clean}" is outside /workspace.` };
  }

  clean = clean.replace(/^\.\//, '');
  const segments = clean.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { ok: false, reason: 'Patch target path is empty.' };
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return { ok: false, reason: `Path traversal segment rejected in "${rawPath}".` };
    }
    if (
      seg === '.git' ||
      seg === 'node_modules' ||
      seg.startsWith('.env') ||
      seg === '.opencode'
    ) {
      return { ok: false, reason: `Protected directory/file "${seg}" cannot be modified by OpenCode.` };
    }
  }
  return { ok: true, relativePath: segments.join('/') };
}

function buildUnifiedDiff(relPath: string, beforeText: string | null, afterText: string): string {
  const beforeLines = beforeText === null ? [] : beforeText.split('\n');
  const afterLines = afterText.split('\n');
  const header = [
    `--- ${beforeText === null ? '/dev/null' : `a/${relPath}`}`,
    `+++ b/${relPath}`,
    `@@ -${beforeText === null ? 0 : 1},${beforeLines.length} +1,${afterLines.length} @@`,
  ];
  const body = [
    ...beforeLines.slice(0, 60).map((l) => `-${l}`),
    ...(beforeLines.length > 60 ? ['-... (truncated)'] : []),
    ...afterLines.slice(0, 120).map((l) => `+${l}`),
    ...(afterLines.length > 120 ? ['+... (truncated)'] : []),
  ];
  return [...header, ...body].join('\n');
}

interface ParsedFileBlock {
  rawPath: string;
  content: string;
}

function extractFileBlocksFromReply(replyText: string): ParsedFileBlock[] {
  const blocks: ParsedFileBlock[] = [];
  const seenPaths = new Set<string>();

  // Match patterns like:
  // FILE: solve.py\n```python\n...\n```
  // or ```python file=solve.py\n...\n```
  const explicitFilePattern =
    /(?:^|\n)(?:FILE|PATCH|CREATE|UPDATE)\s*:\s*`?([^\n`]+)`?\s*\n+```[a-zA-Z0-9_-]*\n([\s\S]*?)```/gi;
  for (const match of replyText.matchAll(explicitFilePattern)) {
    const rawPath = match[1]?.trim() ?? '';
    const content = match[2] ?? '';
    if (rawPath && !seenPaths.has(rawPath)) {
      seenPaths.add(rawPath);
      blocks.push({ rawPath, content });
    }
  }

  const fenceMetaPattern =
    /```[a-zA-Z0-9_-]*\s+(?:file|path)=["']?([^\s"'`]+)["']?\s*\n([\s\S]*?)```/gi;
  for (const match of replyText.matchAll(fenceMetaPattern)) {
    const rawPath = match[1]?.trim() ?? '';
    const content = match[2] ?? '';
    if (rawPath && !seenPaths.has(rawPath)) {
      seenPaths.add(rawPath);
      blocks.push({ rawPath, content });
    }
  }

  return blocks;
}

function extractToolCallsFromParts(parts: unknown[]): OpenCodeToolCallSummary[] {
  const out: OpenCodeToolCallSummary[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.type !== 'tool') continue;
    const tool = typeof p.tool === 'string' ? p.tool : 'tool';
    const callId = typeof p.callID === 'string' ? p.callID : typeof p.id === 'string' ? p.id : 'call';
    const state = p.state && typeof p.state === 'object' ? (p.state as Record<string, unknown>) : null;
    const rawStatus = typeof state?.status === 'string' ? state.status : 'completed';
    const status: OpenCodeToolCallSummary['status'] =
      rawStatus === 'pending' || rawStatus === 'running' || rawStatus === 'error'
        ? rawStatus
        : 'completed';
    const title = typeof state?.title === 'string' ? redactAllSecrets(state.title).slice(0, 120) : undefined;
    const inputSummary =
      state?.input !== undefined
        ? redactAllSecrets(
            typeof state.input === 'string' ? state.input : JSON.stringify(state.input)
          ).slice(0, 180)
        : undefined;
    const outputRaw =
      typeof state?.output === 'string'
        ? state.output
        : typeof state?.error === 'string'
          ? state.error
          : undefined;
    const outputSummary = outputRaw ? redactAllSecrets(outputRaw).slice(0, 240) : undefined;
    out.push({
      tool,
      callId,
      status,
      ...(title ? { title } : {}),
      ...(inputSummary ? { inputSummary } : {}),
      ...(outputSummary ? { outputSummary } : {}),
    });
  }
  return out;
}

function extractAssistantError(info: Record<string, unknown> | null): string | undefined {
  if (!info || !info.error || typeof info.error !== 'object') return undefined;
  const errObj = info.error as Record<string, unknown>;
  const name = typeof errObj.name === 'string' ? errObj.name : 'OpenCodeError';
  const data = errObj.data && typeof errObj.data === 'object' ? (errObj.data as Record<string, unknown>) : null;
  const msg =
    typeof data?.message === 'string'
      ? data.message
      : typeof errObj.message === 'string'
        ? errObj.message
        : '';
  return redactAllSecrets(msg ? `${name}: ${msg}` : name).slice(0, 300);
}

function extractTextFromOpenCodePayload(payload: unknown): {
  text: string;
  structuredPatches: ParsedFileBlock[];
  toolCalls: OpenCodeToolCallSummary[];
  assistantError?: string;
  model?: string;
} {
  if (typeof payload === 'string') {
    return { text: payload, structuredPatches: [], toolCalls: [] };
  }
  if (!payload || typeof payload !== 'object') {
    return { text: '', structuredPatches: [], toolCalls: [] };
  }

  const obj = payload as Record<string, unknown>;
  const structuredPatches: ParsedFileBlock[] = [];

  if (Array.isArray(obj.patches)) {
    for (const p of obj.patches) {
      if (p && typeof p === 'object') {
        const rec = p as Record<string, unknown>;
        if (typeof rec.filePath === 'string' && typeof rec.content === 'string') {
          structuredPatches.push({ rawPath: rec.filePath, content: rec.content });
        }
      }
    }
  }

  const partsText: string[] = [];
  const toolCalls = Array.isArray(obj.parts) ? extractToolCallsFromParts(obj.parts) : [];
  if (Array.isArray(obj.parts)) {
    for (const part of obj.parts) {
      if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>;
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
          partsText.push(p.text);
        } else if (!p.type && typeof p.text === 'string' && p.text.trim()) {
          partsText.push(p.text);
        } else if (typeof p.content === 'string' && p.content.trim()) {
          partsText.push(p.content);
        }
      }
    }
  }

  const directText =
    partsText.join('\n\n') ||
    (typeof obj.content === 'string' ? obj.content : '') ||
    (typeof obj.response === 'string' ? obj.response : '') ||
    (typeof obj.message === 'string' ? obj.message : '');

  const info = obj.info && typeof obj.info === 'object' ? (obj.info as Record<string, unknown>) : null;
  const assistantError = extractAssistantError(info);
  const model =
    typeof obj.model === 'string'
      ? obj.model
      : info && typeof info.providerID === 'string' && typeof info.modelID === 'string'
        ? `${info.providerID}/${info.modelID}`
        : info && typeof info.modelID === 'string'
          ? info.modelID
          : undefined;

  return {
    text: directText,
    structuredPatches,
    toolCalls,
    ...(assistantError ? { assistantError } : {}),
    ...(model ? { model } : {}),
  };
}

export class OpenCodeService {
  private readonly store: ChallengeStore;
  private readonly openCodeStore: OpenCodeWorkspaceStore;
  private readonly stage5Store?: Stage5WorkspaceStore;
  private readonly enabledOverride?: boolean;
  private readonly serverUrlOverride?: string;
  private readonly passwordOverride?: string;
  private readonly cliPathOverride?: string;
  private readonly defaultModelOverride?: string;
  private readonly fetchFn: typeof fetch;
  private readonly cliRunner: OpenCodeCliRunner;
  private readonly retryDelayMs: number;
  private readonly runtimeManager?: OpenCodeRuntimeManager;
  private readonly builderManager?: BuilderWorkspaceManager;
  private cachedHealth: OpenCodeHealthStatus | null = null;
  private cachedAtMs = 0;
  private lastSuccessfulModelResponseAt: string | undefined;
  private lastModelError: string | undefined;
  private readonly activeSessionRequests = new Set<string>();
  private readonly recentRequestResults = new Map<
    string,
    {
      session: OpenCodeSession;
      userMessage: OpenCodeMessage;
      assistantMessage: OpenCodeMessage;
      createdProposals: OpenCodeProposal[];
    }
  >();

  constructor(options: OpenCodeServiceOptions) {
    this.store = options.store;
    this.openCodeStore = options.openCodeStore;
    this.stage5Store = options.stage5Store;
    this.enabledOverride = options.enabled;
    this.serverUrlOverride = options.serverUrl;
    this.passwordOverride = options.password;
    this.cliPathOverride = options.cliPath;
    this.defaultModelOverride = options.defaultModel;
    this.fetchFn = options.fetchFn ?? fetch;
    this.cliRunner = options.cliRunner ?? defaultCliRunner;
    this.retryDelayMs = options.retryDelayMs ?? 250;
    this.runtimeManager = options.runtimeManager;
    this.builderManager = options.builderManager;
  }

  public getRuntimeManager(): OpenCodeRuntimeManager | undefined {
    return this.runtimeManager;
  }

  private isInternalRuntimePreferred(): boolean {
    if (this.enabledOverride === false) return false;
    if ((process.env.OPENCODE_INTERNAL_RUNTIME ?? '').trim().toLowerCase() === 'false') {
      return false;
    }
    const explicitUrl = (this.serverUrlOverride ?? process.env.OPENCODE_SERVER_URL ?? '').trim();
    return !explicitUrl && Boolean(this.runtimeManager);
  }

  private getConfig() {
    const explicitUrl = (this.serverUrlOverride ?? process.env.OPENCODE_SERVER_URL ?? '')
      .trim()
      .replace(/\/+$/, '');
    const explicitPassword = (this.passwordOverride ?? process.env.OPENCODE_PASSWORD ?? '').trim();
    const explicitCli = (this.cliPathOverride ?? process.env.OPENCODE_CLI_PATH ?? '').trim();
    const defaultModel =
      (this.defaultModelOverride ?? process.env.OPENCODE_MODEL ?? '').trim() || undefined;
    const explicitEnabledRaw =
      this.enabledOverride !== undefined
        ? String(this.enabledOverride)
        : process.env.OPENCODE_ENABLED;

    // When no external server URL is set and internal runtime is attached & not explicitly disabled,
    // automatically use the internally managed OpenCode runtime.
    const managed = this.isInternalRuntimePreferred()
      ? this.runtimeManager!.getManagedConnection()
      : null;

    if (managed?.active && managed.serverUrl && managed.password) {
      return {
        enabled: true,
        serverUrl: managed.serverUrl,
        password: managed.password,
        cliPath: explicitCli || managed.cliPath || '',
        defaultModel: defaultModel || managed.configuredModel,
        managedInternally: true,
        connectedProviders: managed.connectedProviders,
        configuredModel: managed.configuredModel,
        providerConfigured: managed.providerConfigured,
        modelAvailable: managed.modelAvailable,
        setupRequired: managed.setupRequired,
        nativeConfigPath: managed.nativeConfigPath,
        lastSuccessfulModelResponseAt:
          managed.lastSuccessfulModelResponseAt ?? this.lastSuccessfulModelResponseAt,
        lastModelError: managed.lastModelError ?? this.lastModelError,
        inFlightRequests: managed.inFlightRequests,
        lastSessionActivityAt: managed.lastSessionActivityAt,
        openRouterProviderConnected: managed.openRouterProviderConnected,
        openRouterModel: managed.configuredModel,
      };
    }

    const enabled =
      this.enabledOverride === false
        ? false
        : this.isInternalRuntimePreferred()
          ? true
          : (explicitEnabledRaw ?? 'false').trim().toLowerCase() === 'true';

    return {
      enabled,
      serverUrl: explicitUrl,
      password: explicitPassword,
      cliPath: explicitCli || managed?.cliPath || '',
      defaultModel: defaultModel || managed?.configuredModel,
      managedInternally: this.isInternalRuntimePreferred(),
      connectedProviders: managed?.connectedProviders,
      configuredModel: defaultModel || managed?.configuredModel,
      providerConfigured: managed?.providerConfigured,
      modelAvailable: managed?.modelAvailable,
      setupRequired: managed?.setupRequired,
      nativeConfigPath: managed?.nativeConfigPath,
      lastSuccessfulModelResponseAt:
        managed?.lastSuccessfulModelResponseAt ?? this.lastSuccessfulModelResponseAt,
      lastModelError: managed?.lastModelError ?? this.lastModelError,
      inFlightRequests: managed?.inFlightRequests ?? this.activeSessionRequests.size,
      lastSessionActivityAt: managed?.lastSessionActivityAt,
      openRouterProviderConnected: false,
      openRouterModel: defaultModel || managed?.configuredModel,
    };
  }

  public resetCache(): void {
    this.cachedHealth = null;
    this.cachedAtMs = 0;
  }

  public getCachedHealthStatus(): OpenCodeHealthStatus {
    if (this.cachedHealth) {
      return this.cachedHealth;
    }
    const cfg = this.getConfig();
    const connectionMode = classifyOpenCodeConnectionMode(cfg.serverUrl);
    const runtimeEnvironment = detectRuntimeEnvironment();
    return {
      enabled: cfg.enabled,
      available: false,
      mode: cfg.enabled ? 'unavailable' : 'disabled',
      ...(cfg.serverUrl ? { serverUrl: sanitizeServerUrlForStatus(cfg.serverUrl) } : {}),
      ...(cfg.defaultModel ? { model: cfg.defaultModel } : {}),
      ...(cfg.managedInternally ? { managedInternally: true } : {}),
      reason: cfg.enabled
        ? 'Internal OpenCode runtime is initializing.'
        : 'OpenCode integration is disabled.',
      aiCommandExecutionEnabled: false,
      autoApplyDisabled: true,
      checkedAt: new Date().toISOString(),
      connectionMode,
      runtimeEnvironment,
      authConfigured: Boolean(cfg.password),
    };
  }

  public async getHealthStatus(forceRefresh = false): Promise<OpenCodeHealthStatus> {
    // Auto-start or await internal runtime if preferred and not yet active
    if (this.isInternalRuntimePreferred() && this.runtimeManager) {
      const currentManaged = this.runtimeManager.getManagedConnection();
      if (!currentManaged.active) {
        await this.runtimeManager.start().catch(() => null);
      }
    }

    const cfg = this.getConfig();
    const activeSafeUrl = cfg.serverUrl ? sanitizeServerUrlForStatus(cfg.serverUrl) : undefined;
    const cachedUrlMismatch =
      this.cachedHealth !== null &&
      this.cachedHealth.available &&
      this.cachedHealth.mode === 'http-server' &&
      this.cachedHealth.serverUrl !== activeSafeUrl;
    if (
      !forceRefresh &&
      !cachedUrlMismatch &&
      this.cachedHealth &&
      Date.now() - this.cachedAtMs < 15_000
    ) {
      return this.cachedHealth;
    }

    const checkedAt = new Date().toISOString();
    const connectionMode = classifyOpenCodeConnectionMode(cfg.serverUrl);
    const runtimeEnvironment = detectRuntimeEnvironment();
    const authConfigured = Boolean(cfg.password);

    if (!cfg.enabled) {
      this.cachedHealth = {
        enabled: false,
        available: false,
        mode: 'disabled',
        reason: 'OpenCode integration is disabled via runtime configuration.',
        aiCommandExecutionEnabled: false,
        autoApplyDisabled: true,
        checkedAt,
        connectionMode,
        runtimeEnvironment,
        authConfigured,
      };
      this.cachedAtMs = Date.now();
      return this.cachedHealth;
    }

    let lastHttpAuthStatus: number | null = null;

    // 1. Probe HTTP OpenCode server if OPENCODE_SERVER_URL is configured
    if (cfg.serverUrl) {
      const safeUrl = sanitizeServerUrlForStatus(cfg.serverUrl);
      const headers: Record<string, string> = {};
      if (cfg.password) {
        const basicAuth = Buffer.from(`opencode:${cfg.password}`).toString('base64');
        headers.Authorization = `Basic ${basicAuth}`;
      }

      for (const healthPath of ['/global/health', '/health']) {
        try {
          const res = await this.fetchFn(`${cfg.serverUrl}${healthPath}`, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          });
          if (res.ok) {
            const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
            // Reject SPA fallback HTML returned by OpenCode v1.19.6 on unknown API paths
            if (ctype.includes('text/html')) {
              continue;
            }
            let version: string | undefined;
            try {
              const json = (await res.json()) as { version?: unknown; healthy?: unknown };
              if (typeof json.version === 'string') {
                version = json.version;
              }
            } catch {
              // Ignore non-JSON health body when status is 200 and not HTML
            }
            let nativeProviders: string[] | undefined = cfg.connectedProviders;
            let nativeConfiguredModel: string | undefined = cfg.configuredModel;
            let nativeProviderConfigured: boolean | undefined = cfg.providerConfigured;
            let nativeModelAvailable: boolean | undefined = cfg.modelAvailable;
            let nativeSetupRequired: boolean | undefined = cfg.setupRequired;

            if (!cfg.managedInternally) {
              try {
                const provRes = await this.fetchFn(`${cfg.serverUrl}/provider`, {
                  method: 'GET',
                  headers,
                  signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
                });
                const provType = (provRes.headers.get('content-type') ?? '').toLowerCase();
                if (provRes.ok && provType.includes('application/json')) {
                  const provJson = (await provRes.json()) as {
                    connected?: unknown;
                    default?: Record<string, unknown>;
                    all?: Array<{ id?: unknown; models?: Record<string, { status?: unknown }> }>;
                  };
                  const list = Array.isArray(provJson.connected)
                    ? provJson.connected.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                    : [];
                  nativeProviders = [...new Set(list)];
                  nativeProviderConfigured = nativeProviders.length > 0;
                  nativeSetupRequired = !nativeProviderConfigured;
                  const defaults = provJson.default && typeof provJson.default === 'object' ? provJson.default : {};
                  const all = Array.isArray(provJson.all) ? provJson.all : [];
                  nativeModelAvailable =
                    nativeProviderConfigured &&
                    nativeProviders.some((pid) => {
                      if (typeof defaults[pid] === 'string' && defaults[pid]) return true;
                      const match = all.find((p) => p?.id === pid);
                      return Boolean(
                        match?.models &&
                          Object.values(match.models).some((m) => m && m.status !== 'deprecated')
                      );
                    });
                }
              } catch {
                // Leave undefined when /provider cannot be reached on external server
              }
              try {
                const cfgRes = await this.fetchFn(`${cfg.serverUrl}/config`, {
                  method: 'GET',
                  headers,
                  signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
                });
                const cfgType = (cfgRes.headers.get('content-type') ?? '').toLowerCase();
                if (cfgRes.ok && cfgType.includes('application/json')) {
                  const cfgJson = (await cfgRes.json()) as { model?: unknown };
                  if (typeof cfgJson.model === 'string' && cfgJson.model.trim()) {
                    nativeConfiguredModel = cfgJson.model.trim();
                  }
                }
              } catch {
                // Optional probe
              }
            }

            const modeDesc = cfg.managedInternally
              ? `OpenCode runtime is running locally (${safeUrl ?? '127.0.0.1'}).`
              : connectionMode === 'remote'
                ? `Connected to remote OpenCode HTTP server (${safeUrl ?? 'configured'}).`
                : runtimeEnvironment === 'cloud-run'
                  ? `Connected to Cloud Run OpenCode sidecar (${safeUrl ?? 'http://127.0.0.1:4096'}).`
                  : `Connected to local OpenCode HTTP server (${safeUrl ?? 'configured'} / same runtime).`;

            const readinessSuffix =
              nativeProviderConfigured === false
                ? " No native provider is configured. Configure a provider in OpenCode's native config (opencode.jsonc) or via 'opencode auth login'."
                : nativeProviderConfigured === true && nativeModelAvailable === false
                  ? ` Provider(s) connected (${(nativeProviders ?? []).join(', ')}), but no usable model is available. Set a valid model in OpenCode's native config.`
                  : nativeProviderConfigured === true && cfg.lastSuccessfulModelResponseAt
                    ? ` Native provider(s) connected (${(nativeProviders ?? []).join(', ')}) with verified model response.`
                    : nativeProviderConfigured === true
                      ? ` Native provider(s) connected (${(nativeProviders ?? []).join(', ')}). Human approval required for file changes.`
                      : ' Human approval required for all file changes.';

            this.cachedHealth = {
              enabled: true,
              available: true,
              mode: 'http-server',
              ...(safeUrl ? { serverUrl: safeUrl } : {}),
              ...(version ? { version } : {}),
              ...(nativeConfiguredModel || cfg.defaultModel
                ? { model: nativeConfiguredModel || cfg.defaultModel }
                : {}),
              reason: `${modeDesc}${readinessSuffix}`,
              aiCommandExecutionEnabled: false,
              autoApplyDisabled: true,
              checkedAt,
              connectionMode,
              runtimeEnvironment,
              authConfigured,
              managedInternally: cfg.managedInternally,
              apiCompatible: true,
              ...(nativeProviders !== undefined ? { connectedProviders: nativeProviders } : {}),
              ...(nativeConfiguredModel ? { configuredModel: nativeConfiguredModel } : {}),
              ...(nativeProviderConfigured !== undefined
                ? { providerConfigured: nativeProviderConfigured }
                : {}),
              ...(nativeModelAvailable !== undefined
                ? { modelAvailable: nativeModelAvailable }
                : {}),
              ...(nativeSetupRequired !== undefined ? { setupRequired: nativeSetupRequired } : {}),
              ...(cfg.nativeConfigPath ? { nativeConfigPath: cfg.nativeConfigPath } : {}),
              ...(cfg.lastSuccessfulModelResponseAt
                ? { lastSuccessfulModelResponseAt: cfg.lastSuccessfulModelResponseAt }
                : {}),
              ...(cfg.lastModelError ? { lastModelError: cfg.lastModelError } : {}),
              inFlightRequests: cfg.inFlightRequests ?? this.activeSessionRequests.size,
              ...(cfg.lastSessionActivityAt
                ? { lastSessionActivityAt: cfg.lastSessionActivityAt }
                : {}),
              openRouterProviderConnected: nativeProviders
                ? nativeProviders.includes('openrouter')
                : cfg.openRouterProviderConnected,
              ...(nativeConfiguredModel ? { openRouterModel: nativeConfiguredModel } : {}),
            };
            this.cachedAtMs = Date.now();
            return this.cachedHealth;
          }
          if (res.status === 401 || res.status === 403) {
            lastHttpAuthStatus = res.status;
            break;
          }
        } catch {
          // Try fallback health path or CLI probe
        }
      }
    }

    // 2. Probe local OpenCode CLI binary ONLY when NOT using internal managed HTTP server
    if (cfg.cliPath && !cfg.managedInternally) {
      const cliCheck = await this.cliRunner({
        bin: cfg.cliPath,
        args: ['--version'],
        cwd: process.cwd(),
        env: buildSanitizedCliEnv(),
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (cliCheck.exitCode === 0 && cliCheck.stdout.trim().length > 0) {
        const version = cliCheck.stdout.trim().split('\n')[0]?.slice(0, 48);
        this.cachedHealth = {
          enabled: true,
          available: true,
          mode: 'cli',
          ...(version ? { version } : {}),
          ...(cfg.defaultModel ? { model: cfg.defaultModel } : {}),
          reason: `Local OpenCode CLI available (${version ?? 'detected'}). Bash execution denied and auto-apply disabled.`,
          aiCommandExecutionEnabled: false,
          autoApplyDisabled: true,
          checkedAt,
          connectionMode,
          runtimeEnvironment,
          authConfigured,
        };
        this.cachedAtMs = Date.now();
        return this.cachedHealth;
      }
    }

    let unavailableReason: string;
    if (cfg.managedInternally && this.runtimeManager && !cfg.serverUrl) {
      const rt = await this.runtimeManager.getStatus(false).catch(() => null);
      if (rt?.state === 'not_installed') {
        unavailableReason =
          rt.lastError ||
          'OpenCode executable was not found. Install the pinned opencode-ai package or configure OPENCODE_SERVER_URL in Settings.';
      } else if (rt?.state === 'starting' || rt?.state === 'bootstrapping') {
        unavailableReason =
          'Internal OpenCode runtime is still starting up. Retry shortly or check Settings → Internal Runtime.';
      } else if (rt?.state === 'crashed' || rt?.state === 'unavailable') {
        unavailableReason =
          rt.lastError ||
          rt.reason ||
          'Internal OpenCode runtime failed to start or crashed. Check Settings → Internal Runtime for diagnostics.';
      } else {
        unavailableReason =
          rt?.reason ||
          'Internal OpenCode runtime is currently stopped. Restart it from Settings → Internal Runtime.';
      }
    } else if (cfg.serverUrl) {
      const safeUrl = sanitizeServerUrlForStatus(cfg.serverUrl) ?? cfg.serverUrl;
      if (lastHttpAuthStatus === 401 || lastHttpAuthStatus === 403) {
        unavailableReason = !cfg.password
          ? `OpenCode server (${safeUrl}) rejected unauthenticated request (HTTP ${lastHttpAuthStatus}). Configure OPENCODE_PASSWORD for HTTP Basic Authentication (username: opencode).`
          : `OpenCode server (${safeUrl}) rejected HTTP Basic Authentication credentials (HTTP ${lastHttpAuthStatus}). Verify OPENCODE_PASSWORD matches the OpenCode server secret.`;
      } else if (
        connectionMode === 'local' &&
        (runtimeEnvironment === 'ai-studio-preview' || runtimeEnvironment === 'cloud-run')
      ) {
        unavailableReason = `Local OpenCode server at ${safeUrl} is unreachable. Note: In AI Studio preview and Cloud Run, 'localhost' refers to this application container, not Google Cloud Shell. Cloud Shell localhost is not directly accessible here. Use an authenticated remote server URL or a local container sidecar.`;
      } else if (connectionMode === 'remote') {
        if (!cfg.password) {
          unavailableReason = `Remote OpenCode server (${safeUrl}) is unreachable or missing credentials. Remote servers require OPENCODE_PASSWORD for HTTP Basic Authentication.`;
        } else {
          unavailableReason = `Remote OpenCode server (${safeUrl}) is unreachable. Check network reachability, server status, and credentials.`;
        }
      } else {
        unavailableReason = `Configured OpenCode HTTP server (${safeUrl}) is unreachable and local opencode CLI was not found. Stages 1-5 remain unaffected.`;
      }
    } else {
      unavailableReason =
        'OpenCode server/CLI not detected locally. Configure OPENCODE_SERVER_URL (with OPENCODE_PASSWORD for remote) in Settings to enable live assistance.';
    }

    this.cachedHealth = {
      enabled: true,
      available: false,
      mode: 'unavailable',
      ...(cfg.serverUrl ? { serverUrl: sanitizeServerUrlForStatus(cfg.serverUrl) } : {}),
      ...(cfg.defaultModel ? { model: cfg.defaultModel } : {}),
      reason: unavailableReason,
      aiCommandExecutionEnabled: false,
      autoApplyDisabled: true,
      checkedAt,
      connectionMode,
      runtimeEnvironment,
      authConfigured,
    };
    this.cachedAtMs = Date.now();
    return this.cachedHealth;
  }

  private async authorizeChallenge(
    challengeId: string,
    auth: TerminalAuthContext
  ): Promise<{ challenge: Challenge; workspaceDir: string }> {
    if (this.builderManager && this.builderManager.isBuilderProjectId(challengeId)) {
      const project = await this.builderManager.getProject(challengeId);
      if (!project) {
        throw new OpenCodeServiceError('Project workspace not found.', 404);
      }
      if (project.ownerId && project.ownerId !== auth.ownerId) {
        throw new OpenCodeServiceError('Cross-user workspace access denied.', 403);
      }
      const workspaceDir = await this.builderManager.resolveWorkspacePath(project.id);
      if (!workspaceDir) {
        throw new OpenCodeServiceError('Project workspace directory not found.', 404);
      }
      const symlinkAudit = await auditWorkspaceSymlinks(workspaceDir, {
        removeBlockedSymlinks: true,
      });
      if (!symlinkAudit.clean) {
        throw new OpenCodeServiceError(
          'Blocked unsafe symbolic link inside project workspace.',
          400
        );
      }
      const challengeDescriptor: Challenge = {
        id: project.id,
        ownerId: project.ownerId,
        title: project.title,
        category: 'General Skills',
        difficulty: 'easy',
        points: 0,
        status: project.buildStatus === 'verified_passing' ? 'solved' : 'in_progress',
        source: 'B345T 44 AI Studio Builder',
        description: project.description,
        notes: project.notes ?? '',
        flagFormat: '',
        submittedFlag: '',
        files: [],
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      };
      return { challenge: challengeDescriptor, workspaceDir };
    }

    const challenge = await this.store.getById(challengeId);
    if (!challenge) {
      throw new OpenCodeServiceError('Challenge not found.', 404);
    }
    if (!canAccessChallenge(challenge, auth)) {
      throw new OpenCodeServiceError('Cross-user challenge access denied.', 403);
    }
    const workspaceDir = await this.store.resolveWorkspacePath(challenge.id);
    if (!workspaceDir) {
      throw new OpenCodeServiceError('Challenge workspace directory not found.', 404);
    }
    const symlinkAudit = await auditWorkspaceSymlinks(workspaceDir, {
      removeBlockedSymlinks: true,
    });
    if (!symlinkAudit.clean) {
      throw new OpenCodeServiceError(
        'Blocked unsafe symbolic link inside challenge workspace.',
        400
      );
    }
    return { challenge, workspaceDir };
  }

  public async getWorkspace(
    challengeId: string,
    auth: TerminalAuthContext,
    forceProbe = false
  ): Promise<OpenCodeWorkspaceResponse> {
    const { challenge } = await this.authorizeChallenge(challengeId, auth);
    const [status, record] = await Promise.all([
      this.getHealthStatus(forceProbe),
      this.openCodeStore.getRecord(auth.ownerId, challenge.id),
    ]);

    return {
      challengeId: challenge.id,
      status,
      sessions: record.sessions,
      activeSessionId: record.activeSessionId,
    };
  }

  public async createSession(params: {
    challengeId: string;
    auth: TerminalAuthContext;
    title?: string;
    model?: string;
    agent?: 'build' | 'plan';
    taskId?: string;
  }): Promise<OpenCodeSession> {
    const { challenge, workspaceDir } = await this.authorizeChallenge(
      params.challengeId,
      params.auth
    );
    const cfg = this.getConfig();
    const shouldForceRefresh = Boolean(cfg.enabled && cfg.serverUrl && !this.cachedHealth?.available);
    const status = await this.getHealthStatus(shouldForceRefresh);
    const cleanTitle =
      params.title?.trim().slice(0, 120) || `OpenCode · ${challenge.title.slice(0, 60)}`;
    const model = params.model?.trim() || cfg.defaultModel;

    const isBuildProject =
      challenge.source === 'B345T 44 Project' ||
      challenge.source === 'B345T 44 AI Studio Builder' ||
      Boolean(this.builderManager?.isBuilderProjectId(challenge.id));
    const effectiveAgent: 'build' | 'plan' =
      params.agent === 'build' || params.agent === 'plan'
        ? params.agent
        : isBuildProject
          ? 'build'
          : 'plan';
    const modelRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(model);

    let remoteSessionId: string | undefined;
    if (status.available && status.mode === 'http-server' && cfg.serverUrl) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-opencode-directory': workspaceDir,
      };
      if (cfg.password) {
        const basicAuth = Buffer.from(`opencode:${cfg.password}`).toString('base64');
        headers.Authorization = `Basic ${basicAuth}`;
      }
      try {
        // OpenCode v1.19.6 POST /session expects model: { id, providerID } and PermissionRule[]
        const sessionPayload: Record<string, unknown> = {
          title: cleanTitle,
          agent: effectiveAgent,
          permission: buildSessionPermissionRuleset(isBuildProject),
          ...(modelRef
            ? { model: { id: modelRef.modelID, providerID: modelRef.providerID } }
            : {}),
        };
        const res = await this.fetchFn(
          `${cfg.serverUrl}/session?directory=${encodeURIComponent(workspaceDir)}`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(sessionPayload),
            signal: AbortSignal.timeout(10_000),
          }
        );
        if (res.ok) {
          const json = (await res.json()) as { id?: unknown };
          if (typeof json.id === 'string' && json.id.trim()) {
            remoteSessionId = json.id.trim();
          }
        }
      } catch {
        // Proceed with local wrapper; sendMessage retries session creation and surfaces exact error
      }
    }

    const now = new Date().toISOString();
    const session: OpenCodeSession = {
      sessionId: `oc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      challengeId: challenge.id,
      ...(params.taskId ? { taskId: params.taskId } : {}),
      title: cleanTitle,
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(model ? { model } : {}),
      status: status.available ? 'active' : 'fallback',
      workspaceScope: `/workspace (isolated: ${challenge.id})`,
      secretsExcluded: true,
      initialPlanSent: false,
      messages: [],
      proposals: [],
      createdAt: now,
      updatedAt: now,
    };

    await this.openCodeStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      rec.sessions.push(session);
      rec.activeSessionId = session.sessionId;
    });

    return session;
  }

  public async markSessionInitialPlanSent(params: {
    challengeId: string;
    sessionId: string;
    auth: TerminalAuthContext;
    taskId: string;
    planHash: string;
  }): Promise<void> {
    await this.authorizeChallenge(params.challengeId, params.auth);
    const now = new Date().toISOString();
    await this.openCodeStore.mutateRecord(params.auth.ownerId, params.challengeId, (rec) => {
      const target = rec.sessions.find((s) => s.sessionId === params.sessionId);
      if (target) {
        target.taskId = params.taskId;
        target.initialPlanSent = true;
        target.initialPlanHash = params.planHash;
        target.initialPlanSentAt = now;
        target.updatedAt = now;
      }
    });
  }

  public async deleteSession(params: {
    challengeId: string;
    sessionId: string;
    auth: TerminalAuthContext;
  }): Promise<{ deleted: boolean; sessionId: string; remoteDeleted: boolean }> {
    const { challenge, workspaceDir } = await this.authorizeChallenge(
      params.challengeId,
      params.auth
    );
    const record = await this.openCodeStore.getRecord(params.auth.ownerId, challenge.id);
    const target = record.sessions.find((s) => s.sessionId === params.sessionId);
    if (!target) {
      throw new OpenCodeServiceError('OpenCode session not found in this challenge.', 404);
    }

    let remoteDeleted = false;
    const cfg = this.getConfig();
    if (target.remoteSessionId && cfg.enabled && cfg.serverUrl) {
      const headers: Record<string, string> = {
        'x-opencode-directory': workspaceDir,
      };
      if (cfg.password) {
        const basicAuth = Buffer.from(`opencode:${cfg.password}`).toString('base64');
        headers.Authorization = `Basic ${basicAuth}`;
      }
      try {
        const res = await this.fetchFn(
          `${cfg.serverUrl}/session/${encodeURIComponent(target.remoteSessionId)}?directory=${encodeURIComponent(workspaceDir)}`,
          {
            method: 'DELETE',
            headers,
            signal: AbortSignal.timeout(5_000),
          }
        );
        remoteDeleted = res.ok || res.status === 404;
      } catch {
        remoteDeleted = false;
      }
    }

    await this.openCodeStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      rec.sessions = rec.sessions.filter((s) => s.sessionId !== params.sessionId);
      if (rec.activeSessionId === params.sessionId) {
        rec.activeSessionId = rec.sessions[rec.sessions.length - 1]?.sessionId;
      }
    });

    return { deleted: true, sessionId: params.sessionId, remoteDeleted };
  }

  private async buildBoundedWorkspaceContext(
    challenge: Challenge,
    workspaceDir: string,
    useNativeTools = false
  ): Promise<{ promptPrefix: string; includedFiles: string[] }> {
    const includedFiles: string[] = [];
    const snippets: string[] = [];
    let budgetRemaining = MAX_TOTAL_CONTEXT_CHARS;

    const entries = await fs.readdir(workspaceDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (budgetRemaining <= 0) break;
      if (!entry.isFile()) continue;
      if (entry.name.startsWith('.env') || entry.name === '.git') continue;

      const absPath = path.join(workspaceDir, entry.name);
      const stat = await fs.lstat(absPath).catch(() => null);
      if (!stat || stat.isSymbolicLink() || stat.size > 128 * 1024) continue;

      const buf = await fs.readFile(absPath).catch(() => null);
      if (!buf) continue;
      // Skip binary blobs with NUL bytes
      if (buf.includes(0)) {
        includedFiles.push(`${entry.name} (binary, ${stat.size} B)`);
        continue;
      }

      const safeText = redactAllSecrets(buf.toString('utf-8')).slice(
        0,
        Math.min(MAX_CONTEXT_FILE_CHARS, budgetRemaining)
      );
      budgetRemaining -= safeText.length;
      includedFiles.push(entry.name);
      snippets.push(`--- /workspace/${entry.name} ---\n${safeText}`);
    }

    const isBuildProject =
      challenge.source === 'B345T 44 Project' ||
      challenge.source === 'B345T 44 AI Studio Builder' ||
      Boolean(this.builderManager?.isBuilderProjectId(challenge.id));
    const promptPrefix = [
      isBuildProject
        ? 'You are OpenCode operating as B345T 44’s primary autonomous software engineering agent.'
        : 'You are OpenCode operating as B345T 44’s isolated workspace security & CTF analysis agent.',
      'Security invariants:',
      '- Scope strictly limited to the active isolated workspace directory.',
      '- Do NOT access environment variables, host paths outside the workspace, or external networks.',
      useNativeTools && isBuildProject
        ? '- Use your native file and search tools (read, glob, grep, list, write, edit, patch) to inspect, create, and update project files directly in the active workspace.'
        : useNativeTools
          ? '- Use your native read-only inspection tools (read, glob, grep, list) to examine challenge files directly in the active workspace.\n- To propose a solve script or file change inside the workspace (human approval required), output explicit blocks formatted as:\n  FILE: relative/path/file.ext\n  ```language\n  <full proposed file contents>\n  ```'
          : '- To propose a file creation or edit inside the workspace (human approval required), output explicit blocks formatted as:\n  FILE: relative/path/file.ext\n  ```language\n  <full proposed file contents>\n  ```',
      '',
      `${isBuildProject ? 'Project' : 'Challenge'} Title: ${redactAllSecrets(challenge.title)}`,
      `Category: ${challenge.category} | Difficulty: ${challenge.difficulty}`,
      `Description:\n${redactAllSecrets(challenge.description).slice(0, 2000)}`,
      !isBuildProject && challenge.instanceDetection
        ? `Instance Detection: ${challenge.instanceDetection.status}${challenge.instanceDetection.hostname && challenge.instanceDetection.port ? ` (${challenge.instanceDetection.protocol ?? 'tcp'}://${challenge.instanceDetection.hostname}:${challenge.instanceDetection.port}, terminalAllowed=${Boolean(challenge.instance?.allowedInNetworkPolicy)})` : ''}. Never invent remote endpoints or credentials.`
        : '',
      challenge.notes ? `Execution Context:\n${redactAllSecrets(challenge.notes).slice(0, 1000)}` : '',
      !useNativeTools && snippets.length > 0
        ? `Bounded Workspace Files (${snippets.length}):\n${snippets.join('\n\n')}`
        : includedFiles.length > 0
          ? `Workspace files currently present (${includedFiles.length}): ${includedFiles.join(', ')}`
          : 'Workspace has no readable text files yet.',
    ]
      .filter(Boolean)
      .join('\n\n');

    return { promptPrefix, includedFiles };
  }

  private async buildProposalsFromReply(params: {
    challengeId: string;
    sessionId: string;
    messageId: string;
    workspaceDir: string;
    parsedBlocks: ParsedFileBlock[];
    replySummary: string;
  }): Promise<{ proposals: OpenCodeProposal[]; blockedWarnings: string[] }> {
    const blockedWarnings: string[] = [];
    const changes: OpenCodePatchChange[] = [];

    for (const block of params.parsedBlocks) {
      const pathCheck = validateProposedRelativePath(block.rawPath);
      if (!pathCheck.ok) {
        blockedWarnings.push(pathCheck.reason);
        continue;
      }

      const sizeBytes = Buffer.byteLength(block.content, 'utf-8');
      if (sizeBytes > MAX_PATCH_BYTES) {
        blockedWarnings.push(
          `Skipped proposed file "${pathCheck.relativePath}" because it exceeds the 2 MB patch limit.`
        );
        continue;
      }

      let resolvedTarget;
      try {
        resolvedTarget = await resolveConfinedWorkspacePath(
          params.workspaceDir,
          '/workspace',
          pathCheck.relativePath
        );
      } catch (err) {
        blockedWarnings.push(
          err instanceof Error ? err.message : `Blocked unsafe target "${pathCheck.relativePath}".`
        );
        continue;
      }

      let beforeText: string | null = null;
      try {
        const stat = await fs.lstat(resolvedTarget.absolutePath);
        if (stat.isSymbolicLink()) {
          blockedWarnings.push(`Blocked symlink target "${pathCheck.relativePath}".`);
          continue;
        }
        if (stat.isFile()) {
          beforeText = await fs.readFile(resolvedTarget.absolutePath, 'utf-8');
        }
      } catch {
        beforeText = null;
      }

      const safeContent = redactAllSecrets(block.content);
      changes.push({
        changeId: `chg_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
        filePath: pathCheck.relativePath,
        action: beforeText === null ? 'create' : 'modify',
        diffPreview: buildUnifiedDiff(pathCheck.relativePath, beforeText, safeContent),
        newContent: safeContent,
        sizeBytes: Buffer.byteLength(safeContent, 'utf-8'),
      });
    }

    if (changes.length === 0) {
      return { proposals: [], blockedWarnings };
    }

    const proposal: OpenCodeProposal = {
      proposalId: `prop_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      sessionId: params.sessionId,
      challengeId: params.challengeId,
      messageId: params.messageId,
      title:
        changes.length === 1
          ? `${changes[0].action === 'create' ? 'Create' : 'Update'} /workspace/${changes[0].filePath}`
          : `Apply ${changes.length} proposed workspace file changes`,
      summary: params.replySummary.slice(0, 240),
      status: 'pending',
      autoApplyDisabled: true,
      changes,
      createdAt: new Date().toISOString(),
    };

    return { proposals: [proposal], blockedWarnings };
  }

  public async sendMessage(params: {
    challengeId: string;
    sessionId: string;
    auth: TerminalAuthContext;
    prompt: string;
    model?: string;
    agent?: 'build' | 'plan';
    clientRequestId?: string;
    onChunk?: (chunk: string) => void;
  }): Promise<{
    session: OpenCodeSession;
    userMessage: OpenCodeMessage;
    assistantMessage: OpenCodeMessage;
    createdProposals: OpenCodeProposal[];
  }> {
    const cleanPrompt = redactAllSecrets(params.prompt.trim()).slice(0, MAX_PROMPT_CHARS);
    if (!cleanPrompt) {
      throw new OpenCodeServiceError('Prompt message is required.', 400);
    }

    const { challenge, workspaceDir } = await this.authorizeChallenge(
      params.challengeId,
      params.auth
    );
    const existingRecord = await this.openCodeStore.getRecord(params.auth.ownerId, challenge.id);
    const existingSession = existingRecord.sessions.find(
      (s) => s.sessionId === params.sessionId
    );
    if (!existingSession) {
      throw new OpenCodeServiceError('OpenCode session not found in this challenge.', 404);
    }

    const cleanRequestId =
      typeof params.clientRequestId === 'string' && params.clientRequestId.trim()
        ? params.clientRequestId.trim().slice(0, 80)
        : undefined;
    const idempotencyKey = cleanRequestId
      ? `${params.auth.ownerId}:${challenge.id}:${existingSession.sessionId}:${cleanRequestId}`
      : undefined;

    if (idempotencyKey) {
      const cached = this.recentRequestResults.get(idempotencyKey);
      if (cached) {
        if (params.onChunk && cached.assistantMessage.content) {
          params.onChunk(cached.assistantMessage.content);
        }
        return cached;
      }
    }

    const lockKey = `${existingSession.sessionId}`;
    if (this.activeSessionRequests.has(lockKey)) {
      throw new OpenCodeServiceError(
        'A request is already running in this session. Wait for it to finish or reconnect.',
        409
      );
    }

    this.activeSessionRequests.add(lockKey);
    this.runtimeManager?.beginModelRequest();
    this.runtimeManager?.recordSessionActivity();

    try {
    const nowUser = new Date().toISOString();
    const userMessage: OpenCodeMessage = {
      id: `ocm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      sessionId: existingSession.sessionId,
      challengeId: challenge.id,
      role: 'user',
      content: cleanPrompt,
      proposalIds: [],
      warnings: [],
      createdAt: nowUser,
    };

    const cfg = this.getConfig();
    const shouldForceRefresh = Boolean(cfg.enabled && cfg.serverUrl && !this.cachedHealth?.available);
    const status = await this.getHealthStatus(shouldForceRefresh);
    const isBuildProject =
      challenge.source === 'B345T 44 Project' ||
      challenge.source === 'B345T 44 AI Studio Builder' ||
      Boolean(this.builderManager?.isBuilderProjectId(challenge.id));
    const effectiveAgent: 'build' | 'plan' =
      params.agent === 'build' || params.agent === 'plan'
        ? params.agent
        : isBuildProject
          ? 'build'
          : 'plan';
    const useNativeTools = status.available && status.mode === 'http-server';

    const { promptPrefix, includedFiles } = await this.buildBoundedWorkspaceContext(
      challenge,
      workspaceDir,
      useNativeTools
    );
    const combinedPrompt = `${promptPrefix}\n\nOperator Request:\n${cleanPrompt}`;

    let replyText = '';
    let parsedBlocks: ParsedFileBlock[] = [];
    let toolCalls: OpenCodeToolCallSummary[] = [];
    const modifiedFiles: string[] = [];
    let streamedAnyChunk = false;
    let resolvedModel =
      params.model?.trim() || existingSession.model || cfg.defaultModel || status.configuredModel;
    const modelRef = OpenCodeRuntimeManager.splitOpenCodeModelRef(resolvedModel);
    let nextRemoteSessionId = existingSession.remoteSessionId;
    const warnings: string[] = [];
    const callTimeoutMs = getOpenCodeCallTimeoutMs();

    const providerMissing = status.available && status.providerConfigured === false;
    if (providerMissing) {
      warnings.push(
        "OpenCode runtime is running, but no native provider is configured. Configure a provider in OpenCode's native config (opencode.jsonc) or via 'opencode auth login'."
      );
      this.lastModelError =
        'No native provider configured in OpenCode (setup required).';
      this.runtimeManager?.recordModelResponseOutcome(false, this.lastModelError);
    } else if (status.available && status.mode === 'http-server' && cfg.serverUrl) {
      const buildHeaders = (password?: string): Record<string, string> => {
        const h: Record<string, string> = {
          'Content-Type': 'application/json',
          'x-opencode-directory': workspaceDir,
        };
        if (password) {
          const basicAuth = Buffer.from(`opencode:${password}`).toString('base64');
          h.Authorization = `Basic ${basicAuth}`;
        }
        return h;
      };

      const createRemoteSession = async (
        serverUrl: string,
        headers: Record<string, string>
      ): Promise<string> => {
        // OpenCode v1.19.6 POST /session expects model: { id, providerID } and PermissionRule[]
        const sessionPayload: Record<string, unknown> = {
          title: existingSession.title,
          agent: effectiveAgent,
          permission: buildSessionPermissionRuleset(isBuildProject),
          ...(modelRef
            ? { model: { id: modelRef.modelID, providerID: modelRef.providerID } }
            : {}),
        };
        const createRes = await this.fetchFn(
          `${serverUrl}/session?directory=${encodeURIComponent(workspaceDir)}`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(sessionPayload),
            signal: AbortSignal.timeout(10_000),
          }
        );
        if (createRes.status === 401 || createRes.status === 403) {
          throw new Error(
            `OpenCode authentication failed (HTTP ${createRes.status}) while creating a session.`
          );
        }
        if (!createRes.ok) {
          const errBody = await createRes.text().catch(() => '');
          throw new Error(
            `OpenCode session creation failed (HTTP ${createRes.status}): ${redactAllSecrets(errBody).slice(0, 180)}`
          );
        }
        const createdJson = (await createRes.json()) as { id?: unknown };
        if (typeof createdJson.id === 'string' && createdJson.id.trim()) {
          return createdJson.id.trim();
        }
        throw new Error('OpenCode session creation returned an invalid response without a session id.');
      };

      // Best-effort SSE listener during execution to stream real events and reject disallowed permissions
      const eventAbort = new AbortController();
      const startEventWatcher = (serverUrl: string, headers: Record<string, string>) => {
        void (async () => {
          try {
            const evRes = await this.fetchFn(
              `${serverUrl}/event?directory=${encodeURIComponent(workspaceDir)}`,
              {
                method: 'GET',
                headers: { ...headers, Accept: 'text/event-stream' },
                signal: eventAbort.signal,
              }
            );
            if (!evRes.ok || !evRes.body) return;
            const reader = evRes.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            while (!eventAbort.signal.aborted) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split('\n');
              buf = lines.pop() ?? '';
              for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const raw = line.slice(5).trim();
                if (!raw) continue;
                try {
                  const ev = JSON.parse(raw) as {
                    type?: string;
                    properties?: Record<string, unknown>;
                  };
                  const evType = ev.type ?? '';
                  const props = ev.properties ?? {};
                  // Auto-reject disallowed permissions so OpenCode never hangs
                  if (
                    (evType === 'permission.asked' || evType === 'permission.updated') &&
                    typeof props.id === 'string'
                  ) {
                    const perm = typeof props.permission === 'string' ? props.permission : '';
                    const isDisallowed =
                      perm === 'bash' || perm === 'webfetch' || perm === 'external_directory';
                    if (isDisallowed) {
                      void this.fetchFn(
                        `${serverUrl}/permission/${encodeURIComponent(props.id)}/reply?directory=${encodeURIComponent(workspaceDir)}`,
                        {
                          method: 'POST',
                          headers,
                          body: JSON.stringify({
                            reply: 'reject',
                            message: 'Blocked by B345T 44 workspace security policy.',
                          }),
                          signal: AbortSignal.timeout(5_000),
                        }
                      ).catch(() => {});
                    }
                  } else if (
                    evType === 'message.part.updated' &&
                    params.onChunk &&
                    typeof (props.part as { text?: unknown } | undefined)?.text === 'string' &&
                    props.sessionID === nextRemoteSessionId
                  ) {
                    streamedAnyChunk = true;
                    params.onChunk(
                      redactAllSecrets(String((props.part as { text: string }).text)).slice(-160)
                    );
                  }
                } catch {
                  // Ignore malformed SSE event payloads
                }
              }
            }
          } catch {
            // Stream closed or aborted
          }
        })();
      };

      const sendWithReconnection = async (): Promise<Response> => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const liveCfg = attempt === 0 ? cfg : this.getConfig();
          const activeUrl = liveCfg.serverUrl || cfg.serverUrl;
          const headers = buildHeaders(attempt === 0 ? cfg.password : liveCfg.password || cfg.password);
          try {
            if (!nextRemoteSessionId) {
              nextRemoteSessionId = await createRemoteSession(activeUrl, headers);
            }

            if (attempt === 0) {
              startEventWatcher(activeUrl, headers);
            }

            const targetPath = `${activeUrl}/session/${encodeURIComponent(nextRemoteSessionId)}/message?directory=${encodeURIComponent(workspaceDir)}`;
            // OpenCode v1.19.6 POST /session/{id}/message strictly requires model: { providerID, modelID }
            const msgPayload: Record<string, unknown> = {
              agent: effectiveAgent,
              ...(modelRef
                ? { model: { providerID: modelRef.providerID, modelID: modelRef.modelID } }
                : {}),
              parts: [{ type: 'text', text: combinedPrompt }],
            };

            const msgRes = await this.fetchFn(targetPath, {
              method: 'POST',
              headers,
              body: JSON.stringify(msgPayload),
              signal: AbortSignal.timeout(callTimeoutMs),
            });

            // Sidecar restart can invalidate in-memory remote session IDs (404/410); recreate once
            if ((msgRes.status === 404 || msgRes.status === 410) && nextRemoteSessionId && attempt === 0) {
              nextRemoteSessionId = undefined;
              continue;
            }

            // Transient gateway/startup errors during container restart -> brief backoff + single retry
            if ((msgRes.status === 502 || msgRes.status === 503 || msgRes.status === 504) && attempt === 0) {
              if (this.retryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, this.retryDelayMs));
              }
              continue;
            }

            return msgRes;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : '';
            if (attempt === 0 && !/authentication failed|HTTP 401|HTTP 403/i.test(errMsg)) {
              // Refresh managed internal runtime once if it restarted on a new port
              if (this.isInternalRuntimePreferred() && this.runtimeManager) {
                this.resetCache();
                await this.getHealthStatus(true).catch(() => null);
                nextRemoteSessionId = undefined;
              }
              if (this.retryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, this.retryDelayMs));
              }
              continue;
            }
            throw err;
          }
        }
        throw new Error('OpenCode HTTP request failed after reconnection attempt.');
      };

      try {
        const msgRes = await sendWithReconnection();

        if (!msgRes.ok) {
          const errBody = await msgRes.text().catch(() => '');
          throw new Error(`OpenCode HTTP ${msgRes.status}: ${redactAllSecrets(errBody).slice(0, 220)}`);
        }

        const json = (await msgRes.json()) as unknown;
        const extracted = extractTextFromOpenCodePayload(json);
        replyText = redactAllSecrets(extracted.text).trim();
        toolCalls = extracted.toolCalls;
        parsedBlocks = [
          ...extracted.structuredPatches,
          ...extractFileBlocksFromReply(replyText),
        ];
        if (extracted.model) {
          resolvedModel = extracted.model;
        }
        if (extracted.assistantError) {
          warnings.push(`OpenCode provider/agent error: ${extracted.assistantError}`);
          this.lastModelError = redactAllSecrets(extracted.assistantError).slice(0, 300);
          this.runtimeManager?.recordModelResponseOutcome(false, this.lastModelError);
        }

        // Fetch real native workspace file diffs recorded by OpenCode on disk
        if (nextRemoteSessionId) {
          const diffHeaders = buildHeaders(cfg.password);
          try {
            const diffRes = await this.fetchFn(
              `${cfg.serverUrl}/session/${encodeURIComponent(nextRemoteSessionId)}/diff?directory=${encodeURIComponent(workspaceDir)}`,
              {
                method: 'GET',
                headers: diffHeaders,
                signal: AbortSignal.timeout(5_000),
              }
            );
            if (diffRes.ok) {
              const diffs = (await diffRes.json()) as Array<{ file?: unknown }>;
              if (Array.isArray(diffs)) {
                const seen = new Set<string>();
                for (const d of diffs) {
                  if (typeof d?.file !== 'string') continue;
                  const check = validateProposedRelativePath(d.file);
                  if (check.ok && !seen.has(check.relativePath)) {
                    seen.add(check.relativePath);
                    modifiedFiles.push(check.relativePath);
                  }
                }
              }
            }
          } catch {
            // Non-fatal; workspace inspection remains authoritative
          }
        }
      } catch (err) {
        this.resetCache();
        const msg = err instanceof Error ? err.message : 'OpenCode HTTP request failed.';
        const redacted = redactAllSecrets(msg);
        this.lastModelError = redacted.slice(0, 300);
        this.runtimeManager?.recordModelResponseOutcome(false, this.lastModelError);
        warnings.push(`OpenCode server call failed: ${redacted}`);
      } finally {
        eventAbort.abort();
      }
    } else if (status.available && status.mode === 'cli' && cfg.cliPath && !cfg.managedInternally) {
      const cliArgs = ['run', '--format', 'json'];
      if (modelRef) {
        cliArgs.push('--model', `${modelRef.providerID}/${modelRef.modelID}`);
      }
      cliArgs.push(combinedPrompt);

      const cliRes = await this.cliRunner({
        bin: cfg.cliPath,
        args: cliArgs,
        cwd: workspaceDir,
        env: buildSanitizedCliEnv(),
        timeoutMs: callTimeoutMs,
      });

      if (cliRes.exitCode === 0 && cliRes.stdout.trim()) {
        let parsedCli: unknown;
        try {
          parsedCli = JSON.parse(cliRes.stdout);
        } catch {
          // Handle newline-delimited JSON events emitted by opencode run --format json
          const textChunks: string[] = [];
          for (const line of cliRes.stdout.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const ev = JSON.parse(trimmed) as unknown;
              const extracted = extractTextFromOpenCodePayload(ev);
              if (extracted.text) {
                textChunks.push(extracted.text);
              }
              if (extracted.toolCalls.length > 0) {
                toolCalls.push(...extracted.toolCalls);
              }
            } catch {
              textChunks.push(trimmed);
            }
          }
          parsedCli = textChunks.join('\n');
        }

        const extracted = extractTextFromOpenCodePayload(parsedCli);
        replyText = redactAllSecrets(extracted.text || cliRes.stdout).trim();
        toolCalls = [...toolCalls, ...extracted.toolCalls];
        parsedBlocks = [
          ...extracted.structuredPatches,
          ...extractFileBlocksFromReply(replyText),
        ];
      } else {
        warnings.push(
          `OpenCode CLI exited with code ${cliRes.exitCode}: ${redactAllSecrets(cliRes.stderr || 'no output').slice(0, 200)}`
        );
      }
    }

    const hasModelOutput =
      Boolean(replyText) || modifiedFiles.length > 0 || toolCalls.length > 0;
    const hasProviderError = warnings.some((w) =>
      /provider\/agent error|server call failed|no native provider is configured/i.test(w)
    );
    if (hasModelOutput && !hasProviderError && status.available) {
      this.lastSuccessfulModelResponseAt = new Date().toISOString();
      this.lastModelError = undefined;
      this.runtimeManager?.recordModelResponseOutcome(true);
    }

    if (!replyText && modifiedFiles.length === 0 && toolCalls.length === 0) {
      if (providerMissing) {
        replyText = [
          `OpenCode runtime${status.version ? ` v${status.version}` : ''} is running, but no native provider is configured.`,
          '',
          "Setup required: configure a provider and model directly in OpenCode's native configuration (opencode.jsonc) or via `opencode auth login`.",
          "The B345T 44 Assistant's OpenRouter API key is separate and is not used by the CTF Agent.",
          ...(cfg.nativeConfigPath ? ['', `Native config path: ${cfg.nativeConfigPath}`] : []),
        ].join('\n');
      } else {
        warnings.push(
          status.available
            ? 'OpenCode returned an empty response; verify your native OpenCode provider and model configuration.'
            : status.reason
        );
        replyText = [
          `OpenCode internal workspace runtime is currently ${status.mode}.`,
          `Workspace scope: "${challenge.title}" (${challenge.category}).`,
          `Workspace files scanned (secrets excluded): ${includedFiles.length > 0 ? includedFiles.join(', ') : 'none yet'}.`,
          '',
          'Inspect Settings -> CTF Agent (OpenCode Runtime) to verify native provider and model readiness.',
        ].join('\n');
      }
    } else if (!replyText && modifiedFiles.length > 0) {
      replyText = `OpenCode updated ${modifiedFiles.length} workspace file(s) using native tools: ${modifiedFiles.join(', ')}.`;
    }

    if (params.onChunk && !streamedAnyChunk) {
      const chunkSize = 80;
      for (let i = 0; i < replyText.length; i += chunkSize) {
        params.onChunk(replyText.slice(i, i + chunkSize));
      }
    }

    const messageId = `ocm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const { proposals: createdProposals, blockedWarnings } =
      await this.buildProposalsFromReply({
        challengeId: challenge.id,
        sessionId: existingSession.sessionId,
        messageId,
        workspaceDir,
        parsedBlocks,
        replySummary: replyText,
      });

    warnings.push(...blockedWarnings);

    const assistantMessage: OpenCodeMessage = {
      id: messageId,
      sessionId: existingSession.sessionId,
      challengeId: challenge.id,
      role: 'assistant',
      content: replyText,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      proposalIds: createdProposals.map((p) => p.proposalId),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(modifiedFiles.length > 0 ? { modifiedFiles, nativeDiffCount: modifiedFiles.length } : {}),
      warnings,
      createdAt: new Date().toISOString(),
    };

    let updatedSession!: OpenCodeSession;
    await this.openCodeStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      const target = rec.sessions.find((s) => s.sessionId === existingSession.sessionId);
      if (!target) {
        throw new OpenCodeServiceError('OpenCode session no longer exists.', 404);
      }
      if (nextRemoteSessionId) {
        target.remoteSessionId = nextRemoteSessionId;
      }
      if (resolvedModel) {
        target.model = resolvedModel;
      }
      target.status = status.available ? 'active' : 'fallback';
      target.messages.push(userMessage, assistantMessage);
      target.proposals.push(...createdProposals);
      target.updatedAt = new Date().toISOString();
      rec.activeSessionId = target.sessionId;
      updatedSession = target;
    });

    const responsePayload = {
      session: updatedSession,
      userMessage,
      assistantMessage,
      createdProposals,
    };

    if (idempotencyKey) {
      this.recentRequestResults.set(idempotencyKey, responsePayload);
      if (this.recentRequestResults.size > 100) {
        const oldestKey = this.recentRequestResults.keys().next().value;
        if (oldestKey) {
          this.recentRequestResults.delete(oldestKey);
        }
      }
    }

    return responsePayload;
    } finally {
      this.activeSessionRequests.delete(lockKey);
      this.runtimeManager?.endModelRequest();
    }
  }

  public async approveProposal(params: {
    challengeId: string;
    proposalId: string;
    auth: TerminalAuthContext;
    decisionNote?: string;
  }): Promise<{ proposal: OpenCodeProposal; appliedFiles: string[]; warnings: string[] }> {
    const { challenge, workspaceDir } = await this.authorizeChallenge(
      params.challengeId,
      params.auth
    );
    const record = await this.openCodeStore.getRecord(params.auth.ownerId, challenge.id);
    const located = record.sessions
      .map((s) => ({
        session: s,
        proposal: s.proposals.find((p) => p.proposalId === params.proposalId),
      }))
      .find((item) => Boolean(item.proposal));

    if (!located || !located.proposal) {
      throw new OpenCodeServiceError('OpenCode proposal not found.', 404);
    }
    if (located.proposal.status !== 'pending') {
      throw new OpenCodeServiceError(
        `Proposal has already been "${located.proposal.status}".`,
        409
      );
    }

    const currentBytes = await measureWorkspaceBytes(workspaceDir);
    const incomingBytes = located.proposal.changes.reduce((sum, c) => sum + c.sizeBytes, 0);
    if (currentBytes + incomingBytes > MAX_WORKSPACE_BYTES) {
      throw new OpenCodeServiceError('Applying proposal would exceed the 100 MB workspace quota.', 400);
    }

    const realRoot = await fs.realpath(path.resolve(workspaceDir));
    const appliedFiles: string[] = [];
    const warnings: string[] = [];

    for (const change of located.proposal.changes) {
      const pathCheck = validateProposedRelativePath(change.filePath);
      if (!pathCheck.ok) {
        throw new OpenCodeServiceError(pathCheck.reason, 400);
      }

      const resolved = await resolveConfinedWorkspacePath(
        realRoot,
        '/workspace',
        pathCheck.relativePath
      );

      // Verify every existing ancestor directory under workspace root is NOT a symlink
      const relParts = path.relative(realRoot, resolved.absolutePath).split(path.sep);
      let cursor = realRoot;
      for (let i = 0; i < relParts.length - 1; i += 1) {
        cursor = path.join(cursor, relParts[i]);
        try {
          const st = await fs.lstat(cursor);
          if (st.isSymbolicLink()) {
            throw new OpenCodeServiceError(
              `Blocked symlink ancestor directory inside workspace: ${relParts.slice(0, i + 1).join('/')}`,
              400
            );
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            break;
          }
          throw err;
        }
      }

      const targetDir = path.dirname(resolved.absolutePath);
      await fs.mkdir(targetDir, { recursive: true });
      const tmpTarget = path.join(
        targetDir,
        `.oc_${crypto.randomBytes(6).toString('hex')}.tmp`
      );
      await fs.writeFile(tmpTarget, change.newContent, 'utf-8');
      await fs.rename(tmpTarget, resolved.absolutePath);
      appliedFiles.push(pathCheck.relativePath);
    }

    let updatedProposal!: OpenCodeProposal;
    const now = new Date().toISOString();
    await this.openCodeStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      for (const s of rec.sessions) {
        const target = s.proposals.find((p) => p.proposalId === params.proposalId);
        if (target) {
          target.status = 'approved';
          target.decidedAt = now;
          if (params.decisionNote?.trim()) {
            target.decisionNote = params.decisionNote.trim().slice(0, 400);
          }
          s.updatedAt = now;
          updatedProposal = target;
          break;
        }
      }
    });

    if (this.stage5Store) {
      await this.stage5Store.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
        rec.timelineEvents.push({
          id: `tl_oc_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
          challengeId: challenge.id,
          timestamp: now,
          source: 'evidence_notebook',
          eventType: 'opencode_patch_approved',
          title: `Approved OpenCode workspace patch (${appliedFiles.length} file(s))`,
          detail: appliedFiles.map((f) => `/workspace/${f}`).join(', '),
          actor: params.auth.ownerId,
          relatedId: updatedProposal.proposalId,
        });
      });
    }

    return { proposal: updatedProposal, appliedFiles, warnings };
  }

  public async rejectProposal(params: {
    challengeId: string;
    proposalId: string;
    auth: TerminalAuthContext;
    decisionNote?: string;
  }): Promise<{ proposal: OpenCodeProposal }> {
    const { challenge } = await this.authorizeChallenge(params.challengeId, params.auth);
    const now = new Date().toISOString();
    let updatedProposal: OpenCodeProposal | null = null;

    await this.openCodeStore.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
      for (const s of rec.sessions) {
        const target = s.proposals.find((p) => p.proposalId === params.proposalId);
        if (target) {
          if (target.status !== 'pending') {
            throw new OpenCodeServiceError(
              `Proposal has already been "${target.status}".`,
              409
            );
          }
          target.status = 'rejected';
          target.decidedAt = now;
          if (params.decisionNote?.trim()) {
            target.decisionNote = params.decisionNote.trim().slice(0, 400);
          }
          s.updatedAt = now;
          updatedProposal = target;
          break;
        }
      }
    });

    if (!updatedProposal) {
      throw new OpenCodeServiceError('OpenCode proposal not found.', 404);
    }

    if (this.stage5Store) {
      await this.stage5Store.mutateRecord(params.auth.ownerId, challenge.id, (rec) => {
        rec.timelineEvents.push({
          id: `tl_oc_rej_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
          challengeId: challenge.id,
          timestamp: now,
          source: 'evidence_notebook',
          eventType: 'opencode_patch_rejected',
          title: 'Rejected OpenCode workspace patch proposal',
          detail: updatedProposal!.title,
          actor: params.auth.ownerId,
          relatedId: updatedProposal!.proposalId,
        });
      });
    }

    return { proposal: updatedProposal };
  }
}
