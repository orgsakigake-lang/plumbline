/**
 * The engine's acceptance test: the reviewer demo (packages/runner/test/e2e/demo.int.test.ts) driven
 * through the Sandbox API, on tevm and PGlite, with the unchanged runner.
 *
 * A boot costs a few seconds (chain replay plus four migrations), so the tests share two worlds and run
 * in file order (vitest's default within a file): `tour` then `stale` on one; `gate closed`, `validation`, `break before any check`,
 * `tamper`, `concurrent`, then `reset` on the other. Each test states the state it starts from.
 */
import { readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLITE_OPTIONS } from '@arc-dvp/ledger/browser';
import { getAddress } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS } from '../src/engine/accounts.js';
import { loadGenesis } from '../src/engine/genesis.js';
import { readSnapshotFile } from '../src/engine/snapshot-node.js';
import { createSandbox, GateClosedError, TradeInputError, type Sandbox } from '../src/engine/sandbox.js';

const E6 = 10n ** 6n;
const text = (r: { lines: { text: string }[] }) => r.lines.map((l) => l.text).join('\n');

describe('sandbox engine', () => {
  const BOOT_LIMIT_MS = process.env['CI'] ? 30_000 : 10_000; // GitHub runners are slower
  it(`boot completes under ${BOOT_LIMIT_MS / 1000} s in Node`, { timeout: BOOT_LIMIT_MS + 15_000 }, async () => {
    const t0 = performance.now();
    const s = await createSandbox();
    const ms = performance.now() - t0;
    console.info(`sandbox boot: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(BOOT_LIMIT_MS);
    expect((await s.view()).head).toBe(loadGenesis().blocks.at(-1)!.number);
    await s.close();
    await expect(s.view()).rejects.toThrow('sandbox: closed');
  });

  it('snapshot carries every migration', { timeout: 30_000 }, async () => {
    // The generated snapshot on its own, without the migrateFrom that createSandbox runs on top.
    const files = readdirSync(new URL('../../../packages/ledger/migrations/', import.meta.url))
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.slice(0, -'.sql'.length))
      .sort();
    const pg = new PGlite({ ...PGLITE_OPTIONS, loadDataDir: await readSnapshotFile() });
    const r = await pg.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    await pg.close();
    expect(r.rows.map((x) => x.version)).toEqual(files);
    expect(files.length).toBeGreaterThan(0);
  });

  describe('the demo world', () => {
    let s: Sandbox;
    beforeAll(async () => {
      s = await createSandbox();
    }, 60_000);
    afterAll(async () => {
      await s?.close();
    });

    it('tour: the demo sequence on the sandbox', { timeout: 120_000 }, async () => {
      const { alice, bob, outsider } = ACCOUNTS;
      expect((await s.registerKyc('alice')).ok).toBe(true);
      expect((await s.registerKyc('bob')).ok).toBe(true);
      expect((await s.mint('alice', 1_000_000n * E6)).ok).toBe(true);
      expect((await s.view()).holders.find((h) => h.who === 'alice')!.kyc).toBe(true);

      expect((await s.runCheck()).status).toBe('MATCH');
      expect((await s.view()).gate).toEqual({ open: true, reason: null });
      const traded = await s.trade({ seller: 'alice', buyer: 'bob', tokenAmount: 1_000n * E6, usdcAmount: 995n * E6 });
      expect(traded.ok).toBe(true);
      expect(traded.txHash).toMatch(/^0x[0-9a-f]{64}$/);

      const first = await s.runCheck();
      expect(first.status).toBe('MATCH');
      let v = await s.view();
      expect(v.gate).toEqual({ open: true, reason: null });
      const bobRow = v.holders.find((h) => h.who === 'bob')!;
      expect(bobRow).toMatchObject({ address: bob.address, kyc: true, chainBalance: 1_000n * E6, ledgerBalance: 1_000n * E6, usdc: 0n });
      expect(v.holders.find((h) => h.who === 'alice')!.usdc).toBe(995n * E6);

      expect((await s.breakBooks('alice', 1n)).ok).toBe(true);
      v = await s.view();
      const adjustment = v.journal[0]!;
      expect(adjustment).toMatchObject({ source: 'MANUAL', memo: 'simulate-break', postings: 'HOLDER_AVAILABLE:DEBIT:1,SUSPENSE:CREDIT:1' });
      // The gate closes at once, before any reconcile: the ledger changed since the last MATCH.
      expect(v.gate).toEqual({ open: false, reason: `ledger changed since last MATCH (manual entry ${adjustment.entryId})` });

      const broken = await s.runCheck();
      expect(broken.status).toBe('BREAK');
      v = await s.view();
      const snap = v.snapshots[0]!;
      expect(snap.status).toBe('BREAK');
      const onchainAlice = v.holders.find((h) => h.who === 'alice')!.chainBalance;
      expect(snap.diffs).toContainEqual({
        check: 'holders',
        wallet: getAddress(alice.address),
        field: 'balance',
        onchain: onchainAlice.toString(),
        ledger: (onchainAlice - 1n).toString(),
      });
      expect(v.gate).toEqual({ open: false, reason: `latest snapshot is BREAK (id ${snap.id}, block ${snap.block})` });
      expect(text(broken)).toContain(`diff: holders ${getAddress(alice.address)} balance`);

      const note = 'simulate-break reversed after review';
      const refused = await s.signResolution('outsider', note);
      expect(refused.ok).toBe(false);
      // The runner's NotAuthorizedError, naming the recovered signer (not just the cmd line's address).
      expect(refused.lines.some((l) => l.kind === 'err' && l.text.includes(outsider.address) && l.text.includes('does not hold ISSUER_ADMIN_ROLE'))).toBe(true);
      v = await s.view();
      expect(v.resolutions).toBe(0);
      expect(v.gate.open).toBe(false);

      const accepted = await s.signResolution('issuer', note);
      expect(accepted.ok).toBe(true);
      v = await s.view();
      expect(v.resolutions).toBe(1);
      // The reversal is a MANUAL entry too: CLOSED until the next MATCH has seen it.
      expect(v.gate.open).toBe(false);

      expect((await s.runCheck()).status).toBe('MATCH');
      v = await s.view();
      expect(v.gate).toEqual({ open: true, reason: null });
      const manual = v.journal.filter((e) => e.source === 'MANUAL').reverse();
      expect(manual).toEqual([
        {
          entryId: adjustment.entryId,
          source: 'MANUAL',
          memo: 'simulate-break',
          postings: 'HOLDER_AVAILABLE:DEBIT:1,SUSPENSE:CREDIT:1',
          lines: [
            { cls: 'HOLDER_AVAILABLE', direction: 'DEBIT', amount: '1', asset: 'TTBILL', decimals: 6 },
            { cls: 'SUSPENSE', direction: 'CREDIT', amount: '1', asset: 'TTBILL', decimals: 6 },
          ],
        },
        {
          entryId: expect.any(String) as unknown as string,
          source: 'MANUAL',
          memo: expect.stringContaining(`reverses entry ${adjustment.entryId}`) as unknown as string,
          postings: 'HOLDER_AVAILABLE:CREDIT:1,SUSPENSE:DEBIT:1',
          lines: [
            { cls: 'HOLDER_AVAILABLE', direction: 'CREDIT', amount: '1', asset: 'TTBILL', decimals: 6 },
            { cls: 'SUSPENSE', direction: 'DEBIT', amount: '1', asset: 'TTBILL', decimals: 6 },
          ],
        },
      ]);
    });

    it('stale gate after letting time pass', { timeout: 60_000 }, async () => {
      // Starts from the tour's end: latest snapshot MATCH, gate OPEN.
      const before = await s.view();
      expect(before.gate.open).toBe(true);
      const matchBlock = before.snapshots[0]!.block;
      expect((await s.letTimePass()).ok).toBe(true);
      const v = await s.view();
      expect(v.head).toBe(before.head + 101n);
      expect(v.gate).toEqual({ open: false, reason: `stale: last MATCH at block ${matchBlock}, head ${v.head}, limit 100 blocks` });
      expect(v.maxStalenessBlocks).toBe(100n);
    });
  });

  describe('a second world', () => {
    let s: Sandbox;
    beforeAll(async () => {
      s = await createSandbox();
      await s.registerKyc('alice');
      await s.registerKyc('bob');
      await s.mint('alice', 1_000n * E6);
    }, 60_000);
    afterAll(async () => {
      await s?.close();
    });

    it('trade is refused while the gate is closed', { timeout: 30_000 }, async () => {
      // No check has run yet.
      const before = await s.view();
      const err = await s.trade({ seller: 'alice', buyer: 'bob', tokenAmount: 1n, usdcAmount: 1n }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GateClosedError);
      expect((err as GateClosedError).name).toBe('GateClosedError');
      expect((err as GateClosedError).reason).toBe('no reconciliation yet');
      expect((err as GateClosedError).reason).toBe(before.gate.reason);
      expect((await s.view()).head).toBe(before.head);
    });

    it('trade validation', { timeout: 30_000 }, async () => {
      const before = await s.view();
      const balance = before.holders.find((h) => h.who === 'alice')!.chainBalance;
      expect(balance).toBe(1_000n * E6);
      for (const a of [
        { tokenAmount: 0n, usdcAmount: 1n },
        { tokenAmount: 1n, usdcAmount: 0n },
        { tokenAmount: balance + 1n, usdcAmount: 1n },
      ]) {
        const err = await s.trade({ seller: 'alice', buyer: 'bob', ...a }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TradeInputError);
        expect((err as TradeInputError).name).toBe('TradeInputError');
      }
      // Nothing was signed or sent.
      expect((await s.view()).head).toBe(before.head);
    });

    it('break before any check is a failed action', { timeout: 30_000 }, async () => {
      // Still no check: the ledger has no checkpoint, so the runner refuses (NoCheckpointError).
      const r = await s.breakBooks('alice', 1n);
      expect(r.ok).toBe(false);
      expect(r.lines.at(-1)).toMatchObject({ kind: 'err', text: expect.stringContaining('no indexer checkpoint yet') as unknown as string });
    });

    it('tamper is refused by the ledger', { timeout: 30_000 }, async () => {
      expect((await s.runCheck()).status).toBe('MATCH'); // the journal now holds postings to alter
      const r = await s.tamper();
      expect(r.ok).toBe(false);
      expect(r.lines.at(-1)!.kind).toBe('err');
      expect(text(r)).toMatch(/journal_postings is append-only: UPDATE rejected/);
    });

    it('concurrent actions are serialized', { timeout: 60_000 }, async () => {
      const before = (await s.view()).snapshots[0]!.id;
      const results = await Promise.all([s.runCheck(), s.runCheck(), s.breakBooks('alice', 1n), s.runCheck()]);
      for (const r of results) expect(text(r)).not.toMatch(/nested transactions/);
      expect(results.map((r) => r.ok)).toEqual([true, true, true, true]);
      // FIFO: two MATCHes, then the break, then a BREAK.
      expect([results[0], results[1], results[3]].map((r) => (r as { status: string }).status)).toEqual(['MATCH', 'MATCH', 'BREAK']);
      const ids = (await s.view()).snapshots.slice(0, 3).map((x) => BigInt(x.id)).reverse();
      expect(ids[0]! > BigInt(before)).toBe(true);
      expect(ids[1]! > ids[0]!).toBe(true);
      expect(ids[2]! > ids[1]!).toBe(true);
    });

    it('reset gives a fresh world', { timeout: 60_000 }, async () => {
      // Starts from the concurrent test's end: latest snapshot BREAK.
      expect((await s.view()).snapshots[0]!.status).toBe('BREAK');
      await s.reset();
      const v = await s.view();
      expect(v.snapshots).toEqual([]);
      expect(v.journal).toEqual([]);
      expect(v.resolutions).toBe(0);
      expect(v.gate).toEqual({ open: false, reason: 'no reconciliation yet' });
      expect(v.head).toBe(loadGenesis().blocks.at(-1)!.number);
      expect(v.holders.find((h) => h.who === 'alice')).toMatchObject({ kyc: false, chainBalance: 0n, ledgerBalance: 0n });
    });
  });
});
