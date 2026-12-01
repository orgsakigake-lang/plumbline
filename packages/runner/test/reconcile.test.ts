import { getAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { compareAtBlock, type ChainState, type LedgerSnapshot } from '../src/reconcile.js';
import { SETTLEMENT, TOKEN, USDC } from './helpers.js';
import type { Config } from '@arc-dvp/core';

const W = getAddress('0x5000000000000000000000000000000000000005');
const cfg = { token: TOKEN, settlement: SETTLEMENT, usdc: USDC, nativeTransferLog: null } as unknown as Config;

const ledger = (over: Partial<LedgerSnapshot> = {}): LedgerSnapshot => ({
  accounts: [
    { cls: 'ISSUANCE', asset: 'TTBILL', wallet: null, balance: 10n },
    { cls: 'HOLDER_AVAILABLE', asset: 'TTBILL', wallet: W, balance: 10n },
  ],
  settlements: [],
  orphans: [],
  highWater: '0',
  trial: [
    { code: 'TTBILL', net: '0' },
    { code: 'USDC', net: '0' },
  ],
  ...over,
});
const onchain = (): ChainState => ({
  totalSupply: 10n,
  holders: new Map<Address, { balance: bigint; frozen: bigint }>([[W, { balance: 10n, frozen: 0n }]]),
  settlementToken: 0n,
  settlementUsdc: 0n,
  settlementNative: 0n,
});

describe('compareAtBlock', () => {
  it('a consistent state has no diffs and every check ok', () => {
    const r = compareAtBlock(ledger(), onchain(), [W], cfg, 7n);
    expect(r.diffs).toEqual([]);
    expect(Object.values(r.checks).every((c) => c.ok)).toBe(true);
  });

  // The ledger triggers refuse unbalanced entries, so a trial-balance break cannot be produced through the
  // database; this pins that a non-zero debitsMinusCredits row from the ledger query becomes a diff.
  it('a non-zero debitsMinusCredits row yields a trialBalance diff', () => {
    const r = compareAtBlock(ledger({ trial: [{ code: 'TTBILL', net: '0' }, { code: 'USDC', net: '-3' }] }), onchain(), [W], cfg, 7n);
    expect(r.diffs).toEqual([{ check: 'trialBalance', asset: 'USDC', field: 'debitsMinusCredits', onchain: null, ledger: '-3' }]);
    expect(r.checks.trialBalance).toEqual({ ok: false });
  });

  it('counts the settlement contract token balance in holderSum once, even when it is also a ledger holder', () => {
    const chainSide = onchain();
    chainSide.totalSupply = 12n;
    chainSide.settlementToken = 2n;
    expect(compareAtBlock(ledger({ accounts: [
      { cls: 'ISSUANCE', asset: 'TTBILL', wallet: null, balance: 12n },
      { cls: 'HOLDER_AVAILABLE', asset: 'TTBILL', wallet: W, balance: 10n },
    ] }), chainSide, [W], cfg, 7n).diffs.filter((d) => d.field === 'holderSum')).toEqual([]);

    chainSide.holders.set(SETTLEMENT, { balance: 2n, frozen: 0n });
    const r = compareAtBlock(ledger({ accounts: [
      { cls: 'ISSUANCE', asset: 'TTBILL', wallet: null, balance: 12n },
      { cls: 'HOLDER_AVAILABLE', asset: 'TTBILL', wallet: W, balance: 10n },
      { cls: 'HOLDER_AVAILABLE', asset: 'TTBILL', wallet: SETTLEMENT, balance: 2n },
    ] }), chainSide, [W, SETTLEMENT], cfg, 7n);
    expect(r.diffs).toEqual([]);
  });
});

describe('compareAtBlock: nonHolderToken', () => {
  const base = ledger().accounts;
  it.each(['EXTERNAL_CASH', 'EXTERNAL_NATIVE', 'SETTLEMENT_CONTRACT'] as const)('a non-zero TTBILL %s account is a BREAK', (cls) => {
    const wallet = cls === 'EXTERNAL_NATIVE' ? null : W;
    const r = compareAtBlock(
      ledger({ accounts: [...base, { cls, asset: 'TTBILL', wallet, balance: 4n }, { cls: 'SUSPENSE', asset: 'TTBILL', wallet: null, balance: -4n }] }),
      onchain(),
      [W],
      cfg,
      7n,
    );
    expect(r.diffs.filter((d) => d.check === 'nonHolderToken')).toEqual([
      { check: 'nonHolderToken', field: 'balance', class: cls, ...(wallet === null ? {} : { wallet }), onchain: null, ledger: '4' },
    ]);
    expect(r.checks.nonHolderToken).toEqual({ ok: false });
  });

  it('zero-balance TTBILL non-holder accounts and non-zero USDC ones pass', () => {
    const r = compareAtBlock(
      ledger({
        accounts: [
          ...base,
          { cls: 'EXTERNAL_CASH', asset: 'TTBILL', wallet: W, balance: 0n },
          { cls: 'EXTERNAL_CASH', asset: 'USDC', wallet: W, balance: 9n },
          { cls: 'SETTLEMENT_CONTRACT', asset: 'USDC_NATIVE', wallet: SETTLEMENT, balance: 0n },
        ],
      }),
      onchain(),
      [W],
      cfg,
      7n,
    );
    expect(r.diffs.filter((d) => d.check === 'nonHolderToken')).toEqual([]);
    expect(r.checks.nonHolderToken).toEqual({ ok: true });
  });
});
