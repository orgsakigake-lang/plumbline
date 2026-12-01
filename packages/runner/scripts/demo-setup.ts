/**
 * Chain and database setup for scripts/demo-local.sh, reusing the integration-test harness (the same
 * forge script deployment and role holders as the tests). Not part of the runner itself.
 *
 *   create-db <name>   create a database on DEMO_ADMIN_DATABASE_URL's server and apply the migrations
 *   drop-db <name>     drop it
 *   deploy             deploy the stack on RPC_URL (chain CHAIN_ID) with `forge script --broadcast`, then run
 *                      the second step `forge script --sig "verify()"` and take the addresses from the
 *                      verified record; print `export KEY=value` lines
 *   seed               register alice and bob, mint 1,000,000 tTBILL to alice, DvP 1,000 tTBILL for 995 USDC
 *
 * Keys: only Anvil's well-known default test accounts (public test mnemonic). Never use them elsewhere.
 */
import { getAddress, type Address } from 'viem';
import { bigintToSafeNumber, createVerifiedClient } from '@arc-dvp/core';
import { connect, migrate } from '@arc-dvp/ledger';
import { accounts, attachChain, deployStack, MULTICALL3 } from '../test/harness.js';

const E6 = 10n ** 6n;
const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === '') throw new Error(`demo-setup: ${k} is not set`);
  return v;
};
const adminUrl = (): string => process.env['DEMO_ADMIN_DATABASE_URL'] ?? 'postgres://arc:arc_local_dev@127.0.0.1:5433/arc_treasury';
const dbName = (v: string | undefined): string => {
  if (v === undefined || !/^demo_[a-z0-9_]{1,40}$/.test(v)) throw new Error('demo-setup: database name must match demo_[a-z0-9_]+');
  return v;
};

async function admin(sql: string): Promise<void> {
  const d = connect(adminUrl(), 'pg');
  try {
    await d.query(sql);
  } finally {
    await d.end();
  }
}

const [cmd, arg] = process.argv.slice(2);
const chainId = (): number => {
  const v = env('CHAIN_ID');
  if (!/^[1-9]\d{0,9}$/.test(v)) throw new Error('demo-setup: CHAIN_ID must be a positive integer');
  return bigintToSafeNumber(BigInt(v));
};
/** Asserts that RPC_URL serves CHAIN_ID (eth_chainId) before anything is sent to it; returns both. */
async function verifiedChain(): Promise<{ rpcUrl: string; id: number }> {
  const rpcUrl = env('RPC_URL');
  const id = chainId();
  await createVerifiedClient(rpcUrl, id);
  return { rpcUrl, id };
}

switch (cmd) {
  case 'create-db': {
    const name = dbName(arg);
    await admin(`CREATE DATABASE ${name}`);
    const u = new URL(adminUrl());
    u.pathname = `/${name}`;
    const db = connect(u.toString(), 'pg');
    try {
      await migrate(db);
    } finally {
      await db.end();
    }
    console.log(`created database ${name} and applied the ledger migrations`);
    break;
  }
  case 'drop-db':
    await admin(`DROP DATABASE IF EXISTS ${dbName(arg)} WITH (FORCE)`);
    break;
  case 'deploy': {
    const { rpcUrl, id } = await verifiedChain();
    const d = await deployStack(rpcUrl, id, { verify: true });
    console.error(`verify(): deployments/${id}.json written after the live-chain checks passed (removed again: demo chain)`);
    const lines: [string, string][] = [
      ['TOKEN_ADDRESS', d.token],
      ['SETTLEMENT_ADDRESS', d.settlement],
      ['IDENTITY_REGISTRY_ADDRESS', d.identityRegistry],
      ['ROLE_REGISTRY_ADDRESS', d.roleRegistry],
      ['USDC_ADDRESS', d.usdc],
      ['MULTICALL3_ADDRESS', MULTICALL3],
      ['START_BLOCK', d.deploymentBlock.toString()],
    ];
    for (const [k, v] of lines) console.log(`export ${k}=${v}`);
    break;
  }
  case 'seed': {
    const addr = (k: string): Address => getAddress(env(k));
    const { rpcUrl, id } = await verifiedChain();
    const chain = await attachChain(rpcUrl, id, {
      token: addr('TOKEN_ADDRESS'),
      settlement: addr('SETTLEMENT_ADDRESS'),
      identityRegistry: addr('IDENTITY_REGISTRY_ADDRESS'),
      roleRegistry: addr('ROLE_REGISTRY_ADDRESS'),
      usdc: addr('USDC_ADDRESS'),
      deploymentBlock: BigInt(env('START_BLOCK')),
    });
    const [alice, bob] = [accounts[5]!, accounts[6]!];
    await chain.registerIdentity(alice.address);
    await chain.registerIdentity(bob.address);
    console.log(`registered identities: alice ${alice.address}, bob ${bob.address} (compliance officer)`);
    await chain.mint(alice.address, 1_000_000n * E6);
    console.log('minted 1000000000000 tTBILL base units (1,000,000 tTBILL) to alice (issuer admin)');
    const r = await chain.settle({ seller: alice, buyer: bob, tokenAmount: 1_000n * E6, usdcAmount: 995n * E6 });
    console.log(`DvP settled in block ${r.blockNumber.toString()}: alice delivers 1000000000 tTBILL base units, bob pays 995000000 USDC base units (transfer agent)`);
    break;
  }
  default:
    console.error('usage: demo-setup.ts create-db <name> | drop-db <name> | deploy | seed');
    process.exit(1);
}
