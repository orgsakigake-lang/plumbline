import type { Sandbox } from '../engine/sandbox.js';
import type { Stage, WorkerMessage } from './messages.js';
import { connect, type Remote } from './rpc.js';

// Page code imports the engine only through here: the errors the RPC rebuilds, and types.
export { GateClosedError, TradeInputError } from '../engine/errors.js';
export type { ActionLine, ActionResult, Sandbox, SandboxView } from '../engine/sandbox.js';
export type { JournalLine } from '../engine/view.js';
export type { Who } from '../engine/accounts.js';
export type { Remote } from './rpc.js';

/**
 * Starts the sandbox worker. Resolves once it is ready; rejects with the boot error's message, or if the
 * worker itself fails before then.
 */
export function startSandbox(onProgress: (stage: Stage) => void): Promise<Remote<Sandbox>> {
  const worker = new Worker(new URL('./sandbox.worker.ts', import.meta.url), { type: 'module' });
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error(message));
    };
    worker.addEventListener('message', (ev: MessageEvent) => {
      const m = ev.data as WorkerMessage | undefined;
      if (settled || m === undefined || typeof m !== 'object') return;
      if (m.type === 'boot-error') return fail(m.message);
      if (m.type !== 'progress') return;
      onProgress(m.stage);
      if (m.stage === 'ready') {
        settled = true;
        resolve(
          connect<Sandbox>(worker, (fail) =>
            // After ready: a worker crash must fail pending and later calls, not hang them.
            worker.addEventListener('error', (e) => fail(new Error(e.message || 'the sandbox worker died'))),
          ),
        );
      }
    });
    worker.addEventListener('error', (ev) => fail(ev.message || 'the sandbox worker failed to start'));
  });
}
