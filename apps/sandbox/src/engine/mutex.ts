/**
 * A FIFO async mutex: `run` calls fn only after every earlier call has settled, so the sandbox's single
 * PGlite connection never sees two overlapping ledger transactions. A rejection reaches its own caller
 * and does not block the queue.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}
