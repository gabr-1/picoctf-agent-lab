import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HostEnvironmentKind, HostEnvironmentReport, TerminalDriverKind } from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export interface HostDetectorOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  readProcVersion?: () => Promise<string>;
  readOsRelease?: () => Promise<string>;
  checkPathExists?: (p: string) => Promise<boolean>;
  probeBinary?: (bin: string) => Promise<boolean>;
  dataDir?: string;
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

export async function detectHostEnvironment(
  options: HostDetectorOptions = {}
): Promise<HostEnvironmentReport> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const readProcVersion = options.readProcVersion ?? defaultReadProcVersion;
  const readOsRelease = options.readOsRelease ?? defaultReadOsRelease;
  const checkPathExists = options.checkPathExists ?? defaultCheckPathExists;
  const probeBinary = options.probeBinary ?? defaultProbeBinary;

  const procVersion = platform === 'linux' ? await readProcVersion() : '';
  const osRelease = platform === 'linux' ? await readOsRelease() : '';

  const prettyOsMatch = osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
  const prettyOs = prettyOsMatch ? prettyOsMatch[1] : `${os.type()} ${os.release()}`;

  // 1. Google Cloud Shell detection
  const hasCloudShellEnv =
    env.CLOUD_SHELL === 'true' ||
    Boolean(env.DEVSHELL_PROJECT_ID) ||
    env.GOOGLE_CLOUD_SHELL === 'true';
  const hasDevShellDir = platform === 'linux' && (await checkPathExists('/google/devshell'));
  const isCloudShell = platform === 'linux' && (hasCloudShellEnv || hasDevShellDir);

  // 2. Container detection
  const hasKService = Boolean(env.K_SERVICE);
  const hasDockerEnv = platform === 'linux' && (await checkPathExists('/.dockerenv'));
  const isContainer = !isCloudShell && (hasKService || hasDockerEnv);

  // 3. WSL2 detection
  const isWsl =
    platform === 'linux' &&
    !isCloudShell &&
    (/microsoft|wsl/i.test(procVersion) || Boolean(env.WSL_DISTRO_NAME?.trim()));

  // 4. Windows host detection
  const isWindows = platform === 'win32';

  // 5. Ubuntu detection
  const isUbuntu =
    platform === 'linux' &&
    (/ubuntu/i.test(osRelease) || /ubuntu/i.test(env.WSL_DISTRO_NAME ?? ''));

  // Classify environment kind
  let environment: HostEnvironmentKind;
  let displayName: string;
  let recommendedDriver: TerminalDriverKind;
  let details: string;

  if (isCloudShell) {
    environment = 'cloud-shell';
    displayName = `Google Cloud Shell (${prettyOs})`;
    recommendedDriver = 'cloud-shell-process';
    details = `Running inside Google Cloud Shell on ${prettyOs} (${arch}). Real process execution via Cloud Shell sandbox driver.`;
  } else if (isWsl) {
    environment = 'windows-wsl2';
    const distroName = env.WSL_DISTRO_NAME?.trim() || (isUbuntu ? 'Ubuntu' : 'WSL2-Linux');
    displayName = `Windows WSL2 (${distroName})`;
    recommendedDriver = 'wsl2-ubuntu';
    details = `Running inside Windows Subsystem for Linux (${distroName}). Full Linux tooling available.`;
  } else if (isContainer) {
    environment = 'container';
    displayName = `Container Runtime (${prettyOs})`;
    recommendedDriver = 'linux-process';
    details = `Running inside a Linux container environment (${prettyOs}, ${arch}).`;
  } else if (isUbuntu) {
    environment = 'native-ubuntu';
    displayName = `Ubuntu Linux Native (${prettyOs})`;
    recommendedDriver = 'linux-process';
    details = `Running on native Ubuntu Linux (${prettyOs}, ${arch}). Standard process execution active.`;
  } else if (isWindows) {
    environment = 'windows';
    displayName = `Microsoft Windows (${os.release()})`;
    recommendedDriver = 'preview-sandbox';
    details = `Running directly on Windows host (${os.release()}). Use WSL2 + Ubuntu for full CTF tools.`;
  } else {
    environment = 'generic-linux';
    displayName = `Linux (${prettyOs})`;
    recommendedDriver = 'linux-process';
    details = `Running on ${prettyOs} (${arch}). Standard Linux process execution active.`;
  }

  const [bashAvailable, pythonAvailable] = await Promise.all([
    probeBinary('bash'),
    probeBinary('python3').then(async (hasPy3) => hasPy3 || (await probeBinary('python'))),
  ]);

  // Compute clean, normalized workspace root (strictly POSIX on Linux/Cloud Shell)
  const dataDirRaw = options.dataDir ?? env.DATA_DIR ?? './data';
  const resolvedDataDir = path.resolve(process.cwd(), dataDirRaw);
  const workspaceRoot = path.join(resolvedDataDir, 'workspaces');

  return {
    environment,
    displayName,
    platform,
    arch,
    osRelease: prettyOs,
    isCloudShell,
    isContainer,
    isWsl,
    isUbuntu,
    isWindows,
    workspaceRoot,
    bashAvailable,
    pythonAvailable,
    recommendedDriver,
    details,
    checkedAt: new Date().toISOString(),
  };
}
