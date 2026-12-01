/**
 * The reviewer demo (task 14), driven through the public functions: a real DvP is indexed and reconciled,
 * a controlled off-chain discrepancy is injected, the reconciler detects it and the gate closes, and only a
 * resolution signed by the ISSUER_ADMIN_ROLE holder reopens it. scripts/demo-local.sh runs the same
 * sequence through the CLI.
 */
import type { Config } from '@arc-dvp/core';
import { getAddress, type Hex } from 'viem';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotAuthorizedError, resolutionToSign, resolveBreak, simulateBreak } from '../../src/break.js';
import { exitCodeFor } from '../../src/cli.js';
import { readGate } from '../../src/gate.js';
import { runReconcile, runSync, type ReconResult } from '../../src/index.js';
import { accounts, freshDb, startChain, type TestChain, type TestDb } from '../harness.js';

const E6 = 10n ** 6n;
const issuer = accounts[2]!; // Anvil default key #2: ISSUER_ADMIN_ROLE in the harness deployment
const outsider = accounts[8]!; // Anvil default key #8: no role
let chain: TestChain;
let base: Hex;
let t: TestDb;
let cfg: Config;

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
  cfg = chain.cfg();
});
afterEach(async () => {
  await t?.drop();
});

/** The CLI's `run`: sync then reconcile. */
async function run(): Promise<ReconResult> {
  await runSync({ db: t.db, client: chain.client, cfg, runId: 'demo' });
  const r = await runReconcile({ db: t.db, cfg, runId: 'demo' });
  if (!('snapshotId' in r)) throw new Error(`reconcile skipped: ${r.skipped}`);
  return r;
}
const gate = async () => readGate(t.db, cfg, await chain.client.getBlockNumber());
const deps = () => ({ db: t.db, cfg, client: chain.client });
async function rows(table: string): Promise<number> {
  const r = await t.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
  return Number(r.rows[0]!.n);
}
/** Alice and Bob registered, 1,000,000 tTBILL minted to Alice, DvP of 1,000 tTBILL for 995 USDC. */
async function setup() {
  const [alice, bob] = chain.holders as [(typeof chain.holders)[0], (typeof chain.holders)[0]];
  await chain.registerIdentity(alice.address);
  await chain.registerIdentity(bob.address);
  await chain.mint(alice.address, 1_000_000n * E6);
  await chain.settle({ seller: alice, buyer: bob, tokenAmount: 1_000n * E6, usdcAmount: 995n * E6 });
  return { alice, bob };
}

