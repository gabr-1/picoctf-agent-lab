import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TerminalResourceLimits, TerminalToolStatus } from '../../../shared/types.js';
import type {
  ExecutionRequest,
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
import { createOfflineNetworkPolicy } from '../networkPolicy.js';
import { PLANNED_CTF_TOOLS } from '../toolAvailability.js';
import { resolveConfinedWorkspacePath } from '../workspacePathGuard.js';

const BUILTIN_SUPPORTED_TOOLS = new Set([
  'file',
  'strings',
  'grep',
  'find',
  'xxd',
  'hexdump',
  'base64',
  'sha256sum',
]);

const NETWORK_TOOLS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'ping', 'nmap']);
const HOST_SHELL_TOOLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell']);
const CONTAINER_ONLY_TOOLS = new Set(['python', 'python3', 'zip', 'unzip', 'git', 'gcc', 'g++']);

const MAX_COMMAND_LENGTH = 1024;
const MAX_FIND_ENTRIES = 500;

interface ParsedSegment {
  cmd: string;
  args: string[];
}

function tokenizeSegment(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else if (ch === '\\' && i + 1 < input.length) {
      current += input[i + 1];
      i += 1;
    } else {
      current += ch;
    }
  }

  if (quote) {
    throw new Error('Unterminated quote in command.');
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function splitPipeline(rawCommand: string): ParsedSegment[] {
  if (/&&|\|\||;|`|\$\(|>|<|\n|\r/.test(rawCommand)) {
    throw new Error(
      'Shell chaining, command substitution, and I/O redirection are disabled in the preview sandbox. Single commands or a single "|" pipe between built-in tools are supported.'
    );
  }

  const rawParts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i];
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|') {
      rawParts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  rawParts.push(current.trim());

  if (rawParts.length > 3) {
    throw new Error('Pipeline depth is limited to 3 stages in the preview sandbox.');
  }

  const segments: ParsedSegment[] = [];
  for (const part of rawParts) {
    if (!part) {
      throw new Error('Empty command segment in pipeline.');
    }
    const tokens = tokenizeSegment(part);
    if (tokens.length === 0) {
      throw new Error('Empty command.');
    }
    segments.push({ cmd: tokens[0], args: tokens.slice(1) });
  }
  return segments;
}

function detectMagicFileType(buffer: Buffer): string {
  if (buffer.length === 0) return 'empty';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'PNG image data';
  }
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return 'JPEG image data';
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'GIF image data';
  }
  if (buffer.subarray(0, 4).toString('ascii') === '%PDF') {
    return 'PDF document';
  }
  if (buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return 'Zip archive data';
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) {
    return 'gzip compressed data';
  }
  if (buffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    const bitClass = buffer[4] === 2 ? '64-bit' : buffer[4] === 1 ? '32-bit' : 'unknown-class';
    return `ELF ${bitClass} executable/object`;
  }
  if (
    buffer.subarray(0, 4).equals(Buffer.from([0xd4, 0xc3, 0xb2, 0xa1])) ||
    buffer.subarray(0, 4).equals(Buffer.from([0xa1, 0xb2, 0xc3, 0xd4]))
  ) {
    return 'tcpdump capture file (pcap)';
  }
  if (buffer.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
    return 'SQLite 3.x database';
  }

  let controlBytes = 0;
  const sampleLen = Math.min(buffer.length, 1024);
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buffer[i];
    if (b === 0 || (b < 0x09 || (b > 0x0d && b < 0x20))) {
      controlBytes += 1;
    }
  }
  return controlBytes === 0 ? 'UTF-8 / ASCII text' : 'binary data';
}

function formatHexDump(buffer: Buffer, canonical: boolean, maxBytes = 4096): string {
  const slice = buffer.subarray(0, maxBytes);
  const lines: string[] = [];
  for (let offset = 0; offset < slice.length; offset += 16) {
    const chunk = slice.subarray(offset, offset + 16);
    const hexGroups: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      if (i < chunk.length) {
        hexGroups.push(chunk[i].toString(16).padStart(2, '0'));
      } else {
        hexGroups.push('  ');
      }
    }
    const ascii = Array.from(chunk)
      .map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.'))
      .join('');
    if (canonical) {
      const firstHalf = hexGroups.slice(0, 8).join(' ');
      const secondHalf = hexGroups.slice(8, 16).join(' ');
      lines.push(`${offset.toString(16).padStart(8, '0')}  ${firstHalf}  ${secondHalf}  |${ascii}|`);
    } else {
      const paired: string[] = [];
      for (let i = 0; i < 16; i += 2) {
        paired.push(`${hexGroups[i]}${hexGroups[i + 1]}`);
      }
      lines.push(`${offset.toString(16).padStart(8, '0')}: ${paired.join(' ')}  ${ascii}`);
    }
  }
  if (buffer.length > maxBytes) {
    lines.push(`... (truncated to first ${maxBytes} bytes)`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

function extractStrings(buffer: Buffer, minLen: number): string {
  const results: string[] = [];
  let current = '';
  for (let i = 0; i < buffer.length; i += 1) {
    const b = buffer[i];
    if (b >= 0x20 && b <= 0x7e) {
      current += String.fromCharCode(b);
    } else {
      if (current.length >= minLen) {
        results.push(current);
      }
      current = '';
    }
  }
  if (current.length >= minLen) {
    results.push(current);
  }
  return results.join('\n') + (results.length ? '\n' : '');
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export class PreviewSandboxDriver implements SandboxDriver {
  public readonly kind = 'preview-sandbox' as const;
  public readonly displayName = 'Preview Workspace Sandbox (No Host Shell)';
  public readonly executesHostCommands = false;
  public readonly requiresWorkspaceSync = false;
  private readonly limits: TerminalResourceLimits;

  constructor(limits: TerminalResourceLimits) {
    this.limits = limits;
  }

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public async healthCheck(): Promise<RunnerHealthStatus> {
    return {
      available: true,
      driver: this.kind,
      executesHostCommands: false,
      detail: 'Workspace-confined preview sandbox operational (host shell disabled).',
      checkedAt: new Date().toISOString(),
    };
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    const map: Record<string, boolean> = {};
    for (const tool of PLANNED_CTF_TOOLS) {
      map[tool.name] = BUILTIN_SUPPORTED_TOOLS.has(tool.name);
    }
    return map;
  }

  public async syncWorkspace(_bundle: WorkspaceSyncBundle): Promise<void> {
    // PreviewSandboxDriver reads confined local workspace directory directly
  }

  public async openSession(config: RunnerSessionConfig): Promise<SandboxSession> {
    if (config.workspaceSource.kind !== 'local-directory') {
      throw new Error('PreviewSandboxDriver requires a local-directory workspace source.');
    }
    return this.createSession(
      config.challengeId,
      config.workspaceSource.hostPath,
      config.ownerId,
      config.networkPolicy
    );
  }

  public async createSession(
    challengeId: string,
    workspacePath: string,
    ownerId = 'local-dev',
    networkPolicy: NetworkPolicySpec = createOfflineNetworkPolicy()
  ): Promise<SandboxSession> {
    const now = new Date().toISOString();
    return {
      sessionId: `term_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      challengeId,
      ownerId,
      workspacePath,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: networkPolicy.mode,
      createdAt: now,
      lastActivityAt: now,
    };
  }

  public resize(session: SandboxSession, cols: number, rows: number): void {
    session.cols = Math.max(20, Math.min(300, Math.floor(cols)));
    session.rows = Math.max(5, Math.min(120, Math.floor(rows)));
  }

  public resizeSession(session: SandboxSession, cols: number, rows: number): void {
    this.resize(session, cols, rows);
  }

  public async closeSession(_session: SandboxSession): Promise<void> {
    // No child processes are spawned by PreviewSandboxDriver
  }

  public getToolStatuses(
    hostAvailability: Record<string, boolean>,
    _runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[] {
    return PLANNED_CTF_TOOLS.map((tool) => {
      const hostInstalled = Boolean(hostAvailability[tool.name]);
      if (BUILTIN_SUPPORTED_TOOLS.has(tool.name)) {
        return {
          name: tool.name,
          category: tool.category,
          description: tool.description,
          hostInstalled,
          availableInActiveDriver: true,
          status: 'installed',
          availabilityNote: 'Available in preview sandbox (workspace-confined built-in)',
        };
      }
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled,
        availableInActiveDriver: false,
        status: 'disabled',
        availabilityNote: hostInstalled
          ? 'Installed on host, disabled in preview-sandbox (switch to Cloud Shell / Linux process driver)'
          : 'Not installed on host; disabled in preview-sandbox',
      };
    });
  }

  public async runCommand(
    session: SandboxSession,
    commandOrRequest: string | ExecutionRequest,
    signal?: AbortSignal
  ): Promise<SandboxCommandOutcome> {
    const start = Date.now();
    const rawCommand =
      typeof commandOrRequest === 'string' ? commandOrRequest : commandOrRequest.command;
    const effectiveTimeoutMs =
      typeof commandOrRequest === 'string'
        ? this.limits.maxCommandTimeoutMs
        : Math.min(this.limits.maxCommandTimeoutMs, commandOrRequest.limits.maxCommandTimeoutMs);
    const trimmed = rawCommand.trim();
    session.lastActivityAt = new Date().toISOString();

    if (signal?.aborted) {
      return {
        exitCode: 124,
        stdout: '',
        stderr: 'Command execution aborted.\n',
        timedOut: true,
        truncated: false,
        durationMs: 0,
        virtualCwd: session.virtualCwd,
      };
    }

    if (!trimmed) {
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        durationMs: 0,
        virtualCwd: session.virtualCwd,
      };
    }

    if (trimmed.length > MAX_COMMAND_LENGTH) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `Command exceeds maximum length of ${MAX_COMMAND_LENGTH} characters.\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    try {
      const pipeline = splitPipeline(trimmed);
      let stdinBuffer: Buffer | null = null;
      let clearScreen = false;

      for (const segment of pipeline) {
        if (signal?.aborted || Date.now() - start > effectiveTimeoutMs) {
          return {
            exitCode: 124,
            stdout: '',
            stderr: `Execution timed out after ${effectiveTimeoutMs}ms.\n`,
            timedOut: true,
            truncated: false,
            durationMs: Date.now() - start,
            virtualCwd: session.virtualCwd,
          };
        }

        const outcome = await this.executeSegment(session, segment, stdinBuffer);
        if (outcome.clearScreen) {
          clearScreen = true;
        }
        if (outcome.exitCode !== 0) {
          return {
            exitCode: outcome.exitCode,
            stdout: '',
            stderr: outcome.stderr,
            timedOut: false,
            truncated: false,
            durationMs: Date.now() - start,
            virtualCwd: session.virtualCwd,
            clearScreen,
          };
        }
        stdinBuffer = Buffer.from(outcome.stdout, 'utf-8');
      }

      const rawOutput = stdinBuffer ? stdinBuffer.toString('utf-8') : '';
      const { text, truncated } = this.enforceOutputLimit(rawOutput);

      return {
        exitCode: 0,
        stdout: text,
        stderr: '',
        timedOut: false,
        truncated,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
        clearScreen,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Command failed.';
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${message}\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }
  }

  private enforceOutputLimit(output: string): { text: string; truncated: boolean } {
    const buf = Buffer.from(output, 'utf-8');
    if (buf.byteLength <= this.limits.maxOutputBytes) {
      return { text: output, truncated: false };
    }
    const sliced = buf.subarray(0, this.limits.maxOutputBytes).toString('utf-8');
    return {
      text: `${sliced}\n[output truncated at ${Math.round(this.limits.maxOutputBytes / 1024)} KB limit]\n`,
      truncated: true,
    };
  }

  private async readWorkspaceFile(session: SandboxSession, fileArg: string): Promise<Buffer> {
    const resolved = await resolveConfinedWorkspacePath(
      session.workspacePath,
      session.virtualCwd,
      fileArg
    );
    const stat = await fs.stat(resolved.absolutePath);
    if (stat.isDirectory()) {
      throw new Error(`${fileArg}: Is a directory`);
    }
    if (stat.size > this.limits.maxFileReadBytes) {
      throw new Error(
        `${fileArg}: File (${stat.size} bytes) exceeds preview read cap (${this.limits.maxFileReadBytes} bytes)`
      );
    }
    return fs.readFile(resolved.absolutePath);
  }

  private async executeSegment(
    session: SandboxSession,
    segment: ParsedSegment,
    stdin: Buffer | null
  ): Promise<{ exitCode: number; stdout: string; stderr: string; clearScreen?: boolean }> {
    const { cmd, args } = segment;

    if (HOST_SHELL_TOOLS.has(cmd)) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Access denied: unrestricted host shell "${cmd}" is disabled. Type "help" for available workspace commands.\n`,
      };
    }

    if (NETWORK_TOOLS.has(cmd)) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Network restricted: "${cmd}" is blocked in the isolated educational workspace.\n`,
      };
    }

    if (CONTAINER_ONLY_TOOLS.has(cmd)) {
      return {
        exitCode: 127,
        stdout: '',
        stderr: `"${cmd}" requires the isolated container execution driver (Docker), which is unavailable in the AI Studio preview.\n`,
      };
    }

    switch (cmd) {
      case 'help': {
        return {
          exitCode: 0,
          stdout: [
            'PicoCTF Agent Lab — Preview Workspace Sandbox (No Host Shell)',
            'Workspace-confined commands:',
            '  ls [-l] [path]         List files in /workspace',
            '  pwd                    Print current virtual directory',
            '  cd [dir]               Change directory inside /workspace',
            '  cat <file>             Display file contents',
            '  head [-n N] <file>     Show first N lines (default 10)',
            '  tail [-n N] <file>     Show last N lines (default 10)',
            '  wc [-l|-w|-c] <file>   Count lines, words, and bytes',
            '  find [path] [-name p]  Search files inside /workspace',
            '  grep [-i] [-n] <pat>   Search pattern in file or pipe',
            '  file <file>            Inspect file magic header type',
            '  strings [-n N] <file>  Extract printable ASCII strings',
            '  xxd [-l N] <file>      Hex dump of file or pipe',
            '  hexdump [-C] <file>    Canonical hex + ASCII dump',
            '  base64 [-d] [file]     Encode or decode Base64',
            '  sha256sum <file>       Compute SHA-256 digest',
            '  stat <file>            Show file metadata',
            '  echo <text>            Print text',
            '  env                    Show sanitized sandbox environment',
            '  clear                  Clear terminal screen',
            '',
          ].join('\n'),
          stderr: '',
        };
      }

      case 'clear': {
        return { exitCode: 0, stdout: '', stderr: '', clearScreen: true };
      }

      case 'pwd': {
        return { exitCode: 0, stdout: `${session.virtualCwd}\n`, stderr: '' };
      }

      case 'echo': {
        return { exitCode: 0, stdout: `${args.join(' ')}\n`, stderr: '' };
      }

      case 'env': {
        return {
          exitCode: 0,
          stdout: [
            'SANDBOX_DRIVER=preview-sandbox',
            `PWD=${session.virtualCwd}`,
            'HOME=/workspace',
            'TERM=xterm-256color',
            'NETWORK_ACCESS=disabled',
            '',
          ].join('\n'),
          stderr: '',
        };
      }

      case 'cd': {
        const target = args[0] ?? '/workspace';
        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          target
        );
        const stat = await fs.stat(resolved.absolutePath);
        if (!stat.isDirectory()) {
          return { exitCode: 1, stdout: '', stderr: `cd: ${target}: Not a directory\n` };
        }
        session.virtualCwd = resolved.virtualPath;
        return { exitCode: 0, stdout: '', stderr: '' };
      }

      case 'ls': {
        let longMode = false;
        let showHidden = false;
        const targets: string[] = [];

        for (const arg of args) {
          if (arg.startsWith('-')) {
            if (arg.includes('l')) longMode = true;
            if (arg.includes('a')) showHidden = true;
          } else {
            targets.push(arg);
          }
        }

        const target = targets[0] ?? '.';
        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          target
        );
        const stat = await fs.stat(resolved.absolutePath);
        if (!stat.isDirectory()) {
          const base = path.basename(resolved.absolutePath);
          return {
            exitCode: 0,
            stdout: longMode ? `-rw-r--r-- ${String(stat.size).padStart(8)} ${base}\n` : `${base}\n`,
            stderr: '',
          };
        }

        const entries = await fs.readdir(resolved.absolutePath, { withFileTypes: true });
        const visible = entries
          .filter((entry) => showHidden || !entry.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));

        if (!longMode) {
          const names = visible.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          return {
            exitCode: 0,
            stdout: names.length ? `${names.join('  ')}\n` : '',
            stderr: '',
          };
        }

        const lines = await Promise.all(
          visible.map(async (entry) => {
            const full = path.join(resolved.absolutePath, entry.name);
            const entryStat = await fs.stat(full);
            const mode = entry.isDirectory() ? 'drwxr-xr-x' : '-rw-r--r--';
            const size = String(entryStat.size).padStart(8);
            const date = entryStat.mtime.toISOString().slice(0, 16).replace('T', ' ');
            const display = entry.isDirectory() ? `${entry.name}/` : entry.name;
            return `${mode} ${size} ${date} ${display}`;
          })
        );
        return {
          exitCode: 0,
          stdout: lines.length ? `${lines.join('\n')}\n` : '',
          stderr: '',
        };
      }

      case 'cat': {
        if (args.length === 0) {
          if (!stdin) {
            return { exitCode: 1, stdout: '', stderr: 'cat: missing file operand\n' };
          }
          return { exitCode: 0, stdout: stdin.toString('utf-8'), stderr: '' };
        }
        const chunks: string[] = [];
        for (const fileArg of args) {
          const buf = await this.readWorkspaceFile(session, fileArg);
          chunks.push(buf.toString('utf-8'));
        }
        return { exitCode: 0, stdout: chunks.join(''), stderr: '' };
      }

      case 'head':
      case 'tail': {
        let count = 10;
        const files: string[] = [];
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === '-n' && i + 1 < args.length) {
            const parsed = Number.parseInt(args[i + 1], 10);
            if (!Number.isFinite(parsed) || parsed < 0) {
              return { exitCode: 1, stdout: '', stderr: `${cmd}: invalid line count\n` };
            }
            count = Math.min(parsed, 1000);
            i += 1;
          } else if (!args[i].startsWith('-')) {
            files.push(args[i]);
          }
        }
        const source =
          files.length > 0
            ? (await this.readWorkspaceFile(session, files[0])).toString('utf-8')
            : stdin?.toString('utf-8') ?? '';
        if (files.length === 0 && !stdin) {
          return { exitCode: 1, stdout: '', stderr: `${cmd}: missing file operand\n` };
        }
        const lines = source.split(/\r?\n/);
        const selected = cmd === 'head' ? lines.slice(0, count) : lines.slice(-count);
        return {
          exitCode: 0,
          stdout: selected.join('\n') + (selected.length ? '\n' : ''),
          stderr: '',
        };
      }

      case 'wc': {
        const files = args.filter((a) => !a.startsWith('-'));
        const content =
          files.length > 0
            ? await this.readWorkspaceFile(session, files[0])
            : stdin;
        if (!content) {
          return { exitCode: 1, stdout: '', stderr: 'wc: missing file operand\n' };
        }
        const text = content.toString('utf-8');
        const linesCount = (text.match(/\n/g) ?? []).length;
        const wordsCount = text.trim() ? text.trim().split(/\s+/).length : 0;
        const bytesCount = content.byteLength;
        const label = files[0] ? ` ${files[0]}` : '';
        return {
          exitCode: 0,
          stdout: `${String(linesCount).padStart(6)} ${String(wordsCount).padStart(7)} ${String(bytesCount).padStart(7)}${label}\n`,
          stderr: '',
        };
      }

      case 'find': {
        let startArg = '.';
        let namePattern: RegExp | null = null;
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === '-name' && i + 1 < args.length) {
            namePattern = globToRegex(args[i + 1]);
            i += 1;
          } else if (!args[i].startsWith('-')) {
            startArg = args[i];
          }
        }

        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          startArg
        );
        const results: string[] = [];

        const walk = async (dir: string, vDir: string) => {
          if (results.length >= MAX_FIND_ENTRIES) return;
          if (!namePattern || namePattern.test(path.basename(vDir))) {
            results.push(vDir);
          }
          const entries = await fs.readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (results.length >= MAX_FIND_ENTRIES) break;
            const childAbs = path.join(dir, entry.name);
            const childVirt = vDir === '/workspace' ? `/workspace/${entry.name}` : `${vDir}/${entry.name}`;
            if (entry.isDirectory()) {
              await walk(childAbs, childVirt);
            } else if (!namePattern || namePattern.test(entry.name)) {
              results.push(childVirt);
            }
          }
        };

        const rootStat = await fs.stat(resolved.absolutePath);
        if (rootStat.isDirectory()) {
          await walk(resolved.absolutePath, resolved.virtualPath);
        } else if (!namePattern || namePattern.test(path.basename(resolved.virtualPath))) {
          results.push(resolved.virtualPath);
        }

        return {
          exitCode: 0,
          stdout: results.length ? `${results.join('\n')}\n` : '',
          stderr: '',
        };
      }

      case 'grep': {
        let ignoreCase = false;
        let lineNumbers = false;
        const positional: string[] = [];

        for (const arg of args) {
          if (arg.startsWith('-') && arg.length > 1) {
            if (arg.includes('i')) ignoreCase = true;
            if (arg.includes('n')) lineNumbers = true;
          } else {
            positional.push(arg);
          }
        }

        if (positional.length === 0) {
          return { exitCode: 2, stdout: '', stderr: 'grep: missing search pattern\n' };
        }

        const pattern = positional[0];
        const files = positional.slice(1);
        const matcher = new RegExp(
          pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          ignoreCase ? 'i' : ''
        );

        const searchLines = (text: string, prefix?: string): string[] => {
          const out: string[] = [];
          const lines = text.split(/\r?\n/);
          lines.forEach((line, idx) => {
            if (matcher.test(line)) {
              const num = lineNumbers ? `${idx + 1}:` : '';
              const filePrefix = prefix ? `${prefix}:` : '';
              out.push(`${filePrefix}${num}${line}`);
            }
          });
          return out;
        };

        if (files.length === 0) {
          if (!stdin) {
            return { exitCode: 2, stdout: '', stderr: 'grep: missing file operand\n' };
          }
          const matches = searchLines(stdin.toString('utf-8'));
          return {
            exitCode: matches.length > 0 ? 0 : 1,
            stdout: matches.length ? `${matches.join('\n')}\n` : '',
            stderr: '',
          };
        }

        const allMatches: string[] = [];
        for (const f of files) {
          const buf = await this.readWorkspaceFile(session, f);
          allMatches.push(
            ...searchLines(buf.toString('utf-8'), files.length > 1 ? f : undefined)
          );
        }
        return {
          exitCode: allMatches.length > 0 ? 0 : 1,
          stdout: allMatches.length ? `${allMatches.join('\n')}\n` : '',
          stderr: '',
        };
      }

      case 'file': {
        if (args.length === 0) {
          return { exitCode: 1, stdout: '', stderr: 'file: missing file operand\n' };
        }
        const outputs: string[] = [];
        for (const fileArg of args) {
          const buf = await this.readWorkspaceFile(session, fileArg);
          outputs.push(`${fileArg}: ${detectMagicFileType(buf)}`);
        }
        return { exitCode: 0, stdout: `${outputs.join('\n')}\n`, stderr: '' };
      }

      case 'strings': {
        let minLen = 4;
        const files: string[] = [];
        for (let i = 0; i < args.length; i += 1) {
          if (args[i] === '-n' && i + 1 < args.length) {
            const parsed = Number.parseInt(args[i + 1], 10);
            if (!Number.isFinite(parsed) || parsed < 1) {
              return { exitCode: 1, stdout: '', stderr: 'strings: invalid minimum length\n' };
            }
            minLen = Math.min(parsed, 128);
            i += 1;
          } else if (!args[i].startsWith('-')) {
            files.push(args[i]);
          }
        }
        const buf =
          files.length > 0
            ? await this.readWorkspaceFile(session, files[0])
            : stdin;
        if (!buf) {
          return { exitCode: 1, stdout: '', stderr: 'strings: missing file operand\n' };
        }
        return { exitCode: 0, stdout: extractStrings(buf, minLen), stderr: '' };
      }

      case 'xxd':
      case 'hexdump': {
        let maxBytes = 4096;
        const files: string[] = [];
        for (let i = 0; i < args.length; i += 1) {
          if ((args[i] === '-l' || args[i] === '-n') && i + 1 < args.length) {
            const parsed = Number.parseInt(args[i + 1], 10);
            if (Number.isFinite(parsed) && parsed > 0) {
              maxBytes = Math.min(parsed, 16384);
            }
            i += 1;
          } else if (!args[i].startsWith('-')) {
            files.push(args[i]);
          }
        }
        const buf =
          files.length > 0
            ? await this.readWorkspaceFile(session, files[0])
            : stdin;
        if (!buf) {
          return { exitCode: 1, stdout: '', stderr: `${cmd}: missing file operand\n` };
        }
        return {
          exitCode: 0,
          stdout: formatHexDump(buf, cmd === 'hexdump', maxBytes),
          stderr: '',
        };
      }

      case 'base64': {
        const decode = args.includes('-d') || args.includes('--decode');
        const files = args.filter((a) => !a.startsWith('-'));
        const buf =
          files.length > 0
            ? await this.readWorkspaceFile(session, files[0])
            : stdin;
        if (!buf) {
          return { exitCode: 1, stdout: '', stderr: 'base64: missing file or stdin\n' };
        }
        if (decode) {
          const cleaned = buf.toString('utf-8').replace(/\s+/g, '');
          const decoded = Buffer.from(cleaned, 'base64').toString('utf-8');
          return { exitCode: 0, stdout: decoded, stderr: '' };
        }
        const encoded = buf.toString('base64');
        const wrapped = encoded.match(/.{1,76}/g)?.join('\n') ?? '';
        return { exitCode: 0, stdout: wrapped ? `${wrapped}\n` : '', stderr: '' };
      }

      case 'sha256sum':
      case 'md5sum': {
        if (args.length === 0) {
          return { exitCode: 1, stdout: '', stderr: `${cmd}: missing file operand\n` };
        }
        const alg = cmd === 'sha256sum' ? 'sha256' : 'md5';
        const lines: string[] = [];
        for (const fileArg of args) {
          const buf = await this.readWorkspaceFile(session, fileArg);
          const digest = crypto.createHash(alg).update(buf).digest('hex');
          lines.push(`${digest}  ${fileArg}`);
        }
        return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
      }

      case 'stat': {
        if (args.length === 0) {
          return { exitCode: 1, stdout: '', stderr: 'stat: missing operand\n' };
        }
        const resolved = await resolveConfinedWorkspacePath(
          session.workspacePath,
          session.virtualCwd,
          args[0]
        );
        const st = await fs.stat(resolved.absolutePath);
        return {
          exitCode: 0,
          stdout: [
            `  File: ${resolved.virtualPath}`,
            `  Size: ${st.size} bytes`,
            `  Type: ${st.isDirectory() ? 'directory' : 'regular file'}`,
            `Modify: ${st.mtime.toISOString()}`,
            '',
          ].join('\n'),
          stderr: '',
        };
      }

      default:
        return {
          exitCode: 127,
          stdout: '',
          stderr: `${cmd}: command not available in preview sandbox. Type "help" for supported workspace commands.\n`,
        };
    }
  }
}
