import { assertNumeric38, parseBaseUnits, type Config } from '@arc-dvp/core';
import { getAddress, zeroAddress, type Address, type Hex } from 'viem';
import {
  ClassificationError,
  type AccountRef,
  type Anchor,
  type ChainEventRow,
  type ClassifiedTx,
  type EntryDraft,
  type EntryType,
  type SettlementRow,
} from './types.js';

type Source = 'token' | 'settlement' | 'identity' | 'roles' | 'usdc' | 'native';

/** Why a token or USDC Transfer is not a plain movement. Each Transfer can be claimed at most once. */
type Claim =
  | { kind: 'FORCED_TRANSFER' | 'RECOVERY'; reasonCode: Hex }
  | { kind: 'DVP'; settlementId: Hex };

const ZERO: Address = zeroAddress;

function sourceOf(ev: ChainEventRow, cfg: Config): Source {
  const a = ev.address.toLowerCase();
  if (a === cfg.token.toLowerCase()) return 'token';
  if (a === cfg.settlement.toLowerCase()) return 'settlement';
  if (a === cfg.identityRegistry.toLowerCase()) return 'identity';
  if (a === cfg.roleRegistry.toLowerCase()) return 'roles';
  if (a === cfg.usdc.toLowerCase()) return 'usdc';
  if (cfg.nativeTransferLog !== null && a === cfg.nativeTransferLog.toLowerCase()) return 'native';
  throw new ClassificationError(`event ${ev.txHash}:${ev.logIndex} comes from unconfigured address ${ev.address}`);
}

function arg(ev: ChainEventRow, key: string): string {
  const v = ev.decoded[key];
  if (typeof v !== 'string') throw new ClassificationError(`${ev.eventName} ${ev.txHash}:${ev.logIndex} lacks argument ${key}`);
  return v;
}
const addr = (ev: ChainEventRow, key: string): Address => getAddress(arg(ev, key));
const hex = (ev: ChainEventRow, key: string): Hex => arg(ev, key) as Hex;
const uint = (ev: ChainEventRow, key: string): bigint => parseBaseUnits(arg(ev, key));
const amount = (ev: ChainEventRow, key: string): bigint => assertNumeric38(uint(ev, key));

function anchorOf(ev: ChainEventRow): Anchor {
  return { blockNumber: ev.blockNumber, blockHash: ev.blockHash, txIndex: ev.txIndex, logIndex: ev.logIndex, txHash: ev.txHash };
}

/** A balanced two-posting entry: debit first, credit second. */
function entry(
  entryType: EntryType,
  ev: ChainEventRow,
  debit: AccountRef,
  credit: AccountRef,
  value: bigint,
  settlementId: Hex | null = null,
  reasonCode: Hex | null = null,
): EntryDraft {
  return {
    entryType,
    anchor: anchorOf(ev),
    settlementId,
    reasonCode,
    postings: [
      { account: debit, direction: 'DEBIT', amount: value },
      { account: credit, direction: 'CREDIT', amount: value },
    ],
  };
}

const ttbill = (cls: 'HOLDER_AVAILABLE' | 'HOLDER_FROZEN', wallet: Address): AccountRef => ({ asset: 'TTBILL', class: cls, wallet });
const ISSUANCE: AccountRef = { asset: 'TTBILL', class: 'ISSUANCE', wallet: null };
const EXTERNAL_NATIVE: AccountRef = { asset: 'USDC_NATIVE', class: 'EXTERNAL_NATIVE', wallet: null };

function checkOneTxAscending(events: ChainEventRow[]): void {
  const first = events[0];
  if (first === undefined) return;
  let prev = -1;
  for (const ev of events) {
    if (ev.txHash !== first.txHash) throw new ClassificationError(`events span transactions ${first.txHash} and ${ev.txHash}`);
    if (ev.logIndex <= prev) throw new ClassificationError(`events of ${ev.txHash} are not in strictly ascending logIndex`);
    prev = ev.logIndex;
  }
}

/**
 * Maps the decoded events of ONE transaction to journal entry drafts and settlement rows, per the posting
 * rules table. Pure. Throws ClassificationError when the logs do not fit the rules: the batch must not commit.
 */
