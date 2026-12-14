import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  TerminalToolStatus,
  TerminalToolsSummary,
  ToolAvailabilityState,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export interface PlannedToolDefinition {
  name: string;
  binary: string;
  category: string;
  description: string;
  aptPackage?: string;
}

export const PLANNED_CTF_TOOLS: readonly PlannedToolDefinition[] = [
  // File Analysis
  {
    name: 'file',
    binary: 'file',
    category: 'File Analysis',
    description: 'Magic-byte file type identification and header inspection',
    aptPackage: 'file',
  },
  {
    name: 'strings',
    binary: 'strings',
    category: 'File Analysis',
    description: 'Extract printable ASCII strings from binaries and blobs',
    aptPackage: 'binutils',
  },
  {
    name: 'xxd',
    binary: 'xxd',
    category: 'File Analysis',
    description: 'Hexadecimal dump and binary file inspection',
    aptPackage: 'xxd',
  },
  {
    name: 'hexdump',
    binary: 'hexdump',
    category: 'File Analysis',
    description: 'Canonical hex + ASCII dump utility',
    aptPackage: 'bsdextrautils',
  },
  {
    name: 'od',
    binary: 'od',
    category: 'File Analysis',
    description: 'Octal, decimal, and hex dump utility for binary streams',
    aptPackage: 'coreutils',
  },

  // Text & Filesystem
  {
    name: 'ls',
    binary: 'ls',
    category: 'Text & Filesystem',
    description: 'List directory contents and challenge workspace files',
    aptPackage: 'coreutils',
  },
  {
    name: 'pwd',
    binary: 'pwd',
    category: 'Text & Filesystem',
    description: 'Print current working directory inside workspace',
    aptPackage: 'coreutils',
  },
  {
    name: 'cd',
    binary: 'cd',
    category: 'Text & Filesystem',
    description: 'Change directory confined to the challenge workspace',
  },
  {
    name: 'cat',
    binary: 'cat',
    category: 'Text & Filesystem',
    description: 'Concatenate and display file contents',
    aptPackage: 'coreutils',
  },
  {
    name: 'head',
    binary: 'head',
    category: 'Text & Filesystem',
    description: 'Output the first lines of files',
    aptPackage: 'coreutils',
  },
  {
    name: 'tail',
    binary: 'tail',
    category: 'Text & Filesystem',
    description: 'Output the last lines of files',
    aptPackage: 'coreutils',
  },
  {
    name: 'grep',
    binary: 'grep',
    category: 'Text & Filesystem',
    description: 'Regular expression pattern search across challenge files',
    aptPackage: 'grep',
  },
  {
    name: 'sed',
    binary: 'sed',
    category: 'Text & Filesystem',
    description: 'Stream editor for filtering and transforming text',
    aptPackage: 'sed',
  },
  {
    name: 'awk',
    binary: 'awk',
    category: 'Text & Filesystem',
    description: 'Pattern scanning and text data processing language',
    aptPackage: 'gawk',
  },
  {
    name: 'find',
    binary: 'find',
    category: 'Text & Filesystem',
    description: 'Search for files in a directory hierarchy',
    aptPackage: 'findutils',
  },
  {
    name: 'wc',
    binary: 'wc',
    category: 'Text & Filesystem',
    description: 'Print newline, word, and byte counts for files',
    aptPackage: 'coreutils',
  },
  {
    name: 'stat',
    binary: 'stat',
    category: 'Text & Filesystem',
    description: 'Display detailed file or file system status',
    aptPackage: 'coreutils',
  },

  // Encoding & Hashing
  {
    name: 'base64',
    binary: 'base64',
    category: 'Encoding & Hashing',
    description: 'Base64 encode and decode text or binary streams',
    aptPackage: 'coreutils',
  },
  {
    name: 'sha256sum',
    binary: 'sha256sum',
    category: 'Encoding & Hashing',
    description: 'Compute and check SHA-256 message digests',
    aptPackage: 'coreutils',
  },
  {
    name: 'md5sum',
    binary: 'md5sum',
    category: 'Encoding & Hashing',
    description: 'Compute and check MD5 message digests',
    aptPackage: 'coreutils',
  },

  // Archives
  {
    name: 'zip',
    binary: 'zip',
    category: 'Archives',
    description: 'Package and compress archive files',
    aptPackage: 'zip',
  },
  {
    name: 'unzip',
    binary: 'unzip',
    category: 'Archives',
    description: 'List, test, and extract compressed zip archives',
    aptPackage: 'unzip',
  },
  {
    name: 'tar',
    binary: 'tar',
    category: 'Archives',
    description: 'Archive utility for tar, gzip, bzip2, and xz files',
    aptPackage: 'tar',
  },

  // Development
  {
    name: 'python3',
    binary: 'python3',
    category: 'Development',
    description: 'Python 3 runtime for analysis, scripting, and exploit development',
    aptPackage: 'python3',
  },
  {
    name: 'node',
    binary: 'node',
    category: 'Development',
    description: 'Node.js JavaScript runtime for tooling and analysis scripts',
    aptPackage: 'nodejs',
  },
  {
    name: 'git',
    binary: 'git',
    category: 'Development',
    description: 'Fast, scalable, distributed revision control system',
    aptPackage: 'git',
  },
  {
    name: 'gcc',
    binary: 'gcc',
    category: 'Development',
    description: 'GNU C compiler for compiling test exploits and shellcode',
    aptPackage: 'gcc',
  },
  {
    name: 'make',
    binary: 'make',
    category: 'Development',
    description: 'GNU build automation tool',
    aptPackage: 'make',
  },
];

