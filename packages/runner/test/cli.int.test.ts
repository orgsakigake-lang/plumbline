import type { Config } from '@arc-dvp/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolutionToSign } from '../src/break.js';
import { main } from '../src/cli.js';
import { withChainLock } from '../src/lock.js';
import { accounts, freshDb, startChain, type TestChain, type TestDb } from './harness.js';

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

  it('reconcile throwing (database unreachable): exit 3, sanitised; gate with no working RPC: exit 3, sanitised', async () => {
    const badDb = new URL(t.url);
    badDb.pathname = '/no_such_database_x';
    const r = await cli(['reconcile'], envOf(chain.cfg(), badDb.toString()));
    expect(r.code).toBe(3);
    expect(r.err.join('\n')).toMatch(/^reconcile failed: /);
    expect([...r.out, ...r.err].join('\n')).not.toContain(badDb.toString());

    const keyed = 'http://127.0.0.1:1/v2/SECRETKEY123';
    const g = await cli(['gate'], envOf(chain.cfg({ rpcUrls: [keyed] }), t.url));
    expect(g.code).toBe(3);
    expect(g.err.join('\n')).toContain('NoWorkingRpcError');
    expect([...g.out, ...g.err].join('\n')).not.toContain('SECRETKEY123');
  });

  it('resolve-break: the plan goes to stderr, only the signable JSON to stdout; submit prints the plan before writing', async () => {
    const env = envOf(chain.cfg(), t.url);
    const alice = chain.holders[0]!;
    await chain.registerIdentity(alice.address);
    await chain.mint(alice.address, 5n);
    expect((await cli(['run'], env)).code).toBe(0);
    expect((await cli(['simulate-break', '--holder', alice.address], env)).code).toBe(0);
    const broken = await cli(['run'], env);
    expect(broken.code).toBe(2);
    const snapshot = /\(snapshot (\d+)\)/.exec(broken.out.join('\n'))![1]!;
    const p = await cli(['resolve-break', '--snapshot', snapshot, '--note', 'n', '--print-typed-data'], env);
    expect(p.code).toBe(0);
    expect(p.out).toHaveLength(1);
    const typed = JSON.parse(p.out[0]!) as { message: { snapshotId: string } };
    expect(typed.message.snapshotId).toBe(snapshot);
    const block = /BREAK at block (\d+)/.exec(broken.out.join('\n'))![1]!;
    expect(p.err[0]).toBe(`resolution plan: BREAK snapshot ${snapshot} at block ${block}`);
    expect(p.err).toContain(`  asset=TTBILL class=HOLDER_AVAILABLE wallet=${alice.address} direction=CREDIT amount=1`);

    const td = await resolutionToSign({ db: t.db, cfg: chain.cfg() }, { snapshotId: BigInt(snapshot), note: 'n' });
    const s = await cli(['resolve-break', '--snapshot', snapshot, '--note', 'n', '--signature', await accounts[2]!.signTypedData(td)], env);
    expect(s.code).toBe(0);
    expect(s.err[0]).toBe(p.err[0]);
    expect(s.out.at(-1)).toMatch(/^resolve-break: resolution 1 /);
  });

  it('gate before any reconciliation: CLOSED, exit 2', async () => {
    const r = await cli(['gate'], envOf(chain.cfg(), t.url));
    expect(r).toEqual({ code: 2, out: ['gate: CLOSED — no reconciliation yet'], err: [] });
  });
});
