import type { Config } from '@arc-dvp/core';
import { getAddress, type Address } from 'viem';
const NO_CODE = getAddress('0x00000000000000000000000000000000000dead1');
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  adjustmentHash,
  ChainLockedError,
  InvalidSignatureError,
  LedgerChangedSinceMatchError,
  MainnetRefusedError,
  NotAuthorizedError,
  prepareResolution,
  NoCheckpointError,
  NothingToResolveError,
  resolutionToSign,
  resolveBreak,
  simulateBreak,
  StaleSnapshotError,
  UnknownHolderError,
  ZERO_HASH,
} from '../src/break.js';
import { readGate } from '../src/gate.js';
import { classifyTransaction } from '../src/classify.js';
import { runReconcile, runSync, withChainLock, type ChainEventRow, type ClassifiedTx, type ReconResult } from '../src/index.js';
import { accounts, freshDb, startChain, type TestChain, type TestDb } from './harness.js';

const E6 = 10n ** 6n;
const issuer = accounts[2]!;
let chain: TestChain;
let base: `0x${string}`;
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

const deps = (over: Partial<Config> = {}) => ({ db: t.db, cfg: chain.cfg(over), client: chain.client });
const sync = (classify?: (e: ChainEventRow[], c: Config) => ClassifiedTx) =>
  runSync({ db: t.db, client: chain.client, cfg: chain.cfg(), runId: 'break-test', classify });
