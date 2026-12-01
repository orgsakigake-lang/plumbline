import { readFileSync } from 'node:fs';
import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { classifyTransaction, decodeLogs } from '../src/index.js';
import { castReceiptLogs, cfg, NATIVE, USDC } from './helpers.js';

const load = (name: string) => castReceiptLogs(JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')));
const nativeTransfer = load('arc-mainnet-native-transfer.json');
const erc20Paired = load('arc-mainnet-erc20-paired.json');

const NOT_IN_FIXTURES = getAddress('0x5e771e0000000000000000000000000000005e77');
const RECIPIENT = getAddress('0x3cc5ec63bb9f2a9f3894c21ffbb8c850e5348e38');
const arc = (settlement = NOT_IN_FIXTURES) => cfg({ usdc: USDC, nativeTransferLog: NATIVE, settlement });

describe('real Arc mainnet receipts', () => {
  it('both receipts classify to zero entries when the settlement contract is not involved', () => {
    for (const logs of [nativeTransfer, erc20Paired]) {
      const c = arc();
      const out = classifyTransaction(decodeLogs(logs, c), c);
      expect(out).toEqual({ events: [], settlements: [], entries: [] });
    }
  });

  it('the native transfer to the settlement contract yields one NATIVE_MOVEMENT of 0x781b0129bc66e78b8 base units', () => {
    const c = arc(RECIPIENT);
    const out = classifyTransaction(decodeLogs(nativeTransfer, c), c);
    expect(out.entries).toHaveLength(1);
    const e = out.entries[0]!;
    expect(e.entryType).toBe('NATIVE_MOVEMENT');
    expect(e.anchor).toEqual({
      blockNumber: 0x2081b02n,
      blockHash: '0xe591107d0dcf8449de577062b1b7bae4dab275cc7954f27b013f38ae0f0fc9db',
      txIndex: 0,
      logIndex: 0,
      txHash: '0xfc432200b2ca0d130ca99cf76f115339256f5d4c4e971d96f199a2e744075c52',
    });
    expect(e.postings).toEqual([
      { account: { asset: 'USDC_NATIVE', class: 'EXTERNAL_NATIVE', wallet: null }, direction: 'DEBIT', amount: 0x781b0129bc66e78b8n },
      { account: { asset: 'USDC_NATIVE', class: 'SETTLEMENT_CONTRACT', wallet: RECIPIENT }, direction: 'CREDIT', amount: 0x781b0129bc66e78b8n },
    ]);
    expect(out.events.map((ev) => [ev.logIndex, ev.address, ev.decoded['value']])).toEqual([[0, NATIVE, '138472198203018999992']]);
  });

  it('in the paired receipt every native log value equals the adjacent USDC log value × 10^12', () => {
    const rows = decodeLogs(erc20Paired, arc());
    const natives = rows.filter((r) => r.address === NATIVE);
    expect(natives.length).toBeGreaterThan(0);
    for (const n of natives) {
      const next = rows.find((r) => r.logIndex === n.logIndex + 1);
      expect(next?.address).toBe(USDC);
      expect(next?.decoded['from']).toBe(n.decoded['from']);
      expect(next?.decoded['to']).toBe(n.decoded['to']);
      expect(BigInt(n.decoded['value'] as string)).toBe(BigInt(next?.decoded['value'] as string) * 10n ** 12n);
    }
  });
});

// Arc Testnet (chain 5042002), saved by `pnpm probe` (scripts/arc-probe.ts) with `cast receipt --json`. Testnet
// emits the same 0xffff…fffe logs as mainnet, so these replay exactly like the mainnet receipts; the probe's
// measurements (counts, rounding, gas, history) are in fixtures/arc-testnet-probe.json.
const testnetNative = load('arc-testnet-native-transfer.json');
const testnetPaired = load('arc-testnet-erc20-paired.json');
const TESTNET_RECIPIENT = getAddress('0x8214f788885a40fc2018c15a5e00bccb9a875ef2');

describe('real Arc Testnet receipts', () => {
  it('both receipts classify to zero entries when the settlement contract is not involved', () => {
    for (const logs of [testnetNative, testnetPaired]) {
      const c = arc();
      const out = classifyTransaction(decodeLogs(logs, c), c);
      expect(out).toEqual({ events: [], settlements: [], entries: [] });
    }
  });

  it('the native transfer to the settlement contract yields one NATIVE_MOVEMENT of 0x41b507f40ac2f5 base units', () => {
    const c = arc(TESTNET_RECIPIENT);
    const out = classifyTransaction(decodeLogs(testnetNative, c), c);
    expect(out.entries).toHaveLength(1);
    const e = out.entries[0]!;
    expect(e.entryType).toBe('NATIVE_MOVEMENT');
    expect(e.anchor).toEqual({
      blockNumber: 0x479d00cn,
      blockHash: '0x24b8ea3c9b853521a2b4a8b58b2d41516efec3be7ddea6066b3576c1425e432c',
      txIndex: 4,
      logIndex: 24,
      txHash: '0x6b4b47df8d816f2accd06796a4053a4cc2dae959fb063d636f1959c0a3c25f9f',
    });
    expect(e.postings).toEqual([
      { account: { asset: 'USDC_NATIVE', class: 'EXTERNAL_NATIVE', wallet: null }, direction: 'DEBIT', amount: 0x41b507f40ac2f5n },
      { account: { asset: 'USDC_NATIVE', class: 'SETTLEMENT_CONTRACT', wallet: TESTNET_RECIPIENT }, direction: 'CREDIT', amount: 0x41b507f40ac2f5n },
    ]);
    expect(out.events.map((ev) => [ev.logIndex, ev.address, ev.decoded['value']])).toEqual([[24, NATIVE, '18494919249937141']]);
  });

  it('in the paired receipt every native log value equals the adjacent USDC log value × 10^12', () => {
    const rows = decodeLogs(testnetPaired, arc());
    const natives = rows.filter((r) => r.address === NATIVE);
    expect(natives).toHaveLength(1);
    for (const n of natives) {
      const next = rows.find((r) => r.logIndex === n.logIndex + 1);
      expect(next?.address).toBe(USDC);
      expect(next?.decoded['from']).toBe(n.decoded['from']);
      expect(next?.decoded['to']).toBe(n.decoded['to']);
      expect(BigInt(n.decoded['value'] as string)).toBe(BigInt(next?.decoded['value'] as string) * 10n ** 12n);
    }
  });

  it('the probe record accounts for every USDC Transfer log in the scanned range and found no unexplained one', () => {
    const probe = JSON.parse(readFileSync(new URL('./fixtures/arc-testnet-probe.json', import.meta.url), 'utf8')) as {
      chainId: string;
      testnetEmitsNativeEmitterLogs: boolean;
      pairing: { usdcLogs: string; pairedAdjacent: string; pairedTwoBefore: string; zeroValueNoNative: string; unpaired: unknown[] };
      rounding: { verdict: string };
    };
    expect(probe.chainId).toBe('5042002');
    expect(probe.testnetEmitsNativeEmitterLogs).toBe(true);
    const p = probe.pairing;
    expect(BigInt(p.pairedAdjacent) + BigInt(p.pairedTwoBefore) + BigInt(p.zeroValueNoNative)).toBe(BigInt(p.usdcLogs));
    expect(p.unpaired).toEqual([]);
    expect(probe.rounding.verdict).toBe('floor');
  });
});
