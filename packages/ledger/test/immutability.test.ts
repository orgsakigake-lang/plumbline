import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAIN, START_BLOCK, chainEntry, freshDb, posting, resolve, seed, snapshot, wallet, type TestDb } from './helpers.js';

let t: TestDb;
let a: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  t = await freshDb();
  a = await seed(t.db);
});
afterEach(async () => {
  // t is unset when beforeEach failed (e.g. Postgres unreachable): report that error, not this one.
  const current = t as TestDb | undefined;
  t = undefined as unknown as TestDb;
  await current?.drop();
});

/** One row in every append-only table. */
async function seedAll(): Promise<void> {
  const e = await t.db.tx(async (c) => {
    const id = await chainEntry(c, { block: 101n });
    await posting(c, id, a.alice, a.TTBILL, 'DEBIT', '1');
    await posting(c, id, a.bob, a.TTBILL, 'CREDIT', '1');
    return id;
  });
  const ev = (await t.db.query<{ tx_hash: Buffer }>('SELECT tx_hash FROM journal_entries WHERE entry_id = $1', [e])).rows[0]!;
  await t.db.query(
    `INSERT INTO settlements (settlement_id, chain_id, status, seller, buyer, block_number, tx_index, log_index, tx_hash)
     VALUES ($1, $2, 'CANCELLED', $3, $4, 101, 0, 0, $5)`,
    [Buffer.alloc(32, 7), CHAIN, wallet(1), wallet(2), ev.tx_hash],
  );
  await t.db.query(
    `INSERT INTO indexer_checkpoints (chain_id, from_block, to_block, to_block_hash, entries_written, run_id)
     VALUES ($1, $2, 150, '\\x01', 1, 'r')`,
    [CHAIN, START_BLOCK],
  );
  await resolve(t.db, await snapshot(t.db, 'BREAK'));
  await t.db.query(`INSERT INTO kyc_events (wallet, status, actor) VALUES ($1, 'APPROVED', $2)`, [wallet(1), wallet(2)]);
  await t.db.query(`INSERT INTO audit_log (actor, action, payload) VALUES ($1, 'x', '{}')`, [wallet(2)]);
}

const TABLES: [table: string, column: string][] = [
  ['journal_entries', 'memo'],
  ['journal_postings', 'amount'],
  ['chain_events', 'event_name'],
  ['settlements', 'nonce'],
  ['indexer_checkpoints', 'run_id'],
  ['recon_snapshots', 'run_id'],
  ['recon_resolutions', 'note'],
  ['kyc_events', 'country'],
  ['audit_log', 'action'],
  ['chain_config', 'start_block'],
  ['assets', 'code'],
  ['ledger_accounts', 'class'],
];

