import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHAIN, chainEntry, checkpoint, freshDb, manualEntry, posting, resolve, snapshot, type TestDb } from './helpers.js';

let t: TestDb;
beforeEach(async () => {
  t = await freshDb();
  await t.db.query('INSERT INTO chain_config (chain_id, start_block) VALUES ($1, 0), (31337, 0)', [CHAIN]);
  // MANUAL entries may not be dated beyond the latest checkpoint; the helpers date them at block 200.
  await checkpoint(t.db, 0n, 200n);
  await checkpoint(t.db, 0n, 200n, 31337n);
});
afterEach(async () => {
  // t is unset when beforeEach failed (e.g. Postgres unreachable): report that error, not this one.
  const current = t as TestDb | undefined;
  t = undefined as unknown as TestDb;
  await current?.drop();
});

type Gate = { chain_id: string; state: string; latest_snapshot_id: string | null; latest_status: string | null };
const gate = async (chain = CHAIN): Promise<Gate> => {
  const r = await t.db.query<Gate>('SELECT * FROM settlement_gate WHERE chain_id = $1', [chain]);
  expect(r.rows).toHaveLength(1);
  return r.rows[0]!;
};

describe('settlement_gate', () => {
  it('no snapshots → CLOSED', async () => {
    expect(await gate()).toEqual({ chain_id: `${CHAIN}`, state: 'CLOSED', latest_snapshot_id: null, latest_status: null });
  });

  it('latest MATCH → OPEN', async () => {
    await snapshot(t.db, 'BREAK');
    await resolve(t.db, (await t.db.query<{ id: string }>('SELECT max(snapshot_id) AS id FROM recon_snapshots')).rows[0]!.id);
    const m = await snapshot(t.db, 'MATCH');
    expect(await gate()).toEqual({ chain_id: `${CHAIN}`, state: 'OPEN', latest_snapshot_id: m, latest_status: 'MATCH' });
  });

  it('only MATCH ever → OPEN', async () => {
    await snapshot(t.db, 'MATCH');
    await snapshot(t.db, 'MATCH');
    expect((await gate()).state).toBe('OPEN');
  });

  it('latest ERROR → CLOSED', async () => {
    await snapshot(t.db, 'MATCH');
    const e = await snapshot(t.db, 'ERROR');
    expect(await gate()).toEqual({ chain_id: `${CHAIN}`, state: 'CLOSED', latest_snapshot_id: e, latest_status: 'ERROR' });
  });

  it('BREAK then MATCH without resolution → CLOSED', async () => {
    await snapshot(t.db, 'BREAK');
    await snapshot(t.db, 'MATCH');
    expect((await gate()).state).toBe('CLOSED');
  });

  it('BREAK, BREAK, resolution on the second, then MATCH → OPEN', async () => {
    await snapshot(t.db, 'BREAK');
    const second = await snapshot(t.db, 'BREAK');
    await resolve(t.db, second);
    await snapshot(t.db, 'MATCH');
    expect((await gate()).state).toBe('OPEN');
  });

  it('BREAK, BREAK, resolution on the first only, then MATCH → CLOSED', async () => {
    // Resolving the first once the second exists is rejected (see below), so the first is
    // resolved while it is still the latest BREAK.
    const first = await snapshot(t.db, 'BREAK');
    await resolve(t.db, first);
    await snapshot(t.db, 'BREAK');
    await snapshot(t.db, 'MATCH');
    expect((await gate()).state).toBe('CLOSED');
  });

  it('BREAK, MATCH, then a resolution on the MATCH is rejected and the gate stays CLOSED', async () => {
    await snapshot(t.db, 'BREAK');
    const m = await snapshot(t.db, 'MATCH');
    await expect(resolve(t.db, m)).rejects.toThrow(
      `ledger: resolution must reference a BREAK snapshot: snapshot ${m} is MATCH`,
    );
    expect((await gate()).state).toBe('CLOSED');
  });

  it('a resolution on an ERROR snapshot is rejected', async () => {
    await snapshot(t.db, 'BREAK');
    const e = await snapshot(t.db, 'ERROR');
    await expect(resolve(t.db, e)).rejects.toThrow(
      `ledger: resolution must reference a BREAK snapshot: snapshot ${e} is ERROR`,
    );
  });

  it('resolving an older BREAK while a newer BREAK exists is rejected', async () => {
    const first = await snapshot(t.db, 'BREAK');
    const second = await snapshot(t.db, 'BREAK');
    await snapshot(t.db, 'MATCH');
    await expect(resolve(t.db, first)).rejects.toThrow(
      `ledger: resolution must reference the latest BREAK: snapshot ${first} is not the latest BREAK for chain ${CHAIN} (latest is ${second})`,
    );
    expect((await gate()).state).toBe('CLOSED');
  });

  it('the latest BREAK of another chain does not count as newer', async () => {
    const mine = await snapshot(t.db, 'BREAK');
    await snapshot(t.db, 'BREAK', 31337n);
    await resolve(t.db, mine);
  });

  it('is per chain: snapshots and resolutions of one chain do not affect another', async () => {
    const otherBreak = await snapshot(t.db, 'BREAK', 31337n);
    await snapshot(t.db, 'MATCH');
    expect((await gate()).state).toBe('OPEN');
    expect((await gate(31337n)).state).toBe('CLOSED');
    // A resolution of chain 31337's BREAK does not cover a later BREAK on CHAIN.
    await snapshot(t.db, 'BREAK');
    await resolve(t.db, otherBreak);
    await snapshot(t.db, 'MATCH');
    await snapshot(t.db, 'MATCH', 31337n);
    expect((await gate()).state).toBe('CLOSED');
    expect((await gate(31337n)).state).toBe('OPEN');
  });

  it('has one row per configured chain', async () => {
    const r = await t.db.query<{ chain_id: string }>('SELECT chain_id FROM settlement_gate ORDER BY chain_id');
    expect(r.rows.map((x) => x.chain_id)).toEqual(['31337', `${CHAIN}`]);
  });
});

