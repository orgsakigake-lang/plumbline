import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './db.js';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

/** Session advisory lock key that serialises migrators (bigint key space). */
const MIGRATE_LOCK = "hashtextextended('arc-dvp ledger migrate', 0)";

/**
 * Applies migrations/*.sql in filename order, each in its own transaction, skipping versions
 * already recorded in schema_migrations. A session advisory lock serialises concurrent migrators;
 * if anything fails the session's connection is discarded, which releases the lock.
 */
export async function migrate(db: Db): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  await db.session(async (s) => {
    await s.query(`SELECT pg_advisory_lock(${MIGRATE_LOCK})`);
    await s.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = new Set(
      (await s.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
    );
    for (const file of files) {
      const version = file.slice(0, -'.sql'.length);
      if (applied.has(version)) continue;
      const sql = await readFile(new URL(file, MIGRATIONS_DIR), 'utf8');
      await s.tx(async (c) => {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      });
    }
    await s.query(`SELECT pg_advisory_unlock(${MIGRATE_LOCK})`);
  });
}
