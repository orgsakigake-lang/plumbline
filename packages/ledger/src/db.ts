import { Pool as NeonPool } from '@neondatabase/serverless';
import pg from 'pg';
import { runTx, type ClientLike, type Db } from './tx-core.js';

export type { Db };

interface PoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  connect(): Promise<ClientLike>;
  end(): Promise<void>;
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
