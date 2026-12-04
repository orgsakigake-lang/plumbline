import type { SandboxView } from '../engine/view.js';
import { h, panel } from './dom.js';
import { shortAddr } from './format.js';

const body = h('tbody');
const empty = h('p', { class: 'sb-empty' }, 'No checks yet.');

export function mount(parent: HTMLElement): void {
  parent.append(
    panel(
      'snapshots',
      'Snapshots',
      h('p', { class: 'sim-note' }, 'Each check records one snapshot: the ledger compared with the chain at one block.'),
      empty,
      h(
        'div',
        { class: 'table-wrap' },
        h('table', { 'data-testid': 'snapshots' }, h('thead', {}, h('tr', {}, ...['Snapshot', 'Status', 'Block', 'Difference'].map((t) => h('th', { scope: 'col' }, t)))), body),
      ),
    ),
  );
}

/** A diff_payload entry (the runner's reconcile): `{ check, wallet?, field, onchain, ledger }`; anything else as JSON. */
function describe(d: unknown): string {
  if (typeof d === 'object' && d !== null) {
    const o = d as Record<string, unknown>;
    if ('onchain' in o && 'ledger' in o) {
      const who = typeof o.wallet === 'string' ? ` ${shortAddr(o.wallet)}` : '';
      const v = (x: unknown) => (x === null || x === undefined ? 'none' : String(x));
      return `${v(o.check)}${who} ${v(o.field)}: chain ${v(o.onchain)}, ledger ${v(o.ledger)}`;
    }
  }
  return JSON.stringify(d);
}

export function render(view: SandboxView): void {
  empty.hidden = view.snapshots.length > 0;
  body.replaceChildren(
    ...view.snapshots.map((s) =>
      h(
        'tr',
        {},
        h('th', { scope: 'row' }, s.id),
        h('td', {}, h('span', { class: 'sb-status', 'data-status': s.status }, s.status)),
        h('td', {}, s.block),
        h('td', { class: 'sb-diffs' }, s.diffs.length === 0 ? '—' : h('ul', { class: 'plain' }, ...s.diffs.map((d) => h('li', { class: 'addr' }, describe(d))))),
      ),
    ),
  );
}
