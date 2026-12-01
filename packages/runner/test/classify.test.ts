import { AmountOverflowError, type Config } from '@arc-dvp/core';
import { getAddress, pad, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ClassificationError,
  classifyTransaction,
  decodeLogs,
  RemovedLogError,
  type AccountClass,
  type AssetCode,
  type ClassifiedTx,
  type PostingDraft,
} from '../src/index.js';
import {
  ALICE,
  BOB,
  CAROL,
  cfg,
  E12,
  IDENTITY,
  OPERATOR,
  REASON,
  SETTLEMENT,
  SID1,
  SID2,
  TOKEN,
  TxBuilder,
  USDC,
  ZERO,
} from './helpers.js';

function run(b: TxBuilder, c: Config = cfg()): ClassifiedTx {
  return classifyTransaction(decodeLogs(b.logs, c), c);
}
function dr(asset: AssetCode, cls: AccountClass, wallet: Address | null, amount: bigint): PostingDraft {
  return { account: { asset, class: cls, wallet }, direction: 'DEBIT', amount };
}
function cr(asset: AssetCode, cls: AccountClass, wallet: Address | null, amount: bigint): PostingDraft {
  return { account: { asset, class: cls, wallet }, direction: 'CREDIT', amount };
}
const avail = (w: Address) => ['TTBILL', 'HOLDER_AVAILABLE', w] as const;
const frozen = (w: Address) => ['TTBILL', 'HOLDER_FROZEN', w] as const;

describe('posting rules: one test per row', () => {
  it('MINT: token Transfer from 0x0 debits ISSUANCE, credits HOLDER_AVAILABLE(to)', () => {
    const b = new TxBuilder();
    b.mint(ALICE, 500n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('MINT');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.settlementId).toBeNull();
    expect(entries[0]!.reasonCode).toBeNull();
    expect(entries[0]!.postings).toEqual([dr('TTBILL', 'ISSUANCE', null, 500n), cr(...avail(ALICE), 500n)]);
  });

  it('BURN: token Transfer to 0x0 debits HOLDER_AVAILABLE(from), credits ISSUANCE', () => {
    const b = new TxBuilder();
    b.burn(ALICE, 70n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('BURN');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.postings).toEqual([dr(...avail(ALICE), 70n), cr('TTBILL', 'ISSUANCE', null, 70n)]);
  });

  it('TRANSFER: plain token Transfer moves HOLDER_AVAILABLE(from) to HOLDER_AVAILABLE(to)', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 9n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('TRANSFER');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.postings).toEqual([dr(...avail(ALICE), 9n), cr(...avail(BOB), 9n)]);
  });

  it('FORCED_TRANSFER: Transfer followed by ForcedTransfer, reason code set, anchored at the Transfer', () => {
    const b = new TxBuilder();
    b.forced(ALICE, BOB, 40n, 0n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('FORCED_TRANSFER');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.reasonCode).toBe(REASON);
    expect(entries[0]!.postings).toEqual([dr(...avail(ALICE), 40n), cr(...avail(BOB), 40n)]);
  });

  it('RECOVERY: Transfer followed by RecoverySuccess, reason code set, anchored at the Transfer', () => {
    const b = new TxBuilder();
    b.recovery(ALICE, CAROL, 33n, 0n, false);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('RECOVERY');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.reasonCode).toBe(REASON);
    expect(entries[0]!.postings).toEqual([dr(...avail(ALICE), 33n), cr(...avail(CAROL), 33n)]);
  });

  it('DVP_DELIVERY: the seller->buyer token Transfer matched to SettlementExecuted', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, false);
    const delivery = run(b).entries.filter((e) => e.entryType === 'DVP_DELIVERY');
    expect(delivery).toHaveLength(1);
    expect(delivery[0]!.anchor.logIndex).toBe(0);
    expect(delivery[0]!.settlementId).toBe(SID1);
    expect(delivery[0]!.postings).toEqual([dr(...avail(ALICE), 100n), cr(...avail(BOB), 100n)]);
  });

  it('DVP_PAYMENT: the buyer->seller USDC Transfer matched to SettlementExecuted', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, false);
    const payment = run(b).entries.filter((e) => e.entryType === 'DVP_PAYMENT');
    expect(payment).toHaveLength(1);
    expect(payment[0]!.anchor.logIndex).toBe(1);
    expect(payment[0]!.settlementId).toBe(SID1);
    expect(payment[0]!.postings).toEqual([dr('USDC', 'EXTERNAL_CASH', BOB, 250n), cr('USDC', 'EXTERNAL_CASH', ALICE, 250n)]);
  });

  it('PARTIAL_FREEZE: TokensFrozen moves HOLDER_AVAILABLE(w) to HOLDER_FROZEN(w)', () => {
    const b = new TxBuilder();
    b.freeze(ALICE, 12n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('PARTIAL_FREEZE');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.postings).toEqual([dr(...avail(ALICE), 12n), cr(...frozen(ALICE), 12n)]);
  });

  it('PARTIAL_UNFREEZE: TokensUnfrozen moves HOLDER_FROZEN(w) to HOLDER_AVAILABLE(w)', () => {
    const b = new TxBuilder();
    b.unfreeze(ALICE, 12n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('PARTIAL_UNFREEZE');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.postings).toEqual([dr(...frozen(ALICE), 12n), cr(...avail(ALICE), 12n)]);
  });

  it('NATIVE_MOVEMENT in: native Transfer to the settlement contract; the paired USDC log yields nothing', () => {
    const b = new TxBuilder();
    b.donation(ALICE, 7n, true);
    const { entries, events } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('NATIVE_MOVEMENT');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.postings).toEqual([
      dr('USDC_NATIVE', 'EXTERNAL_NATIVE', null, 7n * E12),
      cr('USDC_NATIVE', 'SETTLEMENT_CONTRACT', SETTLEMENT, 7n * E12),
    ]);
    expect(events.map((e) => e.logIndex)).toEqual([0]);
  });

  it('NATIVE_MOVEMENT out: native Transfer from the settlement contract (Swept)', () => {
    const b = new TxBuilder();
    b.usdcPaired(SETTLEMENT, CAROL, 7n);
    b.settlement('Swept', { asset: USDC, to: CAROL, amount: 7n });
    const { entries, events } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('NATIVE_MOVEMENT');
    expect(entries[0]!.anchor.logIndex).toBe(0);
    expect(entries[0]!.postings).toEqual([
      dr('USDC_NATIVE', 'SETTLEMENT_CONTRACT', SETTLEMENT, 7n * E12),
      cr('USDC_NATIVE', 'EXTERNAL_NATIVE', null, 7n * E12),
    ]);
    expect(events.map((e) => [e.logIndex, e.eventName])).toEqual([
      [0, 'Transfer'],
      [2, 'Swept'],
    ]);
  });
});

