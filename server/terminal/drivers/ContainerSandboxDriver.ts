import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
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
import { auditWorkspaceSymlinks, measureWorkspaceBytes } from '../workspacePathGuard.js';

const execFileAsync = promisify(execFile);

const DEFAULT_NON_ROOT_USER = '65534:65534'; // nobody:nogroup

function resolveNonRootContainerUser(): string {
  const configured = process.env.SANDBOX_CONTAINER_USER?.trim();
  if (configured && /^\d{1,5}:\d{1,5}$/.test(configured) && !configured.startsWith('0:')) {
    return configured;
  }
  return DEFAULT_NON_ROOT_USER;
}

function clampWorkspaceVirtualCwd(rawCwd: string, fallback: string): string {
  const cleaned = rawCwd.trim();
  if (cleaned === '/workspace' || cleaned.startsWith('/workspace/')) {
    return cleaned;
  }
  return fallback;
}

export class ContainerSandboxDriver implements SandboxDriver {
  public readonly kind = 'container-docker' as const;
  public readonly displayName = 'Isolated Docker Container Sandbox';
  public readonly executesHostCommands = true;
  public readonly requiresWorkspaceSync = false;
  private readonly limits: TerminalResourceLimits;
  private readonly imageName: string;
  private readonly containerUser: string;
  private cachedImageTools: Record<string, boolean> | null = null;

