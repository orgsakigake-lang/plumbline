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

export interface ClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  release(destroy?: boolean | Error): void;
}
export async function runTx<T>(client: ClientLike, self: Db, fn: (c: Db) => Promise<T>): Promise<T> {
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