describe('settlement_gate: ledger writes after the last MATCH', () => {
  const hw = (id: string | number): object => ({ ledgerHighWater: `${id}` });

  it('a MANUAL entry newer than the latest MATCH high-water mark → CLOSED', async () => {
    await snapshot(t.db, 'MATCH', CHAIN, hw(0));
    expect((await gate()).state).toBe('OPEN');
    await manualEntry(t.db);
    expect((await gate()).state).toBe('CLOSED');
  });

  it('a MATCH whose high-water mark covers the MANUAL entry reopens the gate', async () => {
    const e = await manualEntry(t.db);
    await snapshot(t.db, 'MATCH', CHAIN, hw(e));
    expect((await gate()).state).toBe('OPEN');
    const later = await manualEntry(t.db);
    expect((await gate()).state).toBe('CLOSED');
    await snapshot(t.db, 'MATCH', CHAIN, hw(later));
    expect((await gate()).state).toBe('OPEN');
  });

  it('a MATCH without the key counts as mark 0: closed if any MANUAL entry exists', async () => {
    await manualEntry(t.db);
    await snapshot(t.db, 'MATCH');
    expect((await gate()).state).toBe('CLOSED');
  });

  it.each([['"abc"'], ['"-1"'], ['"1e3"'], ['"99999999999999999999999"'], ['5'], ['null']])(
    'a malformed mark (%s) counts as 0',
    async (raw) => {
      await manualEntry(t.db);
      await t.db.query(
        `INSERT INTO recon_snapshots (chain_id, block_number, status, checks, rpc_endpoint, run_id)
         VALUES ($1, 200, 'MATCH', $2, 'http://rpc', 'run-1')`,
        [CHAIN, `{"ledgerHighWater": ${raw}}`],
      );
      expect((await gate()).state).toBe('CLOSED');
    },
  );

  it('CHAIN entries after the MATCH do not close the gate', async () => {
    await snapshot(t.db, 'MATCH', CHAIN, hw(0));
    await t.db.tx(async (c) => {
      // an unbalanced entry would fail at commit, so only the entry row is checked here via a rollback
      await chainEntry(c, { block: 201n });
      expect((await c.query<{ state: string }>('SELECT state FROM settlement_gate WHERE chain_id = $1', [CHAIN])).rows[0]!.state)
        .toBe('OPEN');
      throw new Error('rollback');
    }).catch((e: unknown) => {
      if (!(e instanceof Error) || e.message !== 'rollback') throw e;
    });
  });

  it('a MANUAL entry on another chain does not close this chain', async () => {
    await snapshot(t.db, 'MATCH', CHAIN, hw(0));
    await manualEntry(t.db, 31337n);
    expect((await gate()).state).toBe('OPEN');
    expect((await gate(31337n)).state).toBe('CLOSED');
  });
});

