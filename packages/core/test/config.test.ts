import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/index.js';

const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const CHECKSUMMED = getAddress(A(0xabc));
const good: Record<string, string> = {
  CHAIN_ID: '5042002',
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

describe('loadConfig', () => {
  it('parses a good env exactly', () => {
    const c = loadConfig(good);
    expect(c.chainId).toBe(5042002);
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
