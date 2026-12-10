import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const IDENTITY_SCHEMA_VERSION = 1;

export class LocalInstallationIdentity {
  public readonly ownerId: string;
  private constructor(ownerId: string) {
    this.ownerId = ownerId;
  }

  public static async load(dataDir: string): Promise<LocalInstallationIdentity> {
    await fs.mkdir(dataDir, { recursive: true });
    const file = path.join(dataDir, 'installation-identity.json');
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { schemaVersion?: number; ownerId?: string };
      if (parsed.schemaVersion === IDENTITY_SCHEMA_VERSION && typeof parsed.ownerId === 'string' && /^local_[a-f0-9]{32}$/.test(parsed.ownerId)) {
        return new LocalInstallationIdentity(parsed.ownerId);
      }
      throw new Error('Installation identity file has an unsupported or malformed schema.');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const ownerId = `local_${crypto.randomBytes(16).toString('hex')}`;
      const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ schemaVersion: IDENTITY_SCHEMA_VERSION, ownerId }, null, 2), { flag: 'wx', mode: 0o600 });
      await fs.rename(tmp, file);
      return new LocalInstallationIdentity(ownerId);
    }
  }
}