describe('MANUAL entries are bounded by the latest checkpoint', () => {
  const rawManual = (chain: bigint, block: bigint) =>
    t.db.query(
      `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, memo)
       VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, 'future-dated')`,
      [chain, block],
    );

  it('a MANUAL entry dated beyond the latest checkpoint block is rejected', async () => {
    // Reconcile compares entries with block_number <= the checkpoint block, yet its MATCH high-water
    // mark covers every entry_id it could see: a future-dated entry would be vouched for uncompared.
    await expect(rawManual(CHAIN, 201n)).rejects.toThrow(
      `ledger: manual entry for chain ${CHAIN} at block 201 is beyond the latest checkpoint block 200`,
    );
  });

  it('a MANUAL entry on a chain with no checkpoint is rejected', async () => {
    await t.db.query('INSERT INTO chain_config (chain_id, start_block) VALUES (777, 0)');
    await expect(rawManual(777n, 0n)).rejects.toThrow(
      'ledger: manual entry for chain 777 rejected: no indexer checkpoint yet',
    );
  });

  it('the bound follows the latest checkpoint', async () => {
    await checkpoint(t.db, 201n, 210n);
    await manualEntry(t.db, CHAIN, 210n);
    await expect(rawManual(CHAIN, 211n)).rejects.toThrow('beyond the latest checkpoint block 210');
  });

  it('a MANUAL insert that waited for a concurrent checkpoint writer gets an entry_id above that writer\'s entries', async () => {
    // Without this, the waiting writer keeps the lower entry_id it drew first, commits after a reconcile
    // has recorded a higher high-water mark, and is covered by that MATCH without having been compared.
    await manualEntry(t.db); // creates the throwaway asset and accounts
    const accounts = (await t.db.query<{ account_id: string }>(
      'SELECT account_id FROM ledger_accounts WHERE chain_id = $1 AND asset_id = 90 ORDER BY account_id',
      [CHAIN],
    )).rows.map((r) => r.account_id);
    const other = t.other();
    let manual: Promise<string> | undefined;
    const chainId = await t.db.tx(async (c) => {
      await checkpoint(c, 201n, 210n); // takes the per-chain checkpoint lock until commit
      manual = manualEntry(other);
      manual.catch(() => undefined); // awaited below
      for (let i = 0; ; i++) {
        const waiting = (await t.db.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
        )).rows[0]!.n;
        if (waiting === '1') break;
        if (i === 100) throw new Error('the MANUAL insert did not wait for the checkpoint lock');
        await new Promise((r) => setTimeout(r, 20));
      }
      const e = await chainEntry(c, { block: 205n });
      await posting(c, e, accounts[0]!, 90, 'DEBIT', '1');
      await posting(c, e, accounts[1]!, 90, 'CREDIT', '1');
      return e;
    });
    expect(BigInt(await manual!)).toBeGreaterThan(BigInt(chainId));
  });
});
