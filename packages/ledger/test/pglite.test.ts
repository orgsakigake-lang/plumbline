import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Buffer } from 'buffer';
import { describe, expect, it } from 'vitest';
import { migrateFrom, pgliteDb, PGLITE_OPTIONS, type Migration } from '../src/browser.js';
import { chainEntry, posting, seed } from './helpers.js';
import { readdirSync } from 'node:fs';

const DIR = new URL('../migrations/', import.meta.url);
const migrations: Migration[] = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .map((f) => ({ version: f.slice(0, -4), sql: readFileSync(new URL(f, DIR), 'utf8') }));

async function fresh() {
  const pg = new PGlite(PGLITE_OPTIONS);
  const db = pgliteDb(pg);
  await migrateFrom(db, migrations);
  return { pg, db };
}

describe('ledger on PGlite', () => {
  it('migrations apply and are recorded', async () => {
    const { db } = await fresh();
    const versions = async () =>
      (await db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY 1')).rows.map((r) => r.version);
    expect(await versions()).toEqual(['0001_schema', '0002_triggers', '0003_views', '0004_roles']);
    await migrateFrom(db, migrations);
    expect(await versions()).toHaveLength(4);
  });

  it('int8, numeric and bytea come back as node-postgres does', async () => {
    const { db } = await fresh();
    const r = await db.query<{ a: unknown; b: unknown; c: unknown }>(
      "SELECT 5::int8 AS a, 1.50::numeric AS b, '\\xdeadbeef'::bytea AS c",
    );
    expect(r.rows[0]!.a).toBe('5');
    expect(r.rows[0]!.b).toBe('1.50');
    expect(Buffer.isBuffer(r.rows[0]!.c)).toBe(true);
    expect((r.rows[0]!.c as Buffer).toString('hex')).toBe('deadbeef');
  });

  it('tx commits, rolls back on throw, refuses nesting', async () => {
    const { db } = await fresh();
    await db.query('CREATE TABLE t (n int)');
    await db.tx((c) => c.query('INSERT INTO t VALUES (1)'));
    await expect(
      db.tx(async (c) => {
        await c.query('INSERT INTO t VALUES (2)');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await db.query('SELECT n FROM t')).rows).toEqual([{ n: 1 }]);
    await expect(db.tx((c) => c.tx(async () => undefined))).rejects.toThrow(
      'ledger: nested transactions are not supported',
    );
  });

  it('append-only trigger refuses UPDATE', async () => {
    const { db } = await fresh();
    const s = await seed(db);
    await db.tx(async (c) => {
      const e = await chainEntry(c, { block: 101n });
      await posting(c, e, s.issuance, s.TTBILL, 'DEBIT', '5');
      await posting(c, e, s.alice, s.TTBILL, 'CREDIT', '5');
    });
    await expect(db.query('UPDATE journal_postings SET amount = amount + 1')).rejects.toThrow(
      /journal_postings is append-only: UPDATE rejected/,
    );
  });

  it('browser entry has no node imports', () => {
    const seen = new Set<string>();
    const walk = (file: URL): void => {
      if (seen.has(file.href)) return;
      seen.add(file.href);
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/from\s+'(pg|node:[^']*|@neondatabase[^']*)'/);
      for (const m of src.matchAll(/from\s+'(\.[^']+)'/g)) walk(new URL(m[1]!.replace(/\.js$/, '.ts'), file));
    };
    walk(new URL('../src/browser.ts', import.meta.url));
    expect(seen.size).toBeGreaterThan(3);
  });
});