  constructor(limits: TerminalResourceLimits, imageName = 'ubuntu:24.04') {
    this.limits = limits;
    this.imageName = process.env.SANDBOX_DOCKER_IMAGE?.trim() || imageName;
    this.containerUser = resolveNonRootContainerUser();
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

  public async healthCheck(): Promise<RunnerHealthStatus> {
    const available = await this.isAvailable();
    return {
      available,
      driver: this.kind,
      executesHostCommands: true,
      detail: available
        ? `Docker daemon reachable (image: ${this.imageName}, user: ${this.containerUser}).`
        : 'Docker CLI or daemon is unavailable in this environment.',
      checkedAt: new Date().toISOString(),
    };
  }

  public async probeTools(): Promise<Record<string, boolean>> {
    const unavailableMap: Record<string, boolean> = {};
    for (const tool of PLANNED_CTF_TOOLS) {
      unavailableMap[tool.name] = false;
    }

    if (!(await this.isAvailable())) {
      this.cachedImageTools = unavailableMap;
      return { ...unavailableMap };
    }

    try {
      const binaries = PLANNED_CTF_TOOLS.map((t) => t.binary).join(' ');
      const probeScript = `for b in ${binaries}; do if command -v "$b" >/dev/null 2>&1; then printf '%s=1\\n' "$b"; else printf '%s=0\\n' "$b"; fi; done`;
      const { stdout } = await execFileAsync(
        'docker',
        [
          'run',
          '--rm',
          '--network=none',
          '--read-only',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges:true',
          '--user',
          this.containerUser,
          '--entrypoint',
          '/bin/sh',
          this.imageName,
          '-c',
          probeScript,
        ],
        {
          timeout: 8000,
          env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
        }
      );

      const detected: Record<string, boolean> = { ...unavailableMap };
      for (const line of stdout.split(/\r?\n/)) {
        const [bin, flag] = line.split('=');
        const tool = PLANNED_CTF_TOOLS.find((t) => t.binary === bin?.trim());
        if (tool) {
          detected[tool.name] = flag?.trim() === '1';
        }
      }
      this.cachedImageTools = detected;
      return { ...detected };
    } catch {
      this.cachedImageTools = unavailableMap;
      return { ...unavailableMap };
    }
  }

  public async syncWorkspace(_bundle: WorkspaceSyncBundle): Promise<void> {
    // Local Docker mounts host workspace path directly; symlink audit runs on session open & exec
  }

  public async openSession(config: RunnerSessionConfig): Promise<SandboxSession> {
    if (config.workspaceSource.kind !== 'local-directory') {
      throw new Error('ContainerSandboxDriver requires a local-directory workspace source.');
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
    if (networkPolicy.mode !== 'offline') {
      throw new Error(
        'Local ContainerSandboxDriver enforces offline mode (--network=none) only. Restricted competition egress requires a dedicated remote firewall proxy.'
      );
    }

    const symlinkAudit = await auditWorkspaceSymlinks(workspacePath, {
      removeBlockedSymlinks: true,
    });
    if (!symlinkAudit.clean) {
      throw new Error(
        `Workspace blocked symlinks detected and quarantined: ${symlinkAudit.blockedPaths.join(', ')}`
      );
    }

    const sessionId = `cterm_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const containerName = `picoctf_sbx_${sessionId}`;
    const now = new Date().toISOString();

    const session: SandboxSession = {
      sessionId,
      challengeId,
      ownerId,
      workspacePath,
      virtualCwd: '/workspace',
      cols: 80,
      rows: 24,
      networkMode: networkPolicy.mode,
      createdAt: now,
      lastActivityAt: now,
      containerName,
    };

    const startArgs = this.buildContainerStartArgs(session, networkPolicy);
    await execFileAsync('docker', startArgs, {
      timeout: 10000,
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
    });

    return session;
  }

  public resize(session: SandboxSession, cols: number, rows: number): void {
    session.cols = Math.max(20, Math.min(300, Math.floor(cols)));
    session.rows = Math.max(5, Math.min(120, Math.floor(rows)));
  }

  public resizeSession(session: SandboxSession, cols: number, rows: number): void {
    this.resize(session, cols, rows);
  }

  public async closeSession(session: SandboxSession): Promise<void> {
    if (!session.containerName) return;
    try {
      await execFileAsync('docker', ['rm', '-f', session.containerName], {
        timeout: 5000,
        env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
      });
    } catch {
      // Container already stopped or removed
    }
  }

  public getToolStatuses(
    hostAvailability: Record<string, boolean>,
    runnerToolAvailability?: Record<string, boolean>
  ): TerminalToolStatus[] {
    const probed = runnerToolAvailability ?? this.cachedImageTools;
    return PLANNED_CTF_TOOLS.map((tool) => {
      const installedInImage = probed ? Boolean(probed[tool.name]) : false;
      return {
        name: tool.name,
        category: tool.category,
        description: tool.description,
        hostInstalled: Boolean(hostAvailability[tool.name]),
        availableInActiveDriver: installedInImage,
        status: installedInImage ? 'installed' : 'missing',
        availabilityNote: installedInImage
          ? `Verified inside container image (${this.imageName})`
          : probed
            ? `Not present in container image (${this.imageName})`
            : `Tool availability unverified (container runtime unavailable)`,
      };
    });
  }

  public buildContainerStartArgs(
    session: SandboxSession,
    networkPolicy: NetworkPolicySpec = createOfflineNetworkPolicy()
  ): string[] {
    if (networkPolicy.mode !== 'offline') {
      throw new Error('Local ContainerSandboxDriver only permits offline (--network=none) mode.');
    }

    const containerName = session.containerName || `picoctf_sbx_${session.sessionId}`;
    return [
      'run',
      '-d',
      '--init',
      '--name',
      containerName,
      '--network=none',
      '--ipc=none',
      '--user',
      this.containerUser,
      `--cpus=${this.limits.cpus}`,
      `--memory=${this.limits.memoryMb}m`,
      `--memory-swap=${this.limits.memoryMb}m`,
      `--pids-limit=${this.limits.pidsLimit}`,
      '--ulimit',
      `nofile=${this.limits.maxFileDescriptors}:${this.limits.maxFileDescriptors}`,
      '--ulimit',
      `nproc=${this.limits.pidsLimit}:${this.limits.pidsLimit}`,
      '--ulimit',
      `fsize=${this.limits.maxFileWriteBytes}:${this.limits.maxFileWriteBytes}`,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=64m',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--env',
      'HOME=/workspace',
      '--env',
      'TERM=xterm-256color',
      '--env',
      'PATH=/usr/local/bin:/usr/bin:/bin',
      '-v',
      `${session.workspacePath}:/workspace:rw`,
      '-w',
      '/workspace',
      '--entrypoint',
      '/bin/sh',
      this.imageName,
      '-c',
      "trap 'exit 0' TERM INT; while :; do sleep 60; done",
    ];
  }

  public buildContainerExecArgs(
    session: SandboxSession,
    command: string,
    cwdNonce: string
  ): string[] {
    const containerName = session.containerName || `picoctf_sbx_${session.sessionId}`;
    const safeCwd = clampWorkspaceVirtualCwd(session.virtualCwd, '/workspace');
    const wrappedCommand = `${command}\n__pico_ec=$?\nprintf '\\n__PICO_CWD_${cwdNonce}__:%s\\n' "$(pwd -P)"\nexit "$__pico_ec"`;

    return [
      'exec',
      '-i',
      '--user',
      this.containerUser,
      '--env',
      'HOME=/workspace',
      '--env',
      'TERM=xterm-256color',
      '--env',
      `COLUMNS=${session.cols}`,
      '--env',
      `LINES=${session.rows}`,
      '-w',
      safeCwd,
      containerName,
      '/bin/sh',
      '-c',
      wrappedCommand,
    ];
  }

  public async runCommand(
    session: SandboxSession,
    commandOrRequest: string | ExecutionRequest,
    signal?: AbortSignal
  ): Promise<SandboxCommandOutcome> {
    const start = Date.now();
    const command =
      typeof commandOrRequest === 'string' ? commandOrRequest : commandOrRequest.command;
    const effectiveTimeoutMs =
      typeof commandOrRequest === 'string'
        ? this.limits.maxCommandTimeoutMs
        : Math.min(this.limits.maxCommandTimeoutMs, commandOrRequest.limits.maxCommandTimeoutMs);

    session.lastActivityAt = new Date().toISOString();

    if (!command.trim()) {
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

    const preAudit = await auditWorkspaceSymlinks(session.workspacePath, {
      removeBlockedSymlinks: true,
    });
    if (!preAudit.clean) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Blocked workspace symlink(s): ${preAudit.blockedPaths.join(', ')}\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    const currentBytes = await measureWorkspaceBytes(session.workspacePath);
    if (currentBytes > this.limits.maxWorkspaceBytes) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `Workspace disk quota exceeded (${currentBytes} > ${this.limits.maxWorkspaceBytes} bytes).\n`,
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - start,
        virtualCwd: session.virtualCwd,
      };
    }

    const cwdNonce = crypto.randomBytes(8).toString('hex');
    const args = this.buildContainerExecArgs(session, command, cwdNonce);
    const sentinelPrefix = `__PICO_CWD_${cwdNonce}__:`;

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

      const abortHandler = () => {
        timedOut = true;
        child.kill('SIGKILL');
      };
      if (signal) {
        if (signal.aborted) {
          abortHandler();
        } else {
          signal.addEventListener('abort', abortHandler, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, effectiveTimeoutMs);

      const collect = (target: Buffer[], chunk: Buffer) => {
        const cap = this.limits.maxOutputBytes + 256; // small headroom for CWD sentinel line
        if (totalBytes >= cap) {
          truncated = true;
          return;
        }
        const remaining = cap - totalBytes;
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
        signal?.removeEventListener('abort', abortHandler);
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

      child.on('close', async (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abortHandler);

        let rawStdout = Buffer.concat(stdoutChunks).toString('utf-8');
        const sentinelIdx = rawStdout.lastIndexOf(sentinelPrefix);
        if (sentinelIdx !== -1) {
          const after = rawStdout.slice(sentinelIdx + sentinelPrefix.length);
          const nextNewline = after.indexOf('\n');
          const reportedCwd = (nextNewline === -1 ? after : after.slice(0, nextNewline)).trim();
          session.virtualCwd = clampWorkspaceVirtualCwd(reportedCwd, session.virtualCwd);
          rawStdout = rawStdout.slice(0, sentinelIdx).replace(/\n$/, '') + (sentinelIdx > 0 ? '\n' : '');
        }

        const outBuf = Buffer.from(rawStdout, 'utf-8');
        if (outBuf.byteLength > this.limits.maxOutputBytes) {
          truncated = true;
          rawStdout =
            outBuf.subarray(0, this.limits.maxOutputBytes).toString('utf-8') +
            `\n[output truncated at ${Math.round(this.limits.maxOutputBytes / 1024)} KB limit]\n`;
        }

        // Clean up any symlinks the container command may have attempted to write into /workspace
        await auditWorkspaceSymlinks(session.workspacePath, {
          removeBlockedSymlinks: true,
        }).catch(() => {});

        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout: rawStdout,
          stderr: timedOut
            ? `Container execution timed out after ${effectiveTimeoutMs}ms.\n`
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
