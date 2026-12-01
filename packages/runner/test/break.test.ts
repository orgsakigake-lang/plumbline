import { getAddress, keccak256, recoverTypedDataAddress, toBytes, type Address } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { adjustmentHash, resolutionTypedData, resolutionTypedDataJson, ZERO_HASH } from '../src/break.js';
import type { PostingDraft } from '../src/types.js';
import { cfg } from './helpers.js';

const W = getAddress('0x5000000000000000000000000000000000000005');
const V = getAddress('0x00000000000000000000000000000000000000aa');

const p = (asset: PostingDraft['account']['asset'], cls: PostingDraft['account']['class'], wallet: Address | null, direction: 'DEBIT' | 'CREDIT', amount: bigint): PostingDraft => ({
  account: { asset, class: cls, wallet },
  direction,
  amount,
});

describe('adjustmentHash (plan decision 8)', () => {
  it('is 32 zero bytes when there is no adjustment', () => {
    expect(adjustmentHash([])).toBe(ZERO_HASH);
    expect(ZERO_HASH).toBe(`0x${'00'.repeat(32)}`);
  });

  it('hashes the UTF-8 JSON array with keys asset,class,wallet,direction,amount, checksummed wallet, decimal amount, no whitespace', () => {
    const json = `[{"asset":"TTBILL","class":"HOLDER_AVAILABLE","wallet":"${W}","direction":"CREDIT","amount":"1"},{"asset":"TTBILL","class":"SUSPENSE","wallet":null,"direction":"DEBIT","amount":"1"}]`;
    const lower = W.toLowerCase() as Address;
    expect(adjustmentHash([p('TTBILL', 'HOLDER_AVAILABLE', lower, 'CREDIT', 1n), p('TTBILL', 'SUSPENSE', null, 'DEBIT', 1n)])).toBe(keccak256(toBytes(json)));
  });

  it('sorts by (asset, class, wallet, direction): input order does not matter; a null wallet sorts first', () => {
    const a = p('TTBILL', 'HOLDER_AVAILABLE', W, 'CREDIT', 5n);
    const b = p('TTBILL', 'HOLDER_AVAILABLE', V, 'DEBIT', 5n);
    const c = p('TTBILL', 'SUSPENSE', null, 'DEBIT', 3n);
    const d = p('TTBILL', 'SUSPENSE', null, 'CREDIT', 3n);
    const e = p('USDC', 'EXTERNAL_CASH', null, 'CREDIT', 7n);
    const sorted = [b, a, d, c, e]; // V < W; CREDIT < DEBIT
    const render = (x: PostingDraft): string =>
      `{"asset":"${x.account.asset}","class":"${x.account.class}","wallet":${x.account.wallet === null ? 'null' : `"${x.account.wallet}"`},"direction":"${x.direction}","amount":"${x.amount.toString()}"}`;
    const expected = keccak256(toBytes(`[${sorted.map(render).join(',')}]`));
    expect(adjustmentHash([e, c, a, d, b])).toBe(expected);
    expect(adjustmentHash([a, b, c, d, e])).toBe(expected);
    const nullFirst = [p('TTBILL', 'SUSPENSE', W, 'DEBIT', 1n), p('TTBILL', 'SUSPENSE', null, 'DEBIT', 1n)];
    expect(adjustmentHash(nullFirst)).toBe(adjustmentHash([nullFirst[1]!, nullFirst[0]!]));
    expect(adjustmentHash(nullFirst)).toBe(keccak256(toBytes(`[${[nullFirst[1]!, nullFirst[0]!].map(render).join(',')}]`)));
  });

  it('changes with any field', () => {
    const one = adjustmentHash([p('TTBILL', 'SUSPENSE', null, 'DEBIT', 1n)]);
    expect(adjustmentHash([p('TTBILL', 'SUSPENSE', null, 'DEBIT', 2n)])).not.toBe(one);
    expect(adjustmentHash([p('TTBILL', 'SUSPENSE', null, 'CREDIT', 1n)])).not.toBe(one);
    expect(adjustmentHash([p('USDC', 'SUSPENSE', null, 'DEBIT', 1n)])).not.toBe(one);
    expect(adjustmentHash([p('TTBILL', 'SUSPENSE', W, 'DEBIT', 1n)])).not.toBe(one);
  });
});

describe('resolutionTypedData', () => {
  const c = cfg({ chainId: 31337 });
  const H = keccak256(toBytes('x'));

  it('is the EIP-712 Resolution of decision 8 (domain ArcTreasuryLedger v1 + chainId, no verifying contract)', () => {
    expect(resolutionTypedData(c, { snapshotId: 12n, note: 'fixed', adjustmentHash: H })).toEqual({
      domain: { name: 'ArcTreasuryLedger', version: '1', chainId: 31337 },
      types: {
        Resolution: [
          { name: 'snapshotId', type: 'uint256' },
          { name: 'note', type: 'string' },
          { name: 'adjustmentHash', type: 'bytes32' },
        ],
      },
      primaryType: 'Resolution',
      message: { snapshotId: 12n, note: 'fixed', adjustmentHash: H },
    });
  });

  it('round-trips: a viem signature over it recovers the signer', async () => {
    const signer = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 2 });
    const td = resolutionTypedData(c, { snapshotId: 3n, note: 'n', adjustmentHash: ZERO_HASH });
    const signature = await signer.signTypedData(td);
    expect(await recoverTypedDataAddress({ ...td, signature })).toBe(signer.address);
  });

  it('serialises to JSON with bigints as decimal strings', () => {
    const json = resolutionTypedDataJson(resolutionTypedData(c, { snapshotId: 123456789012345678901234567890n, note: 'n', adjustmentHash: H }));
    expect(json).not.toContain('\n');
    const parsed = JSON.parse(json) as { message: { snapshotId: string }; domain: { chainId: number } };
    expect(parsed.message.snapshotId).toBe('123456789012345678901234567890');
    expect(parsed.domain.chainId).toBe(31337);
  });
});
