import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ExecutionIsolationStatus,
  HostEnvironmentKind,
  HostEnvironmentReport,
  TerminalDriverKind,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export interface HostDetectorOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  readProcVersion?: () => Promise<string>;
  readOsRelease?: () => Promise<string>;
  checkPathExists?: (p: string) => Promise<boolean>;
  probeBinary?: (bin: string) => Promise<boolean>;
  rootDir?: string;
  dataDir?: string;
  workspacesRoot?: string;
}

async function defaultReadProcVersion(): Promise<string> {
  try {
    return await fs.readFile('/proc/version', 'utf-8');
  } catch {
    return '';
  }
}

async function defaultReadOsRelease(): Promise<string> {
  try {
    return await fs.readFile('/etc/os-release', 'utf-8');
  } catch {
    return '';
  }
}

async function defaultCheckPathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function defaultProbeBinary(bin: string): Promise<boolean> {
  try {
    await execFileAsync('which', [bin], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export function buildExecutionIsolationStatus(params: {
  driver: TerminalDriverKind;
  isCloudShell: boolean;
  isContainer: boolean;
}): ExecutionIsolationStatus {
  const { driver, isCloudShell, isContainer } = params;

  if (driver === 'container-docker') {
    return {
      level: 'container',
      osSandboxed: true,
      ptySupported: false,
      summary:
        'Containerized execution via Docker (--network=none, non-root user, read-only rootfs, capabilities dropped).',
      enforcedControls: [
        'OS container namespace and filesystem isolation (--read-only, --cap-drop=ALL)',
        'Host workspace bind-mounted only to /workspace after symlink audit',
        'Container network disabled (--network=none)',
        'CPU, memory, PID, file descriptor, and timeout caps enforced',
      ],
      limitations: [
        'Interactive PTY sessions are disabled; commands run per-invocation with buffered/streamed stdio.',
      ],
    };
  }

  if (driver === 'preview-sandbox') {
    return {
      level: 'virtual-sandbox',
      osSandboxed: false,
      ptySupported: false,
      summary:
        'Virtual workspace-confined interpreter (host shell and host process execution are disabled).',
      enforcedControls: [
        'Virtual command interpreter restricted to built-in inspection tools only',
        'Strict workspace path & symlink confinement under DATA_DIR/workspaces',
        'All outbound network commands blocked',
        'Output size and execution timeout limits enforced',
      ],
      limitations: [
        'No real host OS binary execution or interactive PTY shell in preview-sandbox mode.',
      ],
    };
  }

  const runtimeLabel = isCloudShell
    ? 'Google Cloud Shell host'
    : isContainer
      ? 'containerized Linux runtime'
      : 'Linux host';

  return {
    level: 'workspace-confined-process',
    osSandboxed: isContainer,
    ptySupported: false,
    summary: isContainer
      ? 'Workspace-confined process runner inside an existing Linux container runtime (no shell interpolation, no interactive PTY).'
      : `Workspace-confined process runner on ${runtimeLabel} without separate kernel container sandboxing.`,
    enforcedControls: [
      'Direct spawn with argument arrays (shell: false) — arbitrary shell interpolation (/bin/bash -c) is blocked',
      'Workspace path traversal and symlink-escape rejection confined to DATA_DIR/workspaces',
      'API keys, terminal tokens, and OpenCode secrets stripped from child process environment',
      'Explicit timeouts (SIGTERM/SIGINT -> SIGKILL), process cancellation, and output byte limits',
      'Default-deny offline network policy; external competition endpoints require explicit opt-in & DNS SSRF validation',
    ],
    limitations: [
      isContainer
        ? 'Individual challenge commands share the container user UID without nested per-command chroot/namespaces.'
        : 'Path and symlink checks do not create OS-level kernel namespaces or chroot; child binaries (e.g. python3/node/gcc) inherit host user OS permissions.',
      'No pseudo-terminal (PTY) allocated; streaming stdout/stderr pipes run safely without interactive full-screen TTY programs (vim/less/gdb TUI).',
    ],
  };
}

export async function detectHostEnvironment(
  options: HostDetectorOptions = {}
): Promise<HostEnvironmentReport> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const nodeVersion = options.nodeVersion ?? process.version;
  const readProcVersion = options.readProcVersion ?? defaultReadProcVersion;
  const readOsRelease = options.readOsRelease ?? defaultReadOsRelease;
  const checkPathExists = options.checkPathExists ?? defaultCheckPathExists;
  const probeBinary = options.probeBinary ?? defaultProbeBinary;

  const procVersion = platform === 'linux' ? await readProcVersion() : '';
  const osRelease = platform === 'linux' ? await readOsRelease() : '';

  const prettyOsMatch = osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
  const prettyOs =
    platform === 'linux'
      ? prettyOsMatch
        ? prettyOsMatch[1]
        : `${os.type()} ${os.release()}`
      : `${os.type()} ${os.release()}`;

  // 1. Google Cloud Shell detection (highest priority on Cloud Shell VMs/containers)
  const hasCloudShellEnv =
    env.CLOUD_SHELL === 'true' ||
    Boolean(env.DEVSHELL_PROJECT_ID?.trim()) ||
    env.GOOGLE_CLOUD_SHELL === 'true';
  const hasDevShellDir = platform === 'linux' && (await checkPathExists('/google/devshell'));
  const isCloudShell = platform === 'linux' && (hasCloudShellEnv || hasDevShellDir);

  // 2. Container runtime detection (Cloud Run, Docker, gVisor preview runtime)
  const hasKService = Boolean(env.K_SERVICE?.trim());
  const hasDockerEnv = platform === 'linux' && (await checkPathExists('/.dockerenv'));
  const isGvisor = platform === 'linux' && /gvisor/i.test(procVersion);
  const isContainer = !isCloudShell && platform === 'linux' && (hasKService || hasDockerEnv || isGvisor);

  // 3. Windows host detection (fallback only)
  const isWindows = platform === 'win32';

  // 4. Native Ubuntu detection
  const isUbuntu = platform === 'linux' && /ubuntu/i.test(osRelease);

  let environment: HostEnvironmentKind;
  let displayName: string;
  let recommendedDriver: TerminalDriverKind;
  let details: string;

  if (isCloudShell) {
    environment = 'cloud-shell';
    displayName = `Google Cloud Shell (${prettyOs})`;
    recommendedDriver = 'cloud-shell-process';
    details = `Running inside Google Cloud Shell on ${prettyOs} (${arch}, Node ${nodeVersion}). Primary execution uses workspace-confined direct process spawning.`;
  } else if (isContainer) {
    environment = 'container';
    displayName = `Linux Container Runtime (${prettyOs})`;
    recommendedDriver = 'linux-process';
    details = `Running inside a containerized Linux environment (${prettyOs}, ${arch}, Node ${nodeVersion}).`;
  } else if (isUbuntu) {
    environment = 'native-ubuntu';
    displayName = `Ubuntu Linux (${prettyOs})`;
    recommendedDriver = 'linux-process';
    details = `Running on Ubuntu Linux (${prettyOs}, ${arch}, Node ${nodeVersion}). Workspace-confined process execution active.`;
  } else if (isWindows) {
    environment = 'windows';
    displayName = `Windows (${os.release()})`;
    recommendedDriver = 'preview-sandbox';
    details = `Running on Windows (${os.release()}). Native Linux CTF execution is unavailable; using virtual preview sandbox. Deploy in Google Cloud Shell or Linux for full CTF tooling.`;
  } else {
    environment = 'generic-linux';
    displayName = `Linux (${prettyOs})`;
    recommendedDriver = 'linux-process';
    details = `Running on ${prettyOs} (${arch}, Node ${nodeVersion}). Workspace-confined Linux process execution active.`;
  }

  const [bashAvailable, pythonAvailable] = await Promise.all([
    probeBinary('bash'),
    probeBinary('python3').then(async (hasPy3) => hasPy3 || (await probeBinary('python'))),
  ]);

  const baseRoot = path.resolve(options.rootDir ?? process.cwd());
  let workspaceRoot: string;
  if (options.workspacesRoot) {
    workspaceRoot = path.resolve(baseRoot, options.workspacesRoot);
  } else {
    const dataDirRaw = (options.dataDir ?? env.DATA_DIR ?? './data').trim() || './data';
    const resolvedDataDir = path.resolve(baseRoot, dataDirRaw);
    workspaceRoot =
      path.basename(resolvedDataDir) === 'workspaces'
        ? resolvedDataDir
        : path.join(resolvedDataDir, 'workspaces');
  }

  const isolation = buildExecutionIsolationStatus({
    driver: recommendedDriver,
    isCloudShell,
    isContainer,
  });

  return {
    environment,
    displayName,
    platform,
    arch,
    osRelease: prettyOs,
    nodeVersion,
    isCloudShell,
    isContainer,
    isUbuntu,
    isWindows,
    workspaceRoot,
    bashAvailable,
    pythonAvailable,
    recommendedDriver,
    isolation,
    details,
    checkedAt: new Date().toISOString(),
  };
}
