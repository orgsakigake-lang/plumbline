import type { Db } from '@arc-dvp/ledger';

export type ChainLockResult<T> = { locked: false } | { locked: true; result: T };

async function unlock(s: Db, key: string): Promise<void> {
  const r = await s.query<{ ok: boolean }>('SELECT pg_advisory_unlock($1::bigint) AS ok', [key]);
  if (r.rows[0]?.ok !== true) throw new Error(`chain lock ${key} was not held at release`);
}

/**
 * The per-chain run lock (ADR-004 layer 1): a SESSION advisory lock keyed by the chain id as a bigint,
 * taken with pg_try_advisory_lock on one pinned connection. The indexer, the reconciler and the break
 * tooling all take this same lock, so at most one of them works on a chain at a time.
 *
 * fn receives that pinned connection. A session lock survives COMMIT and ROLLBACK, so fn may run any
 * number of `s.tx(...)` transactions on it (one per batch) while the lock is held for the whole call.
 * Returns `{ locked: false }` without calling fn when another session holds the lock. The lock is released
 * before returning or rethrowing; if fn throws, the pinned connection is also discarded by Db.session.
 */
export async function withChainLock<T>(
  db: Db,
  chainId: number | bigint,
  fn: (s: Db) => Promise<T>,
): Promise<ChainLockResult<T>> {
  const key = BigInt(chainId).toString(10);
  return db.session(async (s) => {
    const got = await s.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
    if (got.rows[0]?.locked !== true) return { locked: false };
    let result: T;
    try {
      result = await fn(s);
    } catch (err) {
      try {
        await unlock(s, key);
      } catch (unlockErr) {
        throw new AggregateError([err, unlockErr], `chain lock ${key}: run failed and release failed`);
      }
      throw err;
    }
    await unlock(s, key);
    return { locked: true, result };
  });
}
