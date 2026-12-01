import { getAddress, type Address } from 'viem';
import { bigintToSafeNumber, MAX_SAFE_INTEGER_BIGINT } from './amount.js';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface Config {
  chainId: number;
  rpcUrls: string[];
  finalityDepth: bigint;
  startBlock: bigint;
  logRangeSize: bigint;
  maxStalenessBlocks: bigint;
  databaseUrl: string;
  dbDriver: 'pg' | 'neon';
  token: Address;
  settlement: Address;
  identityRegistry: Address;
  roleRegistry: Address;
  usdc: Address;
  nativeTransferLog: Address | null;
  multicall3: Address;
}

type Env = Record<string, string | undefined>;

const UINT = /^(0|[1-9]\d*)$/;
const FORBIDDEN_CHAIN_ID = 1243n;

export function loadConfig(env: Env): Config {
  const problems: string[] = [];
  const bad = (key: string, why: string): void => {
    problems.push(`${key}: ${why}`);
  };
  const raw = (key: string): string | undefined => {
    const v = env[key]?.trim();
    return v === undefined || v === '' ? undefined : v;
  };

  const big = (key: string, min: bigint): bigint => {
    const v = raw(key);
    if (v === undefined) return bad(key, 'missing'), 0n;
    if (!UINT.test(v)) return bad(key, 'must be a non-negative integer'), 0n;
    const n = BigInt(v);
    if (n < min) return bad(key, `must be >= ${min}`), 0n;
    return n;
  };
  const addr = (key: string): Address => {
    const v = raw(key);
    if (v === undefined) return bad(key, 'missing'), '0x';
    try {
      return getAddress(v);
    } catch {
      return bad(key, 'not a valid address'), '0x';
    }
  };

  let chainId = 0;
  const chainRaw = raw('CHAIN_ID');
  if (chainRaw === undefined) bad('CHAIN_ID', 'missing');
  else if (!UINT.test(chainRaw)) bad('CHAIN_ID', 'must be a positive integer');
  else {
    const c = BigInt(chainRaw);
    if (c < 1n || c > MAX_SAFE_INTEGER_BIGINT) bad('CHAIN_ID', 'out of range');
    else if (c === FORBIDDEN_CHAIN_ID) bad('CHAIN_ID', 'chain id 1243 is not supported');
    else chainId = bigintToSafeNumber(c);
  }

  const rpcRaw = raw('RPC_URLS');
  const rpcUrls: string[] = [];
  if (rpcRaw === undefined) bad('RPC_URLS', 'missing');
  else {
    for (const part of rpcRaw.split(',').map((p) => p.trim()).filter((p) => p !== '')) {
      if (URL.canParse(part) && /^https?:$/.test(new URL(part).protocol)) rpcUrls.push(part);
      else bad('RPC_URLS', 'every entry must be an http(s) URL');
    }
    if (rpcUrls.length === 0 && !problems.some((p) => p.startsWith('RPC_URLS'))) bad('RPC_URLS', 'at least one URL required');
  }

  const finalityDepth = big('FINALITY_DEPTH', 0n);
  const startBlock = big('START_BLOCK', 0n);
  const logRangeSize = big('LOG_RANGE_SIZE', 1n);
  const maxStalenessBlocks = big('MAX_STALENESS_BLOCKS', 1n);

  // The value of DATABASE_URL is a secret and is never echoed.
  const databaseUrl = raw('DATABASE_URL');
  if (databaseUrl === undefined) bad('DATABASE_URL', 'missing');

  const driver = env['DB_DRIVER'];
  let dbDriver: 'pg' | 'neon' = 'pg';
  if (driver === undefined || driver === '') bad('DB_DRIVER', 'missing');
  else if (driver === 'pg' || driver === 'neon') dbDriver = driver;
  else bad('DB_DRIVER', "must be exactly 'pg' or 'neon'");

  const token = addr('TOKEN_ADDRESS');
  const settlement = addr('SETTLEMENT_ADDRESS');
  const identityRegistry = addr('IDENTITY_REGISTRY_ADDRESS');
  const roleRegistry = addr('ROLE_REGISTRY_ADDRESS');
  const usdc = addr('USDC_ADDRESS');
  const multicall3 = addr('MULTICALL3_ADDRESS');

  let nativeTransferLog: Address | null = null;
  if (raw('NATIVE_TRANSFER_LOG_ADDRESS') !== undefined) nativeTransferLog = addr('NATIVE_TRANSFER_LOG_ADDRESS');

  if (problems.length > 0) throw new ConfigError(`invalid configuration: ${problems.join('; ')}`);

  return {
    chainId,
    rpcUrls,
    finalityDepth,
    startBlock,
    logRangeSize,
    maxStalenessBlocks,
    databaseUrl: databaseUrl ?? '',
    dbDriver,
    token,
    settlement,
    identityRegistry,
    roleRegistry,
    usdc,
    nativeTransferLog,
    multicall3,
  };
}
