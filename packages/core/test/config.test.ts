import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/index.js';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const CHECKSUMMED = getAddress(A(0xabc));
const good: Record<string, string> = {
  CHAIN_ID: '31337',
  RPC_URLS: 'https://a.example, http://b.example:8545',
  FINALITY_DEPTH: '12',
  START_BLOCK: '0',
  LOG_RANGE_SIZE: '2000',
  MAX_STALENESS_BLOCKS: '50',
  DATABASE_URL: 'postgres://user:s3cretpw@host/db',
  DB_DRIVER: 'pg',
  TOKEN_ADDRESS: A(0xabc),
  SETTLEMENT_ADDRESS: A(2),
  IDENTITY_REGISTRY_ADDRESS: A(3),
  ROLE_REGISTRY_ADDRESS: A(4),
  USDC_ADDRESS: A(5),
  NATIVE_TRANSFER_LOG_ADDRESS: '',
  MULTICALL3_ADDRESS: A(6),
};

function message(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).name).toBe('ConfigError');
    return (e as Error).message;
  }
  throw new Error('expected ConfigError');
}

const ARC_NATIVE = '0xfffffffffffffffffffffffffffffffffffffffe';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const ARC_MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const arc = (chainId: string): Record<string, string> => ({
  ...good,
  CHAIN_ID: chainId,
  NATIVE_TRANSFER_LOG_ADDRESS: ARC_NATIVE,
  USDC_ADDRESS: ARC_USDC,
  MULTICALL3_ADDRESS: ARC_MULTICALL3,
});

describe('loadConfig on Arc (chain ids 5042, 5042002)', () => {
  it.each(['5042', '5042002'])('chain %s accepts the canonical native emitter, USDC and Multicall3', (id) => {
    const c = loadConfig(arc(id));
    expect(c.nativeTransferLog).toBe(getAddress(ARC_NATIVE));
    expect(c.usdc).toBe(getAddress(ARC_USDC));
    expect(c.multicall3).toBe(getAddress(ARC_MULTICALL3));
  });
  it.each(['5042', '5042002'])('chain %s requires NATIVE_TRANSFER_LOG_ADDRESS (unset or empty is rejected)', (id) => {
    expect(message({ ...arc(id), NATIVE_TRANSFER_LOG_ADDRESS: undefined })).toContain(
      `NATIVE_TRANSFER_LOG_ADDRESS: required on Arc (chain ${id}): must be ${getAddress(ARC_NATIVE)}`,
    );
    expect(message({ ...arc(id), NATIVE_TRANSFER_LOG_ADDRESS: '' })).toContain('NATIVE_TRANSFER_LOG_ADDRESS: required on Arc');
  });
  it.each([
    ['NATIVE_TRANSFER_LOG_ADDRESS', A(7)],
    ['USDC_ADDRESS', A(7)],
    ['MULTICALL3_ADDRESS', A(7)],
  ])('rejects a non-canonical %s on Arc', (key, value) => {
    expect(message({ ...arc('5042002'), [key]: value })).toContain(`${key}: must be `);
  });
  it('off Arc, the native emitter stays optional and any USDC / Multicall3 is accepted', () => {
    expect(loadConfig({ ...good, NATIVE_TRANSFER_LOG_ADDRESS: undefined }).nativeTransferLog).toBeNull();
  });
});

describe('loadConfig: zero addresses', () => {
  it.each(['TOKEN_ADDRESS', 'SETTLEMENT_ADDRESS', 'IDENTITY_REGISTRY_ADDRESS', 'ROLE_REGISTRY_ADDRESS'])(
    'rejects the zero address for %s on every chain',
    (key) => {
      expect(message({ ...good, [key]: A(0) })).toContain(`${key}: must not be the zero address`);
      expect(message({ ...arc('5042002'), [key]: A(0) })).toContain(`${key}: must not be the zero address`);
    },
  );
});

