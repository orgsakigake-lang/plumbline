import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { CHAIN, START_BLOCK, freshDb, type TestDb } from './helpers.js';

let t: TestDb;
beforeEach(async () => {
  t = await freshDb();
  await t.db.query('INSERT INTO chain_config (chain_id, start_block) VALUES ($1, $2)', [CHAIN, START_BLOCK]);
});
afterEach(async () => {
  // t is unset when beforeEach failed (e.g. Postgres unreachable): report that error, not this one.
  const current = t as TestDb | undefined;
  t = undefined as unknown as TestDb;
  await current?.drop();
});

const cp = (db: Db, from: bigint, to: bigint, chain = CHAIN) =>
  db.query(
    `INSERT INTO indexer_checkpoints (chain_id, from_block, to_block, to_block_hash, entries_written, run_id)
     VALUES ($1, $2, $3, '\\x01', 0, 'run')`,
    [chain, from, to],
  );

const wrongStart = (expected: bigint, got: bigint): string =>
  `ledger: checkpoint for chain ${CHAIN} must start at block ${expected}, got ${got}`;

describe('contiguous checkpoints', () => {
  it('checkpoint must start at start_block, then at previous to_block + 1', async () => {
    await expect(cp(t.db, 101n, 110n)).rejects.toThrow(wrongStart(100n, 101n));
    await expect(cp(t.db, 99n, 110n)).rejects.toThrow(wrongStart(100n, 99n));
    await cp(t.db, 100n, 110n);
    await cp(t.db, 111n, 111n);
    await cp(t.db, 112n, 200n);
    const rows = (await t.db.query<{ from_block: string; to_block: string }>(
      'SELECT from_block, to_block FROM indexer_checkpoints ORDER BY from_block',
    )).rows;
    expect(rows).toEqual([
      { from_block: '100', to_block: '110' },
      { from_block: '111', to_block: '111' },
      { from_block: '112', to_block: '200' },
    ]);
  });

  it('a gap fails', async () => {
    await cp(t.db, 100n, 110n);
    await expect(cp(t.db, 112n, 120n)).rejects.toThrow(wrongStart(111n, 112n));
  });

  it('an overlap fails', async () => {
    await cp(t.db, 100n, 110n);
    await expect(cp(t.db, 105n, 120n)).rejects.toThrow(wrongStart(111n, 105n));
  });

  it('a duplicate from_block fails', async () => {
    await cp(t.db, 100n, 110n);
    await expect(cp(t.db, 100n, 110n)).rejects.toThrow(wrongStart(111n, 100n));
  });

  it('to_block before from_block fails', async () => {
    await expect(cp(t.db, 100n, 99n)).rejects.toMatchObject({
      code: '23514',
      constraint: 'indexer_checkpoints_check',
    });
  });

  it('a chain without a chain_config row cannot checkpoint', async () => {
    await expect(cp(t.db, 1n, 2n, 7n)).rejects.toThrow('ledger: chain 7 has no chain_config row');
  });

  it('chains are independent', async () => {
    await t.db.query('INSERT INTO chain_config (chain_id, start_block) VALUES (31337, 0)');
    await cp(t.db, 100n, 110n);
    await cp(t.db, 0n, 5n, 31337n);
    await cp(t.db, 111n, 120n);
    await cp(t.db, 6n, 9n, 31337n);
  });

  it('two racing writers: the second waits for the first and then fails', async () => {
    const other = t.other();
    let releaseA!: () => void;
    const aHolds = new Promise<void>((r) => (releaseA = r));
    let aInserted!: () => void;
    const aDidInsert = new Promise<void>((r) => (aInserted = r));
    const a = t.db.tx(async (c) => {
      await cp(c, 100n, 110n);
      aInserted();
      await aHolds;
    });
    await aDidInsert;
    let bSettled = false;
    const b = other.tx((c) => cp(c, 100n, 120n)).finally(() => (bSettled = true));
    // B must block on the per-chain lock while A is open.
    await new Promise((r) => setTimeout(r, 300));
    expect(bSettled).toBe(false);
    releaseA();
    await a;
    await expect(b).rejects.toThrow(wrongStart(111n, 100n));
  });
});
