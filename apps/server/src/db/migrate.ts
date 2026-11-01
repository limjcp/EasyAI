import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { config } from '../config.js';

const MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'migrations',
);

export interface MigrateOptions {
  databaseUrl?: string;
  migrationsDir?: string;
}

/**
 * Applies every pending `*.sql` migration in filename order.
 *
 * The runner is idempotent: applied filenames are recorded in
 * `schema_migrations`, the whole run is transactional, and a Postgres advisory
 * lock serialises concurrent runners. Calling it again with no pending files is
 * a no-op.
 */
export async function migrate(
  options: MigrateOptions = {},
): Promise<string[]> {
  const databaseUrl = options.databaseUrl ?? config.DATABASE_URL;
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;

  const files = (await readdir(migrationsDir))
    .filter((file) => /^\d+.*\.sql$/i.test(file))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  const appliedNow: string[] = [];

  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`,
      ['easyai:schema:migrations'],
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const result = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const applied = new Set(result.rows.map((row) => row.filename));

    for (const file of files) {
      if (applied.has(file)) {
        continue;
      }
      const sqlText = await readFile(path.join(migrationsDir, file), 'utf8');
      await client.query(sqlText);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [file],
      );
      applied.add(file);
      appliedNow.push(file);
    }

    await client.query('COMMIT');
    return appliedNow;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const applied = await migrate();
    if (applied.length === 0) {
      console.log('[db:migrate] database schema is up to date');
    } else {
      console.log(`[db:migrate] applied: ${applied.join(', ')}`);
    }
  } catch (error) {
    console.error('[db:migrate] failed:', error);
    process.exitCode = 1;
  }
}
