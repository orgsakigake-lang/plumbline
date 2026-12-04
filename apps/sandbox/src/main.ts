// The pre-click page: the boot screen only. The app, the RPC client and (through the worker) the engine load
// after "Start the sandbox", so the first paint stays small.
import '../../../site/assets/site.css';
import './sandbox.css';
import type { Stage } from './worker/messages.js';

const STAGES: Record<Stage, string> = {
  loading: 'Loading the chain and the ledger…',
  chain: 'Chain replayed. Waiting for the ledger…',
  ledger: 'Ledger loaded. Waiting for the chain…',
  ready: 'Worker started. Reading the chain and the ledger…',
};

const start = document.getElementById('start') as HTMLButtonElement;
const status = document.getElementById('boot-status') as HTMLElement;
const fallback = document.getElementById('fallback') as HTMLElement;
const root = document.getElementById('app-root') as HTMLElement;

/** Shown when the browser lacks WebAssembly or workers, or when the worker fails to boot. */
function showFallback(detail?: string, unsupported = false) {
  status.textContent = '';
  fallback.replaceChildren();
  const p = document.createElement('p');
  p.textContent = unsupported ? "This browser can't run the sandbox. It needs WebAssembly and module workers. " : 'The sandbox failed to start. ';
  const a = document.createElement('a');
  a.href = '../#gate';
  a.textContent = 'Read how the gate works instead.';
  p.append(a);
  fallback.append(p);
  if (detail !== undefined) {
    const d = document.createElement('p');
    d.className = 'sb-fallback-detail';
    d.textContent = `The error was: ${detail}`;
    fallback.append(d);
  }
  fallback.hidden = false;
  start.hidden = true;
}

start.addEventListener('click', async () => {
  if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') return showFallback(undefined, true);
  start.disabled = true;
  status.textContent = 'Loading the sandbox code…';
  const t0 = Date.now();
  try {
    const { runApp } = await import('./app.js');
    await runApp(root, (stage) => {
      status.textContent = STAGES[stage];
    });
  } catch (e) {
    showFallback(e instanceof Error ? e.message : String(e));
    return;
  }
  const ms = Date.now() - t0;
  console.info(`sandbox: ready in ${ms} ms`);
  const ds = BigInt(ms) / 100n; // tenths of a second, in integers (no floats in src)
  status.textContent = `Sandbox ready. Started in ${ds / 10n}.${ds % 10n} s.`;
  start.hidden = true;
});
