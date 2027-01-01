import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.ts';
import { createInMemoryDb } from './in-memory-db.ts';

const { Pool } = pg;

declare global {
  var _postgresPool: pg.Pool | undefined;
}

function cleanEnvValue(value: string | undefined): string {
  return (value || '').trim().replace(/^["']|["']$/g, '').trim();
}

const connectionString =
  cleanEnvValue(process.env['DATABASE_URL']) ||
  cleanEnvValue(process.env['POSTGRES_URL']) ||
  cleanEnvValue(process.env['SUPABASE_DB_URL']);

const hasDiscretePostgresConfig = Boolean(
  cleanEnvValue(process.env['SQL_HOST']) &&
    cleanEnvValue(process.env['SQL_USER']) &&
    cleanEnvValue(process.env['SQL_DB_NAME']),
);

const hasPostgresConfig = Boolean(connectionString || hasDiscretePostgresConfig);

function normalizePgConnection(raw: string): { connectionString: string; disableSsl: boolean } {
  try {
    const parsed = new URL(raw);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('uselibpqcompat');
    const disableSsl =
      process.env['SQL_SSL'] === 'false' ||
      sslMode === 'disable' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1';
    return { connectionString: parsed.toString(), disableSsl };
  } catch {
    const disableSsl =
      process.env['SQL_SSL'] === 'false' ||
      raw.includes('localhost') ||
      raw.includes('127.0.0.1');
    return { connectionString: raw, disableSsl };
  }
}

export function classifyDbError(error: unknown): string | null {
  const errObj = error as { code?: string; cause?: { code?: string; message?: string }; message?: string } | null;
  const code = errObj?.cause?.code || errObj?.code || '';
  const msg = String(errObj?.cause?.message || errObj?.message || '').toUpperCase();

  if (code === '42P01' || msg.includes('DOES NOT EXIST')) {
    return 'Database tables are not initialized. Run supabase/schema.sql in the Supabase SQL Editor.';
  }
  if (
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    msg.includes('SELF-SIGNED CERTIFICATE')
  ) {
    return 'Database SSL certificate verification failed.';
  }
  if (code === '28P01' || msg.includes('PASSWORD AUTHENTICATION FAILED')) {
    return 'Database authentication failed. Verify the password in DATABASE_URL.';
  }
  if (
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH'
  ) {
    return 'Database host is unreachable. On Vercel, use the Supabase Pooler URL (IPv4-compatible, port 6543) for DATABASE_URL.';
  }
  return null;
}

export const createPool = () => {
  if (!hasPostgresConfig) {
    return null;
  }
  if (!global._postgresPool) {
    const isServerless = Boolean(process.env['VERCEL']);
    const poolMax = isServerless ? 3 : 10;
    const connectionTimeoutMillis = isServerless ? 8000 : 15000;

    if (connectionString) {
      const normalized = normalizePgConnection(connectionString);

      global._postgresPool = new Pool({
        connectionString: normalized.connectionString,
        ssl: normalized.disableSsl ? false : { rejectUnauthorized: false },
        max: poolMax,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis,
      });
    } else {
      const sqlHost = cleanEnvValue(process.env['SQL_HOST']);
      const isUnixSocket = sqlHost.startsWith('/');
      const useSsl =
        !isUnixSocket &&
        (process.env['SQL_SSL'] === 'true' || sqlHost.includes('supabase.co') || sqlHost.includes('supabase.com'));

      global._postgresPool = new Pool({
        host: sqlHost,
        port: process.env['SQL_PORT'] ? Number(process.env['SQL_PORT']) : undefined,
        user: cleanEnvValue(process.env['SQL_USER']),
        password: cleanEnvValue(process.env['SQL_PASSWORD']),
        database: cleanEnvValue(process.env['SQL_DB_NAME']),
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        max: poolMax,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis,
      });
    }

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

let dbInstance: NodePgDatabase<typeof schema>;
let pool: pg.Pool | null = null;
try {
  pool = createPool();
} catch (error) {
  console.error('[Mailcore] Failed to initialize PostgreSQL pool from environment variables:', error);
  pool = null;
}

if (pool) {
  dbInstance = drizzle(pool, { schema });
} else {
  console.warn(
    '[Mailcore] No valid database env vars active — using in-memory store. Set DATABASE_URL to your Supabase PostgreSQL Pooler connection string for persistent storage.',
  );
  dbInstance = createInMemoryDb(schema);
}

export let db: NodePgDatabase<typeof schema> = dbInstance;
export let isInMemoryDb = !pool;

export async function ensureDevDbFallback(): Promise<void> {
  if (!pool || process.env['NODE_ENV'] === 'production' || process.env['VERCEL']) {
    return;
  }
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) =>
        setTimeout(() => reject(Object.assign(new Error('DB probe timeout'), { code: 'ETIMEDOUT' })), 2500),
      ),
    ]);
  } catch (error) {
    const classified = classifyDbError(error);
    console.warn(
      `[Mailcore] ${classified || 'PostgreSQL unreachable in development'} — falling back to in-memory store for preview.`,
    );
    try {
      await pool.end();
    } catch {
      // ignore pool close errors
    }
    pool = null;
    db = createInMemoryDb(schema);
    isInMemoryDb = true;
  }
}
