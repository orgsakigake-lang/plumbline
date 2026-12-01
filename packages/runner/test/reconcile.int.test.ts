import { redactRpcUrl, type Config } from '@arc-dvp/core';
import type { Db } from '@arc-dvp/ledger';
import {
  createPublicClient,
  createWalletClient,
  custom,
  getAddress,
  http,
  parseAbi,
  type Address,
  type EIP1193RequestFn,
  type Hex,
  type PublicClient,
} from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runReconcile, runSync, withChainLock, type ChainEventRow, type ClassifiedTx, type ReconResult } from '../src/index.js';
import { classifyTransaction } from '../src/classify.js';
import { accounts, freshDb, startChain, type TestChain, type TestDb } from './harness.js';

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
  await chain.revert(base);
  base = await chain.snapshot();
  t = await freshDb();
});
afterEach(async () => {
  await t?.drop();
});

type Client = { client: PublicClient; endpoint: string };
const local = (): Client[] => [{ client: chain.client, endpoint: redactRpcUrl(chain.rpcUrl) }];

const sync = (over: Partial<Config> = {}, classify?: (e: ChainEventRow[], c: Config) => ClassifiedTx) =>
  runSync({ db: t.db, client: chain.client, cfg: chain.cfg(over), runId: 'sync-test', classify });

async function reconcile(opts: { over?: Partial<Config>; clients?: Client[]; db?: Db } = {}): Promise<ReconResult> {
  const r = await runReconcile({ db: opts.db ?? t.db, cfg: chain.cfg(opts.over), runId: 'recon-test', clients: opts.clients ?? local() });
  if (!('snapshotId' in r)) throw new Error(`reconcile skipped: ${r.skipped}`);
  return r;
}

