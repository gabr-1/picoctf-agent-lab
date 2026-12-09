import fs from 'node:fs/promises';
import path from 'node:path';

export interface ConfinedPathResult {
  absolutePath: string;
  virtualPath: string;
}

function toVirtualPath(realRoot: string, resolvedAbsolute: string): string {
  const rel = path.relative(realRoot, resolvedAbsolute);
  if (!rel || rel === '.') {
    return '/workspace';
  }
  const posixRel = rel.split(path.sep).join('/');
  return `/workspace/${posixRel}`;
}

export async function resolveConfinedWorkspacePath(
  workspaceRoot: string,
  currentVirtualCwd: string,
  targetArg: string
): Promise<ConfinedPathResult> {
  if (targetArg.includes('\0')) {
    throw new Error('Invalid null byte in path.');
  }

  const realRoot = await fs.realpath(path.resolve(workspaceRoot));
  const trimmed = targetArg.trim();

  if (trimmed === '~' || trimmed.startsWith('~/')) {
    throw new Error('Access outside /workspace is restricted.');
  }

  let candidate: string;
  if (!trimmed || trimmed === '.') {
    const cwdRel =
      currentVirtualCwd === '/workspace'
        ? ''
        : currentVirtualCwd.replace(/^\/workspace\/?/, '');
    candidate = path.resolve(realRoot, cwdRel);
  } else if (trimmed === '/workspace' || trimmed.startsWith('/workspace/')) {
    const sub = trimmed.slice('/workspace'.length).replace(/^\/+/, '');
    candidate = path.resolve(realRoot, sub);
  } else if (path.isAbsolute(trimmed)) {
    throw new Error(`Access denied: "${trimmed}" is outside /workspace.`);
  } else {
    const cwdRel =
      currentVirtualCwd === '/workspace'
        ? ''
        : currentVirtualCwd.replace(/^\/workspace\/?/, '');
    candidate = path.resolve(realRoot, cwdRel, trimmed);
  }

  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw new Error('Path traversal outside /workspace is blocked.');
  }

  try {
    const realTarget = await fs.realpath(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new Error('Symbolic link escape outside /workspace is blocked.');
    }
    return {
      absolutePath: realTarget,
      virtualPath: toVirtualPath(realRoot, realTarget),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        absolutePath: candidate,
        virtualPath: toVirtualPath(realRoot, candidate),
      };
    }
    throw err;
  }
}
