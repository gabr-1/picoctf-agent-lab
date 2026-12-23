import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export function hasPostgresConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env['SQL_HOST']?.trim() &&
      env['SQL_USER']?.trim() &&
      env['SQL_PASSWORD']?.trim() &&
      env['SQL_DB_NAME']?.trim()
  );
}

/**
 * Creates a lazy PostgreSQL pool using discrete Cloud SQL Auth Proxy SQL_* parameters.
 * Does NOT call pool.connect() or run queries at module load or server startup.
 */
export const createPool = (): Pool => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export const db = drizzle(pool, { schema });

export async function closePool(): Promise<void> {
  if (global._postgresPool) {
    const p = global._postgresPool;
    global._postgresPool = undefined;
    await p.end();
  }
}

export interface DatabaseHealthResult {
  configured: boolean;
  connected: boolean;
  latencyMs?: number;
  databaseName?: string;
  driver: 'postgresql-cloudsql';
  checkedAt: string;
  error?: string;
}

/**
 * On-demand PostgreSQL health check (invoked by /api/system/db-health, never on startup).
 */
export async function checkDatabaseHealth(): Promise<DatabaseHealthResult> {
  const checkedAt = new Date().toISOString();
  if (!hasPostgresConfig()) {
    return {
      configured: false,
      connected: false,
      driver: 'postgresql-cloudsql',
      checkedAt,
      error: 'Cloud SQL environment parameters are not configured.',
    };
  }
  const started = Date.now();
  try {
    const res = await db.execute(sql`SELECT current_database() AS db_name, 1 AS ok`);
    const firstRow = res.rows?.[0] as { db_name?: string } | undefined;
    return {
      configured: true,
      connected: true,
      latencyMs: Date.now() - started,
      databaseName: firstRow?.db_name,
      driver: 'postgresql-cloudsql',
      checkedAt,
    };
  } catch (error) {
    console.error('Database health check failed:', error);
    return {
      configured: true,
      connected: false,
      latencyMs: Date.now() - started,
      driver: 'postgresql-cloudsql',
      checkedAt,
      error: 'Database connection check failed.',
    };
  }
}

export function sanitizeDbError(context: string, error: unknown): Error {
  console.error(`[db] ${context}:`, error);
  return new Error('Database operation failed. Please try again later.', { cause: error });
}
