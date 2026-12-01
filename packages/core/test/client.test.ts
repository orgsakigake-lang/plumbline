import { custom, type Transport } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ChainIdMismatchError,
  NoWorkingRpcError,
  createVerifiedClient,
  firstWorkingClient,
  loadConfig,
  redactRpcUrl,
  type Config,
} from '../src/index.js';

const CHAIN = 5042002; // 0x4cef52

function stub(chainHex: string | Error, calls?: string[]): Transport {
  return custom({
    async request({ method }: { method: string }) {
      calls?.push(method);
      if (method !== 'eth_chainId') throw new Error(`unexpected ${method}`);
      if (chainHex instanceof Error) throw chainHex;
      return chainHex;
    },
  }, { retryCount: 0 });
}

describe('createVerifiedClient', () => {
  it('returns a client when chain id matches, calling eth_chainId once', async () => {
    const calls: string[] = [];
    const c = await createVerifiedClient('http://x', CHAIN, stub('0x4cef52', calls));
    expect(c).toBeDefined();
    expect(calls).toEqual(['eth_chainId']);
  });
  it('throws ChainIdMismatchError carrying expected and actual', async () => {
    const err = await createVerifiedClient('http://x', CHAIN, stub('0x1')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainIdMismatchError);
    const e = err as ChainIdMismatchError;
    expect(e.name).toBe('ChainIdMismatchError');
    expect(e.expected).toBe(CHAIN);
    expect(e.actual).toBe(1);
  });
  it('propagates transport errors', async () => {
    await expect(createVerifiedClient('http://x', CHAIN, stub(new Error('down')))).rejects.toThrow();
  });
});

const base = {
  CHAIN_ID: String(CHAIN),
  RPC_URLS: 'http://one,http://two,http://three',
  FINALITY_DEPTH: '1',
  START_BLOCK: '0',
  LOG_RANGE_SIZE: '1',
  MAX_STALENESS_BLOCKS: '1',
  DATABASE_URL: 'postgres://u:p@h/d',
  DB_DRIVER: 'pg',
  TOKEN_ADDRESS: `0x${'1'.repeat(40)}`,
  SETTLEMENT_ADDRESS: `0x${'2'.repeat(40)}`,
  IDENTITY_REGISTRY_ADDRESS: `0x${'3'.repeat(40)}`,
  ROLE_REGISTRY_ADDRESS: `0x${'4'.repeat(40)}`,
  // Arc's fixed addresses (loadConfig requires them on chain 5042002).
  USDC_ADDRESS: '0x3600000000000000000000000000000000000000',
  NATIVE_TRANSFER_LOG_ADDRESS: '0xfffffffffffffffffffffffffffffffffffffffe',
  MULTICALL3_ADDRESS: '0xcA11bde05977b3631167028862bE2a173976CA11',
};
const cfg: Config = loadConfig(base);

describe('firstWorkingClient', () => {
  it('skips a failing first URL', async () => {
    const r = await firstWorkingClient(cfg, (url) =>
      url === 'http://one' ? stub(new Error('refused')) : stub('0x4cef52'),
    );
    expect(r.url).toBe('http://two');
  });
  it('skips a mismatched URL and never returns it', async () => {
    const r = await firstWorkingClient(cfg, (url) =>
      url === 'http://one' ? stub('0x1') : url === 'http://two' ? stub('0x4cef52') : stub('0x1'),
    );
    expect(r.url).toBe('http://two');
  });
  it('throws NoWorkingRpcError listing each failure when none work', async () => {
    const err = await firstWorkingClient(cfg, (url) =>
      url === 'http://one' ? stub('0x1') : stub(new Error('refused')),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoWorkingRpcError);
    const e = err as NoWorkingRpcError;
    expect(e).toBeInstanceOf(AggregateError);
    expect(e.name).toBe('NoWorkingRpcError');
    expect(e.failures).toEqual([
      { endpoint: 'http://one', reason: 'ChainIdMismatchError expected=5042002 actual=1' },
      { endpoint: 'http://two', reason: 'UnknownRpcError' },
      { endpoint: 'http://three', reason: 'UnknownRpcError' },
    ]);
    expect(e.errors).toEqual([]);
  });
  it('never leaks URL secrets via message, failures or JSON', async () => {
    const secret = 'https://user:pw@rpc.example.com/v2/SECRETKEY?x=SECRET';
    const keyed = loadConfig({ ...base, RPC_URLS: `${secret},https://other.example/KEY2` });
    const err = (await firstWorkingClient(keyed, (url) =>
      stub(new Error(`HTTP request failed. URL: ${url}`)),
    ).catch((e: unknown) => e)) as NoWorkingRpcError;
    expect(err).toBeInstanceOf(NoWorkingRpcError);
    const all = [err.message, JSON.stringify(err.failures), JSON.stringify(err), String(err.stack ?? '')].join('\n');
    for (const s of ['SECRETKEY', 'SECRET', 'user', 'pw', 'KEY2', '/v2/']) expect(all).not.toContain(s);
    expect(err.failures[0]?.endpoint).toBe('https://rpc.example.com');
  });
});

describe('redactRpcUrl', () => {
  it('keeps only scheme and host:port', () => {
    expect(redactRpcUrl('https://user:pw@rpc.example.com:8545/v2/KEY?x=1#f')).toBe('https://rpc.example.com:8545');
    expect(redactRpcUrl('http://localhost:8545')).toBe('http://localhost:8545');
    expect(redactRpcUrl('not a url SECRET')).toBe('<invalid-url>');
  });
});
