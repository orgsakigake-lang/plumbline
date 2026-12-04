import { readdir, readFile } from 'node:fs/promises';
import { migrateFrom } from './migrate-core.js';
import type { Db } from './tx-core.js';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

/** Applies migrations/*.sql in filename order (see migrateFrom). */
export async function migrate(db: Db): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const migrations = await Promise.all(
    files.map(async (file) => ({
      version: file.slice(0, -'.sql'.length),
      sql: await readFile(new URL(file, MIGRATIONS_DIR), 'utf8'),
    })),
  );
  await migrateFrom(db, migrations);
}
