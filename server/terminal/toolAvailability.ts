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
  // File Analysis
  {
    name: 'file',
    binary: 'file',
    category: 'File Analysis',
    description: 'Magic-byte file type identification and header inspection',
  },
  {
    name: 'strings',
    binary: 'strings',
    category: 'File Analysis',
    description: 'Extract printable ASCII strings from binaries and blobs',
  },
  {
    name: 'xxd',
    binary: 'xxd',
    category: 'File Analysis',
    description: 'Hexadecimal dump and binary file inspection',
  },
  {
    name: 'hexdump',
    binary: 'hexdump',
    category: 'File Analysis',
    description: 'Canonical hex + ASCII dump utility',
  },
  {
    name: 'od',
    binary: 'od',
    category: 'File Analysis',
    description: 'Octal, decimal, and hex dump utility for binary streams',
  },

  // Text & Filesystem
  {
    name: 'ls',
    binary: 'ls',
    category: 'Text & Filesystem',
    description: 'List directory contents and challenge workspace files',
  },
  {
    name: 'pwd',
    binary: 'pwd',
    category: 'Text & Filesystem',
    description: 'Print current working directory inside workspace',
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
  },
  {
    name: 'head',
    binary: 'head',
    category: 'Text & Filesystem',
    description: 'Output the first lines of files',
  },
  {
    name: 'tail',
    binary: 'tail',
    category: 'Text & Filesystem',
    description: 'Output the last lines of files',
  },
  {
    name: 'grep',
    binary: 'grep',
    category: 'Text & Filesystem',
    description: 'Regular expression pattern search across challenge files',
  },
  {
    name: 'sed',
    binary: 'sed',
    category: 'Text & Filesystem',
    description: 'Stream editor for filtering and transforming text',
  },
  {
    name: 'awk',
    binary: 'awk',
    category: 'Text & Filesystem',
    description: 'Pattern scanning and text data processing language',
  },
  {
    name: 'find',
    binary: 'find',
    category: 'Text & Filesystem',
    description: 'Search for files in a directory hierarchy',
  },
  {
    name: 'wc',
    binary: 'wc',
    category: 'Text & Filesystem',
    description: 'Print newline, word, and byte counts for files',
  },
  {
    name: 'stat',
    binary: 'stat',
    category: 'Text & Filesystem',
    description: 'Display detailed file or file system status',
  },

  // Encoding & Hashing
  {
    name: 'base64',
    binary: 'base64',
    category: 'Encoding & Hashing',
    description: 'Base64 encode and decode text or binary streams',
  },
  {
    name: 'sha256sum',
    binary: 'sha256sum',
    category: 'Encoding & Hashing',
    description: 'Compute and check SHA-256 message digests',
  },
  {
    name: 'md5sum',
    binary: 'md5sum',
    category: 'Encoding & Hashing',
    description: 'Compute and check MD5 message digests',
  },

  // Archives
  {
    name: 'zip',
    binary: 'zip',
    category: 'Archives',
    description: 'Package and compress archive files',
  },
  {
    name: 'unzip',
    binary: 'unzip',
    category: 'Archives',
    description: 'List, test, and extract compressed zip archives',
  },
  {
    name: 'tar',
    binary: 'tar',
    category: 'Archives',
    description: 'Archive utility for tar, gzip, bzip2, and xz files',
  },

  // Development
  {
    name: 'python3',
    binary: 'python3',
    category: 'Development',
    description: 'Python 3 runtime for analysis, scripting, and exploit development',
  },
  {
    name: 'node',
    binary: 'node',
    category: 'Development',
    description: 'Node.js JavaScript runtime for tooling and analysis scripts',
  },
  {
    name: 'git',
    binary: 'git',
    category: 'Development',
    description: 'Fast, scalable, distributed revision control system',
  },
  {
    name: 'gcc',
    binary: 'gcc',
    category: 'Development',
    description: 'GNU C compiler for compiling test exploits and shellcode',
  },
  {
    name: 'make',
    binary: 'make',
    category: 'Development',
    description: 'GNU build automation tool',
  },
];

async function checkBinaryInstalled(binary: string): Promise<boolean> {
  if (binary === 'cd') {
    return true; // Standard shell builtin supported across terminal sessions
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
