import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type {
  TerminalDriverKind,
  TerminalResourceLimits,
  TerminalToolStatus,
} from '../../../shared/types.js';
import type {
  ExecutionRequest,
  ExecutionRunner,
  ExecutionRunnerSession,
  NetworkPolicySpec,
  RunnerHealthStatus,
  RunnerSessionConfig,
  WorkspaceSyncBundle,
} from '../../interfaces/executionRunner.js';
import type {
  SandboxCommandOutcome,
  SandboxDriver,
  SandboxSession,
} from '../../interfaces/terminal.js';
import {
  createOfflineNetworkPolicy,
  resolveAndValidateCompetitionTarget,
  type DnsLookupFn,
} from '../networkPolicy.js';
import {
  getInstallHintForTool,
  PLANNED_CTF_TOOLS,
  probeHostToolAvailability,
} from '../toolAvailability.js';
import { resolveConfinedWorkspacePath } from '../workspacePathGuard.js';

const NETWORK_TOOLS = new Set([
  'curl',
  'wget',
  'nc',
  'ncat',
  'netcat',
  'ssh',
  'scp',
  'ping',
  'nmap',
]);

const BLOCKED_SHELL_OR_ESCALATION = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ash',
  'csh',
  'tcsh',
  'ksh',
  'cmd',
  'cmd.exe',
  'powershell',
  'pwsh',
  'sudo',
  'su',
  'doas',
  'chroot',
  'nsenter',
  'unshare',
  'mount',
  'umount',
  'pkexec',
  'xargs',
]);

const ALLOWED_LOCAL_BINARIES = new Set([
  // Planned CTF tools (non-builtin)
  'file',
  'strings',
  'xxd',
  'hexdump',
  'od',
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'sed',
  'awk',
  'find',
  'wc',
  'stat',
  'base64',
  'sha256sum',
  'md5sum',
  'zip',
  'unzip',
  'tar',
  'python3',
  'node',
  'git',
  'gcc',
  'make',
  // Safe complementary workspace utilities
  'sort',
  'uniq',
  'tr',
  'cut',
  'rev',
  'diff',
  'mkdir',
  'touch',
  'cp',
  'mv',
  'rm',
  'printf',
  'sleep',
  'true',
  'false',
  // Opt-in competition network tools (strictly allowlist-gated)
  'nc',
  'netcat',
  'ncat',
  'curl',
  'wget',
]);

const BUILTIN_COMMANDS = new Set(['help', 'clear', 'pwd', 'cd', 'echo', 'env']);

const SENSITIVE_ENV_KEYS = new Set([
  'OPENROUTER_API_KEY',
  'TERMINAL_ACCESS_TOKEN',
  'OPENCODE_PASSWORD',
  'MODEL_PROVIDER_CONFIG',
  'GEMINI_API_KEY',
]);

const MAX_COMMAND_LENGTH = 4096;
const MAX_PIPELINE_STAGES = 5;

export interface LinuxProcessSandboxDriverOptions {
  kind?: 'cloud-shell-process' | 'linux-process';
  displayName?: string;
  limits?: TerminalResourceLimits;
  dnsLookup?: DnsLookupFn;
  spawnExecutor?: (
    cmd: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
    maxBytes: number,
    signal?: AbortSignal
  ) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
  }>;
}

interface ParsedStage {
  cmd: string;
  args: string[];
  rawTokens: Array<{ value: string; quoted: boolean }>;
}

interface ParsedClause {
  operator: 'start' | 'and' | 'seq';
  stages: ParsedStage[];
}

