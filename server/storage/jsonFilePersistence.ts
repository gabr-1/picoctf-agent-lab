import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const TRANSIENT_IO_CODES = new Set(['EIO', 'EBUSY', 'EAGAIN', 'ESTALE', 'EMFILE', 'EINTR']);
const RENAME_FALLBACK_CODES = new Set(['EEXIST', 'EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    return typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  }
  return undefined;
}

export interface SafeJsonArrayReadResult<T> {
  items: T[];
  exists: boolean;
  corrupted: boolean;
  backupPath?: string;
}

/**
 * Reads a JSON array file safely across both local POSIX filesystems and
 * Cloud Storage FUSE (gcsfuse) mounts:
 * - ENOENT -> returns { items: [], exists: false, corrupted: false }
 * - Transient I/O errors (EIO/EBUSY/ESTALE/EAGAIN) -> retries briefly, then THROWS
 *   instead of returning [] so transient mount errors never wipe persisted data.
 * - SyntaxError / non-array JSON -> writes a timestamped .corrupt.<ts>.bak copy
 *   before signaling corrupted: true.
 */
export async function readJsonArraySafe<T>(
  filePath: string,
  validator?: (value: unknown) => value is T,
  options: { maxReadAttempts?: number; retryDelayMs?: number } = {}
): Promise<SafeJsonArrayReadResult<T>> {
  const maxAttempts = Math.max(1, options.maxReadAttempts ?? 3);
  const baseDelayMs = Math.max(5, options.retryDelayMs ?? 25);

  let raw: string | null = null;
  let lastIoError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      raw = await fs.readFile(filePath, 'utf-8');
      lastIoError = null;
      break;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') {
        return { items: [], exists: false, corrupted: false };
      }
      lastIoError = err;
      if (code && TRANSIENT_IO_CODES.has(code) && attempt < maxAttempts) {
        await sleep(baseDelayMs * attempt);
        continue;
      }
      break;
    }
  }

  if (lastIoError !== null || raw === null) {
    throw lastIoError instanceof Error
      ? lastIoError
      : new Error(`Failed reading persistent store "${path.basename(filePath)}".`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const backupPath = await createCorruptionBackup(filePath, raw);
    return {
      items: [],
      exists: true,
      corrupted: true,
      ...(backupPath ? { backupPath } : {}),
    };
  }

  if (!Array.isArray(parsed)) {
    const backupPath = await createCorruptionBackup(filePath, raw);
    return {
      items: [],
      exists: true,
      corrupted: true,
      ...(backupPath ? { backupPath } : {}),
    };
  }

  if (!validator) {
    return {
      items: parsed as T[],
      exists: true,
      corrupted: false,
    };
  }

  const valid = parsed.filter(validator);
  if (valid.length !== parsed.length) {
    const backupPath = await createCorruptionBackup(filePath, raw);
    return {
      items: valid,
      exists: true,
      corrupted: true,
      ...(backupPath ? { backupPath } : {}),
    };
  }

  return {
    items: valid,
    exists: true,
    corrupted: false,
  };
}

/**
 * Writes JSON safely inside a single-writer queue:
 * - Writes to a unique .tmp sibling first, then renames onto the target path.
 * - Retries transient EIO/EBUSY/ESTALE rename errors (common on gcsfuse).
 * - Falls back to direct write only if the mount rejects atomic rename overwrites,
 *   and always removes orphaned .tmp files.
 */
export async function writeJsonFileSafe(
  filePath: string,
  payload: unknown,
  options: { maxRenameAttempts?: number; retryDelayMs?: number } = {}
): Promise<void> {
  const dirPath = path.dirname(filePath);
  await fs.mkdir(dirPath, { recursive: true });

  const serialized = JSON.stringify(payload, null, 2);
  const tmpPath = path.join(
    dirPath,
    `${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const maxAttempts = Math.max(1, options.maxRenameAttempts ?? 3);
  const baseDelayMs = Math.max(5, options.retryDelayMs ?? 25);

  try {
    await fs.writeFile(tmpPath, serialized, 'utf-8');

    let renamed = false;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await fs.rename(tmpPath, filePath);
        renamed = true;
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const code = getErrnoCode(err);
        if (code && TRANSIENT_IO_CODES.has(code) && attempt < maxAttempts) {
          await sleep(baseDelayMs * attempt);
          continue;
        }
        if (code && RENAME_FALLBACK_CODES.has(code)) {
          break;
        }
        if (attempt >= maxAttempts) {
          break;
        }
      }
    }

    if (!renamed) {
      const code = getErrnoCode(lastError);
      if (code && (RENAME_FALLBACK_CODES.has(code) || TRANSIENT_IO_CODES.has(code))) {
        await fs.writeFile(filePath, serialized, 'utf-8');
      } else {
        throw lastError;
      }
    }
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

export async function cleanupOrphanedTempFiles(
  dirPath: string,
  basenamePrefix?: string
): Promise<void> {
  try {
    const entries = await fs.readdir(dirPath);
    await Promise.all(
      entries
        .filter((name) => {
          if (!name.endsWith('.tmp')) return false;
          return basenamePrefix ? name.startsWith(basenamePrefix) : true;
        })
        .map((name) => fs.rm(path.join(dirPath, name), { force: true }).catch(() => {}))
    );
  } catch {
    // Ignore cleanup errors during startup
  }
}

async function createCorruptionBackup(filePath: string, rawContent: string): Promise<string | undefined> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${filePath}.corrupt.${stamp}.bak`;
  try {
    await fs.writeFile(backupPath, rawContent, 'utf-8');
    return backupPath;
  } catch {
    return undefined;
  }
}