describe('local demo sequence', () => {
  it('MATCH -> simulate-break -> BREAK (gate CLOSED) -> only an issuer-signed resolution reopens the gate', async () => {
    const { alice } = await setup();

    const first = await run();
    expect(first.status).toBe('MATCH');
    expect(exitCodeFor(first)).toBe(0);
    expect(await gate()).toEqual({ open: true });

    const { entryId: adjustmentId } = await simulateBreak(deps(), { holder: alice.address, amount: 1n });
    // The gate closes at once, before any reconcile: the ledger changed since the last MATCH.
    expect(await gate()).toEqual({ open: false, reason: `ledger changed since last MATCH (manual entry ${adjustmentId})` });

    const broken = await run();
    expect(broken.status).toBe('BREAK');
    expect(exitCodeFor(broken)).toBe(2);
    const payload = await t.db.query<{ diff_payload: { diffs: { check: string; wallet?: string; field: string; onchain: string | null; ledger: string | null }[] } }>(
      'SELECT diff_payload FROM recon_snapshots WHERE snapshot_id = $1',
      [broken.snapshotId.toString()],
    );
    const onchainAlice = await chain.balanceOf(alice.address);
    expect(payload.rows[0]!.diff_payload.diffs).toContainEqual({
      check: 'holders',
      wallet: getAddress(alice.address),
      field: 'balance',
      onchain: onchainAlice.toString(),
      ledger: (onchainAlice - 1n).toString(),
    });
    expect(await gate()).toEqual({ open: false, reason: `latest snapshot is BREAK (id ${broken.snapshotId}, block ${broken.block})` });

    const again = await run();
    expect(again.status).toBe('BREAK');
    expect(again.snapshotId > broken.snapshotId).toBe(true);

    const note = 'simulate-break reversed after review';
    const typed = await resolutionToSign(deps(), { snapshotId: again.snapshotId, note });
    const entriesBefore = await rows('journal_entries');
    const postingsBefore = await rows('journal_postings');

    // A non-issuer key: rejected, naming the recovered address; nothing written.
    const err = await resolveBreak(deps(), { snapshotId: again.snapshotId, note, signature: await outsider.signTypedData(typed) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotAuthorizedError);
    expect((err as Error).message).toContain(outsider.address);
    // The issuer's valid signature over a different note, or over a different snapshot id: rejected.
    const otherNote = await issuer.signTypedData({ ...typed, message: { ...typed.message, note: 'something else' } });
    await expect(resolveBreak(deps(), { snapshotId: again.snapshotId, note, signature: otherNote })).rejects.toBeInstanceOf(NotAuthorizedError);
    const otherSnapshot = await issuer.signTypedData({ ...typed, message: { ...typed.message, snapshotId: broken.snapshotId } });
    await expect(resolveBreak(deps(), { snapshotId: again.snapshotId, note, signature: otherSnapshot })).rejects.toBeInstanceOf(NotAuthorizedError);
    expect(await rows('journal_entries')).toBe(entriesBefore);
    expect(await rows('journal_postings')).toBe(postingsBefore);
    expect(await rows('recon_resolutions')).toBe(0);
    expect((await gate()).open).toBe(false);

    const signature = await issuer.signTypedData(typed);
    const resolved = await resolveBreak(deps(), { snapshotId: again.snapshotId, note, signature });
    expect(resolved.adjustingEntryId).not.toBeNull();
    const res = await t.db.query<{ snapshot_id: string; resolved_by: Buffer; note: string; adjusting_entry_id: string; adjustment_hash: Buffer; signature: Buffer }>(
      'SELECT snapshot_id, resolved_by, note, adjusting_entry_id, adjustment_hash, signature FROM recon_resolutions',
    );
    expect(res.rows).toHaveLength(1);
    const row = res.rows[0]!;
    expect(row.snapshot_id).toBe(again.snapshotId.toString());
    expect(getAddress(`0x${row.resolved_by.toString('hex')}`)).toBe(issuer.address);
    expect(row.note).toBe(note);
    expect(row.adjusting_entry_id).toBe(resolved.adjustingEntryId!.toString());
    expect(`0x${row.adjustment_hash.toString('hex')}`).toBe(typed.message.adjustmentHash);
    expect(`0x${row.signature.toString('hex')}`).toBe(signature);

    // The reversal is a MANUAL entry too: CLOSED until the next MATCH has seen it.
    expect((await gate()).open).toBe(false);
    const fixed = await run();
    expect(fixed.status).toBe('MATCH');
    expect(exitCodeFor(fixed)).toBe(0);
    expect(await gate()).toEqual({ open: true });

    // Both the adjustment and its reversal are in the journal, intact.
    const manual = await t.db.query<{ entry_id: string; memo: string; reverses_entry_id: string | null; postings: string }>(
      `SELECT e.entry_id, e.memo, e.reverses_entry_id,
              string_agg(la.class || ':' || jp.direction || ':' || jp.amount, ',' ORDER BY jp.posting_id) AS postings
         FROM journal_entries e JOIN journal_postings jp ON jp.entry_id = e.entry_id JOIN ledger_accounts la ON la.account_id = jp.account_id
        WHERE e.source = 'MANUAL' GROUP BY e.entry_id ORDER BY e.entry_id`,
    );
    expect(manual.rows).toEqual([
      { entry_id: adjustmentId.toString(), memo: 'simulate-break', reverses_entry_id: null, postings: 'HOLDER_AVAILABLE:DEBIT:1,SUSPENSE:CREDIT:1' },
      {
        entry_id: resolved.adjustingEntryId!.toString(),
        memo: expect.stringContaining(`reverses entry ${adjustmentId}`) as unknown as string,
        reverses_entry_id: adjustmentId.toString(),
        postings: 'HOLDER_AVAILABLE:CREDIT:1,SUSPENSE:DEBIT:1',
      },
    ]);
  });

  it('two simulate-breaks are reversed by one resolve-break (one reversing entry each); the next run is MATCH', async () => {
    const { alice, bob } = await setup();
    expect((await run()).status).toBe('MATCH');
    const one = await simulateBreak(deps(), { holder: alice.address, amount: 1n });
    const two = await simulateBreak(deps(), { holder: bob.address, amount: 5n });
    const broken = await run();
    expect(broken.status).toBe('BREAK');

    const typed = await resolutionToSign(deps(), { snapshotId: broken.snapshotId, note: 'both reversed' });
    const resolved = await resolveBreak(deps(), { snapshotId: broken.snapshotId, note: 'both reversed', signature: await issuer.signTypedData(typed) });

    const reversals = await t.db.query<{ entry_id: string; reverses_entry_id: string }>(
      `SELECT entry_id, reverses_entry_id FROM journal_entries WHERE reverses_entry_id IS NOT NULL ORDER BY entry_id`,
    );
    expect(reversals.rows.map((r) => r.reverses_entry_id)).toEqual([one.entryId.toString(), two.entryId.toString()]);
    expect(resolved.adjustingEntryId!.toString()).toBe(reversals.rows[1]!.entry_id);

    expect((await run()).status).toBe('MATCH');
    expect(await gate()).toEqual({ open: true });
  });
});
