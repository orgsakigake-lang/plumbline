/// <reference lib="webworker" />
// The engine (sandbox.ts) installs the Buffer global before it loads the runner; nothing else imports the runner first.
import snapshotUrl from '../generated/ledger-snapshot.tar.gz?url';
import { createSandbox } from '../engine/sandbox.js';
import { serve } from './rpc.js';
import { snapshotBlob } from './snapshot-blob.js';
import type { WorkerMessage } from './messages.js';

const post = (m: WorkerMessage) => self.postMessage(m);

const loadSnapshot = async (): Promise<Blob> => {
  const r = await fetch(snapshotUrl);
  if (!r.ok) throw new Error(`ledger snapshot: HTTP ${r.status}`);
  return snapshotBlob(new Uint8Array(await r.arrayBuffer()));
};

post({ type: 'progress', stage: 'loading' });
try {
  const sandbox = await createSandbox({ loadSnapshot, onProgress: (stage) => post({ type: 'progress', stage }) });
  serve(self, sandbox);
  post({ type: 'progress', stage: 'ready' });
} catch (e) {
  post({ type: 'boot-error', message: e instanceof Error ? e.message : String(e) });
}
