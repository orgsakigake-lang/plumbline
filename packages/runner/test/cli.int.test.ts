import { redactRpcUrl, type Config } from '@arc-dvp/core';
import { createWalletClient, http, toEventSelector } from 'viem';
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
  it('run with no working RPC before any checkpoint: exit 3, sanitised message, no snapshot (nothing to anchor it to)', async () => {
    const keyed = 'http://127.0.0.1:1/v2/SECRETKEY123';
    const r = await cli(['run'], envOf(chain.cfg({ rpcUrls: [keyed] }), t.url));
    expect(r.code).toBe(3);
    const text = [...r.out, ...r.err].join('\n');
    expect(text).toContain('sync failed: NoWorkingRpcError');
    expect(text).toContain('http://127.0.0.1:1');
    expect(text).toContain('sync: no indexer checkpoint yet: no ERROR snapshot written (nothing to anchor it to)');
    expect(text).not.toContain('SECRETKEY123');
    expect(text).not.toContain(t.url);
    expect((await t.db.query('SELECT 1 FROM recon_snapshots')).rows).toEqual([]);
  });

  it('RPC failure during sync after a MATCH: ERROR snapshot at the checkpoint, gate CLOSED; the next good run reopens it', async () => {
    const env = envOf(chain.cfg(), t.url);
    expect((await cli(['run'], env)).code).toBe(0);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);
    const checkpoint = (await t.db.query<{ b: string }>('SELECT max(to_block)::text AS b FROM indexer_checkpoints')).rows[0]!.b;

    const keyed = 'http://127.0.0.1:1/v2/SECRETKEY123';
    for (const command of ['run', 'sync']) {
      const r = await cli([command], envOf(chain.cfg({ rpcUrls: [keyed] }), t.url));
      expect(r.code).toBe(3);
      expect(r.err.join('\n')).toContain('sync failed: NoWorkingRpcError');
      expect(r.out.at(-1)).toMatch(new RegExp(`^sync: ERROR snapshot \\d+ at block ${checkpoint} \\(gate CLOSED until the next good run\\)$`));
      expect([...r.out, ...r.err].join('\n')).not.toContain('SECRETKEY123');
    }
    const snaps = await t.db.query<{ snapshot_id: string; status: string; block_number: string; rpc_endpoint: string; checks: unknown; diff_payload: { block: string; check: string; error: { kind: string; message: string } } }>(
      `SELECT snapshot_id, status::text AS status, block_number::text AS block_number, rpc_endpoint, checks, diff_payload
         FROM recon_snapshots ORDER BY snapshot_id`,
    );
    expect(snaps.rows.map((x) => x.status)).toEqual(['MATCH', 'ERROR', 'ERROR']);
    const e = snaps.rows[2]!;
    expect(e.block_number).toBe(checkpoint);
    expect(e.rpc_endpoint).toBe('<none>');
    expect(e.checks).toEqual({ sync: { ok: false } });
    expect(e.diff_payload.block).toBe(checkpoint);
    expect(e.diff_payload.check).toBe('sync');
    expect(e.diff_payload.error.kind).toBe('NoWorkingRpcError');
    expect(JSON.stringify(e.diff_payload)).not.toContain('SECRETKEY123');

    expect(await cli(['gate'], env)).toEqual({
      code: 2,
      out: [`gate: CLOSED — latest snapshot is ERROR (id ${e.snapshot_id}, block ${checkpoint})`],
      err: [],
    });
    const good = await cli(['run'], env);
    expect(good.code).toBe(0);
    expect(good.out.at(-1)).toMatch(/^reconcile: MATCH at block \d+ \(snapshot 4\)$/);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);
  });

  it('classifier failure during sync: ERROR snapshot (ClassificationError, redacted endpoint), gate CLOSED; a good run reopens it', async () => {
    const env = envOf(chain.cfg(), t.url);
    expect((await cli(['run'], env)).code).toBe(0);
    const checkpoint = (await t.db.query<{ b: string }>('SELECT max(to_block)::text AS b FROM indexer_checkpoints')).rows[0]!.b;
    const before = await chain.snapshot();

    // The settlement address now emits SettlementExecuted(0, 0x0, 0x0, 0, 0, 0) with no matching Transfer:
    // LOG4(offset 0, size 0x60, topic0 = selector, topics 1-3 = 0).
    const selector = toEventSelector('SettlementExecuted(bytes32,address,address,uint256,uint256,uint256)').slice(2);
    await chain.test.setCode({ address: chain.addresses.settlement, bytecode: `0x6000600060007f${selector}60606000a400` });
    const w = createWalletClient({ account: accounts[9]!, transport: http(chain.rpcUrl) });
    const hash = await w.sendTransaction({ chain: null, to: chain.addresses.settlement, data: '0x' });
    await chain.client.waitForTransactionReceipt({ hash, pollingInterval: 50 });

    const r = await cli(['run'], env);
    expect(r.code).toBe(3);
    expect(r.err.join('\n')).toContain('sync failed: ClassificationError');
    const e = (await t.db.query<{ snapshot_id: string; status: string; block_number: string; rpc_endpoint: string; diff_payload: { check: string; error: { kind: string; message: string } } }>(
      `SELECT snapshot_id, status::text AS status, block_number::text AS block_number, rpc_endpoint, diff_payload
         FROM recon_snapshots ORDER BY snapshot_id DESC LIMIT 1`,
    )).rows[0]!;
    expect(e).toMatchObject({ status: 'ERROR', block_number: checkpoint, rpc_endpoint: redactRpcUrl(chain.rpcUrl) });
    expect(e.diff_payload.check).toBe('sync');
    expect(e.diff_payload.error.kind).toBe('ClassificationError');
    expect(e.diff_payload.error.message).toContain('has no matching token Transfer');
    expect((await cli(['gate'], env)).out).toEqual([`gate: CLOSED — latest snapshot is ERROR (id ${e.snapshot_id}, block ${checkpoint})`]);

    // The fault is cured (here: the offending block never happened); the next good run reopens the gate.
    await chain.revert(before);
    expect((await cli(['run'], env)).code).toBe(0);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);
  });

  it('run then gate: MATCH exit 0, "gate: OPEN"; lock held: exit 4', async () => {
    const env = envOf(chain.cfg(), t.url);
    const r = await cli(['run'], env);
    expect(r.code).toBe(0);
    expect(r.out.at(-1)).toMatch(/^reconcile: MATCH at block \d+ \(snapshot 1\)$/);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);
    const st = await cli(['status'], env);
    expect(st.code).toBe(0);
    expect(st.out).toHaveLength(1);
    const report = JSON.parse(st.out[0]!) as { latest: { block: string }; head: string };
    expect(report).toEqual({
      chainId: chain.chainId,
      gate: 'OPEN',
      reason: null,
      head: expect.stringMatching(/^\d+$/),
      maxStalenessBlocks: chain.cfg().maxStalenessBlocks.toString(10),
      latest: { snapshotId: '1', status: 'MATCH', block: expect.stringMatching(/^\d+$/) },
    });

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

  it('status before any reconciliation: one JSON line, gate CLOSED, exit 0 (a report, not a verdict)', async () => {
    const r = await cli(['status'], envOf(chain.cfg(), t.url));
    expect(r.code).toBe(0);
    expect(r.err).toEqual([]);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ gate: 'CLOSED', reason: 'no reconciliation yet', latest: null });
  });
});
