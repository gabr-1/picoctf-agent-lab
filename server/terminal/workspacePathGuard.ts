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

export async function auditWorkspaceSymlinks(
  workspaceRoot: string,
  options: { removeBlockedSymlinks?: boolean } = {}
): Promise<{ clean: boolean; blockedPaths: string[] }> {
  const realRoot = await fs.realpath(path.resolve(workspaceRoot));
  const blockedPaths: string[] = [];

  const scanDir = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = await fs.lstat(fullPath);

      if (stat.isSymbolicLink()) {
        let escapes = false;
        try {
          const resolved = await fs.realpath(fullPath);
          if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) {
            escapes = true;
          }
        } catch {
          // Broken or dangling symlink inside workspace is also rejected
          escapes = true;
        }
        // Reject all symlinks created inside workspace so host/container tools cannot pivot
        if (escapes || stat.isSymbolicLink()) {
          blockedPaths.push(toVirtualPath(realRoot, fullPath));
          if (options.removeBlockedSymlinks) {
            await fs.rm(fullPath, { force: true });
          }
        }
        continue;
      }

      if (stat.isDirectory()) {
        await scanDir(fullPath);
      }
    }
  };

  await scanDir(realRoot);
  return {
    clean: blockedPaths.length === 0,
    blockedPaths,
  };
}

export async function measureWorkspaceBytes(workspaceRoot: string): Promise<number> {
  const realRoot = await fs.realpath(path.resolve(workspaceRoot));
  let total = 0;

  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        await walk(fullPath);
      } else if (stat.isFile()) {
        total += stat.size;
      }
    }
  };

  await walk(realRoot);
  return total;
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
