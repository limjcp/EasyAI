import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { config } from '../config.js';
import * as schema from './schema.js';

/**
 * Shared node-postgres pool for the control plane. `allowExitOnIdle` prevents
 * scripts/tests from hanging once their queries settle; long-running servers
 * keep connections warm because they are actively used.
 */
export const pool = new Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  allowExitOnIdle: true,
});

export const db = drizzle(pool, { schema });

export type Db = typeof db;

export async function closeDb(): Promise<void> {
  await pool.end();
}
