import type { SandboxView } from '../worker/client.js';
import { h, panel } from './dom.js';

const state = h('strong', { 'data-testid': 'gate-state' }, '…');
const reason = h('span', { 'data-testid': 'gate-reason' });
const badge = h('p', { class: 'gate sb-gate', 'data-state': 'unknown', role: 'status', 'aria-live': 'polite' }, state, reason);
const head = h('p', { class: 'sim-note' });
/** A one-line copy for narrow screens, where the gate panel sits below the tour: kept in the sticky bar. */
const mini = h('p', { class: 'sb-gate-mini', 'data-state': 'unknown', 'aria-hidden': 'true' });

export function mount(parent: HTMLElement, sticky: HTMLElement): void {
  parent.append(panel('gate', 'Settlement gate', badge, head));
  sticky.append(mini);
}

/** OPEN or CLOSED, with the runner's own reason (readGate) under it. */
export function render(view: SandboxView): void {
  const latest = view.snapshots[0];
  badge.dataset.state = view.gate.open ? 'open' : 'closed';
  state.textContent = view.gate.open ? 'OPEN' : 'CLOSED';
  reason.textContent = view.gate.open
    ? `Trades may settle. Latest check: ${latest?.status ?? 'MATCH'} at block ${latest?.block ?? '?'}.`
    : `${view.gate.reason ?? 'closed'}${(view.gate.reason ?? '').startsWith('stale:') ? ' Run a check to reopen it.' : ''}`;
  mini.dataset.state = badge.dataset.state;
  mini.textContent = `Gate ${state.textContent}${view.gate.open ? '' : `: ${reason.textContent}`}`;
  head.textContent = `Chain head: block ${view.head.toString(10)}. The gate is read from the ledger and the chain head before every trade.`;
}
