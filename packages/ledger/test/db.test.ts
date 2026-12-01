import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it } from 'vitest';
import { connect } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import * as schema from '../src/schema.js';
import { freshDb, type TestDb } from './helpers.js';

let t: TestDb | undefined;
afterEach(async () => {
  await t?.drop();
  t = undefined;
});

const MIGRATIONS = ['0001_schema', '0002_triggers', '0003_views', '0004_roles'];

describe('migrate', () => {
  it('applies every migration once, in order, and records it', async () => {
    t = await freshDb(false);
    await migrate(t.db);
    await migrate(t.db); // second run is a no-op
    const r = await t.db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY applied_at, version');
    expect(r.rows.map((x) => x.version)).toEqual(MIGRATIONS);
  });

  it('two concurrent migrators do not race', async () => {
    t = await freshDb(false);
    await Promise.all([migrate(t.db), migrate(t.other()), migrate(t.other())]);
    const r = await t.db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    expect(r.rows.map((x) => x.version)).toEqual(MIGRATIONS);
  });

  it('drizzle schema.ts mirrors every table and column', async () => {
    t = await freshDb();
    const tables = Object.values(schema)
      .filter((v) => is(v, PgTable))
      .map((tbl) => getTableConfig(tbl as PgTable));
    const db = (await t.db.query<{ table_name: string; columns: string[] }>(
      `SELECT table_name, array_agg(column_name::text ORDER BY column_name) AS columns
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name IN (
              SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
          AND table_name <> 'schema_migrations'
        GROUP BY table_name ORDER BY table_name`,
    )).rows;
    const mirrored = tables
      .map((c) => ({ table_name: c.name, columns: c.columns.map((col) => col.name).sort() }))
      .sort((x, y) => (x.table_name < y.table_name ? -1 : 1));
    expect(mirrored).toEqual(db);
  });
});

describe('Db', () => {
  it('tx commits on success and rolls back and rethrows on throw', async () => {
    t = await freshDb();
    await t.db.tx((c) => c.query(`INSERT INTO siwe_nonces (nonce, expires_at) VALUES ('a', now())`));
    const boom = new Error('boom');
    await expect(
      t.db.tx(async (c) => {
        await c.query(`INSERT INTO siwe_nonces (nonce, expires_at) VALUES ('b', now())`);
        throw boom;
      }),
    ).rejects.toBe(boom);
    const r = await t.db.query<{ nonce: string }>('SELECT nonce FROM siwe_nonces');
    expect(r.rows).toEqual([{ nonce: 'a' }]);
  });

  it('tx runs every statement on one connection', async () => {
    t = await freshDb();
    const pids = await t.db.tx(async (c) => {
      const out: string[] = [];
      for (let i = 0; i < 5; i += 1) out.push((await c.query<{ p: string }>('SELECT pg_backend_pid()::text AS p')).rows[0]!.p);
      return out;
    });
    expect(new Set(pids).size).toBe(1);
  });

  it('nested tx is refused (savepoints are not supported inside a ledger write)', async () => {
    t = await freshDb();
    await expect(t.db.tx((c) => c.tx(async () => 1))).rejects.toThrow('ledger: nested transactions are not supported');
  });

  it('session pins one connection without a transaction, and tx inside it uses that connection', async () => {
    t = await freshDb();
    await t.db.session(async (s) => {
      const pid = (await s.query<{ p: string }>('SELECT pg_backend_pid()::text AS p')).rows[0]!.p;
      expect((await s.query<{ x: boolean }>('SELECT pg_try_advisory_lock(42) AS x')).rows[0]!.x).toBe(true);
      // Not in a transaction: the lock outlives this statement and a different session cannot take it.
      const other = await t!.other().query<{ x: boolean }>('SELECT pg_try_advisory_lock(42) AS x');
      expect(other.rows[0]!.x).toBe(false);
      const inner = await s.tx(async (c) => (await c.query<{ p: string }>('SELECT pg_backend_pid()::text AS p')).rows[0]!.p);
      expect(inner).toBe(pid);
      await s.query('SELECT pg_advisory_unlock(42)');
    });
  });

  it('returns BIGINT and NUMERIC as strings', async () => {
    t = await freshDb();
    const r = await t.db.query<{ b: unknown; n: unknown }>(
      `SELECT 9223372036854775807::bigint AS b, 99999999999999999999999999999999999999::numeric(38,0) AS n`,
    );
    expect(r.rows[0]).toEqual({ b: '9223372036854775807', n: '99999999999999999999999999999999999999' });
  });

  it('end() on a connection-bound Db is refused', async () => {
    t = await freshDb();
    await expect(t.db.session((s) => s.end())).rejects.toThrow('ledger: end() is only valid on the pool');
  });

  it('neon driver constructs a Db without connecting', async () => {
    const d = connect('postgres://u:p@example.invalid/db', 'neon');
    expect(typeof d.query).toBe('function');
    expect(typeof d.tx).toBe('function');
    expect(typeof d.session).toBe('function');
    await d.end();
  });
});
