/**
 * The runner connected AS a login role that holds only ledger_app (0004_roles.sql), not as the owner:
 * migrations run as the owner (freshDb), every runner command runs through the CLI with DATABASE_URL set
 * to the application login. This is the connection the hosted workflow and local runs are meant to use.
 */
import { randomBytes } from 'node:crypto';
import type { Config } from '@arc-dvp/core';
import { connect } from '@arc-dvp/ledger';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { accounts, BASE_URL, freshDb, startChain, type TestChain, type TestDb } from './harness.js';

let chain: TestChain;
let t: TestDb;
let role: string;
let appUrl: string;

beforeAll(async () => {
  chain = await startChain();
});
afterAll(async () => {
  await chain?.stop();
});
beforeEach(async () => {
  t = await freshDb();
  role = `ledger_app_login_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');
  await t.db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await t.db.query(`GRANT ledger_app TO ${role}`);
  const u = new URL(t.url);
  u.username = role;
  u.password = password;
  appUrl = u.toString();
});
afterEach(async () => {
  await t?.drop();
  const admin = connect(BASE_URL, 'pg');
  try {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  } finally {
    await admin.end();
  }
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

describe('runner as a ledger_app login', () => {
  it('sync -> reconcile -> simulate-break -> reconcile -> resolve-break -> reconcile end to end; no UPDATE/DELETE/TRUNCATE/DISABLE TRIGGER', async () => {
    const env = envOf(chain.cfg(), appUrl);
    const who = connect(appUrl, 'pg');
    try {
      const r = await who.query<{ u: string; owner: boolean }>(
        `SELECT current_user AS u, pg_has_role(current_user, (SELECT tableowner FROM pg_tables WHERE tablename = 'journal_entries'), 'USAGE') AS owner`,
      );
      expect(r.rows[0]).toEqual({ u: role, owner: false });
    } finally {
      await who.end();
    }

    const alice = chain.holders[0]!;
    await chain.registerIdentity(alice.address);
    await chain.mint(alice.address, 5n);

    const sync = await cli(['sync'], env);
    expect(sync.err).toEqual([]);
    expect(sync.code).toBe(0);
    expect((await cli(['reconcile'], env)).out[0]).toMatch(/^reconcile: MATCH /);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);

    expect((await cli(['simulate-break', '--holder', alice.address], env)).code).toBe(0);
    const broken = await cli(['reconcile'], env);
    expect(broken.code).toBe(2);
    const snapshot = /\(snapshot (\d+)\)/.exec(broken.out.join('\n'))![1]!;

    const printed = await cli(['resolve-break', '--snapshot', snapshot, '--note', 'reversed', '--print-typed-data'], env);
    expect(printed.code).toBe(0);
    const typed = JSON.parse(printed.out[0]!) as Parameters<(typeof accounts)[0]['signTypedData']>[0] & { message: Record<string, unknown> };
    const signature = await accounts[2]!.signTypedData({
      ...typed,
      message: { ...typed.message, snapshotId: BigInt(String(typed.message['snapshotId'])) },
    } as Parameters<(typeof accounts)[0]['signTypedData']>[0]);
    const resolved = await cli(['resolve-break', '--snapshot', snapshot, '--note', 'reversed', '--signature', signature], env);
    expect(resolved.err.filter((l) => l.startsWith('error'))).toEqual([]);
    expect(resolved.code).toBe(0);

    const fixed = await cli(['reconcile'], env);
    expect(fixed.out[0]).toMatch(/^reconcile: MATCH /);
    expect((await cli(['gate'], env)).out).toEqual(['gate: OPEN']);

    // The application login can append but never rewrite, remove or switch the invariants off.
    const app = connect(appUrl, 'pg');
    try {
      await expect(app.query('UPDATE journal_entries SET memo = memo')).rejects.toThrow(/append-only|permission denied/);
      await expect(app.query('DELETE FROM journal_postings')).rejects.toThrow(/append-only|permission denied/);
      await expect(app.query('UPDATE ledger_accounts SET class = class')).rejects.toThrow(/append-only|permission denied/);
      await expect(app.query('TRUNCATE recon_snapshots CASCADE')).rejects.toThrow(/permission denied/);
      await expect(app.query('ALTER TABLE journal_entries DISABLE TRIGGER USER')).rejects.toThrow(/must be owner/);
    } finally {
      await app.end();
    }
  });
});
