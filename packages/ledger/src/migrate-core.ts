import type { Db } from './tx-core.js';

export interface Migration {
  version: string;
  sql: string;
}

/** Session advisory lock key that serialises migrators (bigint key space). */
const MIGRATE_LOCK = "hashtextextended('arc-dvp ledger migrate', 0)";

/**
 * Applies migrations in version order, each in its own transaction, skipping versions
 * already recorded in schema_migrations. A session advisory lock serialises concurrent migrators;
 * if anything fails the session's connection is discarded, which releases the lock.
 */
export async function migrateFrom(db: Db, migrations: Migration[]): Promise<void> {
  const sorted = [...migrations].sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  await db.session(async (s) => {
    await s.query(`SELECT pg_advisory_lock(${MIGRATE_LOCK})`);
    await s.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = new Set(
      (await s.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
    );
    for (const { version, sql } of sorted) {
      if (applied.has(version)) continue;
      await s.tx(async (c) => {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      });
    }
    await s.query(`SELECT pg_advisory_unlock(${MIGRATE_LOCK})`);
  });
}
