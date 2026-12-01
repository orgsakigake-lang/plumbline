import { pad, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { classifyTransaction, decodeLogs } from '../src/index.js';
import { ALICE, BOB, CAROL, cfg, TxBuilder } from './helpers.js';

/** Deterministic xorshift64 PRNG over bigint: reproducible cases without a new dependency. */
class Rng {
  private s: bigint;
  constructor(seed: bigint) {
    this.s = seed;
  }
  next(): bigint {
    const M = (1n << 64n) - 1n;
    this.s ^= (this.s << 13n) & M;
    this.s ^= this.s >> 7n;
    this.s ^= (this.s << 17n) & M;
    return this.s;
  }
  below(n: number): number {
    return Number(this.next() % BigInt(n));
  }
  /** An amount, zero about one time in eight. */
  amount(): bigint {
    return this.below(8) === 0 ? 0n : (this.next() % 1_000_000n) + 1n;
  }
  bool(): boolean {
    return this.below(2) === 0;
  }
}

const PEOPLE: Address[] = [ALICE, BOB, CAROL];
const SHAPES = ['mint', 'burn', 'transfer', 'freeze', 'unfreeze', 'forced', 'recovery', 'settle', 'donation'] as const;
const nz = (v: bigint) => (v > 0n ? 1 : 0);

/** Appends one random legal shape to the builder and returns how many entries it must produce. */
function addShape(b: TxBuilder, r: Rng, nativeEnabled: boolean, sid: Hex): number {
  const shape = SHAPES[r.below(SHAPES.length)]!;
  const i = r.below(3);
  const x = PEOPLE[i]!;
  const y = PEOPLE[(i + 1 + r.below(2)) % 3]!; // distinct from x
  const a = r.amount();
  switch (shape) {
    case 'mint':
      b.mint(x, a);
      return nz(a);
    case 'burn':
      b.burn(x, a);
      return nz(a);
    case 'transfer':
      b.transfer(x, r.bool() ? y : x, a);
      return nz(a);
    case 'freeze':
      b.freeze(x, a);
      return nz(a);
    case 'unfreeze':
      b.unfreeze(x, a);
      return nz(a);
    case 'forced': {
      const shortfall = r.bool() ? r.amount() : 0n;
      b.forced(x, y, a, shortfall);
      return nz(shortfall) + nz(a);
    }
    case 'recovery': {
      const frozen = r.bool() ? r.amount() : 0n;
      b.recovery(x, y, a, frozen, r.bool());
      return 2 * nz(frozen) + nz(a);
    }
    case 'settle': {
      const u = r.amount();
      b.settle(sid, x, y, a, u, r.next() % 1000n, r.bool());
      return nz(a) + nz(u);
    }
    case 'donation': {
      const withNative = r.bool();
      b.donation(x, a, withNative);
      return nativeEnabled && withNative ? nz(a) : 0;
    }
  }
}

describe('property: random legal transactions', () => {
  it('every entry is balanced in one asset, anchors ascend and never repeat', () => {
    const r = new Rng(0x9e3779b97f4a7c15n);
    let totalEntries = 0;
    for (let n = 0; n < 1000; n++) {
      const nativeEnabled = r.below(4) !== 0;
      const c = cfg(nativeEnabled ? {} : { nativeTransferLog: null });
      const b = new TxBuilder(pad(`0x${(n + 1).toString(16)}`, { size: 32 }), BigInt(n), r.below(50), r.below(5));
      let expected = 0;
      const shapes = 1 + r.below(6);
      for (let k = 0; k < shapes; k++) expected += addShape(b, r, nativeEnabled, pad(`0x${n.toString(16)}0${k}`, { size: 32 }));

      const { entries, events } = classifyTransaction(decodeLogs(b.logs, c), c);

      expect(entries).toHaveLength(expected);
      totalEntries += entries.length;
      const seen = new Set<string>();
      let last = -1;
      for (const e of entries) {
        expect(e.postings).toHaveLength(2);
        const [p, q] = e.postings as [(typeof e.postings)[0], (typeof e.postings)[0]];
        expect(p.account.asset).toBe(q.account.asset);
        expect(p.amount).toBe(q.amount);
        expect(p.amount > 0n).toBe(true);
        expect(new Set([p.direction, q.direction])).toEqual(new Set(['DEBIT', 'CREDIT']));
        expect(e.anchor.txHash).toBe(b.txHash);
        expect(e.anchor.logIndex).toBeGreaterThan(last);
        last = e.anchor.logIndex;
        const key = `${e.anchor.txHash}:${e.anchor.logIndex}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
        // Every anchor is a stored event.
        expect(events.some((ev) => ev.logIndex === e.anchor.logIndex)).toBe(true);
      }
    }
    expect(totalEntries).toBeGreaterThan(1000);
  });
});