describe('immutability', () => {
  it.each(TABLES)('UPDATE, DELETE and TRUNCATE fail on %s', async (table, column) => {
    await seedAll();
    const before = (await t.db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n;
    expect(before).not.toBe('0');
    await expect(t.db.query(`UPDATE ${table} SET ${column} = ${column}`)).rejects.toThrow(
      `ledger: ${table} is append-only: UPDATE rejected`,
    );
    await expect(t.db.query(`DELETE FROM ${table}`)).rejects.toThrow(`ledger: ${table} is append-only: DELETE rejected`);
    // CASCADE so that a referenced table reaches its own trigger instead of the FK pre-check.
    await expect(t.db.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(
      new RegExp(`^ledger: [a-z_]+ is append-only: TRUNCATE rejected$`),
    );
    expect((await t.db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n).toBe(before);
  });

  it('TRUNCATE of a table nothing references reports that table', async () => {
    await expect(t.db.query('TRUNCATE audit_log')).rejects.toThrow('ledger: audit_log is append-only: TRUNCATE rejected');
  });
});

describe('ledger_app role', () => {
  const asApp = <T>(fn: (c: Parameters<Parameters<typeof t.db.tx>[0]>[0]) => Promise<T>): Promise<T> =>
    t.db.tx(async (c) => {
      await c.query('SET LOCAL ROLE ledger_app');
      return fn(c);
    });

  it('can SELECT and INSERT append-only tables (identity columns and the audit chain included)', async () => {
    await asApp(async (c) => {
      const e = await chainEntry(c, { block: 101n });
      await posting(c, e, a.alice, a.TTBILL, 'DEBIT', '1');
      await posting(c, e, a.bob, a.TTBILL, 'CREDIT', '1');
      await c.query(`INSERT INTO audit_log (actor, action, payload) VALUES ($1, 'x', '{}')`, [wallet(2)]);
      await c.query('SELECT * FROM account_balances');
      await c.query('SELECT * FROM settlement_gate');
      await c.query('SELECT * FROM address_freeze_status');
      await c.query('SELECT * FROM balances_as_of($1, 1000)', [CHAIN]);
    });
  });

  it('can use the mutable operational tables', async () => {
    await asApp(async (c) => {
      await c.query(`INSERT INTO siwe_nonces (nonce, expires_at) VALUES ('n1', now())`);
      await c.query(`UPDATE siwe_nonces SET used = true WHERE nonce = 'n1'`);
      await c.query(`DELETE FROM siwe_nonces WHERE nonce = 'n1'`);
      await c.query(`INSERT INTO sync_dispatches (chain_id, status) VALUES ($1, 'REQUESTED')`, [CHAIN]);
      await c.query(`UPDATE sync_dispatches SET status = 'DONE'`);
      await c.query(`DELETE FROM sync_dispatches`);
    });
  });

  it.each(['UPDATE journal_entries SET memo = memo', 'DELETE FROM journal_entries'])(
    'cannot %s (permission denied before any trigger)',
    async (sql) => {
      await seedAll();
      await expect(asApp((c) => c.query(sql))).rejects.toMatchObject({
        code: '42501',
        message: 'permission denied for table journal_entries',
      });
    },
  );

  it('cannot ALTER TABLE … DISABLE TRIGGER', async () => {
    await expect(asApp((c) => c.query('ALTER TABLE journal_entries DISABLE TRIGGER USER'))).rejects.toMatchObject({
      code: '42501',
      message: 'must be owner of table journal_entries',
    });
  });

  it('cannot TRUNCATE', async () => {
    await expect(asApp((c) => c.query('TRUNCATE audit_log'))).rejects.toMatchObject({ code: '42501' });
  });
});

describe('audit_log hash chain', () => {
  type Row = { seq: string; actor: Buffer; action: string; payload_text: string; prev_hash: Buffer; row_hash: Buffer };
  const rows = async (): Promise<Row[]> =>
    (await t.db.query<Row>('SELECT seq, actor, action, payload::text AS payload_text, prev_hash, row_hash FROM audit_log ORDER BY seq'))
      .rows;

  it('audit_log rows chain: each prev_hash equals the previous row_hash', async () => {
    await t.db.query(`INSERT INTO audit_log (actor, action, payload) VALUES ($1, 'login', '{"a":1}')`, [wallet(1)]);
    // Caller-supplied hashes are overwritten.
    await t.db.query(
      `INSERT INTO audit_log (actor, action, payload, prev_hash, row_hash) VALUES ($1, 'résolve', '{"b":"2"}', '\\xdead', '\\xbeef')`,
      [wallet(2)],
    );
    // Several rows in one statement chain too.
    await t.db.query(
      `INSERT INTO audit_log (actor, action, payload) VALUES ($1, 'a', '[]'), ($1, 'b', '{"z":null}'), ($1, 'c', '"s"')`,
      [wallet(3)],
    );
    const r = await rows();
    expect(r).toHaveLength(5);
    let prev: Buffer = Buffer.alloc(32);
    for (const row of r) {
      expect(row.prev_hash).toEqual(prev);
      const expected = createHash('sha256')
        .update(Buffer.concat([prev, row.actor, Buffer.from(row.action, 'utf8'), Buffer.from(row.payload_text, 'utf8')]))
        .digest();
      expect(row.row_hash).toEqual(expected);
      prev = row.row_hash;
    }
  });

  it('concurrent writers still form one chain in seq order', async () => {
    const other = t.other();
    const ins = (c: Parameters<Parameters<typeof t.db.tx>[0]>[0], action: string) =>
      c.query(`INSERT INTO audit_log (actor, action, payload) VALUES ($1, $2, '{}')`, [wallet(1), action]);
    let releaseA!: () => void;
    const aHolds = new Promise<void>((r) => (releaseA = r));
    let aLocked!: () => void;
    const aHasLock = new Promise<void>((r) => (aLocked = r));
    // A takes the chain lock; B then draws its default seq and blocks on the lock; A writes again
    // (a later default seq than B's) and commits; B goes last in the chain, so it must be last in seq.
    const a = t.db.tx(async (c) => {
      await ins(c, 'a1');
      aLocked();
      await aHolds;
      await ins(c, 'a2');
    });
    await aHasLock;
    const b = other.tx((c) => ins(c, 'b'));
    await new Promise((r) => setTimeout(r, 300));
    releaseA();
    await Promise.all([a, b]);
    const r = await rows();
    expect(r.map((x) => x.action)).toEqual(['a1', 'a2', 'b']);
    for (let i = 1; i < r.length; i += 1) expect(r[i]!.prev_hash).toEqual(r[i - 1]!.row_hash);
  });
});
