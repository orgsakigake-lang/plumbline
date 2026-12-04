import { Buffer } from 'buffer';

// The runner and ledger use the Node global `Buffer` for bytea values. Browsers and workers have none, so
// install the `buffer` package's one. Imported first by sandbox.ts, before anything from @arc-dvp/runner.
(globalThis as { Buffer?: unknown }).Buffer ??= Buffer;