const TOOL_DEFINITION_BY_NAME = new Map(PLANNED_CTF_TOOLS.map((t) => [t.name, t]));

async function checkBinaryInstalled(binary: string): Promise<boolean> {
  if (binary === 'cd' || binary === 'pwd') {
    return true; // Workspace-confined builtins always supported in terminal sessions
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(binary)) {
    return false;
  }
  try {
    await execFileAsync('which', [binary], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export async function probeHostToolAvailability(): Promise<Record<string, boolean>> {
  const entries = await Promise.all(
    PLANNED_CTF_TOOLS.map(async (tool) => [tool.name, await checkBinaryInstalled(tool.binary)] as const)
  );
  return Object.fromEntries(entries);
}

export function getInstallHintForTool(toolName: string): string | undefined {
  const def = TOOL_DEFINITION_BY_NAME.get(toolName);
  if (!def?.aptPackage) return undefined;
  return `sudo apt-get update && sudo apt-get install -y ${def.aptPackage}`;
}

export function buildMissingToolsInstallHint(missingTools: TerminalToolStatus[]): string | null {
  if (missingTools.length === 0) return null;
  const pkgs = Array.from(
    new Set(
      missingTools
        .map((t) => TOOL_DEFINITION_BY_NAME.get(t.name)?.aptPackage)
        .filter((pkg): pkg is string => Boolean(pkg))
    )
  );
  if (pkgs.length === 0) return null;
  return `sudo apt-get update && sudo apt-get install -y ${pkgs.join(' ')}`;
}

export function inferToolState(tool: TerminalToolStatus): ToolAvailabilityState {
  if (tool.status) return tool.status;
  if (tool.availableInActiveDriver) return 'installed';
  if (tool.hostInstalled) return 'disabled';
  return 'missing';
}

export function categorizeToolStatuses(tools: TerminalToolStatus[]): TerminalToolsSummary {
  const installed: TerminalToolStatus[] = [];
  const missing: TerminalToolStatus[] = [];
  const disabled: TerminalToolStatus[] = [];

  for (const rawTool of tools) {
    const state = inferToolState(rawTool);
    const enriched: TerminalToolStatus = {
      ...rawTool,
      status: state,
      ...(state === 'missing' && !rawTool.installHint
        ? { installHint: getInstallHintForTool(rawTool.name) }
        : {}),
    };
    if (state === 'installed') {
      installed.push(enriched);
    } else if (state === 'disabled') {
      disabled.push(enriched);
    } else {
      missing.push(enriched);
    }
  }

  return {
    total: tools.length,
    installedCount: installed.length,
    missingCount: missing.length,
    disabledCount: disabled.length,
    installed,
    missing,
    disabled,
    installCommandHint: buildMissingToolsInstallHint(missing),
  };
}
