import { Pool as NeonPool } from '@neondatabase/serverless';
import pg from 'pg';

/**
 * Minimal database handle. node-postgres (and the Neon driver) return BIGINT and NUMERIC as
 * strings: keep them as strings or convert with BigInt(), never with Number().
 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /**
   * Runs fn inside BEGIN/COMMIT on one dedicated connection; ROLLBACK and rethrow on throw.
   * Nested tx is refused: savepoints are not supported inside a ledger write (see 0002_triggers.sql).
   */
  tx<T>(fn: (c: Db) => Promise<T>): Promise<T>;
  /**
   * Pins one connection for fn without opening a transaction (e.g. for a session advisory lock).
   * If fn throws, the connection is discarded, so session state such as advisory locks dies with it.
   */
  session<T>(fn: (c: Db) => Promise<T>): Promise<T>;
  /** Closes the pool. Only valid on the handle returned by connect(). */
  end(): Promise<void>;
}

interface ClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  release(destroy?: boolean | Error): void;
}
interface PoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  connect(): Promise<ClientLike>;
  end(): Promise<void>;
}

async function runTx<T>(client: ClientLike, self: Db, fn: (c: Db) => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await fn(self);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // A failed COMMIT (e.g. a deferred constraint trigger) has already ended the transaction; the
    // ROLLBACK is then a no-op. If ROLLBACK itself fails, both errors are surfaced (and the caller
    // discards the connection).
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      throw new AggregateError([err, rollbackErr], 'ledger: transaction failed and ROLLBACK failed');
    }
    throw err;
  }
}

/** A Db bound to one checked-out connection. inTx marks a connection inside BEGIN/COMMIT. */
function bound(client: ClientLike, inTx: boolean): Db {
  const self: Db = {
    query: async <T>(sql: string, params?: unknown[]) => (await client.query(sql, params)) as { rows: T[] },
    tx: async (fn) => {
      if (inTx) throw new Error('ledger: nested transactions are not supported');
      return runTx(client, bound(client, true), fn);
    },
    session: (fn) => fn(self),
    end: () => Promise.reject(new Error('ledger: end() is only valid on the pool')),
  };
  return self;
}

async function withClient<T>(pool: PoolLike, fn: (client: ClientLike) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let result: T;
  try {
    result = await fn(client);
  } catch (err) {
    client.release(true);
    throw err;
  }
  client.release();
  return result;
}

function fromPool(pool: PoolLike): Db {
  return {
    query: async <T>(sql: string, params?: unknown[]) => (await pool.query(sql, params)) as { rows: T[] },
    tx: (fn) => withClient(pool, (client) => runTx(client, bound(client, true), fn)),
    session: (fn) => withClient(pool, (client) => fn(bound(client, false))),
    end: () => pool.end(),
  };
}

/**
 * 'pg' wraps node-postgres Pool (local, CI, Node runner); 'neon' wraps @neondatabase/serverless
 * Pool over WebSocket (same API; use the direct, unpooled endpoint so sessions are real).
 */
export function connect(databaseUrl: string, driver: 'pg' | 'neon'): Db {
  const pool: PoolLike =
    driver === 'pg'
      ? new pg.Pool({ connectionString: databaseUrl })
      : (new NeonPool({ connectionString: databaseUrl }) as unknown as PoolLike);
  return fromPool(pool);
}