describe('multi-log transactions', () => {
  it('forced transfer with shortfall yields PARTIAL_UNFREEZE then FORCED_TRANSFER, in log order', () => {
    const b = new TxBuilder();
    b.forced(ALICE, BOB, 40n, 15n);
    const { entries, events } = run(b);
    expect(entries.map((e) => [e.entryType, e.anchor.logIndex])).toEqual([
      ['PARTIAL_UNFREEZE', 0],
      ['FORCED_TRANSFER', 1],
    ]);
    expect(entries[0]!.postings).toEqual([dr(...frozen(ALICE), 15n), cr(...avail(ALICE), 15n)]);
    expect(entries[1]!.postings).toEqual([dr(...avail(ALICE), 40n), cr(...avail(BOB), 40n)]);
    expect(events).toHaveLength(3);
  });

  it('recovery yields PARTIAL_UNFREEZE, RECOVERY, PARTIAL_FREEZE', () => {
    const b = new TxBuilder();
    b.recovery(ALICE, CAROL, 50n, 20n, true);
    const { entries, events } = run(b);
    expect(entries.map((e) => [e.entryType, e.anchor.logIndex])).toEqual([
      ['PARTIAL_UNFREEZE', 0],
      ['RECOVERY', 1],
      ['PARTIAL_FREEZE', 3],
    ]);
    expect(entries[0]!.postings).toEqual([dr(...frozen(ALICE), 20n), cr(...avail(ALICE), 20n)]);
    expect(entries[1]!.postings).toEqual([dr(...avail(ALICE), 50n), cr(...avail(CAROL), 50n)]);
    expect(entries[1]!.reasonCode).toBe(REASON);
    expect(entries[2]!.postings).toEqual([dr(...avail(CAROL), 20n), cr(...frozen(CAROL), 20n)]);
    expect(events.map((e) => e.eventName)).toEqual(['TokensUnfrozen', 'Transfer', 'RecoverySuccess', 'TokensFrozen', 'AddressFrozen']);
  });

  it('DvP tx yields one DVP_DELIVERY, one DVP_PAYMENT, one SETTLED settlement row, all sharing settlementId; the paired native log yields nothing', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 100n, 250n, 9n, true); // token 0, native 1, usdc 2, executed 3
    const { entries, settlements, events } = run(b);
    expect(entries.map((e) => [e.entryType, e.anchor.logIndex, e.settlementId])).toEqual([
      ['DVP_DELIVERY', 0, SID1],
      ['DVP_PAYMENT', 2, SID1],
    ]);
    expect(settlements).toEqual([
      {
        blockNumber: 100n,
        blockHash: b.logs[3]!.blockHash,
        txIndex: 3,
        logIndex: 3,
        txHash: b.txHash,
        settlementId: SID1,
        status: 'SETTLED',
        seller: ALICE,
        buyer: BOB,
        tokenAmount: 100n,
        usdcAmount: 250n,
        nonce: 9n,
      },
    ]);
    expect(events.map((e) => e.logIndex)).toEqual([0, 2, 3]);
  });

  it('two settlements in one tx are matched to their own transfers', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, true); // 0..3
    b.settle(SID2, ALICE, BOB, 100n, 250n, 2n, true); // 4..7
    const { entries, settlements } = run(b);
    expect(entries.map((e) => [e.entryType, e.anchor.logIndex, e.settlementId])).toEqual([
      ['DVP_DELIVERY', 0, SID1],
      ['DVP_PAYMENT', 2, SID1],
      ['DVP_DELIVERY', 4, SID2],
      ['DVP_PAYMENT', 6, SID2],
    ]);
    expect(settlements.map((s) => [s.settlementId, s.logIndex])).toEqual([
      [SID1, 3],
      [SID2, 7],
    ]);
  });

  it('a settlement matches transfers by exact parties and amounts, not position', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 100n); // 0: for SID1
    b.transfer(ALICE, BOB, 7n); // 1: plain transfer, not part of any settlement
    b.usdc(BOB, ALICE, 250n); // 2: for SID1
    b.usdc(BOB, ALICE, 3n); // 3: unrelated USDC transfer
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ALICE, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    const { entries, events } = run(b);
    expect(entries.map((e) => [e.entryType, e.anchor.logIndex])).toEqual([
      ['DVP_DELIVERY', 0],
      ['TRANSFER', 1],
      ['DVP_PAYMENT', 2],
    ]);
    expect(events.map((e) => e.logIndex)).toEqual([0, 1, 2, 4]);
  });

  it('SettlementExecuted without a matching USDC Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 100n);
    b.usdc(BOB, ALICE, 249n);
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ALICE, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('SettlementExecuted without a matching token Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.transfer(BOB, ALICE, 100n);
    b.usdc(BOB, ALICE, 250n);
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ALICE, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('a USDC Transfer after SettlementExecuted is not matched to it', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 100n);
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ALICE, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    b.usdc(BOB, ALICE, 250n);
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('a token Transfer claimed by a ForcedTransfer cannot also be claimed by a settlement', () => {
    const b = new TxBuilder();
    b.forced(ALICE, BOB, 100n, 0n);
    b.usdc(BOB, ALICE, 250n);
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ALICE, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('SettlementCancelled yields a CANCELLED row with seller, buyer, nonce and null amounts, and no entries', () => {
    const b = new TxBuilder();
    b.settlement('SettlementCancelled', { settlementId: SID2, seller: ALICE, buyer: BOB, nonce: 4n, by: ALICE });
    const { entries, settlements, events } = run(b);
    expect(entries).toEqual([]);
    expect(events).toHaveLength(1);
    expect(settlements).toEqual([
      {
        blockNumber: 100n,
        blockHash: b.logs[0]!.blockHash,
        txIndex: 3,
        logIndex: 0,
        txHash: b.txHash,
        settlementId: SID2,
        status: 'CANCELLED',
        seller: ALICE,
        buyer: BOB,
        tokenAmount: null,
        usdcAmount: null,
        nonce: 4n,
      },
    ]);
  });
});

describe('annotation matching', () => {
  it('ForcedTransfer without its Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.token('ForcedTransfer', { from: ALICE, to: BOB, amount: 5n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('RecoverySuccess not immediately after its Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, CAROL, 5n);
    b.freeze(CAROL, 1n);
    b.token('RecoverySuccess', { lostWallet: ALICE, newWallet: CAROL, amount: 5n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('ForcedTransfer whose amount differs from the preceding Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 5n);
    b.token('ForcedTransfer', { from: ALICE, to: BOB, amount: 6n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('ForcedTransfer whose parties differ from the preceding Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 5n);
    b.token('ForcedTransfer', { from: ALICE, to: CAROL, amount: 5n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('ForcedTransfer preceded at L-1 by a USDC Transfer (not a token Transfer) throws ClassificationError', () => {
    const b = new TxBuilder();
    b.usdc(ALICE, BOB, 5n);
    b.token('ForcedTransfer', { from: ALICE, to: BOB, amount: 5n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('a zero-value Transfer(0x0,to,0) claimed by ForcedTransfer(0x0,to,0) yields no entry and does not throw', () => {
    const b = new TxBuilder();
    b.mint(BOB, 0n);
    b.token('ForcedTransfer', { from: ZERO, to: BOB, amount: 0n, reasonCode: REASON, operator: OPERATOR });
    const out = run(b);
    expect(out.entries).toEqual([]);
    expect(out.events.map((e) => e.eventName)).toEqual(['Transfer', 'ForcedTransfer']);
  });

  it('a zero-value holder Transfer claimed by ForcedTransfer is stored as events with no entry', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 0n);
    b.token('ForcedTransfer', { from: ALICE, to: BOB, amount: 0n, reasonCode: REASON, operator: OPERATOR });
    const out = run(b);
    expect(out.entries).toEqual([]);
    expect(out.events.map((e) => e.eventName)).toEqual(['Transfer', 'ForcedTransfer']);
  });

  it('a non-zero annotation claiming a mint Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.mint(BOB, 5n);
    b.token('ForcedTransfer', { from: ZERO, to: BOB, amount: 5n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(/is a mint or burn but is claimed as FORCED_TRANSFER/);
  });

  it('an annotation claiming a burn Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.burn(ALICE, 5n);
    b.token('RecoverySuccess', { lostWallet: ALICE, newWallet: ZERO, amount: 5n, reasonCode: REASON, operator: OPERATOR });
    expect(() => run(b)).toThrow(/is a mint or burn but is claimed as RECOVERY/);
  });

  it('a settlement claiming a mint Transfer throws ClassificationError', () => {
    const b = new TxBuilder();
    b.mint(BOB, 100n);
    b.usdc(BOB, ZERO, 250n);
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ZERO, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    expect(() => run(b)).toThrow(/is a mint or burn but is claimed as DVP/);
  });
});

describe('removed logs', () => {
  it('decodeLogs throws RemovedLogError for a removed log from a tracked emitter', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 1n);
    expect(() => decodeLogs([{ ...b.logs[0]!, removed: true }], cfg())).toThrow(RemovedLogError);
  });

  it('decodeLogs throws RemovedLogError for a removed log from any emitter (fail closed)', () => {
    const b = new TxBuilder();
    b.raw({ address: getAddress('0x9999999999999999999999999999999999999999'), topics: [pad('0x01', { size: 32 })], data: '0x' });
    expect(() => decodeLogs([{ ...b.logs[0]!, removed: true }], cfg())).toThrow(RemovedLogError);
  });
});

describe('settlement ids', () => {
  it('two SettlementExecuted with the same settlementId in one tx throw ClassificationError', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, false);
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, false);
    expect(() => run(b)).toThrow(/settlementId .* appears more than once/);
  });

  it('a SettlementExecuted and a SettlementCancelled with the same settlementId in one tx throw ClassificationError', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, false);
    b.settlement('SettlementCancelled', { settlementId: SID1, seller: ALICE, buyer: BOB, nonce: 1n, by: ALICE });
    expect(() => run(b)).toThrow(/settlementId .* appears more than once/);
  });

  it('a plain seller->buyer transfer of exactly tokenAmount before a settle classifies as TRANSFER then DVP_DELIVERY', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 100n); // 0: plain
    b.settle(SID1, ALICE, BOB, 100n, 250n, 1n, false); // 1: token, 2: usdc, 3: SettlementExecuted
    const { entries } = run(b);
    expect(entries.map((e) => [e.entryType, e.anchor.logIndex, e.settlementId])).toEqual([
      ['TRANSFER', 0, null],
      ['DVP_DELIVERY', 1, SID1],
      ['DVP_PAYMENT', 2, SID1],
    ]);
  });
});

describe('events without entries', () => {
  it('AddressFrozen, IdentityRegistered, Paused are stored as events and yield no entries', () => {
    const b = new TxBuilder();
    b.token('AddressFrozen', { wallet: ALICE, isFrozen: true, by: OPERATOR });
    b.identity('IdentityRegistered', { wallet: ALICE, country: 840, kycVerified: true, accreditedInvestor: false });
    b.token('Paused', { account: OPERATOR });
    b.settlement('Paused', { account: OPERATOR });
    const { entries, events, settlements } = run(b);
    expect(entries).toEqual([]);
    expect(settlements).toEqual([]);
    expect(events.map((e) => [e.eventName, e.address])).toEqual([
      ['AddressFrozen', TOKEN],
      ['IdentityRegistered', IDENTITY],
      ['Paused', TOKEN],
      ['Paused', SETTLEMENT],
    ]);
  });

  it('zero-amount token Transfer is stored and yields no entry', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 0n);
    b.freeze(ALICE, 0n);
    const { entries, events } = run(b);
    expect(entries).toEqual([]);
    expect(events).toHaveLength(2);
  });

  it('self-transfer yields a balanced entry on one account', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, ALICE, 8n);
    const { entries } = run(b);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.entryType).toBe('TRANSFER');
    expect(entries[0]!.postings).toEqual([dr(...avail(ALICE), 8n), cr(...avail(ALICE), 8n)]);
  });

  it('a non-DvP USDC Transfer to the settlement contract creates no USDC entry (cash is tracked via native logs)', () => {
    const b = new TxBuilder();
    b.donation(ALICE, 7n, false);
    const { entries, events } = run(b);
    expect(entries).toEqual([]);
    expect(events).toEqual([]);
  });

  it('a native Transfer from the settlement contract to itself yields no entry', () => {
    const b = new TxBuilder();
    b.native(SETTLEMENT, SETTLEMENT, 5n);
    const { entries, events } = run(b);
    expect(entries).toEqual([]);
    expect(events).toEqual([]);
  });

  it('native Transfers not touching the settlement contract yield nothing', () => {
    const b = new TxBuilder();
    b.usdcPaired(ALICE, BOB, 5n);
    const { entries, events } = run(b);
    expect(entries).toEqual([]);
    expect(events).toEqual([]);
  });

  it('with nativeTransferLog = null, native logs are ignored entirely', () => {
    const c = cfg({ nativeTransferLog: null });
    const b = new TxBuilder();
    b.donation(ALICE, 7n, true);
    b.native(SETTLEMENT, BOB, 3n * E12);
    expect(decodeLogs(b.logs, c).map((r) => r.address)).toEqual([USDC]);
    expect(run(b, c)).toEqual({ events: [], settlements: [], entries: [] });
  });

  it('a native log alone does not satisfy the DvP payment leg', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 100n);
    b.native(BOB, ALICE, 250n); // only a native log, no 6-dec USDC log
    b.settlement('SettlementExecuted', { settlementId: SID1, seller: ALICE, buyer: BOB, tokenAmount: 100n, usdcAmount: 250n, nonce: 1n });
    expect(() => run(b)).toThrow(ClassificationError);
  });
});

