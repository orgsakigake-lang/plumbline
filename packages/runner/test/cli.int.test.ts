import type { Config } from '@arc-dvp/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { withChainLock } from '../src/lock.js';
import { freshDb, startChain, type TestChain, type TestDb } from './harness.js';

let chain: TestChain;
let base: `0x${string}`;
let t: TestDb;

beforeAll(async () => {
  chain = await startChain();
  base = await chain.snapshot();
});
afterAll(async () => {
  await chain?.stop();
});
beforeEach(async () => {
  await chain.revert(base);
  base = await chain.snapshot();
  t = await freshDb();
});
afterEach(async () => {
  await t?.drop();
});

function envOf(c: Config, url: string): Record<string, string> {
  return {
    CHAIN_ID: String(c.chainId),
    RPC_URLS: c.rpcUrls.join(','),
    DATABASE_URL: url,
    DB_DRIVER: 'pg',
    START_BLOCK: c.startBlock.toString(),
    FINALITY_DEPTH: '0',
    LOG_RANGE_SIZE: '1000',
    MAX_STALENESS_BLOCKS: '100',
    TOKEN_ADDRESS: c.token,
    SETTLEMENT_ADDRESS: c.settlement,
    IDENTITY_REGISTRY_ADDRESS: c.identityRegistry,
    ROLE_REGISTRY_ADDRESS: c.roleRegistry,
    USDC_ADDRESS: c.usdc,
    MULTICALL3_ADDRESS: c.multicall3,
  };
}
async function cli(argv: string[], env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, env, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

describe('CLI main', () => {
  it('run with no working RPC: exit 3, sanitised message (no keyed URL, no DATABASE_URL), no snapshot written', async () => {
    const keyed = 'http://127.0.0.1:1/v2/SECRETKEY123';
    const r = await cli(['run'], envOf(chain.cfg({ rpcUrls: [keyed] }), t.url));
    expect(r.code).toBe(3);
    const text = [...r.out, ...r.err].join('\n');
    expect(text).toContain('sync failed: NoWorkingRpcError');
    expect(text).toContain('http://127.0.0.1:1');
    expect(text).not.toContain('SECRETKEY123');
    expect(text).not.toContain(t.url);
    expect((await t.db.query('SELECT 1 FROM recon_snapshots')).rows).toEqual([]);
  });

  it('run then gate: MATCH exit 0, "gate: OPEN"; lock held: exit 4', async () => {
    const env = envOf(chain.cfg(), t.url);
    const r = await cli(['run'], env);
    expect(r.code).toBe(0);
    expect(r.out.at(-1)).toMatch(/^reconcile: MATCH at block \d+ \(snapshot 1\)$/);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);

    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((res) => (entered = res));
    const holder = withChainLock(t.other(), chain.chainId, async () => {
      entered();
      await new Promise<void>((res) => (release = res));
    });
    await inside;
    try {
      expect((await cli(['run'], env)).code).toBe(4);
      expect((await cli(['simulate-break', '--holder', chain.holders[0]!.address], env)).code).toBe(4);
    } finally {
      release();
      await holder;
    }
  });

  it('gate before any reconciliation: CLOSED, exit 2', async () => {
    const r = await cli(['gate'], envOf(chain.cfg(), t.url));
    expect(r).toEqual({ code: 2, out: ['gate: CLOSED — no reconciliation yet'], err: [] });
  });
});
