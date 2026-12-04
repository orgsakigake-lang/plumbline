/// <reference lib="webworker" />
// The engine (sandbox.ts) installs the Buffer global before it loads the runner; nothing else imports the runner first.
import snapshotUrl from '../generated/ledger-snapshot.tar.gz?url';
import { createSandbox } from '../engine/sandbox.js';
import { serve } from './rpc.js';
import type { WorkerMessage } from './messages.js';

const post = (m: WorkerMessage) => self.postMessage(m);

const loadSnapshot = async (): Promise<Blob> => {
  const r = await fetch(snapshotUrl);
  if (!r.ok) throw new Error(`ledger snapshot: HTTP ${r.status}`);
  return r.blob();
};

post({ type: 'progress', stage: 'loading' });
createSandbox({ loadSnapshot, onProgress: (stage) => post({ type: 'progress', stage }) }).then(
  (sandbox) => {
    serve(self, sandbox);
    post({ type: 'progress', stage: 'ready' });
  },
  (e: unknown) => post({ type: 'boot-error', message: e instanceof Error ? e.message : String(e) }),
);
