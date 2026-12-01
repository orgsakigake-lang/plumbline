import type { Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger';
import { getAddress, type Address, type Hex, type Log, type PublicClient } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyRange,
  classifyTransaction,
  commitBatch,
  ConfigMismatchError,
  ensureChainSetup,
  fetchLogs,
  ReorgDetectedError,
  RemovedLogError,
  RpcResponseError,
  runSync,
  withChainLock,
  type ChainEventRow,
  type ClassifiedTx,
} from '../src/index.js';
import { freshDb, startChain, type TestChain, type TestDb } from './harness.js';

const E6 = 10n ** 6n;
let chain: TestChain;
let base: Hex;
let t: TestDb;

beforeAll(async () => {
  chain = await startChain();
  base = await chain.snapshot();
});
afterAll(async () => {
  await chain?.stop();
});
beforeEach(async () => {
  await chain.revert(base); // evm_revert consumes the snapshot: take it again
  base = await chain.snapshot();
  t = await freshDb();
});
afterEach(async () => {
  await t?.drop();
});

const sync = (over: Partial<Config> = {}, extra: { db?: Db; client?: PublicClient; classify?: (e: ChainEventRow[], c: Config) => ClassifiedTx } = {}) =>
  runSync({ db: extra.db ?? t.db, client: extra.client ?? chain.client, cfg: chain.cfg(over), runId: 'run-test', classify: extra.classify });

const wrap = (over: Partial<PublicClient>): PublicClient => ({ ...chain.client, ...over }) as PublicClient;