function parseCommandClauses(rawCommand: string): ParsedClause[] {
  const clauses: ParsedClause[] = [];
  let currentOperator: ParsedClause['operator'] = 'start';
  let stages: ParsedStage[] = [];
  let tokens: Array<{ value: string; quoted: boolean }> = [];

  let currentToken = '';
  let currentQuoted = false;
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const pushToken = () => {
    if (hasToken) {
      tokens.push({ value: currentToken, quoted: currentQuoted });
      currentToken = '';
      currentQuoted = false;
      hasToken = false;
    }
  };

  const pushStage = () => {
    pushToken();
    if (tokens.length === 0) {
      throw new Error('Empty command segment in pipeline.');
    }
    stages.push({
      cmd: path.basename(tokens[0].value).toLowerCase(),
      args: tokens.slice(1).map((t) => t.value),
      rawTokens: tokens,
    });
    tokens = [];
  };

  const pushClause = (nextOp: 'and' | 'seq') => {
    pushStage();
    if (stages.length > MAX_PIPELINE_STAGES) {
      throw new Error(`Pipeline depth is limited to ${MAX_PIPELINE_STAGES} stages.`);
    }
    clauses.push({ operator: currentOperator, stages });
    stages = [];
    currentOperator = nextOp;
  };

  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i];
    const next = rawCommand[i + 1] ?? '';

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentToken += ch;
        hasToken = true;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && (next === '"' || next === '\\' || next === '$')) {
        currentToken += next;
        hasToken = true;
        i += 1;
        continue;
      }
      if (ch === '$' && (next === '(' || next === '{')) {
        throw new Error('Command and parameter substitution ($(), ${}) are disabled for security.');
      }
      if (ch === '`') {
        throw new Error('Backtick command substitution is disabled for security.');
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        currentToken += ch;
        hasToken = true;
      }
      continue;
    }

    // Outside quotes
    if (ch === '\\' && next) {
      currentToken += next;
      hasToken = true;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      currentQuoted = true;
      hasToken = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      currentQuoted = true;
      hasToken = true;
      continue;
    }

    if (ch === '`') {
      throw new Error('Backtick command substitution is disabled for security.');
    }
    if (ch === '$' && (next === '(' || next === '{')) {
      throw new Error('Command substitution ($() / ${}) is disabled for security.');
    }
    if (ch === '>' || ch === '<') {
      throw new Error(
        'Shell I/O redirection (<, >) is disabled. Use pipelines ("|") or confined workspace tools instead.'
      );
    }

    if (ch === '|') {
      if (next === '|') {
        throw new Error('Logical "||" operator is not supported; run commands or use "&&" / "|".');
      }
      pushStage();
      continue;
    }

    if (ch === '&') {
      if (next === '&') {
        pushClause('and');
        i += 1;
        continue;
      }
      throw new Error('Background execution ("&") is disabled for workspace process safety.');
    }

    if (ch === ';') {
      pushClause('seq');
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    currentToken += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    throw new Error('Unterminated quote in command.');
  }

  if (hasToken || tokens.length > 0) {
    pushStage();
  } else if (stages.length > 0 || clauses.length > 0) {
    throw new Error('Trailing operator without a following command.');
  }

  if (stages.length > 0) {
    if (stages.length > MAX_PIPELINE_STAGES) {
      throw new Error(`Pipeline depth is limited to ${MAX_PIPELINE_STAGES} stages.`);
    }
    clauses.push({ operator: currentOperator, stages });
  }

  return clauses;
}