describe('amounts and preconditions', () => {
  it('amount ≥ 10^38 throws AmountOverflowError', () => {
    const b = new TxBuilder();
    b.mint(ALICE, 10n ** 38n);
    expect(() => run(b)).toThrow(AmountOverflowError);
    const ok = new TxBuilder();
    ok.mint(ALICE, 10n ** 38n - 1n);
    expect(run(ok).entries[0]!.postings[0]!.amount).toBe(10n ** 38n - 1n);
  });

  it('settlement amounts ≥ 10^38 throw AmountOverflowError', () => {
    const b = new TxBuilder();
    b.settle(SID1, ALICE, BOB, 1n, 10n ** 38n, 1n, false);
    expect(() => run(b)).toThrow(AmountOverflowError);
  });

  it('events from more than one transaction throw ClassificationError', () => {
    const a = new TxBuilder();
    a.mint(ALICE, 1n);
    const b = new TxBuilder(pad('0x7a02', { size: 32 }), 100n, 4, 1);
    b.mint(BOB, 1n);
    const c = cfg();
    expect(() => classifyTransaction([...decodeLogs(a.logs, c), ...decodeLogs(b.logs, c)], c)).toThrow(ClassificationError);
  });

  it('events out of ascending logIndex order throw ClassificationError', () => {
    const b = new TxBuilder();
    b.mint(ALICE, 1n);
    b.mint(BOB, 1n);
    const c = cfg();
    expect(() => classifyTransaction(decodeLogs(b.logs, c).reverse(), c)).toThrow(ClassificationError);
  });

  it('an empty event list classifies to nothing', () => {
    expect(classifyTransaction([], cfg())).toEqual({ events: [], settlements: [], entries: [] });
  });

  it('a token Transfer from 0x0 to 0x0 throws ClassificationError', () => {
    const b = new TxBuilder();
    b.transfer(ZERO, ZERO, 1n);
    expect(() => run(b)).toThrow(ClassificationError);
  });

  it('an event from an unconfigured address throws ClassificationError', () => {
    const b = new TxBuilder();
    b.mint(ALICE, 1n);
    const c = cfg();
    const events = decodeLogs(b.logs, c);
    expect(() => classifyTransaction(events, cfg({ token: BOB }))).toThrow(ClassificationError);
  });
});
