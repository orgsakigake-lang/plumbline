export type Stage = 'loading' | 'chain' | 'ledger' | 'ready';
/** Worker-to-page messages outside the RPC (which carries `id`). */
export type WorkerMessage = { type: 'progress'; stage: Stage } | { type: 'boot-error'; message: string };