interface SnapshotRow {
  snapshot_id: string;
  chain_id: string;
  block_number: string;
  block_hash: Buffer | null;
  status: string;
  onchain_total_supply: string | null;
  ledger_total_supply: string | null;
  holders_checked: number;
  checks: Record<string, { ok: boolean; checked?: number; warnings?: string[] }>;
  diff_payload: {
    block: string;
    blockHash?: string;
    diffs?: { check: string; wallet?: string; field: string; onchain: string | null; ledger: string | null }[];
    error?: { kind: string; message: string };
  } | null;
  rpc_endpoint: string;
  run_id: string;
}
async function snapshot(id: bigint): Promise<SnapshotRow> {
  const r = await t.db.query<SnapshotRow>('SELECT * FROM recon_snapshots WHERE snapshot_id = $1', [id.toString()]);
  return r.rows[0]!;
}
async function gate(): Promise<string> {
  const r = await t.db.query<{ state: string }>('SELECT state FROM settlement_gate WHERE chain_id = $1', [String(chain.chainId)]);
  return r.rows[0]!.state;
}
async function lastCheckpoint(): Promise<{ block: bigint; hash: Hex }> {
  const r = await t.db.query<{ to_block: string; to_block_hash: Buffer }>(
    'SELECT to_block, to_block_hash FROM indexer_checkpoints ORDER BY to_block DESC LIMIT 1',
  );
  return { block: BigInt(r.rows[0]!.to_block), hash: `0x${r.rows[0]!.to_block_hash.toString('hex')}` };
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

const bytes = (a: Address): Buffer => Buffer.from(a.slice(2), 'hex');

async function accountId(cls: string, wallet: Address | null, block: bigint): Promise<string> {
  await t.db.query(
    `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block) VALUES ($1, 1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [String(chain.chainId), cls, wallet === null ? null : bytes(wallet), block.toString()],
  );
  const r = await t.db.query<{ account_id: string }>(
    'SELECT account_id FROM ledger_accounts WHERE chain_id = $1 AND asset_id = 1 AND class = $2 AND wallet IS NOT DISTINCT FROM $3::bytea',
    [String(chain.chainId), cls, wallet === null ? null : bytes(wallet)],
  );
  return r.rows[0]!.account_id;
}

/** A balanced MANUAL ADJUSTMENT of tTBILL at block `block`: DEBIT `from` / CREDIT `to` (holder classes are credit-normal). */
async function adjust(from: { cls: string; wallet: Address | null }, to: { cls: string; wallet: Address | null }, amount: bigint, block: bigint) {
  const debit = await accountId(from.cls, from.wallet, block);
  const credit = await accountId(to.cls, to.wallet, block);
  await t.db.tx(async (c) => {
    const e = await c.query<{ entry_id: string }>(
      `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, memo) VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, 'test adjustment') RETURNING entry_id`,
      [String(chain.chainId), block.toString()],
    );
    const id = e.rows[0]!.entry_id;
    await c.query(`INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, 1, 'DEBIT', $3)`, [id, debit, amount.toString()]);
    await c.query(`INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, 1, 'CREDIT', $3)`, [id, credit, amount.toString()]);
  });
}

/** A client whose every request is answered by `request` (and a transport-level call log). */
function stubClient(request: EIP1193RequestFn): PublicClient {
  return createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) as PublicClient;
}

describe('runReconcile', () => {
  it('MATCH after a mixed history: holders_checked = number of holder wallets, onchain_total_supply == ledger_total_supply', async () => {
    const holders = await populate();
    await sync();
    const B = (await lastCheckpoint()).block;
    const r = await reconcile();
    expect(r).toMatchObject({ status: 'MATCH', block: B, warnings: [] });
    const s = await snapshot(r.snapshotId);
    expect(s.status).toBe('MATCH');
    expect(s.block_number).toBe(B.toString());
    expect(`0x${s.block_hash!.toString('hex')}`).toBe((await lastCheckpoint()).hash);
    expect(s.holders_checked).toBe(holders.length);
    expect(s.onchain_total_supply).toBe((await chain.totalSupply()).toString());
    expect(s.onchain_total_supply).toBe(s.ledger_total_supply);
    expect(s.checks).toEqual({
      totalSupply: { ok: true },
      holders: { ok: true, checked: holders.length },
      settlementContract: { ok: true, warnings: [] },
      settlements: { ok: true },
      trialBalance: { ok: true },
      noNegativeBalances: { ok: true },
    });
    expect(s.rpc_endpoint).toBe(redactRpcUrl(chain.rpcUrl));
    expect(s.run_id).toBe('recon-test');
    expect(await gate()).toBe('OPEN');
  });

  it('BREAK when a MANUAL adjustment moves 1 unit to SUSPENSE: diff names the wallet, field "balance", onchain and ledger values', async () => {
    const [a] = await populate();
    await sync();
    const B = (await lastCheckpoint()).block;
    await adjust({ cls: 'HOLDER_AVAILABLE', wallet: a }, { cls: 'SUSPENSE', wallet: null }, 1n, B);
    const r = await reconcile();
    expect(r.status).toBe('BREAK');
    const s = await snapshot(r.snapshotId);
    const onchain = await chain.balanceOf(a);
    expect(s.diff_payload!.diffs).toEqual([
      { check: 'holders', wallet: getAddress(a), field: 'balance', onchain: onchain.toString(), ledger: (onchain - 1n).toString() },
    ]);
    expect(s.diff_payload!.block).toBe(B.toString());
    expect(s.diff_payload!.blockHash).toBe((await lastCheckpoint()).hash);
    expect(s.checks['holders']).toEqual({ ok: false, checked: 3 });
    expect(s.checks['totalSupply']).toEqual({ ok: true });
    expect(s.checks['trialBalance']).toEqual({ ok: true });
    expect(s.onchain_total_supply).toBe(s.ledger_total_supply);
    expect(await gate()).toBe('CLOSED');
  });

  it('BREAK on frozen mismatch (adjustment AVAILABLE -> FROZEN of one wallet: balance matches, field "frozen" differs)', async () => {
    const [, b] = await populate();
    await sync();
    const B = (await lastCheckpoint()).block;
    await adjust({ cls: 'HOLDER_AVAILABLE', wallet: b }, { cls: 'HOLDER_FROZEN', wallet: b }, 1n, B);
    const r = await reconcile();
    expect(r.status).toBe('BREAK');
    const s = await snapshot(r.snapshotId);
    const frozen = await chain.frozenOf(b);
    expect(s.diff_payload!.diffs).toEqual([
      { check: 'holders', wallet: getAddress(b), field: 'frozen', onchain: frozen.toString(), ledger: (frozen + 1n).toString() },
    ]);
  });

  it('an adjustment dated after B is not counted (ledger read is as of B)', async () => {
    const [a] = await populate();
    await sync();
    const B = (await lastCheckpoint()).block;
    await adjust({ cls: 'HOLDER_AVAILABLE', wallet: a }, { cls: 'SUSPENSE', wallet: null }, 1n, B + 1n);
    expect((await reconcile()).status).toBe('MATCH');
  });

  it('reconciles at B even after later blocks changed balances on-chain (no re-sync)', async () => {
    const [a] = await populate();
    await sync();
    const B = (await lastCheckpoint()).block;
    const before = await chain.balanceOf(a);
    await chain.transfer(chain.holders[1]!, a, 5n * E6);
    await chain.mine(3);
    expect(await chain.client.getBlockNumber()).toBeGreaterThan(B);
    expect(await chain.balanceOf(a)).toBe(before + 5n * E6);
    const r = await reconcile();
    expect(r).toMatchObject({ status: 'MATCH', block: B });
  });

  it('donation of MockUSDC to the settlement contract: MATCH with a warning', async () => {
    await populate();
    const usdc = createWalletClient({ account: accounts[0]!, transport: http(chain.rpcUrl) });
    const hash = await usdc.writeContract({
      chain: null,
      address: chain.addresses.usdc,
      abi: parseAbi(['function mint(address to, uint256 amount)']),
      functionName: 'mint',
      args: [chain.addresses.settlement, 1n],
    });
    await chain.client.waitForTransactionReceipt({ hash, pollingInterval: 50 });
    await sync();
    const r = await reconcile();
    expect(r.status).toBe('MATCH');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/USDC/);
    const s = await snapshot(r.snapshotId);
    expect(s.checks['settlementContract']).toEqual({ ok: true, warnings: r.warnings });
    expect(await gate()).toBe('OPEN');
  });

  it('stored block hash differing from chain -> ERROR (check "blockHash"), no balances read', async () => {
    await populate();
    const fork = await chain.snapshot();
    await chain.mine(2);
    await sync();
    const cp = await lastCheckpoint();
    await chain.revert(fork);
    await chain.mint(chain.holders[0]!.address, 1n); // a different block at the same height
    await chain.mine(2);
    const onChain = (await chain.client.getBlock({ blockNumber: cp.block })).hash;
    expect(onChain).not.toBe(cp.hash);
    const r = await reconcile();
    expect(r).toMatchObject({ status: 'ERROR', block: cp.block });
    const s = await snapshot(r.snapshotId);
    expect(s.status).toBe('ERROR');
    expect(`0x${s.block_hash!.toString('hex')}`).toBe(cp.hash);
    expect(s.diff_payload!.diffs).toEqual([{ check: 'blockHash', field: 'blockHash', onchain: onChain, ledger: cp.hash }]);
    expect(s.diff_payload!.error!.kind).toBe('BlockHashMismatch');
    expect(s.onchain_total_supply).toBeNull();
    expect(s.holders_checked).toBe(0);
    expect(Object.values(s.checks).every((c) => c.ok === false)).toBe(true);
    expect(await gate()).toBe('CLOSED');
  });

  it('all RPC endpoints failing -> ERROR snapshot, gate CLOSED', async () => {
    await populate();
    await sync();
    const dead = (port: number): Client => ({
      client: createPublicClient({ transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }) }) as PublicClient,
      endpoint: `http://127.0.0.1:${port}`,
    });
    const r = await reconcile({ clients: [dead(1), dead(9)] });
    expect(r.status).toBe('ERROR');
    const s = await snapshot(r.snapshotId);
    expect(s.status).toBe('ERROR');
    expect(s.diff_payload!.error!.kind).toBeTruthy();
    expect(s.diff_payload!.error!.message).toContain('127.0.0.1:9');
    expect(await gate()).toBe('CLOSED');
  });

  it('a failing first endpoint falls over to the next one', async () => {
    await populate();
    await sync();
    const broken = stubClient(async () => {
      throw new Error('boom');
    });
    const r = await reconcile({ clients: [{ client: broken, endpoint: 'https://broken.example' }, ...local()] });
    expect(r.status).toBe('MATCH');
    expect((await snapshot(r.snapshotId)).rpc_endpoint).toBe(redactRpcUrl(chain.rpcUrl));
  });

  it('a raw error message containing a keyed RPC URL leaves no secret in the stored snapshot', async () => {
    await populate();
    await sync();
    const url = 'https://rpc.example.com/v2/SECRETKEY';
    const leaky = stubClient(async () => {
      throw new Error(`request to ${url} failed: 503`);
    });
    const r = await reconcile({ clients: [{ client: leaky, endpoint: redactRpcUrl(url) }] });
    expect(r.status).toBe('ERROR');
    const s = await snapshot(r.snapshotId);
    expect(JSON.stringify(s)).not.toContain('SECRETKEY');
    expect(JSON.stringify(s)).not.toContain('/v2/');
    expect(s.rpc_endpoint).toBe('https://rpc.example.com');
    expect(s.diff_payload!.error!.message).toContain('https://rpc.example.com');
  });

  it('a multicall sub-call against an address with no code is an ERROR, never MATCH or a zero balance', async () => {
    await populate();
    await sync();
    const noCode = getAddress('0x00000000000000000000000000000000DeaDBeef');
    expect(await chain.client.getCode({ address: noCode })).toBeUndefined();
    const r = await reconcile({ over: { token: noCode } });
    expect(r.status).toBe('ERROR');
    const s = await snapshot(r.snapshotId);
    expect(s.onchain_total_supply).toBeNull();
    expect(s.diff_payload!.error!.kind).toBe('MulticallDecodeError');
  });

  it('a reverting multicall sub-call is an ERROR', async () => {
    await populate();
    await sync();
    // MockUSDC has no getFrozenTokens: pointing the token at it makes that sub-call revert.
    const r = await reconcile({ over: { token: chain.addresses.usdc } });
    expect(r.status).toBe('ERROR');
  });

  it('settlement row with a missing payment entry -> BREAK on check "settlements"', async () => {
    await populate();
    const dropPayment = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      const out = classifyTransaction(e, c);
      return { ...out, entries: out.entries.filter((x) => x.entryType !== 'DVP_PAYMENT') };
    };
    await sync({}, dropPayment);
    const r = await reconcile();
    expect(r.status).toBe('BREAK');
    const s = await snapshot(r.snapshotId);
    const st = await t.db.query<{ settlement_id: Buffer; usdc_amount: string }>('SELECT settlement_id, usdc_amount FROM settlements');
    const id = `0x${st.rows[0]!.settlement_id.toString('hex')}`;
    expect(s.diff_payload!.diffs).toEqual([{ check: 'settlements', settlementId: id, field: 'paymentEntries', onchain: '1', ledger: '0' }]);
    expect(s.checks['settlements']).toEqual({ ok: false });
    expect(s.checks['holders']).toEqual({ ok: true, checked: 3 });
  });

  it('250 holders are read in 200-call multicall chunks (503 calls -> 3 eth_calls to Multicall3)', async () => {
    await sync();
    const B = (await lastCheckpoint()).block;
    for (let i = 0; i < 250; i += 1) {
      const w = getAddress(`0x${(0xa0000n + BigInt(i)).toString(16).padStart(40, '0')}`);
      await accountId('HOLDER_AVAILABLE', w, B);
    }
    const calls: { method: string; params: unknown }[] = [];
    const counting = stubClient((async ({ method, params }: { method: string; params: unknown }) => {
      calls.push({ method, params });
      return chain.client.request({ method, params } as never);
    }) as EIP1193RequestFn);
    const r = await reconcile({ clients: [{ client: counting, endpoint: 'http://counting' }] });
    expect(r.status).toBe('MATCH');
    expect((await snapshot(r.snapshotId)).holders_checked).toBe(250);
    const ethCalls = calls.filter((c) => c.method === 'eth_call');
    expect(ethCalls).toHaveLength(3);
    for (const c of ethCalls) {
      const [req, block] = c.params as [{ to: string }, string];
      expect(getAddress(req.to)).toBe(chain.cfg().multicall3);
      expect(BigInt(block)).toBe(B);
    }
    expect(calls.filter((c) => c.method === 'eth_getBalance')).toHaveLength(1);
  });

  it('no checkpoint -> skipped NO_CHECKPOINT, nothing written', async () => {
    const r = await runReconcile({ db: t.db, cfg: chain.cfg(), runId: 'x', clients: local() });
    expect(r).toEqual({ skipped: 'NO_CHECKPOINT' });
    expect((await t.db.query('SELECT 1 FROM recon_snapshots')).rows).toEqual([]);
  });

  it('a held chain lock -> skipped LOCKED, nothing written', async () => {
    await sync();
    const other = t.other();
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withChainLock(other, chain.chainId, async () => {
      entered();
      await hold;
    });
    await inside;
    const r = await runReconcile({ db: t.db, cfg: chain.cfg(), runId: 'x', clients: local() });
    release();
    await holder;
    expect(r).toEqual({ skipped: 'LOCKED' });
    expect((await t.db.query('SELECT 1 FROM recon_snapshots')).rows).toEqual([]);
  });

  it('without injected clients, builds chain-id verified clients from cfg.rpcUrls (an unreachable endpoint is skipped and noted)', async () => {
    await populate();
    await sync();
    const r = await runReconcile({ db: t.db, cfg: chain.cfg({ rpcUrls: ['http://127.0.0.1:1', chain.rpcUrl] }), runId: 'x' });
    expect(r).toMatchObject({ status: 'MATCH' });
    const res = r as ReconResult;
    expect(res.warnings.some((w) => w.includes('127.0.0.1:1'))).toBe(true);
  });
});
