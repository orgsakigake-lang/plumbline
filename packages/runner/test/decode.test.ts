import { treasuryTokenAbi } from '@arc-dvp/core';
import { erc20Abi, pad, type Abi, type Log } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeLogs, PendingLogError, UnknownEventError } from '../src/index.js';
import { ALICE, BOB, cfg, encodeLog, IDENTITY, NATIVE, OPERATOR, REASON, ROLES, SETTLEMENT, TOKEN, TxBuilder, USDC } from './helpers.js';

describe('decodeLogs', () => {
  it('decodes every argument: bigints as decimal strings, checksummed addresses, bytes32 hex, booleans', () => {
    const b = new TxBuilder();
    b.token('ForcedTransfer', { from: ALICE, to: BOB, amount: 12345678901234567890n, reasonCode: REASON, operator: OPERATOR });
    b.token('AddressFrozen', { wallet: ALICE, isFrozen: true, by: OPERATOR });
    b.identity('IdentityRegistered', { wallet: BOB, country: 840, kycVerified: true, accreditedInvestor: false });
    const rows = decodeLogs(b.logs, cfg());
    expect(rows.map((r) => r.decoded)).toEqual([
      { from: ALICE, to: BOB, amount: '12345678901234567890', reasonCode: REASON, operator: OPERATOR },
      { wallet: ALICE, isFrozen: true, by: OPERATOR },
      { wallet: BOB, country: '840', kycVerified: true, accreditedInvestor: false },
    ]);
    expect(rows[0]).toMatchObject({
      address: TOKEN,
      eventName: 'ForcedTransfer',
      blockNumber: 100n,
      txIndex: 3,
      logIndex: 0,
      txHash: b.txHash,
      topics: b.logs[0]!.topics,
      data: b.logs[0]!.data,
    });
  });

  it('checksums the emitter address and decoded addresses of lower-case input logs', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 1n);
    const lower: Log[] = b.logs.map((l) => ({ ...l, address: l.address.toLowerCase() as `0x${string}` }));
    const rows = decodeLogs(lower, cfg({ token: TOKEN }));
    expect(rows[0]!.address).toBe(TOKEN);
    expect(rows[0]!.decoded).toEqual({ from: ALICE, to: BOB, value: '1' });
  });

  it('keeps logs from the six configured emitters and drops all others', () => {
    const b = new TxBuilder();
    b.transfer(ALICE, BOB, 1n); // token
    b.raw(encodeLog(pad('0x99', { size: 20 }), erc20Abi, 'Transfer', { from: ALICE, to: BOB, value: 1n })); // stranger
    b.settlement('Paused', { account: OPERATOR });
    b.identity('IdentityRemoved', { wallet: ALICE });
    b.roles('RoleGranted', { role: REASON, account: ALICE, sender: OPERATOR });
    b.usdc(ALICE, BOB, 1n);
    b.native(ALICE, BOB, 1n);
    const rows = decodeLogs(b.logs, cfg());
    expect(rows.map((r) => [r.logIndex, r.address])).toEqual([
      [0, TOKEN],
      [2, SETTLEMENT],
      [3, IDENTITY],
      [4, ROLES],
      [5, USDC],
      [6, NATIVE],
    ]);
  });

  it('keeps only Transfer logs from USDC and the native emitter', () => {
    const b = new TxBuilder();
    b.raw(encodeLog(USDC, erc20Abi, 'Approval', { owner: ALICE, spender: BOB, value: 1n }));
    b.raw(encodeLog(NATIVE, erc20Abi, 'Approval', { owner: ALICE, spender: BOB, value: 1n }));
    b.raw({ address: USDC, topics: [pad('0xabc', { size: 32 })], data: '0x' });
    b.usdc(ALICE, BOB, 2n);
    expect(decodeLogs(b.logs, cfg()).map((r) => r.logIndex)).toEqual([3]);
  });

  it('a log from a tracked contract that does not decode throws UnknownEventError', () => {
    const unknownTopic = new TxBuilder();
    unknownTopic.raw({ address: TOKEN, topics: [pad('0xabc', { size: 32 })], data: '0x' });
    expect(() => decodeLogs(unknownTopic.logs, cfg())).toThrow(UnknownEventError);

    // An ERC-20 Approval is not an event of the settlement contract.
    const wrongAbi = new TxBuilder();
    wrongAbi.raw(encodeLog(SETTLEMENT, erc20Abi, 'Approval', { owner: ALICE, spender: BOB, value: 1n }));
    expect(() => decodeLogs(wrongAbi.logs, cfg())).toThrow(UnknownEventError);

    // Right topic, malformed body.
    const truncated = new TxBuilder();
    const ok = encodeLog(TOKEN, treasuryTokenAbi as Abi, 'TokensFrozen', { wallet: ALICE, amount: 1n });
    truncated.raw({ ...ok, data: '0x' });
    expect(() => decodeLogs(truncated.logs, cfg())).toThrow(UnknownEventError);
  });

  it('a USDC log with the Transfer topic but a malformed body throws UnknownEventError', () => {
    const b = new TxBuilder();
    const ok = encodeLog(USDC, erc20Abi, 'Transfer', { from: ALICE, to: BOB, value: 1n });
    b.raw({ ...ok, data: '0x' });
    expect(() => decodeLogs(b.logs, cfg())).toThrow(UnknownEventError);
  });

  it.each(['blockNumber', 'blockHash', 'transactionHash', 'transactionIndex', 'logIndex'] as const)(
    'a log with null %s throws PendingLogError',
    (field) => {
      const b = new TxBuilder();
      b.transfer(ALICE, BOB, 1n);
      const pending = [{ ...b.logs[0]!, [field]: null }] as unknown as Log[];
      expect(() => decodeLogs(pending, cfg())).toThrow(PendingLogError);
    },
  );
});