describe('loadConfig', () => {
  it('parses a good env exactly', () => {
    const c = loadConfig(good);
    expect(c.chainId).toBe(31337);
    expect(c.rpcUrls).toEqual(['https://a.example', 'http://b.example:8545']);
    expect(c.finalityDepth).toBe(12n);
    expect(c.startBlock).toBe(0n);
    expect(c.logRangeSize).toBe(2000n);
    expect(c.maxStalenessBlocks).toBe(50n);
    expect(c.dbDriver).toBe('pg');
    expect(c.nativeTransferLog).toBeNull();
    // checksummed
    expect(c.token).toBe(CHECKSUMMED);
  });
  it('absent native transfer log is null; set value is checksummed', () => {
    const rest: Record<string, string | undefined> = { ...good, NATIVE_TRANSFER_LOG_ADDRESS: undefined };
    expect(loadConfig(rest).nativeTransferLog).toBeNull();
    const c = loadConfig({ ...good, NATIVE_TRANSFER_LOG_ADDRESS: A(0xabc).toLowerCase() });
    expect(c.nativeTransferLog).toBe(CHECKSUMMED);
  });
  it('lists every missing key in one error', () => {
    const m = message({});
    for (const k of Object.keys(good).filter((k) => k !== 'NATIVE_TRANSFER_LOG_ADDRESS')) {
      expect(m).toContain(k);
    }
    expect(m).not.toContain('NATIVE_TRANSFER_LOG_ADDRESS');
  });
  it('rejects chain id 1243', () => {
    expect(message({ ...good, CHAIN_ID: '1243' })).toContain('CHAIN_ID');
  });
  it('rejects non-integer / unsafe chain ids', () => {
    expect(message({ ...good, CHAIN_ID: '1.5' })).toContain('CHAIN_ID');
    expect(message({ ...good, CHAIN_ID: '9007199254740993' })).toContain('CHAIN_ID');
    expect(message({ ...good, CHAIN_ID: '0' })).toContain('CHAIN_ID');
  });
  it('validates rpc urls, driver, addresses, numeric bounds and reports all', () => {
    const m = message({
      ...good,
      RPC_URLS: 'https://ok.example,ftp://bad,notaurl',
      DB_DRIVER: 'sqlite',
      TOKEN_ADDRESS: '0x123',
      FINALITY_DEPTH: '-1',
      START_BLOCK: '1.5',
      LOG_RANGE_SIZE: '0',
      MAX_STALENESS_BLOCKS: '0',
    });
    for (const k of ['RPC_URLS', 'DB_DRIVER', 'TOKEN_ADDRESS', 'FINALITY_DEPTH', 'START_BLOCK', 'LOG_RANGE_SIZE', 'MAX_STALENESS_BLOCKS']) {
      expect(m).toContain(k);
    }
    expect(m).not.toContain('SETTLEMENT_ADDRESS');
  });
  it('requires at least one rpc url', () => {
    expect(message({ ...good, RPC_URLS: ' , ' })).toContain('RPC_URLS');
  });
  it('accepts neon and rejects other cases', () => {
    expect(loadConfig({ ...good, DB_DRIVER: 'neon' }).dbDriver).toBe('neon');
    expect(message({ ...good, DB_DRIVER: 'PG' })).toContain('DB_DRIVER');
  });
  it('never leaks DATABASE_URL in errors', () => {
    const secretUrl = 'postgres://admin:s3cretpw@db.example.com:5432/arc?sslmode=require';
    const m = message({ ...good, DATABASE_URL: secretUrl, TOKEN_ADDRESS: 'x', DB_DRIVER: 'sqlite', CHAIN_ID: '1243' });
    expect(m).toContain('TOKEN_ADDRESS');
    for (const s of ['s3cretpw', 'admin', 'db.example.com', 'postgres://']) expect(m).not.toContain(s);
    // and a missing DATABASE_URL is reported by key only
    expect(message({ ...good, DATABASE_URL: '' })).toContain('DATABASE_URL');
  });
});