export function classifyTransaction(events: ChainEventRow[], cfg: Config): ClassifiedTx {
  checkOneTxAscending(events);
  const settlementAddr = getAddress(cfg.settlement);
  const tagged = events.map((ev) => ({ ev, src: sourceOf(ev, cfg) }));
  const byIndex = new Map(tagged.map((t) => [t.ev.logIndex, t]));
  const isTransfer = (t: { ev: ChainEventRow; src: Source }, src: Source) => t.src === src && t.ev.eventName === 'Transfer';
  const claims = new Map<number, Claim>(); // keyed by logIndex of the claimed Transfer

  // 1. Annotations: the ForcedTransfer / RecoverySuccess at L describes the token Transfer at L-1.
  for (const { ev, src } of tagged) {
    if (src !== 'token' || (ev.eventName !== 'ForcedTransfer' && ev.eventName !== 'RecoverySuccess')) continue;
    const [fromKey, toKey] = ev.eventName === 'ForcedTransfer' ? ['from', 'to'] : ['lostWallet', 'newWallet'];
    const t = byIndex.get(ev.logIndex - 1);
    if (
      t === undefined ||
      !isTransfer(t, 'token') ||
      addr(t.ev, 'from') !== addr(ev, fromKey) ||
      addr(t.ev, 'to') !== addr(ev, toKey) ||
      uint(t.ev, 'value') !== uint(ev, 'amount')
    ) {
      throw new ClassificationError(`${ev.eventName} ${ev.txHash}:${ev.logIndex} is not immediately preceded by its token Transfer`);
    }
    claims.set(t.ev.logIndex, { kind: ev.eventName === 'ForcedTransfer' ? 'FORCED_TRANSFER' : 'RECOVERY', reasonCode: hex(ev, 'reasonCode') });
  }

  // 1b. A settlement id is terminal on-chain (SETTLED or CANCELLED once): two settlement events with the
  //     same id in one transaction cannot be legitimate.
  const seenIds = new Set<string>();
  for (const { ev, src } of tagged) {
    if (src !== 'settlement' || (ev.eventName !== 'SettlementExecuted' && ev.eventName !== 'SettlementCancelled')) continue;
    const id = hex(ev, 'settlementId').toLowerCase();
    if (seenIds.has(id)) throw new ClassificationError(`settlementId ${id} appears more than once in ${ev.txHash}`);
    seenIds.add(id);
  }

  // 2. Settlements: each SettlementExecuted claims the nearest preceding unclaimed token and USDC Transfers
  //    with exactly its parties and amounts.
  const settlements: SettlementRow[] = [];
  const usdcClaims = new Map<number, Hex>();
  tagged.forEach(({ ev, src }, pos) => {
    if (src !== 'settlement') return;
    if (ev.eventName === 'SettlementCancelled') {
      settlements.push({
        ...anchorOf(ev),
        settlementId: hex(ev, 'settlementId'),
        status: 'CANCELLED',
        seller: addr(ev, 'seller'),
        buyer: addr(ev, 'buyer'),
        tokenAmount: null,
        usdcAmount: null,
        nonce: uint(ev, 'nonce'),
      });
      return;
    }
    if (ev.eventName !== 'SettlementExecuted') return;
    const settlementId = hex(ev, 'settlementId');
    const seller = addr(ev, 'seller');
    const buyer = addr(ev, 'buyer');
    const tokenAmount = amount(ev, 'tokenAmount');
    const usdcAmount = amount(ev, 'usdcAmount');
    const nearest = (src2: Source, from: Address, to: Address, value: bigint, taken: Map<number, unknown>): number => {
      for (let i = pos - 1; i >= 0; i--) {
        const t = tagged[i]!;
        if (!isTransfer(t, src2) || taken.has(t.ev.logIndex)) continue;
        if (addr(t.ev, 'from') === from && addr(t.ev, 'to') === to && uint(t.ev, 'value') === value) return t.ev.logIndex;
      }
      throw new ClassificationError(`SettlementExecuted ${ev.txHash}:${ev.logIndex} has no matching ${src2} Transfer`);
    };
    claims.set(nearest('token', seller, buyer, tokenAmount, claims), { kind: 'DVP', settlementId });
    usdcClaims.set(nearest('usdc', buyer, seller, usdcAmount, usdcClaims), settlementId);
    settlements.push({ ...anchorOf(ev), settlementId, status: 'SETTLED', seller, buyer, tokenAmount, usdcAmount, nonce: uint(ev, 'nonce') });
  });

  // 3. Entries, in log order: each log anchors at most one entry.
  const entries: EntryDraft[] = [];
  const kept: ChainEventRow[] = [];
  for (const { ev, src } of tagged) {
    const made = entryFor(ev, src);
    if (made !== null) entries.push(made);
    if ((src !== 'usdc' && src !== 'native') || made !== null) kept.push(ev);
  }
  return { events: kept, settlements, entries };

  function entryFor(ev: ChainEventRow, src: Source): EntryDraft | null {
    if (src === 'token' && ev.eventName === 'Transfer') {
      const from = addr(ev, 'from');
      const to = addr(ev, 'to');
      const value = amount(ev, 'value');
      // A zero-value Transfer moves nothing: no entry, before any claim check (its annotation, if any, is kept as
      // an event). A deployed token may differ from ours and emit Transfer(0x0,to,0) + ForcedTransfer(0x0,to,0,...).
      if (value === 0n) return null;
      if (from === ZERO && to === ZERO) throw new ClassificationError(`token Transfer ${ev.txHash}:${ev.logIndex} is from and to 0x0`);
      const claim = claims.get(ev.logIndex);
      if (claim !== undefined && (from === ZERO || to === ZERO)) {
        throw new ClassificationError(`token Transfer ${ev.txHash}:${ev.logIndex} is a mint or burn but is claimed as ${claim.kind}`);
      }
      if (from === ZERO) return entry('MINT', ev, ISSUANCE, ttbill('HOLDER_AVAILABLE', to), value);
      if (to === ZERO) return entry('BURN', ev, ttbill('HOLDER_AVAILABLE', from), ISSUANCE, value);
      const debit = ttbill('HOLDER_AVAILABLE', from);
      const credit = ttbill('HOLDER_AVAILABLE', to);
      if (claim === undefined) return entry('TRANSFER', ev, debit, credit, value);
      if (claim.kind === 'DVP') return entry('DVP_DELIVERY', ev, debit, credit, value, claim.settlementId);
      return entry(claim.kind, ev, debit, credit, value, null, claim.reasonCode);
    }
    if (src === 'token' && (ev.eventName === 'TokensFrozen' || ev.eventName === 'TokensUnfrozen')) {
      const w = addr(ev, 'wallet');
      const value = amount(ev, 'amount');
      if (value === 0n) return null;
      return ev.eventName === 'TokensFrozen'
        ? entry('PARTIAL_FREEZE', ev, ttbill('HOLDER_AVAILABLE', w), ttbill('HOLDER_FROZEN', w), value)
        : entry('PARTIAL_UNFREEZE', ev, ttbill('HOLDER_FROZEN', w), ttbill('HOLDER_AVAILABLE', w), value);
    }
    if (src === 'usdc') {
      const settlementId = usdcClaims.get(ev.logIndex);
      if (settlementId === undefined) return null; // not a DvP payment leg: ignored
      const value = amount(ev, 'value');
      if (value === 0n) return null;
      const cash = (w: Address): AccountRef => ({ asset: 'USDC', class: 'EXTERNAL_CASH', wallet: w });
      return entry('DVP_PAYMENT', ev, cash(addr(ev, 'from')), cash(addr(ev, 'to')), value, settlementId);
    }
    if (src === 'native') {
      const from = addr(ev, 'from');
      const to = addr(ev, 'to');
      if ((from === settlementAddr) === (to === settlementAddr)) return null; // untouched, or contract to itself
      const value = amount(ev, 'value');
      if (value === 0n) return null;
      const contract: AccountRef = { asset: 'USDC_NATIVE', class: 'SETTLEMENT_CONTRACT', wallet: settlementAddr };
      return to === settlementAddr
        ? entry('NATIVE_MOVEMENT', ev, EXTERNAL_NATIVE, contract, value)
        : entry('NATIVE_MOVEMENT', ev, contract, EXTERNAL_NATIVE, value);
    }
    return null;
  }
}