const TABLES = ['chain_events', 'settlements', 'ledger_accounts', 'journal_entries', 'journal_postings', 'indexer_checkpoints'] as const;
async function counts(db: Db = t.db): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const tbl of TABLES) out[tbl] = Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${tbl}`)).rows[0]!.n);
  return out;
}

/** Every financial row, minus wall-clock columns. */
async function dump(db: Db): Promise<unknown> {
  const q = async (sql: string) => (await db.query(sql)).rows;
  return {
    events: await q('SELECT * FROM chain_events ORDER BY block_number, tx_index, log_index'),
    settlements: await q('SELECT * FROM settlements ORDER BY settlement_id'),
    accounts: await q('SELECT * FROM ledger_accounts ORDER BY account_id'),
    entries: await q('SELECT entry_id, chain_id, source, entry_type, block_number, tx_index, log_index, tx_hash, block_hash, settlement_id, reason_code FROM journal_entries ORDER BY entry_id'),
    postings: await q('SELECT * FROM journal_postings ORDER BY posting_id'),
    checkpoints: await q('SELECT chain_id, from_block, to_block, to_block_hash, entries_written, run_id FROM indexer_checkpoints ORDER BY from_block'),
  };
}

async function checkpoints(db: Db = t.db): Promise<{ from: bigint; to: bigint }[]> {
  const r = await db.query<{ from_block: string; to_block: string }>('SELECT from_block, to_block FROM indexer_checkpoints ORDER BY from_block');
  return r.rows.map((x) => ({ from: BigInt(x.from_block), to: BigInt(x.to_block) }));
}

async function ledgerBalance(cls: string, wallet: Address | null): Promise<bigint> {
  const r = await t.db.query<{ balance: string }>(
    `SELECT balance FROM account_balances WHERE asset_id = 1 AND class = $1 AND wallet IS NOT DISTINCT FROM $2::bytea`,
    [cls, wallet === null ? null : Buffer.from(wallet.slice(2), 'hex')],
  );
  return BigInt(r.rows[0]?.balance ?? '0');
}

/** Registers three holders and runs a mint, a transfer, a partial freeze, a forced transfer and a DvP. */
async function populate(): Promise<[Address, Address, Address]> {
  const [a, b, c] = chain.holders as [(typeof chain.holders)[0], (typeof chain.holders)[0], (typeof chain.holders)[0]];
  for (const h of [a, b, c]) await chain.registerIdentity(h.address);
  await chain.mint(a.address, 1000n * E6);
  await chain.transfer(a, b.address, 100n * E6);
  await chain.freezePartial(a.address, 50n * E6);
  await chain.forcedTransfer(a.address, c.address, 80n * E6);
  await chain.settle({ seller: a, buyer: b, tokenAmount: 200n * E6, usdcAmount: 199n * E6 });
  return [a.address, b.address, c.address];
}

describe('runSync', () => {
  it('indexes mint, transfer, freeze and a DvP into balanced entries; account_balances equal on-chain balanceOf for every holder', async () => {
    const holders = await populate();
    const head = await chain.client.getBlockNumber();
    const res = await sync();
    expect(res).toMatchObject({ fromBlock: chain.addresses.deploymentBlock, toBlock: head, batches: 1, skipped: null });
    expect(res.entriesWritten).toBeGreaterThan(0);

    const types = (await t.db.query<{ entry_type: string }>('SELECT entry_type FROM journal_entries ORDER BY block_number, tx_index, log_index')).rows.map((r) => r.entry_type);
    expect(types).toEqual(['MINT', 'TRANSFER', 'PARTIAL_FREEZE', 'FORCED_TRANSFER', 'DVP_DELIVERY', 'DVP_PAYMENT']);
    expect(res.entriesWritten).toBe(types.length);
    const st = await t.db.query<{ status: string; token_amount: string; usdc_amount: string }>('SELECT status, token_amount, usdc_amount FROM settlements');
    expect(st.rows).toEqual([{ status: 'SETTLED', token_amount: (200n * E6).toString(), usdc_amount: (199n * E6).toString() }]);

    for (const w of holders) {
      const available = await ledgerBalance('HOLDER_AVAILABLE', getAddress(w));
      const frozen = await ledgerBalance('HOLDER_FROZEN', getAddress(w));
      expect(available + frozen).toBe(await chain.balanceOf(w));
      expect(frozen).toBe(await chain.frozenOf(w));
    }
    expect(await ledgerBalance('ISSUANCE', null)).toBe(await chain.totalSupply());
    // every entry balanced per asset (the deferred trigger enforces it; asserted here independently)
    const unbalanced = await t.db.query(
      `SELECT entry_id FROM journal_postings GROUP BY entry_id, asset_id
       HAVING sum(CASE direction WHEN 'DEBIT' THEN amount ELSE -amount END) <> 0`,
    );
    expect(unbalanced.rows).toEqual([]);
    expect(await checkpoints()).toEqual([{ from: chain.addresses.deploymentBlock, to: head }]);
  });

  it('ranges with zero relevant logs still commit their checkpoints, contiguously, with to_block_hash', async () => {
    await chain.mine(10);
    const head = await chain.client.getBlockNumber();
    const res = await sync({ logRangeSize: 4n });
    expect(res.toBlock).toBe(head);
    const cps = await checkpoints();
    expect(cps[0]!.from).toBe(chain.addresses.deploymentBlock);
    for (let i = 1; i < cps.length; i += 1) expect(cps[i]!.from).toBe(cps[i - 1]!.to + 1n);
    expect(cps.at(-1)!.to).toBe(head);
    const last = await t.db.query<{ to_block_hash: Buffer }>('SELECT to_block_hash FROM indexer_checkpoints ORDER BY to_block DESC LIMIT 1');
    expect(`0x${last.rows[0]!.to_block_hash.toString('hex')}`).toBe((await chain.client.getBlock({ blockNumber: head })).hash);
  });

  it('running twice writes nothing the second time', async () => {
    await populate();
    await sync();
    const before = await counts();
    const res = await sync();
    expect(res).toEqual({ fromBlock: null, toBlock: null, batches: 0, entriesWritten: 0, skipped: 'NOTHING_TO_DO' });
    expect(await counts()).toEqual(before);
  });

  it('a batch that fails mid-way leaves no rows and no checkpoint (classifier throws on the second transaction)', async () => {
    await populate();
    await sync();
    const before = await counts();
    const [a, b] = chain.holders as [(typeof chain.holders)[0], (typeof chain.holders)[0]];
    await chain.mint(a.address, 7n * E6);
    await chain.transfer(a, b.address, 3n * E6);
    let calls = 0;
    const boom = new Error('injected classifier failure');
    const classify = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      calls += 1;
      if (calls === 2) throw boom;
      return classifyTransaction(e, c);
    };
    await expect(sync({}, { classify })).rejects.toBe(boom);
    expect(await counts()).toEqual(before);
    // the lock was released and the next run picks the range up again
    expect((await sync()).skipped).toBeNull();
  });

  it('a batch whose second transaction fails in the database rolls back the first too; earlier batches stay', async () => {
    await populate();
    await sync();
    const [a, b] = chain.holders as [(typeof chain.holders)[0], (typeof chain.holders)[0]];
    const mint = await chain.mint(a.address, 7n * E6);
    await chain.transfer(a, b.address, 3n * E6); // first transaction of the failing batch
    // First run: up to the mint's block only, one committed batch per block.
    await sync({ logRangeSize: 1n }, { client: wrap({ getBlockNumber: async () => mint.blockNumber }) });
    const before = await counts();
    await chain.mint(a.address, 1n * E6); // second transaction of the failing batch
    let calls = 0;
    const classify = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      calls += 1;
      const r = classifyTransaction(e, c);
      if (calls !== 2) return r;
      // unbalanced draft: inserted row by row, rejected by the deferred balance trigger at COMMIT
      const [first, ...rest] = r.entries;
      return { ...r, entries: [{ ...first!, postings: [first!.postings[0]!, { ...first!.postings[1]!, amount: first!.postings[1]!.amount + 1n }] }, ...rest] };
    };
    await expect(sync({}, { classify })).rejects.toThrow(/ledger: entry \d+ unbalanced/);
    expect(await counts()).toEqual(before);
    expect((await checkpoints()).at(-1)!.to).toBe(mint.blockNumber);
  });

  it('two concurrent runSync calls: one returns LOCKED, final state equals a single run', async () => {
    await populate();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    const slow = wrap({
      getLogs: (async (args: never) => {
        entered();
        await gate;
        return chain.client.getLogs(args);
      }) as unknown as PublicClient['getLogs'],
    });
    const first = sync({}, { client: slow });
    await Promise.race([inside, first]); // the first run holds the lock and is mid-run
    const second = await sync({}, { db: t.other() });
    release();
    expect(second.skipped).toBe('LOCKED');
    expect((await first).skipped).toBeNull();

    const ref = await freshDb();
    try {
      await runSync({ db: ref.db, client: chain.client, cfg: chain.cfg(), runId: 'run-test' });
      expect(await dump(t.db)).toEqual(await dump(ref.db));
    } finally {
      await ref.drop();
    }
  });

  it('with the advisory lock bypassed, the second committer fails on the checkpoint key and rolls back', async () => {
    await populate();
    const cfg = chain.cfg();
    await ensureChainSetup(t.db, cfg);
    const head = await chain.client.getBlockNumber();
    const { logs, toBlock } = await fetchLogs(chain.client, cfg, cfg.startBlock, head);
    const batch = {
      fromBlock: cfg.startBlock,
      toBlock,
      toBlockHash: (await chain.client.getBlock({ blockNumber: toBlock })).hash,
      runId: 'bypass',
      txs: classifyRange(logs, cfg),
    };
    const results = await Promise.allSettled([commitBatch(t.db, cfg, batch), commitBatch(t.other(), cfg, batch)]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(String(failed[0]!.reason)).toMatch(/ledger: checkpoint for chain \d+ must start at block|indexer_checkpoints_pkey/);

    const single = await freshDb();
    try {
      await ensureChainSetup(single.db, cfg);
      await commitBatch(single.db, cfg, batch);
      expect(await counts()).toEqual(await counts(single.db));
    } finally {
      await single.drop();
    }
  });

  it('getLogs that rejects ranges > 5 blocks is handled by halving; all blocks end up indexed', async () => {
    const holders = await populate();
    await chain.mine(7);
    const head = await chain.client.getBlockNumber();
    const asked: bigint[] = [];
    const picky = wrap({
      getLogs: (async (args: { fromBlock: bigint; toBlock: bigint }) => {
        const size = args.toBlock - args.fromBlock + 1n;
        asked.push(size);
        if (size > 5n) throw new Error('query exceeds max block range 5');
        return chain.client.getLogs(args as never);
      }) as unknown as PublicClient['getLogs'],
    });
    const res = await sync({ logRangeSize: 16n }, { client: picky });
    expect(asked.slice(0, 3)).toEqual([16n, 8n, 4n]);
    expect(res.toBlock).toBe(head);
    const cps = await checkpoints();
    expect(cps[0]!.from).toBe(chain.addresses.deploymentBlock);
    for (let i = 1; i < cps.length; i += 1) expect(cps[i]!.from).toBe(cps[i - 1]!.to + 1n);
    for (const cp of cps) expect(cp.to - cp.from + 1n <= 5n).toBe(true);
    expect(cps.at(-1)!.to).toBe(head);
    for (const w of holders) {
      const total = (await ledgerBalance('HOLDER_AVAILABLE', w)) + (await ledgerBalance('HOLDER_FROZEN', w));
      expect(total).toBe(await chain.balanceOf(w));
    }
  });

  it('a getLogs error on a single-block range is rethrown, with nothing committed for that range', async () => {
    const broken = wrap({ getLogs: (async () => Promise.reject(new Error('rpc down'))) as unknown as PublicClient['getLogs'] });
    await expect(sync({ logRangeSize: 8n }, { client: broken })).rejects.toThrow('rpc down');
    expect(await checkpoints()).toEqual([]);
  });

  it('a removed log fails closed with RemovedLogError', async () => {
    await populate();
    const removed = wrap({
      getLogs: (async (args: never) => (await chain.client.getLogs(args)).map((l: Log, i: number) => (i === 0 ? { ...l, removed: true } : l))) as unknown as PublicClient['getLogs'],
    });
    await expect(sync({}, { client: removed })).rejects.toBeInstanceOf(RemovedLogError);
    expect(await checkpoints()).toEqual([]);
  });

  it('a log outside the requested range fails closed', async () => {
    await populate();
    const stray = wrap({
      getLogs: (async (args: never) => (await chain.client.getLogs(args)).map((l: Log) => ({ ...l, blockNumber: 10n ** 9n }))) as unknown as PublicClient['getLogs'],
    });
    await expect(sync({}, { client: stray })).rejects.toBeInstanceOf(RpcResponseError);
    expect(await checkpoints()).toEqual([]);
  });

  it('head behind last checkpoint returns NOTHING_TO_DO with no new checkpoint row', async () => {
    await populate();
    await sync();
    const head = await chain.client.getBlockNumber();
    const before = await checkpoints();
    const lagging = wrap({ getBlockNumber: async () => head - 3n });
    expect((await sync({}, { client: lagging })).skipped).toBe('NOTHING_TO_DO');
    expect(await checkpoints()).toEqual(before);
  });

  it('START_BLOCK ahead of head returns NOTHING_TO_DO', async () => {
    const head = await chain.client.getBlockNumber();
    expect((await sync({ startBlock: head + 100n })).skipped).toBe('NOTHING_TO_DO');
    expect(await checkpoints()).toEqual([]);
  });

  it('a chain_config start_block different from START_BLOCK throws ConfigMismatchError', async () => {
    await sync();
    await expect(sync({ startBlock: chain.addresses.deploymentBlock + 1n })).rejects.toBeInstanceOf(ConfigMismatchError);
  });

  it('FINALITY_DEPTH = 2 leaves the last two blocks unindexed', async () => {
    await populate();
    const [a] = chain.holders as [(typeof chain.holders)[0]];
    const late = await chain.mint(a.address, 5n * E6); // the head block
    await chain.mine(1);
    const head = await chain.client.getBlockNumber();
    expect(late.blockNumber).toBe(head - 1n);
    const res = await sync({ finalityDepth: 2n });
    expect(res.toBlock).toBe(head - 2n);
    const mints = await t.db.query("SELECT 1 FROM journal_entries WHERE entry_type = 'MINT'");
    expect(mints.rows).toHaveLength(1); // the populate() mint only
  });

  it('after a reorg past the last checkpoint, the next run throws ReorgDetectedError', async () => {
    const [a] = await populate();
    const snap = await chain.snapshot();
    await chain.mine(5);
    await sync({ finalityDepth: 2n });
    const before = await counts();
    await chain.revert(snap); // drop the five blocks, then build a different, longer branch
    await chain.mint(a, 1n * E6);
    await chain.mine(8);
    await expect(sync({ finalityDepth: 2n })).rejects.toBeInstanceOf(ReorgDetectedError);
    expect(await counts()).toEqual(before);
  });
});

describe('withChainLock', () => {
  it('a held chain lock makes runSync return LOCKED, and is free again afterwards', async () => {
    const cfg = chain.cfg();
    const held = await withChainLock(t.other(), cfg.chainId, async () => sync());
    expect(held).toEqual({ locked: true, result: { fromBlock: null, toBlock: null, batches: 0, entriesWritten: 0, skipped: 'LOCKED' } });
    expect((await sync()).skipped).toBeNull();
  });
});
