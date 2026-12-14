import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WslDistroInfo, WslEnvironmentReport } from '../../shared/types.js';
import { PLANNED_CTF_TOOLS, probeHostToolAvailability } from '../terminal/toolAvailability.js';

const execFileAsync = promisify(execFile);

export type WslExecRunner = (
  command: string,
  args: string[],
  options?: { timeout?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface WslDetectorOptions {
  workspacePathHost?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execRunner?: WslExecRunner;
  readProcVersion?: () => Promise<string>;
  readOsRelease?: () => Promise<string>;
  hostToolProbe?: () => Promise<Record<string, boolean>>;
}

function cleanWslOutput(raw: string): string {
  return raw.replaceAll('\0', '').replaceAll('\r', '');
}

export function parseWslListVerbose(rawOutput: string): WslDistroInfo[] {
  const cleaned = cleanWslOutput(rawOutput);
  const lines = cleaned
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  const distros: WslDistroInfo[] = [];
  for (const line of lines) {
    if (/^\s*\*?\s*NAME\s+STATE\s+VERSION\s*$/i.test(line)) {
      continue;
    }
    const match = line.match(/^\s*(\*)?\s*(.+?)\s+(Running|Stopped|Installing|Uninstalling|Converting)\s+(\d+)\s*$/i);
    if (!match) {
      continue;
    }
    const isDefault = Boolean(match[1]);
    const name = match[2].trim();
    const state = match[3].trim();
    const version = Number.parseInt(match[4], 10);
    if (!name || !Number.isFinite(version)) {
      continue;
    }
    distros.push({
      name,
      state,
      version,
      isDefault,
      isUbuntu: /^ubuntu(?:\b|[-_])/i.test(name),
    });
  }

  return distros;
}

export function toWslMountPath(hostPath: string): string | null {
  const trimmed = hostPath.trim();
  if (!trimmed) return null;

  // Windows drive path (e.g. C:\Users\dev\workspace or C:/Users/dev/workspace)
  const winDriveMatch = trimmed.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (winDriveMatch) {
    const drive = winDriveMatch[1].toLowerCase();
    const rest = winDriveMatch[2].replace(/\\/g, '/').replace(/^\/+/, '');
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }

  // Already a WSL UNC path (\\wsl.localhost\Ubuntu\home\... or \\wsl$\Ubuntu\...)
  const uncMatch = trimmed.match(/^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+\\(.*)$/i);
  if (uncMatch) {
    const rest = uncMatch[1].replace(/\\/g, '/').replace(/^\/+/, '');
    return `/${rest}`;
  }

  // POSIX path
  if (trimmed.startsWith('/')) {
    return trimmed.replace(/\\/g, '/');
  }

  return null;
}

async function defaultExecRunner(
  command: string,
  args: string[],
  options: { timeout?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(command, args, {
    timeout: options.timeout ?? 4000,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || '',
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      WINDIR: process.env.WINDIR || 'C:\\Windows',
      WSLENV: '',
    },
  });
  return {
    stdout: cleanWslOutput(res.stdout ?? ''),
    stderr: cleanWslOutput(res.stderr ?? ''),
  };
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

function emptyToolMap(): Record<string, boolean> {
  return Object.fromEntries(PLANNED_CTF_TOOLS.map((t) => [t.name, false]));
}

export async function detectWslEnvironment(
  options: WslDetectorOptions = {}
): Promise<WslEnvironmentReport> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execRunner = options.execRunner ?? defaultExecRunner;
  const workspacePathHost = path.resolve(
    options.workspacePathHost ?? env.DATA_DIR ?? path.join(process.cwd(), 'data', 'workspaces')
  );
  const checkedAt = new Date().toISOString();

  // Case 1: Node backend running on Windows host targeting WSL2 Ubuntu
  if (platform === 'win32') {
    let distros: WslDistroInfo[];
    try {
      const listRes = await execRunner('wsl.exe', ['-l', '-v'], { timeout: 4000 });
      distros = parseWslListVerbose(listRes.stdout);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'wsl.exe not reachable';
      return {
        platform,
        windowsDetected: true,
        runningInsideWsl: false,
        wsl2Detected: false,
        ubuntuDetected: false,
        selectedDistro: null,
        distros: [],
        workspacePathHost,
        workspacePathWsl: toWslMountPath(workspacePathHost),
        utilities: emptyToolMap(),
        missingUtilities: PLANNED_CTF_TOOLS.map((t) => t.name),
        backendValidated: false,
        validationReason: `Windows host detected, but WSL2 command failed: ${msg}`,
        checkedAt,
      };
    }

    const wsl2Distros = distros.filter((d) => d.version === 2);
    const wsl2Detected = wsl2Distros.length > 0;
    const ubuntuWsl2Distros = wsl2Distros.filter((d) => d.isUbuntu);
    const ubuntuDetected = ubuntuWsl2Distros.length > 0;

    const requestedDistro = env.WSL_DISTRO_NAME?.trim();
    let selectedDistroObj: WslDistroInfo | null;
    if (requestedDistro) {
      selectedDistroObj =
        wsl2Distros.find((d) => d.name.toLowerCase() === requestedDistro.toLowerCase()) ?? null;
    } else {
      selectedDistroObj =
        ubuntuWsl2Distros.find((d) => d.isDefault) ??
        ubuntuWsl2Distros.find((d) => d.state.toLowerCase() === 'running') ??
        ubuntuWsl2Distros[0] ??
        null;
    }

    if (!selectedDistroObj) {
      return {
        platform,
        windowsDetected: true,
        runningInsideWsl: false,
        wsl2Detected,
        ubuntuDetected,
        selectedDistro: null,
        distros,
        workspacePathHost,
        workspacePathWsl: toWslMountPath(workspacePathHost),
        utilities: emptyToolMap(),
        missingUtilities: PLANNED_CTF_TOOLS.map((t) => t.name),
        backendValidated: false,
        validationReason: wsl2Detected
          ? requestedDistro
            ? `Configured WSL_DISTRO_NAME="${requestedDistro}" is not an available WSL2 distribution.`
            : 'WSL2 detected on Windows, but no Ubuntu WSL2 distribution was found. Install Ubuntu (wsl --install -d Ubuntu).'
          : 'Windows host detected, but no WSL2 (version 2) distributions were found.',
        checkedAt,
      };
    }

    const selectedDistro = selectedDistroObj.name;
    const explicitWorkspaceRoot = env.WSL_WORKSPACE_ROOT?.trim();
    let workspacePathWsl = explicitWorkspaceRoot || toWslMountPath(workspacePathHost);

    if (!explicitWorkspaceRoot) {
      try {
        const pathRes = await execRunner(
          'wsl.exe',
          ['-d', selectedDistro, '--', 'wslpath', '-u', workspacePathHost],
          { timeout: 3500 }
        );
        const converted = pathRes.stdout.trim();
        if (converted.startsWith('/')) {
          workspacePathWsl = converted;
        }
      } catch {
        // Deterministic /mnt/<drive> fallback stays intact
      }
    }

    const utilities = emptyToolMap();
    let backendValidated = false;
    let validationReason: string;

    try {
      const binaries = PLANNED_CTF_TOOLS.map((t) => t.binary).join(' ');
      const probeScript = [
        'printf "__PICO_WSL_OK__\\n"',
        `for b in ${binaries}; do if command -v "$b" >/dev/null 2>&1; then printf '%s=1\\n' "$b"; else printf '%s=0\\n' "$b"; fi; done`,
      ].join('; ');

      const probeRes = await execRunner(
        'wsl.exe',
        ['-d', selectedDistro, '--', '/bin/sh', '-c', probeScript],
        { timeout: 6000 }
      );
      if (probeRes.stdout.includes('__PICO_WSL_OK__')) {
        backendValidated = true;
      }
      for (const line of probeRes.stdout.split('\n')) {
        const [bin, val] = line.split('=');
        const matched = PLANNED_CTF_TOOLS.find((t) => t.binary === bin?.trim());
        if (matched) {
          utilities[matched.name] = val?.trim() === '1';
        }
      }
      validationReason = backendValidated
        ? `WSL2 Ubuntu distribution "${selectedDistro}" validated and ready.`
        : `WSL2 distribution "${selectedDistro}" did not confirm shell validation probe.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'WSL2 validation probe failed';
      validationReason = `WSL2 distribution "${selectedDistro}" validation failed: ${msg}`;
    }

    const missingUtilities = PLANNED_CTF_TOOLS.filter((t) => !utilities[t.name]).map((t) => t.name);

    return {
      platform,
      windowsDetected: true,
      runningInsideWsl: false,
      wsl2Detected,
      ubuntuDetected,
      selectedDistro,
      distros,
      workspacePathHost,
      workspacePathWsl,
      utilities,
      missingUtilities,
      backendValidated,
      validationReason,
      checkedAt,
    };
  }

  // Case 2: Node backend running directly inside WSL2 Linux OR native Linux/container
  const procVersion = await (options.readProcVersion ?? defaultReadProcVersion)();
  const osRelease = await (options.readOsRelease ?? defaultReadOsRelease)();
  const hostTools = await (options.hostToolProbe ?? probeHostToolAvailability)();

  const runningInsideWsl =
    platform === 'linux' &&
    (/microsoft|wsl/i.test(procVersion) || Boolean(env.WSL_DISTRO_NAME?.trim()));
  const isUbuntuOs = /ubuntu/i.test(osRelease) || /^ubuntu(?:\b|[-_])/i.test(env.WSL_DISTRO_NAME ?? '');
  const missingUtilities = PLANNED_CTF_TOOLS.filter((t) => !hostTools[t.name]).map((t) => t.name);

  if (runningInsideWsl) {
    const selectedDistro = env.WSL_DISTRO_NAME?.trim() || (isUbuntuOs ? 'Ubuntu' : 'WSL2-Linux');
    let backendValidated = false;
    let validationReason: string;
    try {
      const checkRes = await execRunner('/bin/sh', ['-c', 'printf "__PICO_WSL_OK__\\n"'], {
        timeout: 2500,
      });
      backendValidated = checkRes.stdout.includes('__PICO_WSL_OK__') && isUbuntuOs;
      validationReason = backendValidated
        ? `Running inside WSL2 Ubuntu (${selectedDistro}); workspace terminal validated.`
        : isUbuntuOs
          ? 'WSL2 Ubuntu shell probe did not return expected confirmation.'
          : 'Running inside WSL2, but distribution is not Ubuntu.';
    } catch (err) {
      validationReason = err instanceof Error ? err.message : 'WSL2 shell probe failed.';
    }

    return {
      platform,
      windowsDetected: true,
      runningInsideWsl: true,
      wsl2Detected: true,
      ubuntuDetected: isUbuntuOs,
      selectedDistro,
      distros: [
        {
          name: selectedDistro,
          state: 'Running',
          version: 2,
          isDefault: true,
          isUbuntu: isUbuntuOs,
        },
      ],
      workspacePathHost,
      workspacePathWsl: env.WSL_WORKSPACE_ROOT?.trim() || workspacePathHost,
      utilities: hostTools,
      missingUtilities,
      backendValidated,
      validationReason,
      checkedAt,
    };
  }

  // Native non-WSL Linux / macOS / Preview container
  const prettyOs =
    osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? `${os.type()} ${os.release()}`;

  return {
    platform,
    windowsDetected: false,
    runningInsideWsl: false,
    wsl2Detected: false,
    ubuntuDetected: false,
    selectedDistro: null,
    distros: [],
    workspacePathHost,
    workspacePathWsl: null,
    utilities: hostTools,
    missingUtilities,
    backendValidated: false,
    validationReason: `Windows + WSL2 + Ubuntu not detected on this host (${prettyOs}). Using confined PreviewSandboxDriver safely.`,
    checkedAt,
  };
}
