import { types, type PGlite } from '@electric-sql/pglite';
import { Buffer } from 'buffer';
import { runTx, type Db } from './tx-core.js';

/**
 * Options for `new PGlite(...)` so rows look like node-postgres': BIGINT and NUMERIC stay strings,
 * BYTEA is a Buffer. A Buffer bytea parameter needs no serializer.
 */
export const PGLITE_OPTIONS = {
  parsers: {
    [types.INT8]: (s: string) => s,
    [types.NUMERIC]: (s: string) => s,
    [types.BYTEA]: (s: string) => Buffer.from(s.slice(2), 'hex'),
  },
  serializers: {},
};

/** A Db over one PGlite instance (a single connection, so session() just runs fn). */
export function pgliteDb(pg: PGlite, inTx = false): Db {
  const self: Db = {
    query: async <T>(sql: string, params?: unknown[]) => {
      if (params && params.length > 0) return (await pg.query(sql, params)) as { rows: T[] };
      return { rows: ((await pg.exec(sql)).at(-1)?.rows ?? []) as T[] };
    },
    tx: async (fn) => {
      if (inTx) throw new Error('ledger: nested transactions are not supported');
      const txClient = {
        query: async (text: string) => ({ rows: (await pg.exec(text)).at(-1)?.rows ?? [] }),
        release: () => undefined,
      };
      return runTx(txClient, pgliteDb(pg, true), fn);
    },
    session: (fn) => fn(self),
    end: () => Promise.reject(new Error('ledger: end() is only valid on the pool')),
  };
  return self;
}
