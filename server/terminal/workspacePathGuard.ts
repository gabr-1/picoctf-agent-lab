import fs from 'node:fs/promises';
import path from 'node:path';

export interface SymlinkAuditResult {
  clean: boolean;
  blockedPaths: string[];
}

async function assertNoSymlinkEscape(realBase: string, targetAbsPath: string): Promise<void> {
  const rel = path.relative(realBase, targetAbsPath);
  if (!rel) {
    return;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = realBase;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch {
      // Remaining segments do not exist yet on disk (e.g., an output file path);
      // all existing ancestor segments up to here are already verified within realBase.
      return;
    }

    if (stat.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        const rawTarget = await fs.readlink(cursor);
        resolvedTarget = path.resolve(path.dirname(cursor), rawTarget);
      } catch {
        throw new Error('Blocked symlink pointing outside /workspace.');
      }

      if (resolvedTarget !== realBase && !resolvedTarget.startsWith(realBase + path.sep)) {
        throw new Error('Blocked symlink pointing outside /workspace.');
      }

      try {
        const canonical = await fs.realpath(cursor);
        if (canonical !== realBase && !canonical.startsWith(realBase + path.sep)) {
          throw new Error('Blocked symlink pointing outside /workspace.');
        }
      } catch {
        throw new Error('Blocked symlink pointing outside /workspace.');
      }
    }
  }
}

export async function resolveConfinedWorkspacePath(
  baseDir: string,
  virtualCwdOrTarget: string,
  targetPath?: string
): Promise<{ absolutePath: string; virtualPath: string }> {
  const resolvedBase = path.resolve(baseDir);
  const realBase = await fs.realpath(resolvedBase).catch(() => resolvedBase);

  let relFromWorkspace: string;

  if (targetPath !== undefined) {
    if (virtualCwdOrTarget.includes('\0') || targetPath.includes('\0')) {
      throw new Error('Blocked invalid null byte in workspace path.');
    }

    const baseVirtRaw = virtualCwdOrTarget.trim() || '/workspace';
    const normalizedBaseVirt = path.posix.normalize(
      baseVirtRaw.startsWith('/') ? baseVirtRaw : `/workspace/${baseVirtRaw}`
    );
    if (
      normalizedBaseVirt !== '/workspace' &&
      !normalizedBaseVirt.startsWith('/workspace/')
    ) {
      throw new Error('Blocked path traversal outside /workspace.');
    }

    const rawTarget = targetPath.trim();
    if (rawTarget === '' || rawTarget === '.' || rawTarget === '~') {
      const targetVirt = rawTarget === '~' ? '/workspace' : normalizedBaseVirt;
      relFromWorkspace =
        targetVirt === '/workspace' ? '' : targetVirt.slice('/workspace/'.length);
    } else if (rawTarget.startsWith('/')) {
      const normalizedTargetVirt = path.posix.normalize(rawTarget);
      if (
        normalizedTargetVirt !== '/workspace' &&
        !normalizedTargetVirt.startsWith('/workspace/')
      ) {
        throw new Error('Path escapes /workspace (outside /workspace).');
      }
      relFromWorkspace =
        normalizedTargetVirt === '/workspace'
          ? ''
          : normalizedTargetVirt.slice('/workspace/'.length);
    } else {
      const normalizedCombined = path.posix.normalize(
        path.posix.join(normalizedBaseVirt, rawTarget)
      );
      if (
        normalizedCombined !== '/workspace' &&
        !normalizedCombined.startsWith('/workspace/')
      ) {
        throw new Error('Blocked path traversal outside /workspace.');
      }
      relFromWorkspace =
        normalizedCombined === '/workspace'
          ? ''
          : normalizedCombined.slice('/workspace/'.length);
    }
  } else {
    if (virtualCwdOrTarget.includes('\0')) {
      throw new Error('Blocked invalid null byte in workspace path.');
    }
    const raw = virtualCwdOrTarget.trim();
    if (raw.startsWith('/')) {
      const normalizedTargetVirt = path.posix.normalize(raw);
      if (
        normalizedTargetVirt !== '/workspace' &&
        !normalizedTargetVirt.startsWith('/workspace/')
      ) {
        throw new Error('Path escapes /workspace (outside /workspace).');
      }
      relFromWorkspace =
        normalizedTargetVirt === '/workspace'
          ? ''
          : normalizedTargetVirt.slice('/workspace/'.length);
    } else {
      const normalized = path.posix.normalize(path.posix.join('/workspace', raw));
      if (normalized !== '/workspace' && !normalized.startsWith('/workspace/')) {
        throw new Error('Blocked path traversal outside /workspace.');
      }
      relFromWorkspace =
        normalized === '/workspace' ? '' : normalized.slice('/workspace/'.length);
    }
  }

  const abs = relFromWorkspace ? path.resolve(realBase, relFromWorkspace) : realBase;
  if (abs !== realBase && !abs.startsWith(realBase + path.sep)) {
    throw new Error('Blocked path traversal outside /workspace.');
  }

  await assertNoSymlinkEscape(realBase, abs);

  const relCanonical = path.relative(realBase, abs);
  const virt = relCanonical
    ? `/workspace/${relCanonical.split(path.sep).join('/')}`
    : '/workspace';

  return {
    absolutePath: abs,
    virtualPath: virt,
  };
}

export async function auditWorkspaceSymlinks(
  workspaceDir: string,
  options: { removeBlockedSymlinks?: boolean } = {}
): Promise<SymlinkAuditResult> {
  const blockedPaths: string[] = [];
  const resolvedBase = await fs.realpath(path.resolve(workspaceDir)).catch(() => path.resolve(workspaceDir));

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      let stat;
      try {
        stat = await fs.lstat(fullPath);
      } catch {
        continue;
      }

      if (stat.isSymbolicLink()) {
        try {
          const target = await fs.readlink(fullPath);
          const resolvedTarget = path.resolve(path.dirname(fullPath), target);
          if (
            !resolvedTarget.startsWith(resolvedBase + path.sep) &&
            resolvedTarget !== resolvedBase
          ) {
            blockedPaths.push(fullPath.replace(resolvedBase, '/workspace'));
            if (options.removeBlockedSymlinks) {
              await fs.rm(fullPath, { force: true });
            }
          }
        } catch {
          blockedPaths.push(fullPath.replace(resolvedBase, '/workspace'));
          if (options.removeBlockedSymlinks) {
            await fs.rm(fullPath, { force: true });
          }
        }
      } else if (stat.isDirectory()) {
        await walk(fullPath);
      }
    }
  }

  await walk(resolvedBase);
  return {
    clean: blockedPaths.length === 0,
    blockedPaths,
  };
}

export async function measureWorkspaceBytes(workspaceDir: string): Promise<number> {
  let totalSize = 0;
  const resolvedBase = path.resolve(workspaceDir);

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir).catch(() => []);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      let stat;
      try {
        stat = await fs.lstat(fullPath);
      } catch {
        continue;
      }

      if (stat.isSymbolicLink()) {
        continue;
      } else if (stat.isDirectory()) {
        await walk(fullPath);
      } else if (stat.isFile()) {
        totalSize += stat.size;
      }
    }
  }

  await walk(resolvedBase);
  return totalSize;
}
