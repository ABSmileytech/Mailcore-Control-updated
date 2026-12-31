import { defineConfig } from 'drizzle-kit';
import * as dotenv from 'dotenv';

dotenv.config();

const connectionString =
  process.env['DIRECT_URL']?.trim() ||
  process.env['DATABASE_URL']?.trim() ||
  process.env['POSTGRES_URL']?.trim() ||
  process.env['SUPABASE_DB_URL']?.trim() ||
  '';

const dbCredentials = connectionString
  ? {
      url: connectionString,
      ssl:
        process.env['SQL_SSL'] === 'false' ||
        connectionString.includes('localhost') ||
        connectionString.includes('127.0.0.1')
          ? false
          : { rejectUnauthorized: false },
    }
  : (() => {
      const sqlHost = process.env['SQL_HOST'];
      const sqlDbName = process.env['SQL_DB_NAME'];
      const user = process.env['SQL_ADMIN_USER'] || process.env['SQL_USER'];
      const password = process.env['SQL_ADMIN_PASSWORD'] || process.env['SQL_PASSWORD'];

      if (!sqlHost) throw new Error('Set DIRECT_URL / DATABASE_URL (Supabase) or SQL_HOST in environment variables.');
      if (!sqlDbName) throw new Error('SQL_DB_NAME must be set in environment variables.');
      if (!user) throw new Error('SQL_ADMIN_USER (or SQL_USER) must be set in environment variables.');
      if (!password) throw new Error('SQL_ADMIN_PASSWORD (or SQL_PASSWORD) must be set in environment variables.');

      const isUnixSocket = sqlHost.startsWith('/');
      const useSsl =
        !isUnixSocket &&
        (process.env['SQL_SSL'] === 'true' || sqlHost.includes('supabase.co') || sqlHost.includes('supabase.com'));

      return {
        host: sqlHost,
        port: process.env['SQL_PORT'] ? Number(process.env['SQL_PORT']) : undefined,
        user,
        password,
        database: sqlDbName,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
      };
    })();

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  schemaFilter: ['public'],
  dbCredentials,
  verbose: true,
});