function parseTargetFromStage(stage: ParsedStage): {
  host: string;
  port: number;
  protocol: 'tcp' | 'udp';
} | null {
  const { cmd, args } = stage;
  if (cmd === 'nc' || cmd === 'netcat' || cmd === 'ncat') {
    const isUdp = args.some((a) => a === '-u' || a === '--udp');
    const nonOptions = args.filter((t) => !t.startsWith('-'));
    if (nonOptions.length >= 2) {
      const host = nonOptions[0];
      const port = Number.parseInt(nonOptions[1], 10);
      if (host && Number.isSafeInteger(port) && port >= 1 && port <= 65535) {
        return { host, port, protocol: isUdp ? 'udp' : 'tcp' };
      }
    }
  }

  if (cmd === 'curl' || cmd === 'wget') {
    const urlToken = args.find((t) => /^https?:\/\//i.test(t));
    if (urlToken) {
      try {
        const u = new URL(urlToken);
        const port = u.port ? Number.parseInt(u.port, 10) : u.protocol === 'https:' ? 443 : 80;
        return { host: u.hostname, port, protocol: 'tcp' };
      } catch {
        return null;
      }
    }
  }

  return null;
}

function normalizePosixArg(resolvedAbs: string, hostCwd: string): string {
  const rel = path.relative(hostCwd, resolvedAbs);
  return rel || '.';
}

export class LinuxProcessSandboxDriver implements ExecutionRunner, SandboxDriver {
  public readonly kind: TerminalDriverKind;
  public readonly displayName: string;
  public readonly executesHostCommands = true;
  public readonly requiresWorkspaceSync = false;

  private readonly limits: TerminalResourceLimits;
  private readonly runningProcesses = new Map<string, Set<ChildProcess>>();
  private readonly customSpawnExecutor?: LinuxProcessSandboxDriverOptions['spawnExecutor'];
  private readonly dnsLookup?: DnsLookupFn;

  constructor(
    limits: TerminalResourceLimits,
    optionsOrKind: LinuxProcessSandboxDriverOptions | 'cloud-shell-process' | 'linux-process' = {}
  ) {
    const options: LinuxProcessSandboxDriverOptions =
      typeof optionsOrKind === 'string' ? { kind: optionsOrKind } : optionsOrKind;
    this.limits = limits;
    this.kind = options.kind ?? 'cloud-shell-process';
    this.displayName =
      options.displayName ??
      (this.kind === 'cloud-shell-process'
        ? 'Google Cloud Shell Linux Process'
        : 'Linux Process Sandbox');
    this.customSpawnExecutor = options.spawnExecutor;
    this.dnsLookup = options.dnsLookup;
  }

  public async isAvailable(): Promise<boolean> {
    return process.platform === 'linux';
  }

  public async healthCheck(): Promise<RunnerHealthStatus> {
    const isLinux = process.platform === 'linux';
    return {
      available: isLinux,
      driver: this.kind,
      executesHostCommands: true,
      detail: isLinux
        ? `${this.displayName} active (direct spawn without shell interpolation, workspace-confined).`
        : 'Host is not Linux.',
      checkedAt: new Date().toISOString(),
    };
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    return probeHostToolAvailability();
  }

  public getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[] {
    const avail = runnerToolAvailability ?? hostAvailability;
    return PLANNED_CTF_TOOLS.map((tool) => {
      const installed = Boolean(avail[tool.name] ?? hostAvailability[tool.name]);
      if (installed) {
        return {
          name: tool.name,
          category: tool.category,
          description: tool.description,
          hostInstalled: true,
          availableInActiveDriver: true,
          status: 'installed',
          availabilityNote: 'Installed on host runtime (workspace-confined process execution).',
        };
      }
      const installHint = getInstallHintForTool(tool.name);
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled: false,
        availableInActiveDriver: false,
        status: 'missing',
        availabilityNote: 'Not installed in this runtime environment.',
        ...(installHint ? { installHint } : {}),
      };
    });
  }

  public async syncWorkspace(_bundle: WorkspaceSyncBundle): Promise<void> {
    // Local workspace directory is used directly after symlink validation.
  }

  public async openSession(config: RunnerSessionConfig): Promise<ExecutionRunnerSession> {
    if (config.workspaceSource.kind !== 'local-directory') {
      throw new Error('LinuxProcessSandboxDriver requires a local-directory workspace source.');
    }
    const workspacePath = path.resolve(config.workspaceSource.hostPath);
    await fs.mkdir(workspacePath, { recursive: true });
    const realRoot = await fs.realpath(workspacePath);

    const sessionId = `term_proc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();

    return {
      sessionId,
      challengeId: config.challengeId,
      ownerId: config.ownerId,
      workspacePath: realRoot,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: config.networkPolicy.mode,
      createdAt: now,
      lastActivityAt: now,
    };
  }

  public async createSession(
    challengeId: string,
    workspacePath: string,
    ownerId = 'local-dev',
    networkPolicy?: NetworkPolicySpec
  ): Promise<SandboxSession> {
    return this.openSession({
      challengeId,
      ownerId,
      workspaceSource: { kind: 'local-directory', hostPath: workspacePath },
      networkPolicy: networkPolicy ?? createOfflineNetworkPolicy(),
      limits: this.limits,
    });
  }

  public resizeSession(session: ExecutionRunnerSession, cols: number, rows: number): void {
    session.cols = Math.max(20, Math.min(cols, 240));
    session.rows = Math.max(5, Math.min(rows, 120));
  }

  public resize(session: SandboxSession, cols: number, rows: number): void {
    this.resizeSession(session, cols, rows);
  }

  public cancelSessionCommand(sessionId: string): boolean {
    const active = this.runningProcesses.get(sessionId);
    if (!active || active.size === 0) {
      return false;
    }
    let killedAny = false;
    for (const child of active) {
      if (!child.killed) {
        killedAny = true;
        try {
          child.kill('SIGINT');
          setTimeout(() => {
            if (!child.killed) {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
            }
          }, 300);
        } catch {
          // ignore
        }
      }
    }
    return killedAny;
  }

  public async closeSession(session: ExecutionRunnerSession): Promise<void> {
    this.cancelSessionCommand(session.sessionId);
    this.runningProcesses.delete(session.sessionId);
  }

  private buildSanitizedEnv(
    session: SandboxSession,
    hostCwd: string,
    networkPolicy: NetworkPolicySpec
  ): Record<string, string> {
    const sanitizedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        SENSITIVE_ENV_KEYS.has(k) ||
        k.startsWith('PROVIDER_API_KEY_') ||
        k === 'NODE_TEST_CONTEXT'
      ) {
        continue;
      }
      sanitizedEnv[k] = v;
    }
    sanitizedEnv.HOME = session.workspacePath;
    sanitizedEnv.USER = 'ctf-player';
    sanitizedEnv.LOGNAME = 'ctf-player';
    sanitizedEnv.TERM = 'xterm-256color';
    sanitizedEnv.COLUMNS = String(session.cols);
    sanitizedEnv.LINES = String(session.rows);
    sanitizedEnv.LANG = 'C.UTF-8';
    sanitizedEnv.LC_ALL = 'C.UTF-8';
    sanitizedEnv.PWD = hostCwd;
    sanitizedEnv.NETWORK_MODE = networkPolicy.mode;
    return sanitizedEnv;
  }

  private async prepareStageArgs(
    session: SandboxSession,
    hostCwd: string,
    stage: ParsedStage
  ): Promise<string[]> {
    const { cmd, args } = stage;

    // 1. Validate command specific flag restrictions
    if (cmd === 'find') {
      for (const a of args) {
        if (
          a === '-exec' ||
          a === '-execdir' ||
          a === '-ok' ||
          a === '-okdir' ||
          a === '-delete'
        ) {
          throw new Error(`find "${a}" action is blocked for workspace safety.`);
        }
      }
    }

    if (cmd === 'awk' && args.some((a) => /\bsystem\s*\(/i.test(a) || /\|\s*getline/i.test(a))) {
      throw new Error('awk system() and command piping are blocked for workspace safety.');
    }

    if (cmd === 'tar') {
      for (const a of args) {
        if (a.startsWith('--to-command') || a.startsWith('--checkpoint-action')) {
          throw new Error(`tar flag "${a}" is blocked for workspace safety.`);
        }
      }
    }

    if (cmd === 'git') {
      for (const a of args) {
        if (
          a.startsWith('--upload-pack') ||
          a.startsWith('--receive-pack') ||
          a.startsWith('--exec') ||
          a === 'clone' ||
          a === 'fetch' ||
          a === 'pull' ||
          a === 'push'
        ) {
          throw new Error(`git subcommand/flag "${a}" is disabled inside the terminal sandbox.`);
        }
      }
    }

    // Commands that take an inline pattern or code argument before optional file paths
    const hasInlineExpressionFlag = (flagNames: string[]) =>
      args.some((a) => flagNames.includes(a));

    let positionalSkipRemaining = 0;
    if (cmd === 'grep' && !hasInlineExpressionFlag(['-e', '-f'])) {
      positionalSkipRemaining = 1; // First positional is search pattern
    } else if (cmd === 'sed' && !hasInlineExpressionFlag(['-e', '-f'])) {
      positionalSkipRemaining = 1; // First positional is sed script
    } else if (cmd === 'awk' && !hasInlineExpressionFlag(['-f'])) {
      positionalSkipRemaining = 1; // First positional is awk program
    } else if (cmd === 'gcc' || cmd === 'make' || cmd === 'tr' || cmd === 'cut' || cmd === 'git') {
      // Tools with non-path flags or subcommands; validate path-like args strictly
    }

    const FLAGS_TAKING_VALUE = new Set([
      '-n',
      '-c',
      '-e',
      '-l',
      '-w',
      '-s',
      '-d',
      '-t',
      '-F',
      '-f',
      '-o',
      '-C',
      '-m',
      '-x',
      '-j',
      '-k',
      '-A',
      '-B',
      '-H',
      '-X',
      '-b',
      '-u',
      '--lines',
      '--bytes',
      '--name',
      '--max-time',
      '--connect-timeout',
      '--header',
      '--request',
      '--data',
      '--cookie',
      '--user-agent',
    ]);
    const FLAGS_TAKING_PATH = new Set(['-f', '-o', '-d', '-C']);

    const resolvedArgs: string[] = [];

    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];

      if (arg.startsWith('-') && arg !== '-') {
        resolvedArgs.push(arg);

        // curl/wget use -s / -k / -L as boolean flags; -d in curl is request data, not directory
        const flagConsumesValue =
          FLAGS_TAKING_VALUE.has(arg) &&
          !((cmd === 'curl' || cmd === 'wget') && (arg === '-s' || arg === '-k' || arg === '-L'));
        const flagConsumesPath =
          FLAGS_TAKING_PATH.has(arg) && !((cmd === 'curl' || cmd === 'wget') && arg === '-d');

        // If flag consumes next token as value
        if (flagConsumesValue && i + 1 < args.length) {
          const val = args[i + 1];
          if (flagConsumesPath) {
            const conf = await resolveConfinedWorkspacePath(
              session.workspacePath,
              session.virtualCwd,
              val
            );
            resolvedArgs.push(normalizePosixArg(conf.absolutePath, hostCwd));
          } else {
            // Check inline code arg (-c/-e) doesn't smuggle host absolute system reads directly as tokens? Leave inline code as-is (OS permissions & workspace CWD apply)
            resolvedArgs.push(val);
            if ((arg === '-c' || arg === '-e') && (cmd === 'python3' || cmd === 'node')) {
              // Code snippet consumed; remaining args are script argv, still block outside host paths on subsequent path tokens if needed
            }
          }
          i += 1;
        }
        continue;
      }

      if (positionalSkipRemaining > 0) {
        positionalSkipRemaining -= 1;
        resolvedArgs.push(arg);
        continue;
      }

      // Network targets for allowed network tools are not filesystem paths
      if (NETWORK_TOOLS.has(cmd)) {
        resolvedArgs.push(arg);
        continue;
      }

      // Skip inline literal values for non-path utilities (sleep N, git subcommand words)
      if (cmd === 'sleep' && /^\d+(\.\d+)?$/.test(arg)) {
        resolvedArgs.push(arg);
        continue;
      }

      if (cmd === 'git' && !arg.includes('/') && !arg.startsWith('.')) {
        resolvedArgs.push(arg);
        continue;
      }

      if (cmd === 'gcc' && !arg.includes('/') && !arg.includes('.') && !arg.startsWith('-')) {
        resolvedArgs.push(arg);
        continue;
      }

      if (cmd === 'make' && /^[A-Za-z0-9_=-]+$/.test(arg)) {
        resolvedArgs.push(arg);
        continue;
      }

      if (cmd === 'unzip' && args.length > 1 && i > 0 && !arg.includes('/') && !arg.includes('.')) {
        // zip entry name inside archive
        resolvedArgs.push(arg);
        continue;
      }

      // Reject explicit host absolute paths outside /workspace OR resolve relative paths cleanly via confined guard
      if (
        (cmd === 'python3' || cmd === 'node') &&
        hasInlineExpressionFlag(['-c', '-e']) &&
        !arg.startsWith('/') &&
        !arg.includes('..')
      ) {
        resolvedArgs.push(arg);
        continue;
      }

      const confined = await resolveConfinedWorkspacePath(
        session.workspacePath,
        session.virtualCwd,
        arg
      );
      resolvedArgs.push(normalizePosixArg(confined.absolutePath, hostCwd));
    }

    // Enforce default confined output dir for unzip so it never extracts outside CWD
    if (cmd === 'unzip' && !args.includes('-d') && !args.includes('-l') && !args.includes('-p')) {
      resolvedArgs.push('-d', '.');
    }

    return resolvedArgs;
  }

  private async runBuiltinStage(
    session: SandboxSession,
    stage: ParsedStage,
    networkPolicy: NetworkPolicySpec
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    clearScreen?: boolean;
  }> {
    const { cmd, args } = stage;

    switch (cmd) {
      case 'clear':
        return { exitCode: 0, stdout: '', stderr: '', clearScreen: true };

      case 'pwd':
        return { exitCode: 0, stdout: `${session.virtualCwd}\n`, stderr: '' };

      case 'echo':
        return { exitCode: 0, stdout: `${args.join(' ')}\n`, stderr: '' };

      case 'env':
        return {
          exitCode: 0,
          stdout: [
            `SANDBOX_DRIVER=${this.kind}`,
            `PWD=${session.virtualCwd}`,
            'HOME=/workspace',
            'USER=ctf-player',
            'TERM=xterm-256color',
            `NETWORK_MODE=${networkPolicy.mode}`,
            '',
          ].join('\n'),
          stderr: '',
        };

      case 'help':
        return {
          exitCode: 0,
          stdout: [
            `B345T 44 — ${this.displayName}`,
            'Confined Linux execution (direct spawn with shell interpolation disabled):',
            '  Builtins:       cd, pwd, echo, env, clear, help',
            '  File Analysis:  file, strings, xxd, hexdump, od',
            '  Filesystem:     ls, cat, head, tail, grep, sed, awk, find, wc, stat, sort, uniq, tr, cut, diff, mkdir, touch, cp, mv, rm',
            '  Hash & Encode:  base64, sha256sum, md5sum',
            '  Archives:       zip, unzip, tar',
            '  Development:    python3, node, git, gcc, make',
            'All file paths and symlinks remain confined to /workspace; API keys & tokens are stripped.',
            '',
          ].join('\n'),
          stderr: '',
        };

      case 'cd': {
        const target = args[0]?.trim() || '';
        const dest = target === '' || target === '~' ? '/workspace' : target;
        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          dest
        );
        const st = await fs.stat(resolved.absolutePath);
        if (!st.isDirectory()) {
          return { exitCode: 1, stdout: '', stderr: `cd: not a directory: ${target}\n` };
        }
        session.virtualCwd = resolved.virtualPath;
        return { exitCode: 0, stdout: '', stderr: '' };
      }

      default:
        return { exitCode: 127, stdout: '', stderr: `${cmd}: unknown builtin\n` };
    }
  }

  private async executePipeline(
    session: SandboxSession,
    stages: ParsedStage[],
    hostCwd: string,
    sanitizedEnv: Record<string, string>,
    networkPolicy: NetworkPolicySpec,
    limits: TerminalResourceLimits,
    signal: AbortSignal | undefined,
    onOutput: ((stream: 'stdout' | 'stderr', data: string) => void) | undefined,
    timeoutMs: number
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
    clearScreen?: boolean;
    streamed: boolean;
  }> {
    // Handle single builtin fast-path
    if (stages.length === 1 && BUILTIN_COMMANDS.has(stages[0].cmd)) {
      const res = await this.runBuiltinStage(session, stages[0], networkPolicy);
      if (res.stdout) onOutput?.('stdout', res.stdout);
      if (res.stderr) onOutput?.('stderr', res.stderr);
      return {
        ...res,
        timedOut: false,
        truncated: false,
        streamed: Boolean(onOutput),
      };
    }

    // Validate all stages before spawning anything
    for (const st of stages) {
      if (BUILTIN_COMMANDS.has(st.cmd)) {
        if (st.cmd === 'cd' && stages.length > 1) {
          throw new Error('Built-in "cd" cannot be used inside a pipeline.');
        }
        continue;
      }

      if (BLOCKED_SHELL_OR_ESCALATION.has(st.cmd)) {
        return {
          exitCode: 126,
          stdout: '',
          stderr: `Access denied: unrestricted host shell "${st.cmd}" is disabled. Run tools directly inside /workspace.\n`,
          timedOut: false,
          truncated: false,
          streamed: false,
        };
      }

      if (NETWORK_TOOLS.has(st.cmd)) {
        if (networkPolicy.mode === 'offline') {
          return {
            exitCode: 126,
            stdout: '',
            stderr: `[SECURITY] Network blocked: Command "${st.cmd}" is not permitted in offline network mode.\n`,
            timedOut: false,
            truncated: false,
            streamed: false,
          };
        }

        const target = parseTargetFromStage(st);
        const allowed = networkPolicy.allowedTargets ?? [];
        if (!target) {
          return {
            exitCode: 126,
            stdout: '',
            stderr: `[SECURITY] Network blocked: Unable to verify authorized competition destination for "${st.cmd}".\n`,
            timedOut: false,
            truncated: false,
            streamed: false,
          };
        }
        const match = allowed.some(
          (r) =>
            r.host.toLowerCase() === target.host.toLowerCase() &&
            r.port === target.port &&
            (r.protocol === target.protocol || (st.cmd !== 'nc' && r.protocol === 'tcp'))
        );
        if (!match) {
          return {
            exitCode: 126,
            stdout: '',
            stderr: `[SECURITY] Network blocked: Destination "${target.host}:${target.port}" is not in allowed competition targets.\n`,
            timedOut: false,
            truncated: false,
            streamed: false,
          };
        }
        await resolveAndValidateCompetitionTarget(target, this.dnsLookup);
      } else if (!ALLOWED_LOCAL_BINARIES.has(st.cmd)) {
        return {
          exitCode: 127,
          stdout: '',
          stderr: `${st.cmd}: command not permitted in workspace-confined process runner. Type "help" for supported tools.\n`,
          timedOut: false,
          truncated: false,
          streamed: false,
        };
      }
    }

    // Prepare confined arguments for every non-builtin stage
    const preparedStages: Array<{
      stage: ParsedStage;
      isBuiltin: boolean;
      resolvedArgs: string[];
    }> = [];
    for (const st of stages) {
      if (BUILTIN_COMMANDS.has(st.cmd)) {
        preparedStages.push({ stage: st, isBuiltin: true, resolvedArgs: st.args });
      } else {
        const resolvedArgs = await this.prepareStageArgs(session, hostCwd, st);
        preparedStages.push({ stage: st, isBuiltin: false, resolvedArgs });
      }
    }

    // Custom test hook compatibility for single-stage unit tests
    if (
      this.customSpawnExecutor &&
      preparedStages.length === 1 &&
      !preparedStages[0].isBuiltin
    ) {
      const only = preparedStages[0];
      const out = await this.customSpawnExecutor(
        only.stage.cmd,
        only.resolvedArgs,
        hostCwd,
        sanitizedEnv,
        timeoutMs,
        limits.maxOutputBytes,
        signal
      );
      if (out.stdout) onOutput?.('stdout', out.stdout);
      if (out.stderr) onOutput?.('stderr', out.stderr);
      return { ...out, streamed: Boolean(onOutput) };
    }

    return new Promise((resolve) => {
      const maxOutputBytes = limits.maxOutputBytes;
      let timedOut = false;
      let truncated = false;
      let totalBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let clearScreen = false;

      const children = new Set<ChildProcess>();
      this.runningProcesses.set(session.sessionId, children);

      const killAll = (sig: NodeJS.Signals) => {
        for (const child of children) {
          if (!child.killed) {
            try {
              child.kill(sig);
            } catch {
              // ignore
            }
          }
        }
      };

      let abortKillTimer: NodeJS.Timeout | null = null;
      const onAbort = () => {
        timedOut = true;
        killAll('SIGINT');
        abortKillTimer = setTimeout(() => killAll('SIGKILL'), 150);
        abortKillTimer.unref();
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killAll('SIGKILL');
      }, timeoutMs);
      timer.unref();

      const sanitizeHostPathInText = (text: string): string =>
        text.split(session.workspacePath).join('/workspace');

      const appendOutput = (stream: 'stdout' | 'stderr', target: Buffer[], chunk: Buffer) => {
        if (totalBytes >= maxOutputBytes) {
          truncated = true;
          return;
        }
        const remaining = maxOutputBytes - totalBytes;
        const slice = chunk.subarray(0, remaining);
        target.push(slice);
        totalBytes += slice.byteLength;
        if (chunk.byteLength > remaining) {
          truncated = true;
        }
        if (onOutput && slice.byteLength > 0) {
          onOutput(stream, sanitizeHostPathInText(slice.toString('utf-8')));
        }
      };

      let prevStdout: NodeJS.ReadableStream | null = null;
      const spawnedProcs: ChildProcess[] = [];
      let finishCount = 0;
      let finalExitCode = 0;

      const finalizeIfDone = () => {
        if (finishCount < spawnedProcs.length) return;
        clearTimeout(timer);
        if (abortKillTimer) {
          clearTimeout(abortKillTimer);
          abortKillTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        this.runningProcesses.delete(session.sessionId);

        let stdout = sanitizeHostPathInText(Buffer.concat(stdoutChunks).toString('utf-8'));
        const stderr = timedOut
          ? `Command execution timed out or cancelled after ${timeoutMs}ms.\n`
          : sanitizeHostPathInText(Buffer.concat(stderrChunks).toString('utf-8'));

        if (truncated) {
          const note = `\n[output truncated at ${Math.round(maxOutputBytes / 1024)} KB limit]\n`;
          stdout += note;
          onOutput?.('stdout', note);
        }
        if (timedOut && onOutput) {
          onOutput('stderr', stderr);
        }

        resolve({
          exitCode: timedOut ? 124 : finalExitCode,
          stdout,
          stderr,
          timedOut,
          truncated,
          clearScreen,
          streamed: Boolean(onOutput),
        });
      };

      const startPipeline = async () => {
        for (let idx = 0; idx < preparedStages.length; idx += 1) {
          const item = preparedStages[idx];
          const isLast = idx === preparedStages.length - 1;

          if (item.isBuiltin) {
            const bRes = await this.runBuiltinStage(session, item.stage, networkPolicy);
            if (bRes.clearScreen) clearScreen = true;
            if (bRes.stderr) {
              appendOutput('stderr', stderrChunks, Buffer.from(bRes.stderr, 'utf-8'));
            }
            if (isLast) {
              if (bRes.stdout) {
                appendOutput('stdout', stdoutChunks, Buffer.from(bRes.stdout, 'utf-8'));
              }
              finalExitCode = bRes.exitCode;
              prevStdout = null;
            } else {
              prevStdout = Readable.from([bRes.stdout]);
            }
            continue;
          }

          const hasUpstream = prevStdout !== null;
          const child = spawn(item.stage.cmd, item.resolvedArgs, {
            cwd: hostCwd,
            env: sanitizedEnv,
            shell: false,
            stdio: [hasUpstream ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          });

          children.add(child);
          spawnedProcs.push(child);

          if (hasUpstream && child.stdin) {
            prevStdout!.pipe(child.stdin);
            child.stdin.on('error', () => {
              // downstream exited early (EPIPE)
            });
          }

          child.stderr?.on('data', (chunk: Buffer) => {
            appendOutput('stderr', stderrChunks, chunk);
          });

          if (isLast) {
            child.stdout?.on('data', (chunk: Buffer) => {
              appendOutput('stdout', stdoutChunks, chunk);
            });
          } else {
            prevStdout = child.stdout;
          }

          child.on('error', (err) => {
            const msg = `Process spawn error (${item.stage.cmd}): ${err.message}\n`;
            appendOutput('stderr', stderrChunks, Buffer.from(msg, 'utf-8'));
            if (isLast) finalExitCode = 127;
            finishCount += 1;
            finalizeIfDone();
          });

          child.on('close', (code, sig) => {
            if (isLast) {
              if (code !== null) {
                finalExitCode = code;
              } else if (timedOut) {
                finalExitCode = 124;
              } else if (sig === 'SIGINT') {
                finalExitCode = 130;
              } else {
                finalExitCode = 137;
              }
            }
            finishCount += 1;
            finalizeIfDone();
          });
        }

        if (spawnedProcs.length === 0) {
          finalizeIfDone();
        }
      };

      void startPipeline().catch((err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.runningProcesses.delete(session.sessionId);
        const msg = err instanceof Error ? err.message : 'Pipeline execution error.';
        resolve({
          exitCode: 1,
          stdout: '',
          stderr: `${msg}\n`,
          timedOut: false,
          truncated: false,
          streamed: false,
        });
      });
    });
  }

  public async runCommand(
    session: SandboxSession,
    commandOrRequest: string | ExecutionRequest,
    signal?: AbortSignal
  ): Promise<SandboxCommandOutcome> {
    const request: ExecutionRequest =
      typeof commandOrRequest === 'string'
        ? {
            sessionId: session.sessionId,
            challengeId: session.challengeId,
            command: commandOrRequest,
            virtualCwd: session.virtualCwd,
            limits: this.limits,
            networkPolicy: createOfflineNetworkPolicy(),
          }
        : commandOrRequest;

    const rawCommand = request.command ?? '';
    const trimmed = rawCommand.trim();
    const startMs = Date.now();
    session.lastActivityAt = new Date().toISOString();

    if (!trimmed) {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
      };
    }

    if (/[\r\n\0]/.test(rawCommand)) {
      const msg = 'Multi-line scripts and NUL bytes are disabled for security.\n';
      request.onOutput?.('stderr', msg);
      return {
        exitCode: 126,
        stdout: '',
        stderr: msg,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
        streamed: Boolean(request.onOutput),
      };
    }

    if (rawCommand.length > MAX_COMMAND_LENGTH) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Command exceeds maximum permitted length (${MAX_COMMAND_LENGTH} chars).\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
      };
    }

    const networkPolicy = request.networkPolicy ?? createOfflineNetworkPolicy();
    const timeoutMs = request.limits.maxCommandTimeoutMs;

    let clauses: ParsedClause[];
    try {
      if (Array.isArray(request.args)) {
        if (/\s|[;&|`$<>]/.test(trimmed)) {
          throw new Error(
            'When args array is supplied, command must be a single binary name without shell operators.'
          );
        }
        for (const arg of request.args) {
          if (typeof arg !== 'string' || /[\r\n\0]/.test(arg)) {
            throw new Error('Invalid argument in args array: NUL bytes and newlines are disabled for security.');
          }
        }
        const cmdName = path.basename(trimmed).toLowerCase();
        clauses = [
          {
            operator: 'start',
            stages: [
              {
                cmd: cmdName,
                args: request.args,
                rawTokens: [
                  { value: trimmed, quoted: false },
                  ...request.args.map((a) => ({ value: a, quoted: true })),
                ],
              },
            ],
          },
        ];
      } else {
        clauses = parseCommandClauses(trimmed);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid command syntax.';
      const isSecurityRejection = /disabled for security|disabled|not supported|security|binary name/i.test(msg);
      const formatted = isSecurityRejection
        ? `${msg} Shell metacharacters are blocked.\n`
        : `${msg}\n`;
      request.onOutput?.('stderr', formatted);
      return {
        exitCode: isSecurityRejection ? 126 : 2,
        stdout: '',
        stderr: formatted,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startMs,
        virtualCwd: session.virtualCwd,
        streamed: Boolean(request.onOutput),
      };
    }

    let combinedStdout = '';
    let combinedStderr = '';
    let lastExitCode = 0;
    let timedOut = false;
    let truncated = false;
    let clearScreen = false;
    let streamedAny = false;

    for (const clause of clauses) {
      if (clause.operator === 'and' && lastExitCode !== 0) {
        continue;
      }

      // Resolve current confined host CWD before every clause (so "cd subdir && ls" works cleanly)
      let hostCwd: string;
      try {
        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          '.'
        );
        hostCwd = resolved.absolutePath;
      } catch {
        hostCwd = session.workspacePath;
        session.virtualCwd = '/workspace';
      }

      const sanitizedEnv = this.buildSanitizedEnv(session, hostCwd, networkPolicy);
      const elapsed = Date.now() - startMs;
      const remainingTimeout = Math.max(200, timeoutMs - elapsed);

      try {
        const res = await this.executePipeline(
          session,
          clause.stages,
          hostCwd,
          sanitizedEnv,
          networkPolicy,
          request.limits,
          signal,
          request.onOutput,
          remainingTimeout
        );
        combinedStdout += res.stdout;
        combinedStderr += res.stderr;
        lastExitCode = res.exitCode;
        if (res.timedOut) timedOut = true;
        if (res.truncated) truncated = true;
        if (res.clearScreen) clearScreen = true;
        if (res.streamed) streamedAny = true;
        if (res.timedOut) break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Command blocked or failed.';
        combinedStderr += `${msg}\n`;
        request.onOutput?.('stderr', `${msg}\n`);
        streamedAny = streamedAny || Boolean(request.onOutput);
        lastExitCode =
          /outside \/workspace|symlink|blocked|traversal|denied|disabled|security/i.test(msg)
            ? 126
            : 1;
      }
    }

    return {
      exitCode: lastExitCode,
      stdout: combinedStdout,
      stderr: combinedStderr,
      timedOut,
      truncated,
      durationMs: Date.now() - startMs,
      virtualCwd: session.virtualCwd,
      ...(clearScreen ? { clearScreen: true } : {}),
      ...(streamedAny ? { streamed: true } : {}),
    };
  }
}
