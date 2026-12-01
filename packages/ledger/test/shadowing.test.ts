/**
 * Regression tests: temp tables named like ledger tables (pg_temp is searched first for relations
 * unless a function pins its search_path) must not fool any trigger, function or view. Every test
 * runs as ledger_app, which like any role holds TEMP through PUBLIC.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { CHAIN, START_BLOCK, chainEntry, freshDb, posting, seed, snapshot, wallet, type TestDb } from './helpers.js';

let t: TestDb;
let a: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  t = await freshDb();
  a = await seed(t.db);
});
afterEach(async () => {
  const current = t as TestDb | undefined;
  t = undefined as unknown as TestDb;
  await current?.drop();
});

const asApp = <T>(fn: (c: Db) => Promise<T>): Promise<T> =>
  t.db.tx(async (c) => {
    await c.query('SET LOCAL ROLE ledger_app');
    return fn(c);
  });

const realPosting = (c: Db, entryId: string, accountId: string, direction: 'DEBIT' | 'CREDIT', amount: string) =>
  c.query(
    `INSERT INTO public.journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, 1, $3, $4)`,
    [entryId, accountId, direction, amount],
  );

const committedEntry = (): Promise<string> =>
  t.db.tx(async (c) => {
    const e = await chainEntry(c, { block: 110n, type: 'MINT' });
    await posting(c, e, a.issuance, a.TTBILL, 'DEBIT', '100');
    await posting(c, e, a.alice, a.TTBILL, 'CREDIT', '100');
    return e;
  });

describe('temp-table shadowing as ledger_app', () => {
  it('a temp journal_postings cannot make an unbalanced entry commit', async () => {
    await expect(
      asApp(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await c.query(
          `CREATE TEMP TABLE journal_postings (entry_id bigint, asset_id smallint, direction text, amount numeric) ON COMMIT DROP`,
        );
        await c.query(`INSERT INTO pg_temp.journal_postings VALUES ($1, 1, 'DEBIT', 1), ($1, 1, 'CREDIT', 1)`, [e]);
        await realPosting(c, e, a.alice, 'CREDIT', '1000000');
      }),
    ).rejects.toThrow(/^ledger: entry \d+ has 1 posting\(s\), needs at least 2$/);
    expect((await t.db.query<{ n: string }>('SELECT count(*) AS n FROM journal_postings')).rows[0]!.n).toBe('0');
  });

  it('a temp journal_entries cannot reopen a sealed entry', async () => {
    const e = await committedEntry();
    await expect(
      asApp(async (c) => {
        await c.query(`CREATE TEMP TABLE journal_entries (entry_id bigint, chain_id bigint) ON COMMIT DROP`);
        await c.query(`INSERT INTO pg_temp.journal_entries VALUES ($1, $2)`, [e, CHAIN]);
        await realPosting(c, e, a.alice, 'DEBIT', '1');
        await realPosting(c, e, a.bob, 'CREDIT', '1');
      }),
    ).rejects.toThrow(`ledger: entry ${e} is sealed: postings must be inserted in the transaction that created it`);
  });

  it('a temp ledger_accounts cannot hide a posting account on another chain', async () => {
    const other = (await t.db.query<{ account_id: string }>(
      `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block)
       VALUES ($1, 1, 'HOLDER_AVAILABLE', $2, 0) RETURNING account_id`,
      [CHAIN + 1n, wallet(0xb0b)],
    )).rows[0]!.account_id;
    await expect(
      asApp(async (c) => {
        const e = await chainEntry(c, { block: 101n });
        await c.query(`CREATE TEMP TABLE ledger_accounts (account_id bigint, chain_id bigint) ON COMMIT DROP`);
        await c.query(`INSERT INTO pg_temp.ledger_accounts VALUES ($1, $2)`, [other, CHAIN]);
        await realPosting(c, e, a.alice, 'DEBIT', '1');
        await realPosting(c, e, other, 'CREDIT', '1');
      }),
    ).rejects.toThrow(/^ledger: posting account chain mismatch: /);
  });

  const realCheckpoint = (c: Db, from: bigint) =>
    c.query(
      `INSERT INTO public.indexer_checkpoints (chain_id, from_block, to_block, to_block_hash, entries_written, run_id)
       VALUES ($1, $2, $2, '\\x01', 0, 'run')`,
      [CHAIN, from],
    );

  it('a temp indexer_checkpoints cannot open a gap', async () => {
    await expect(
      asApp(async (c) => {
        await c.query(`CREATE TEMP TABLE indexer_checkpoints (chain_id bigint, to_block bigint) ON COMMIT DROP`);
        await c.query(`INSERT INTO pg_temp.indexer_checkpoints VALUES ($1, 499)`, [CHAIN]);
        await realCheckpoint(c, 500n);
      }),
    ).rejects.toThrow(`ledger: checkpoint for chain ${CHAIN} must start at block ${START_BLOCK}, got 500`);
  });

  it('a temp chain_config cannot move the start block', async () => {
    await expect(
      asApp(async (c) => {
        await c.query(`CREATE TEMP TABLE chain_config (chain_id bigint, start_block bigint) ON COMMIT DROP`);
        await c.query(`INSERT INTO pg_temp.chain_config VALUES ($1, 500)`, [CHAIN]);
        await realCheckpoint(c, 500n);
      }),
    ).rejects.toThrow(`ledger: checkpoint for chain ${CHAIN} must start at block ${START_BLOCK}, got 500`);
  });

  it('a temp audit_log (with its own identity sequence) cannot forge the audit chain', async () => {
    await asApp(async (c) => {
      await c.query(
        `CREATE TEMP TABLE audit_log (seq bigint GENERATED ALWAYS AS IDENTITY, row_hash bytea) ON COMMIT DROP`,
      );
      await c.query(`INSERT INTO pg_temp.audit_log (row_hash) VALUES ('\\xdeadbeef')`);
      await c.query(`INSERT INTO public.audit_log (actor, action, payload) VALUES ($1, 'x', '{}')`, [wallet(1)]);
    });
    // First real row: chained to 32 zero bytes, not to the temp table's \xdeadbeef.
    const r = (await t.db.query<{ prev_hash: Buffer }>('SELECT prev_hash FROM audit_log')).rows;
    expect(r).toEqual([{ prev_hash: Buffer.alloc(32) }]);
  });

  it('a temp recon_snapshots cannot make a MATCH resolvable, nor change settlement_gate', async () => {
    await snapshot(t.db, 'BREAK');
    const m = await snapshot(t.db, 'MATCH');
    await expect(
      asApp(async (c) => {
        await c.query(`CREATE TEMP TABLE recon_snapshots (snapshot_id bigint, chain_id bigint, status text) ON COMMIT DROP`);
        await c.query(`INSERT INTO pg_temp.recon_snapshots VALUES ($1, $2, 'BREAK')`, [m, CHAIN]);
        await c.query(
          `INSERT INTO public.recon_resolutions (snapshot_id, resolved_by, note, signature) VALUES ($1, $2, 'x', '\\x01')`,
          [m, wallet(0xad)],
        );
      }),
    ).rejects.toThrow(`ledger: resolution must reference a BREAK snapshot: snapshot ${m} is MATCH`);
    const state = await asApp(async (c) => {
      await c.query(`CREATE TEMP TABLE recon_snapshots (snapshot_id bigint, chain_id bigint, status text) ON COMMIT DROP`);
      await c.query(`INSERT INTO pg_temp.recon_snapshots VALUES (999, $1, 'MATCH')`, [CHAIN]);
      await c.query(`CREATE TEMP TABLE recon_resolutions (snapshot_id bigint) ON COMMIT DROP`);
      await c.query(`INSERT INTO pg_temp.recon_resolutions VALUES (999)`);
      return (await c.query<{ state: string }>('SELECT state FROM public.settlement_gate WHERE chain_id = $1', [CHAIN]))
        .rows[0]!.state;
    });
    expect(state).toBe('CLOSED');
  });

  it('temp journal_postings / journal_entries / ledger_accounts do not change balances_as_of or account_balances', async () => {
    await committedEntry();
    const read = (c: Db) =>
      Promise.all([
        c.query('SELECT account_id, balance FROM public.balances_as_of($1, 1000) ORDER BY account_id', [CHAIN]),
        c.query('SELECT account_id, balance FROM public.account_balances ORDER BY account_id'),
      ]).then(([x, y]) => [x.rows, y.rows]);
    const before = await asApp(read);
    const shadowed = await asApp(async (c) => {
      await c.query(
        `CREATE TEMP TABLE journal_postings (entry_id bigint, account_id bigint, direction text, amount numeric) ON COMMIT DROP`,
      );
      await c.query(`INSERT INTO pg_temp.journal_postings VALUES (1, $1, 'CREDIT', 999999)`, [a.bob]);
      await c.query(`CREATE TEMP TABLE journal_entries (entry_id bigint, block_number bigint) ON COMMIT DROP`);
      await c.query(`INSERT INTO pg_temp.journal_entries VALUES (1, 0)`);
      await c.query(
        `CREATE TEMP TABLE ledger_accounts (account_id bigint, chain_id bigint, asset_id smallint, class text, wallet bytea) ON COMMIT DROP`,
      );
      await c.query(`INSERT INTO pg_temp.ledger_accounts VALUES (77, $1, 1, 'SUSPENSE', NULL)`, [CHAIN]);
      return read(c);
    });
    expect(shadowed).toEqual(before);
    expect(before[0]!.map((r) => (r as { balance: string }).balance)).toEqual(['100', '100', '0', '0']);
  });
});