async function reconcile(): Promise<ReconResult> {
  const r = await runReconcile({ db: t.db, cfg: chain.cfg(), runId: 'break-test' });
  if (!('snapshotId' in r)) throw new Error(`reconcile skipped: ${r.skipped}`);
  return r;
}
async function count(table: string): Promise<number> {
  const r = await t.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
  return Number(r.rows[0]!.n);
}
async function lastCheckpoint(): Promise<bigint> {
  const r = await t.db.query<{ to_block: string }>('SELECT to_block FROM indexer_checkpoints ORDER BY to_block DESC LIMIT 1');
  return BigInt(r.rows[0]!.to_block);
}
async function populate(): Promise<[Address, Address]> {
  const [a, b] = chain.holders as [(typeof chain.holders)[0], (typeof chain.holders)[0]];
  await chain.registerIdentity(a.address);
  await chain.registerIdentity(b.address);
  await chain.mint(a.address, 1000n * E6);
  await chain.transfer(a, b.address, 10n * E6);
  return [a.address, b.address];
}
async function accountId(cls: string, wallet: Address | null, block: bigint): Promise<string> {
  const w = wallet === null ? null : Buffer.from(wallet.slice(2), 'hex');
  await t.db.query(
    `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block) VALUES ($1, 1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [String(chain.chainId), cls, w, block.toString()],
  );
  const r = await t.db.query<{ account_id: string }>(
    'SELECT account_id FROM ledger_accounts WHERE chain_id = $1 AND asset_id = 1 AND class = $2 AND wallet IS NOT DISTINCT FROM $3::bytea',
    [String(chain.chainId), cls, w],
  );
  return r.rows[0]!.account_id;
}
/** A MANUAL tTBILL adjustment written directly (as an operator with database access could), not linked to anything. */
async function manualAdjustment(from: { cls: string; wallet: Address | null }, to: { cls: string; wallet: Address | null }, amount: bigint, block: bigint, memo: string) {
  const debit = await accountId(from.cls, from.wallet, block);
  const credit = await accountId(to.cls, to.wallet, block);
  await t.db.tx(async (c) => {
    const e = await c.query<{ entry_id: string }>(
      `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, memo) VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, $3) RETURNING entry_id`,
      [String(chain.chainId), block.toString(), memo],
    );
    const ins = 'INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, 1, $3, $4)';
    await c.query(ins, [e.rows[0]!.entry_id, debit, 'DEBIT', amount.toString()]);
    await c.query(ins, [e.rows[0]!.entry_id, credit, 'CREDIT', amount.toString()]);
  });
}
/** Holds the chain lock from another pool until the returned release() is called. */
async function holdLock(): Promise<() => Promise<void>> {
  const other = t.other();
  let entered!: () => void;
  let release!: () => void;
  const inside = new Promise<void>((r) => (entered = r));
  const hold = new Promise<void>((r) => (release = r));
  const holder = withChainLock(other, chain.chainId, async () => {
    entered();
    await hold;
  });
  await inside;
  return async () => {
    release();
    await holder;
  };
}

describe('simulateBreak', () => {
  it('posts DR HOLDER_AVAILABLE(holder) / CR SUSPENSE in TTBILL, memo simulate-break, at the latest checkpoint block', async () => {
    const [a] = await populate();
    await sync();
    const B = await lastCheckpoint();
    const { entryId } = await simulateBreak(deps(), { holder: a, amount: 3n });
    const e = await t.db.query<{ source: string; entry_type: string; block_number: string; memo: string; reverses_entry_id: string | null; tx_hash: Buffer | null }>(
      'SELECT source, entry_type, block_number, memo, reverses_entry_id, tx_hash FROM journal_entries WHERE entry_id = $1',
      [entryId.toString()],
    );
    expect(e.rows).toEqual([{ source: 'MANUAL', entry_type: 'ADJUSTMENT', block_number: B.toString(), memo: 'simulate-break', reverses_entry_id: null, tx_hash: null }]);
    const p = await t.db.query<{ class: string; wallet: Buffer | null; code: string; direction: string; amount: string }>(
      `SELECT la.class, la.wallet, a.code, jp.direction, jp.amount::text AS amount
         FROM journal_postings jp JOIN ledger_accounts la ON la.account_id = jp.account_id JOIN assets a ON a.asset_id = jp.asset_id
        WHERE jp.entry_id = $1 ORDER BY jp.posting_id`,
      [entryId.toString()],
    );
    expect(p.rows.map((r) => ({ ...r, wallet: r.wallet === null ? null : getAddress(`0x${r.wallet.toString('hex')}`) }))).toEqual([
      { class: 'HOLDER_AVAILABLE', wallet: a, code: 'TTBILL', direction: 'DEBIT', amount: '3' },
      { class: 'SUSPENSE', wallet: null, code: 'TTBILL', direction: 'CREDIT', amount: '3' },
    ]);
  });

  it('no checkpoint -> NoCheckpointError, nothing written', async () => {
    const [a] = await populate();
    await expect(simulateBreak(deps(), { holder: a, amount: 1n })).rejects.toBeInstanceOf(NoCheckpointError);
    expect(await count('journal_entries')).toBe(0);
  });

  it('a holder without a HOLDER_AVAILABLE account -> UnknownHolderError; no account is created', async () => {
    await populate();
    await sync();
    const accountsBefore = await count('ledger_accounts');
    const entriesBefore = await count('journal_entries');
    await expect(simulateBreak(deps(), { holder: chain.holders[4]!.address, amount: 1n })).rejects.toBeInstanceOf(UnknownHolderError);
    expect(await count('ledger_accounts')).toBe(accountsBefore);
    expect(await count('journal_entries')).toBe(entriesBefore);
  });

  it('refuses Arc mainnet (chain id 5042) unless allowMainnet is passed', async () => {
    const [a] = await populate();
    await sync();
    await expect(simulateBreak(deps({ chainId: 5042 }), { holder: a, amount: 1n })).rejects.toBeInstanceOf(MainnetRefusedError);
    // With the explicit flag the guard is passed (this database has no chain 5042 checkpoint).
    await expect(simulateBreak(deps({ chainId: 5042 }), { holder: a, amount: 1n, allowMainnet: true })).rejects.toBeInstanceOf(NoCheckpointError);
  });

  it('lock held -> ChainLockedError without waiting, nothing written', async () => {
    const [a] = await populate();
    await sync();
    const before = await count('journal_entries');
    const release = await holdLock();
    try {
      await expect(simulateBreak(deps(), { holder: a, amount: 1n })).rejects.toBeInstanceOf(ChainLockedError);
    } finally {
      await release();
    }
    expect(await count('journal_entries')).toBe(before);
  });
});

describe('resolveBreak', () => {
  it('no snapshot or latest snapshot MATCH -> NothingToResolveError', async () => {
    await populate();
    await sync();
    await expect(resolutionToSign(deps(), { snapshotId: 1n, note: 'n' })).rejects.toBeInstanceOf(NothingToResolveError);
    const r = await reconcile();
    expect(r.status).toBe('MATCH');
    await expect(resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' })).rejects.toBeInstanceOf(NothingToResolveError);
  });

  it('a snapshot id that is not the latest BREAK -> StaleSnapshotError', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const first = await reconcile();
    const second = await reconcile();
    await expect(resolutionToSign(deps(), { snapshotId: first.snapshotId, note: 'n' })).rejects.toBeInstanceOf(StaleSnapshotError);
    const td = await resolutionToSign(deps(), { snapshotId: second.snapshotId, note: 'n' });
    const signature = await issuer.signTypedData(td);
    await expect(resolveBreak(deps(), { snapshotId: first.snapshotId, note: 'n', signature })).rejects.toBeInstanceOf(StaleSnapshotError);
    expect(await count('recon_resolutions')).toBe(0);
  });

  it('typed data to sign carries the hash of the reversing postings', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 2n });
    const r = await reconcile();
    const td = await resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' });
    expect(td.message).toEqual({
      snapshotId: r.snapshotId,
      note: 'n',
      adjustmentHash: adjustmentHash([
        { account: { asset: 'TTBILL', class: 'HOLDER_AVAILABLE', wallet: a }, direction: 'CREDIT', amount: 2n },
        { account: { asset: 'TTBILL', class: 'SUSPENSE', wallet: null }, direction: 'DEBIT', amount: 2n },
      ]),
    });
  });

  it('a malformed signature -> InvalidSignatureError, nothing written', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const entries = await count('journal_entries');
    await expect(resolveBreak(deps(), { snapshotId: r.snapshotId, note: 'n', signature: `0x${'00'.repeat(65)}` })).rejects.toBeInstanceOf(InvalidSignatureError);
    expect(await count('journal_entries')).toBe(entries);
    expect(await count('recon_resolutions')).toBe(0);
  });

  it('no unreversed adjustment: no entry written, adjusting_entry_id NULL, adjustment_hash = 32 zero bytes', async () => {
    // A BREAK that no MANUAL entry explains: the indexer drops the MINT (a classifier fault).
    await populate();
    const dropMints = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      const out = classifyTransaction(e, c);
      return { ...out, entries: out.entries.filter((x) => x.entryType !== 'MINT') };
    };
    await sync(dropMints);
    const r = await reconcile();
    expect(r.status).toBe('BREAK');
    const td = await resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 're-indexed' });
    expect(td.message.adjustmentHash).toBe(ZERO_HASH);
    const entries = await count('journal_entries');
    const out = await resolveBreak(deps(), { snapshotId: r.snapshotId, note: 're-indexed', signature: await issuer.signTypedData(td) });
    expect(out.adjustingEntryId).toBeNull();
    expect(await count('journal_entries')).toBe(entries);
    const row = await t.db.query<{ adjusting_entry_id: string | null; adjustment_hash: Buffer }>(
      'SELECT adjusting_entry_id, adjustment_hash FROM recon_resolutions WHERE resolution_id = $1',
      [out.resolutionId.toString()],
    );
    expect(row.rows[0]!.adjusting_entry_id).toBeNull();
    expect(row.rows[0]!.adjustment_hash.equals(Buffer.alloc(32))).toBe(true);
  });

  it('a BREAK cured without adjustment and followed by MATCH: gate CLOSED (unresolved BREAK), resolvable with zero adjustments, then OPEN without another reconcile', async () => {
    const [a] = await populate();
    await sync();
    const { entryId, blockNumber } = await simulateBreak(deps(), { holder: a, amount: 1n });
    const broken = await reconcile();
    expect(broken.status).toBe('BREAK');
    // Cure the ledger outside resolve-break: a reversing MANUAL entry written directly.
    await t.db.tx(async (c) => {
      const e = await c.query<{ entry_id: string }>(
        `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, reverses_entry_id, memo)
         VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, $3, 'manual cure') RETURNING entry_id`,
        [String(chain.chainId), blockNumber.toString(), entryId.toString()],
      );
      await c.query(
        `INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount)
         SELECT $1, account_id, asset_id, CASE direction WHEN 'DEBIT' THEN 'CREDIT'::posting_direction ELSE 'DEBIT'::posting_direction END, amount
           FROM journal_postings WHERE entry_id = $2`,
        [e.rows[0]!.entry_id, entryId.toString()],
      );
    });
    expect((await reconcile()).status).toBe('MATCH');
    const gate = async () => readGate(t.db, chain.cfg(), await chain.client.getBlockNumber());
    expect(await gate()).toEqual({ open: false, reason: `unresolved BREAK (id ${broken.snapshotId})` });

    const td = await resolutionToSign(deps(), { snapshotId: broken.snapshotId, note: 'cured by a direct reversal' });
    expect(td.message.adjustmentHash).toBe(ZERO_HASH);
    const entries = await count('journal_entries');
    const signature = await issuer.signTypedData(td);
    const out = await resolveBreak(deps(), { snapshotId: broken.snapshotId, note: 'cured by a direct reversal', signature });
    expect(out.adjustingEntryId).toBeNull();
    expect(await count('journal_entries')).toBe(entries);
    const row = await t.db.query<{ adjusting_entry_id: string | null; adjustment_hash: Buffer }>(
      'SELECT adjusting_entry_id, adjustment_hash FROM recon_resolutions WHERE resolution_id = $1',
      [out.resolutionId.toString()],
    );
    expect(row.rows[0]!.adjusting_entry_id).toBeNull();
    expect(row.rows[0]!.adjustment_hash.equals(Buffer.alloc(32))).toBe(true);
    expect(await gate()).toEqual({ open: true });

    // Resolving the same BREAK again: nothing to resolve.
    await expect(resolutionToSign(deps(), { snapshotId: broken.snapshotId, note: 'again' })).rejects.toBeInstanceOf(NothingToResolveError);
    await expect(resolveBreak(deps(), { snapshotId: broken.snapshotId, note: 'cured by a direct reversal', signature })).rejects.toBeInstanceOf(NothingToResolveError);
    expect(await count('recon_resolutions')).toBe(1);
  });

  it('resolving while the latest snapshot is BREAK leaves the gate CLOSED until the next MATCH; a second resolution of it is refused', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const td = await resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' });
    await resolveBreak(deps(), { snapshotId: r.snapshotId, note: 'n', signature: await issuer.signTypedData(td) });
    const gate = async () => readGate(t.db, chain.cfg(), await chain.client.getBlockNumber());
    expect(await gate()).toEqual({ open: false, reason: `latest snapshot is BREAK (id ${r.snapshotId}, block ${r.block})` });
    await expect(resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' })).rejects.toBeInstanceOf(NothingToResolveError);
    expect((await reconcile()).status).toBe('MATCH');
    expect(await gate()).toEqual({ open: true });
  });

  it('BREAK cured by an UNLINKED manual adjustment, then MATCH: resolve is an attestation only (no journal entry), gate OPEN, next reconcile still MATCH', async () => {
    // A classifier fault drops the a -> b TRANSFER; an operator cures it with an unlinked MANUAL adjustment Z.
    const [a, b] = await populate();
    const dropTransfers = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      const out = classifyTransaction(e, c);
      return { ...out, entries: out.entries.filter((x) => x.entryType !== 'TRANSFER') };
    };
    await sync(dropTransfers);
    const broken = await reconcile();
    expect(broken.status).toBe('BREAK');
    const B = await lastCheckpoint();
    await manualAdjustment({ cls: 'HOLDER_AVAILABLE', wallet: a }, { cls: 'HOLDER_AVAILABLE', wallet: b }, 10n * E6, B, 'operator cure: missing transfer');
    const cured = await reconcile();
    expect(cured.status).toBe('MATCH');

    const { plan, typedData } = await prepareResolution(deps(), { snapshotId: broken.snapshotId, note: 'cured' });
    expect(plan.mode).toBe('ATTESTATION');
    expect(plan.reversals).toEqual([]);
    expect(plan.reason).toContain(`MATCH snapshot ${cured.snapshotId}`);
    expect(plan.target).toEqual({ snapshotId: broken.snapshotId, block: broken.block });
    expect(typedData.message.adjustmentHash).toBe(ZERO_HASH);

    const entries = await count('journal_entries');
    const out = await resolveBreak(deps(), { snapshotId: broken.snapshotId, note: 'cured', signature: await issuer.signTypedData(typedData) });
    expect(out.adjustingEntryId).toBeNull();
    expect(await count('journal_entries')).toBe(entries);
    expect(await readGate(t.db, chain.cfg(), await chain.client.getBlockNumber())).toEqual({ open: true });
    expect((await reconcile()).status).toBe('MATCH');
  });

  it('BREAK -> MATCH -> another manual adjustment: attestation is refused (reconcile first), nothing written', async () => {
    const [a, b] = await populate();
    const dropTransfers = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      const out = classifyTransaction(e, c);
      return { ...out, entries: out.entries.filter((x) => x.entryType !== 'TRANSFER') };
    };
    await sync(dropTransfers);
    const broken = await reconcile();
    expect(broken.status).toBe('BREAK');
    const B = await lastCheckpoint();
    await manualAdjustment({ cls: 'HOLDER_AVAILABLE', wallet: a }, { cls: 'HOLDER_AVAILABLE', wallet: b }, 10n * E6, B, 'operator cure: missing transfer');
    expect((await reconcile()).status).toBe('MATCH');
    // A further adjustment after the MATCH: the ledger no longer agrees with the chain, unseen by any reconcile.
    await manualAdjustment({ cls: 'HOLDER_AVAILABLE', wallet: a }, { cls: 'HOLDER_AVAILABLE', wallet: b }, 1n, B, 'operator slip');
    const slip = (await t.db.query<{ id: string }>(`SELECT max(entry_id)::text AS id FROM journal_entries WHERE source = 'MANUAL'`)).rows[0]!.id;

    await expect(prepareResolution(deps(), { snapshotId: broken.snapshotId, note: 'cured' })).rejects.toBeInstanceOf(LedgerChangedSinceMatchError);
    // A signature over the attestation typed data (as it would have been before the slip) is refused too.
    const { resolutionTypedData } = await import('../src/break.js');
    const td = resolutionTypedData(chain.cfg(), { snapshotId: broken.snapshotId, note: 'cured', adjustmentHash: ZERO_HASH });
    const entries = await count('journal_entries');
    await expect(
      resolveBreak(deps(), { snapshotId: broken.snapshotId, note: 'cured', signature: await issuer.signTypedData(td) }),
    ).rejects.toThrow(/reconcile first/);
    expect(await count('journal_entries')).toBe(entries);
    expect(await count('recon_resolutions')).toBe(0);
    expect(await readGate(t.db, chain.cfg(), await chain.client.getBlockNumber())).toEqual({
      open: false,
      reason: `unresolved BREAK (id ${broken.snapshotId})`,
    });
    // After the next reconcile the slip is a BREAK of its own, resolved by reversal.
    const again = await reconcile();
    expect(again.status).toBe('BREAK');
    const plan = (await prepareResolution(deps(), { snapshotId: again.snapshotId, note: 'reverse' })).plan;
    expect(plan.mode).toBe('REVERSAL');
    expect(plan.reversals.map((r) => r.reverses.toString())).toContain(slip);
  });

  it('a reversal leaves an earlier cure that a MATCH vouched for in place: only adjustments newer than the last MATCH are reversed', async () => {
    // BREAK 1 is cured by an unlinked MANUAL adjustment and attested after a MATCH. Reversing that cure
    // when a later, unrelated break is resolved would break the ledger again.
    const [a, b] = await populate();
    const dropTransfers = (e: ChainEventRow[], c: Config): ClassifiedTx => {
      const out = classifyTransaction(e, c);
      return { ...out, entries: out.entries.filter((x) => x.entryType !== 'TRANSFER') };
    };
    await sync(dropTransfers);
    const first = await reconcile();
    expect(first.status).toBe('BREAK');
    await manualAdjustment({ cls: 'HOLDER_AVAILABLE', wallet: a }, { cls: 'HOLDER_AVAILABLE', wallet: b }, 10n * E6, await lastCheckpoint(), 'operator cure: missing transfer');
    expect((await reconcile()).status).toBe('MATCH');
    const attest = await resolutionToSign(deps(), { snapshotId: first.snapshotId, note: 'cured' });
    await resolveBreak(deps(), { snapshotId: first.snapshotId, note: 'cured', signature: await issuer.signTypedData(attest) });

    const { entryId } = await simulateBreak(deps(), { holder: a, amount: 1n });
    const second = await reconcile();
    expect(second.status).toBe('BREAK');
    const { plan, typedData } = await prepareResolution(deps(), { snapshotId: second.snapshotId, note: 'reverse' });
    expect(plan.mode).toBe('REVERSAL');
    expect(plan.reversals.map((r) => [r.reverses, r.memo])).toEqual([[entryId, 'simulate-break']]);
    await resolveBreak(deps(), { snapshotId: second.snapshotId, note: 'reverse', signature: await issuer.signTypedData(typedData) });
    expect((await reconcile()).status).toBe('MATCH');
    expect(await readGate(t.db, chain.cfg(), await chain.client.getBlockNumber())).toEqual({ open: true });
  });

  it('gate is CLOSED between simulate-break and the next reconcile (manual entry newer than the last MATCH)', async () => {
    const [a] = await populate();
    await sync();
    expect((await reconcile()).status).toBe('MATCH');
    const gate = async () => readGate(t.db, chain.cfg(), await chain.client.getBlockNumber());
    expect(await gate()).toEqual({ open: true });
    const { entryId } = await simulateBreak(deps(), { holder: a, amount: 1n });
    expect(await gate()).toEqual({ open: false, reason: `ledger changed since last MATCH (manual entry ${entryId})` });
    const view = await t.db.query<{ state: string }>('SELECT state FROM settlement_gate WHERE chain_id = $1', [String(chain.chainId)]);
    expect(view.rows[0]!.state).toBe('CLOSED');
  });

  it('BREAK then ERROR: the plan still reverses, the gate stays CLOSED until a MATCH', async () => {
    const [a] = await populate();
    await sync();
    const { entryId } = await simulateBreak(deps(), { holder: a, amount: 1n });
    const broken = await reconcile();
    const err = await runReconcile({ db: t.db, cfg: chain.cfg({ rpcUrls: ['http://127.0.0.1:1'] }), runId: 'break-test' });
    expect(err).toMatchObject({ status: 'ERROR' });
    const { plan, typedData } = await prepareResolution(deps(), { snapshotId: broken.snapshotId, note: 'n' });
    expect(plan.mode).toBe('REVERSAL');
    expect(plan.reversals.map((r) => [r.reverses, r.memo])).toEqual([[entryId, 'simulate-break']]);
    const out = await resolveBreak(deps(), { snapshotId: broken.snapshotId, note: 'n', signature: await issuer.signTypedData(typedData) });
    expect(out.adjustingEntryId).not.toBeNull();
    const gate = async () => readGate(t.db, chain.cfg(), await chain.client.getBlockNumber());
    expect((await gate()).open).toBe(false);
    expect((await reconcile()).status).toBe('MATCH');
    expect(await gate()).toEqual({ open: true });
  });

  it('resolveBreak reports the plan through onPlan before writing', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const td = await resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' });
    const seen: string[] = [];
    await resolveBreak({ ...deps(), onPlan: (p) => seen.push(`${p.mode}:${p.reversals.length}`) }, { snapshotId: r.snapshotId, note: 'n', signature: await issuer.signTypedData(td) });
    expect(seen).toEqual(['REVERSAL:1']);
  });

  it('a new MANUAL adjustment between print and submit: rejected, nothing written', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const signature = await issuer.signTypedData(await resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' }));
    await simulateBreak(deps(), { holder: a, amount: 2n });
    const entries = await count('journal_entries');
    const postings = await count('journal_postings');
    await expect(resolveBreak(deps(), { snapshotId: r.snapshotId, note: 'n', signature })).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(await count('journal_entries')).toBe(entries);
    expect(await count('journal_postings')).toBe(postings);
    expect(await count('recon_resolutions')).toBe(0);
  });

  it('a signature made for a different role registry is rejected', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const elsewhere = await resolutionToSign(deps({ roleRegistry: NO_CODE }), { snapshotId: r.snapshotId, note: 'n' });
    expect(elsewhere.domain?.verifyingContract).toBe(NO_CODE);
    await expect(resolveBreak(deps(), { snapshotId: r.snapshotId, note: 'n', signature: await issuer.signTypedData(elsewhere) })).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(await count('recon_resolutions')).toBe(0);
  });

  it('a failing hasRole read (role registry address with no code) writes nothing', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const td = await resolutionToSign(deps({ roleRegistry: NO_CODE }), { snapshotId: r.snapshotId, note: 'n' });
    const entries = await count('journal_entries');
    await expect(resolveBreak(deps({ roleRegistry: NO_CODE }), { snapshotId: r.snapshotId, note: 'n', signature: await issuer.signTypedData(td) })).rejects.toThrow();
    expect(await count('journal_entries')).toBe(entries);
    expect(await count('recon_resolutions')).toBe(0);
  });

  it('lock held -> ChainLockedError, nothing written', async () => {
    const [a] = await populate();
    await sync();
    await simulateBreak(deps(), { holder: a, amount: 1n });
    const r = await reconcile();
    const signature = await issuer.signTypedData(await resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' }));
    const release = await holdLock();
    try {
      await expect(resolutionToSign(deps(), { snapshotId: r.snapshotId, note: 'n' })).rejects.toBeInstanceOf(ChainLockedError);
      await expect(resolveBreak(deps(), { snapshotId: r.snapshotId, note: 'n', signature })).rejects.toBeInstanceOf(ChainLockedError);
    } finally {
      await release();
    }
    expect(await count('recon_resolutions')).toBe(0);
  });
});
