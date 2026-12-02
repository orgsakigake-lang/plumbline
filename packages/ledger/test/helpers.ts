import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { connect, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';

/** Base URL of a Postgres the tests may create and drop databases on (docker-compose.yml defaults). */
export const BASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://arc:arc_local_dev@127.0.0.1:5433/arc_treasury';

export const CHAIN = 5042002n;
export const START_BLOCK = 100n;

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: BASE_URL });
  try {
    await c.connect();
  } catch (err) {
    throw new Error(
      `ledger tests need PostgreSQL at TEST_DATABASE_URL (${new URL(BASE_URL).host}); ` +
        'start it with `docker compose up -d` from the repo root',
      { cause: err },
    );
  }
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export interface TestDb {
  db: Db;
  url: string;
  /** Opens an extra, independent pool on the same database (for concurrency tests). */
  other(): Db;
  drop(): Promise<void>;
}

/** Creates an empty, uniquely named database. `migrated` applies all migrations first. */
export async function freshDb(migrated = true): Promise<TestDb> {
  const name = `ledger_test_${randomBytes(6).toString('hex')}`;
  await admin((c) => c.query(`CREATE DATABASE ${name}`));
  const u = new URL(BASE_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const pools: Db[] = [];
  const open = (): Db => {
    const d = connect(url, 'pg');
    pools.push(d);
    return d;
  };
  const db = open();
  if (migrated) await migrate(db);
  return {
    db,
    url,
    other: open,
    drop: async () => {
      for (const p of pools) await p.end();
      await admin((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`));
    },
  };
}

export const hex = (n: number, bytes: number): Buffer => {
  const b = Buffer.alloc(bytes);
  b.writeUInt32BE(n, bytes - 4);
  return b;
};
export const wallet = (n: number): Buffer => hex(n, 20);
export const txHash = (n: number): Buffer => hex(n, 32);

/** Seeds chain_config, the two assets and four accounts used across tests. */
export async function seed(db: Db): Promise<{
  TTBILL: number; USDC: number; issuance: string; alice: string; bob: string; aliceUsdc: string;
}> {
  await db.query('INSERT INTO chain_config (chain_id, start_block) VALUES ($1, $2)', [CHAIN, START_BLOCK]);
  await db.query(
    `INSERT INTO assets (asset_id, chain_id, code, contract_address, decimals) VALUES
       (1, $1, 'TTBILL', $2, 6), (2, $1, 'USDC', $3, 6)`,
    [CHAIN, wallet(0xa1), wallet(0xa2)],
  );
  const acct = async (asset: number, cls: string, w: Buffer | null): Promise<string> => {
    const r = await db.query<{ account_id: string }>(
      `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block)
       VALUES ($1, $2, $3, $4, $5) RETURNING account_id`,
      [CHAIN, asset, cls, w, START_BLOCK],
    );
    return r.rows[0]!.account_id;
  };
  return {
    TTBILL: 1,
    USDC: 2,
    issuance: await acct(1, 'ISSUANCE', null),
    alice: await acct(1, 'HOLDER_AVAILABLE', wallet(0xa11ce)),
    bob: await acct(1, 'HOLDER_AVAILABLE', wallet(0xb0b)),
    aliceUsdc: await acct(2, 'HOLDER_AVAILABLE', wallet(0xa11ce)),
  };
}

let logCounter = 0;

/** Inserts a chain_events row and a CHAIN journal entry anchored on it; returns entry_id. */
export async function chainEntry(
  c: Db,
  opts: { block: bigint; type?: string; txIndex?: number; eventName?: string; topics?: Buffer[] },
): Promise<string> {
  logCounter += 1;
  const tx = txHash(logCounter);
  await c.query(
    `INSERT INTO chain_events (tx_hash, log_index, chain_id, block_number, tx_index, block_hash, address,
                               event_name, topics, data, decoded)
     VALUES ($1, 0, $2, $3, $4, $5, $6, $7, $8, '\\x', '{}')`,
    [tx, CHAIN, opts.block, opts.txIndex ?? 0, txHash(0xb10c), wallet(0xa1), opts.eventName ?? 'Transfer', opts.topics ?? []],
  );
  const r = await c.query<{ entry_id: string }>(
    `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, tx_index, log_index, tx_hash, block_hash)
     VALUES ($1, 'CHAIN', $2, $3, $4, 0, $5, $6) RETURNING entry_id`,
    [CHAIN, opts.type ?? 'TRANSFER', opts.block, opts.txIndex ?? 0, tx, txHash(0xb10c)],
  );
  return r.rows[0]!.entry_id;
}

export async function posting(
  c: Db, entryId: string, accountId: string, assetId: number, direction: 'DEBIT' | 'CREDIT', amount: string,
): Promise<void> {
  await c.query(
    'INSERT INTO journal_postings (entry_id, account_id, asset_id, direction, amount) VALUES ($1, $2, $3, $4, $5)',
    [entryId, accountId, assetId, direction, amount],
  );
}

/** Inserts an indexer checkpoint covering [from, to]. */
export async function checkpoint(db: Db, from: bigint, to: bigint, chainId = CHAIN): Promise<void> {
  await db.query(
    `INSERT INTO indexer_checkpoints (chain_id, from_block, to_block, to_block_hash, entries_written, run_id)
     VALUES ($1, $2, $3, '\\x01', 0, 'run')`,
    [chainId, from, to],
  );
}

/** Inserts a recon snapshot; returns snapshot_id. */
export async function snapshot(
  db: Db, status: 'MATCH' | 'BREAK' | 'ERROR', chainId = CHAIN, checks: object = {},
): Promise<string> {
  const r = await db.query<{ snapshot_id: string }>(
    `INSERT INTO recon_snapshots (chain_id, block_number, status, checks, diff_payload, rpc_endpoint, run_id)
     VALUES ($1, 200, $2, $3, $4, 'http://rpc', 'run-1') RETURNING snapshot_id`,
    [chainId, status, JSON.stringify(checks), status === 'MATCH' ? null : '{"diff":1}'],
  );
  return r.rows[0]!.snapshot_id;
}

export async function resolve(db: Db, snapshotId: string): Promise<void> {
  await db.query(
    `INSERT INTO recon_resolutions (snapshot_id, resolved_by, note, signature) VALUES ($1, $2, 'fixed', '\\x01')`,
    [snapshotId, wallet(0xad)],
  );
}

/**
 * Inserts a balanced MANUAL adjustment (two postings) on `chainId`, creating a throwaway asset and two
 * accounts for it on first use. Returns entry_id.
 */
export async function manualEntry(db: Db, chainId = CHAIN, block = 200n): Promise<string> {
  return db.tx(async (c) => {
    const assetId = chainId === CHAIN ? 90 : 91;
    await c.query(
      `INSERT INTO assets (asset_id, chain_id, code, decimals) VALUES ($1, $2, 'TTBILL', 6) ON CONFLICT DO NOTHING`,
      [assetId, chainId],
    );
    const acct = async (cls: string): Promise<string> => {
      await c.query(
        `INSERT INTO ledger_accounts (chain_id, asset_id, class, wallet, opened_at_block)
         VALUES ($1, $2, $3, NULL, 0) ON CONFLICT DO NOTHING`,
        [chainId, assetId, cls],
      );
      return (await c.query<{ account_id: string }>(
        'SELECT account_id FROM ledger_accounts WHERE chain_id = $1 AND asset_id = $2 AND class = $3',
        [chainId, assetId, cls],
      )).rows[0]!.account_id;
    };
    const debit = await acct('SUSPENSE');
    const credit = await acct('ISSUANCE');
    const e = (await c.query<{ entry_id: string }>(
      `INSERT INTO journal_entries (chain_id, source, entry_type, block_number, memo)
       VALUES ($1, 'MANUAL', 'ADJUSTMENT', $2, 'test adjustment') RETURNING entry_id`,
      [chainId, block],
    )).rows[0]!.entry_id;
    await posting(c, e, debit, assetId, 'DEBIT', '1');
    await posting(c, e, credit, assetId, 'CREDIT', '1');
    return e;
  });
}
