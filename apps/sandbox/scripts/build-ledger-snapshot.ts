/**
 * Builds the migrated ledger the sandbox boots from, so a visitor's browser skips PGlite's initdb (about
 * 6 s) and the migrations: a fresh PGlite, the real migrations from packages/ledger/migrations, then
 * dumpDataDir('gzip') to apps/sandbox/src/generated/ledger-snapshot.tar.gz (gitignored, generated).
 *
 *   tsx scripts/build-ledger-snapshot.ts   (run by the package's pretest and prebuild)
 *
 * Skips the work when the snapshot is newer than every migration file, this script and PGlite's package.json. createSandbox
 * still runs migrateFrom on top of the snapshot, so a stale snapshot can never miss a migration.
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Migration } from '@arc-dvp/ledger/browser';

const MIGRATIONS_DIR = new URL('../../../packages/ledger/migrations/', import.meta.url);
const OUT = fileURLToPath(new URL('../src/generated/ledger-snapshot.tar.gz', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
// A PGlite upgrade can change the data-dir format: rebuild when its package changes too.
const PGLITE_PKG = fileURLToPath(new URL('../node_modules/@electric-sql/pglite/package.json', import.meta.url));

const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
const inputs = [...files.map((f) => fileURLToPath(new URL(f, MIGRATIONS_DIR))), SELF, PGLITE_PKG];
const newestInput = Math.max(...(await Promise.all(inputs.map(async (p) => (await stat(p)).mtimeMs))));
const existing = await stat(OUT).catch(() => null);
if (existing !== null && existing.mtimeMs > newestInput) {
  console.log(`ledger snapshot up to date: ${OUT}`);
} else {
  // Loaded only when there is work to do, so the up-to-date check stays fast.
  const { PGlite } = await import('@electric-sql/pglite');
  const { migrateFrom, pgliteDb, PGLITE_OPTIONS } = await import('@arc-dvp/ledger/browser');
  const migrations: Migration[] = await Promise.all(
    files.map(async (f) => ({ version: f.slice(0, -'.sql'.length), sql: await readFile(new URL(f, MIGRATIONS_DIR), 'utf8') })),
  );
  const pg = new PGlite(PGLITE_OPTIONS);
  await migrateFrom(pgliteDb(pg), migrations);
  const dump = await pg.dumpDataDir('gzip');
  await pg.close();
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, Buffer.from(await dump.arrayBuffer()));
  console.log(`ledger snapshot written: ${OUT} (${files.length} migrations, ${dump.size} bytes)`);
}
