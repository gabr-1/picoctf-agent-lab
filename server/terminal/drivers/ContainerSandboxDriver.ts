import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { TerminalResourceLimits, TerminalToolStatus } from '../../../shared/types.js';
import type {
  SandboxCommandOutcome,
  SandboxDriver,
  SandboxSession,
} from '../../interfaces/terminal.js';
import { PLANNED_CTF_TOOLS } from '../toolAvailability.js';

const execFileAsync = promisify(execFile);

export class ContainerSandboxDriver implements SandboxDriver {
  public readonly kind = 'container-docker' as const;
  public readonly displayName = 'Isolated Docker Container Sandbox';
  public readonly executesHostCommands = true;
  private readonly limits: TerminalResourceLimits;
  private readonly imageName: string;

  constructor(limits: TerminalResourceLimits, imageName = 'ubuntu:24.04') {
    this.limits = limits;
    this.imageName = process.env.SANDBOX_DOCKER_IMAGE?.trim() || imageName;
  }

  public async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], {
        timeout: 2500,
      });
      return true;
    } catch {
      return false;
    }
  }

  public async createSession(
    challengeId: string,
    workspacePath: string
  ): Promise<SandboxSession> {
    return {
      sessionId: `cterm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      challengeId,
      workspacePath,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      createdAt: new Date().toISOString(),
    };
  }

  public resize(session: SandboxSession, cols: number, rows: number): void {
    session.cols = Math.max(20, Math.min(300, Math.floor(cols)));
    session.rows = Math.max(5, Math.min(120, Math.floor(rows)));
  }

  public async closeSession(_session: SandboxSession): Promise<void> {
    // Ephemeral containers use --rm per execution
  }

  public getToolStatuses(hostAvailability: Record<string, boolean>): TerminalToolStatus[] {
    return PLANNED_CTF_TOOLS.map((tool) => ({
      name: tool.name,
      category: tool.category,
      description: tool.description,
      hostInstalled: Boolean(hostAvailability[tool.name]),
      availableInActiveDriver: true,
      availabilityNote: `Executed inside isolated Docker container (${this.imageName})`,
    }));
  }

  public buildDockerArgs(session: SandboxSession, command: string): string[] {
    return [
      'run',
      '--rm',
      '--network=none',
      `--cpus=${this.limits.cpus}`,
      `--memory=${this.limits.memoryMb}m`,
      `--pids-limit=${this.limits.pidsLimit}`,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=64m',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--env',
      'HOME=/workspace',
      '--env',
      'TERM=xterm-256color',
      '-v',
      `${session.workspacePath}:/workspace:rw`,
      '-w',
      '/workspace',
      this.imageName,
      '/bin/sh',
      '-lc',
      command,
    ];
  }

  public async runCommand(
    session: SandboxSession,
    command: string
  ): Promise<SandboxCommandOutcome> {
    const start = Date.now();
    const args = this.buildDockerArgs(session, command);

    return new Promise((resolve) => {
      const child = spawn('docker', args, {
        env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, this.limits.maxCommandTimeoutMs);

      const collect = (target: Buffer[], chunk: Buffer) => {
        if (totalBytes >= this.limits.maxOutputBytes) {
          truncated = true;
          return;
        }
        const remaining = this.limits.maxOutputBytes - totalBytes;
        const slice = chunk.subarray(0, remaining);
        target.push(slice);
        totalBytes += slice.byteLength;
        if (chunk.byteLength > remaining) {
          truncated = true;
        }
      };

      child.stdout.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
      child.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          exitCode: 1,
          stdout: '',
          stderr: `Container execution error: ${err.message}\n`,
          timedOut: false,
          truncated: false,
          durationMs: Date.now() - start,
          virtualCwd: session.virtualCwd,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
          stderr: timedOut
            ? `Container execution timed out after ${this.limits.maxCommandTimeoutMs}ms.\n`
            : Buffer.concat(stderrChunks).toString('utf-8'),
          timedOut,
          truncated,
          durationMs: Date.now() - start,
          virtualCwd: session.virtualCwd,
        });
      });
    });
  }
}
