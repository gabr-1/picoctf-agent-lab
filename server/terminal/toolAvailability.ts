import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PlannedToolDefinition {
  name: string;
  binary: string;
  category: string;
  description: string;
}

export const PLANNED_CTF_TOOLS: readonly PlannedToolDefinition[] = [
  {
    name: 'python3',
    binary: 'python3',
    category: 'Scripting',
    description: 'Python 3 runtime for decoding and analysis scripts',
  },
  {
    name: 'file',
    binary: 'file',
    category: 'Metadata',
    description: 'Magic-byte file type identification',
  },
  {
    name: 'strings',
    binary: 'strings',
    category: 'Binary & Forensics',
    description: 'Extract printable ASCII strings from files',
  },
  {
    name: 'grep',
    binary: 'grep',
    category: 'Search',
    description: 'Pattern search across challenge workspace files',
  },
  {
    name: 'find',
    binary: 'find',
    category: 'Workspace',
    description: 'List and filter files in the active workspace',
  },
  {
    name: 'xxd',
    binary: 'xxd',
    category: 'Hex Inspection',
    description: 'Hexadecimal dump and binary inspection',
  },
  {
    name: 'hexdump',
    binary: 'hexdump',
    category: 'Hex Inspection',
    description: 'Canonical hex + ASCII dump utility',
  },
  {
    name: 'base64',
    binary: 'base64',
    category: 'Encoding',
    description: 'Base64 encode and decode text or binary files',
  },
  {
    name: 'zip',
    binary: 'zip',
    category: 'Archives',
    description: 'Create compressed zip archives',
  },
  {
    name: 'unzip',
    binary: 'unzip',
    category: 'Archives',
    description: 'Inspect and extract zip archives inside workspace',
  },
  {
    name: 'git',
    binary: 'git',
    category: 'Version Control',
    description: 'Inspect git repositories and commit history',
  },
  {
    name: 'sha256sum',
    binary: 'sha256sum',
    category: 'Integrity',
    description: 'Compute SHA-256 checksums for challenge artifacts',
  },
];

async function checkBinaryInstalled(binary: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]+$/.test(binary)) {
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
