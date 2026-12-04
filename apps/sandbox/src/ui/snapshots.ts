import type { SandboxView } from '../worker/client.js';
import { h, panel } from './dom.js';
import { formatAmount, NAMES, shortAddr } from './format.js';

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

/** A base-unit amount as the runner records it (a decimal string), in 6 decimals; null means absent. */
const amount = (x: unknown) => (x === null || x === undefined ? 'none' : typeof x === 'string' && /^-?\d+$/.test(x) ? formatAmount(BigInt(x)) : String(x));

/**
 * A diff_payload entry (the runner's reconcile): `{ check, wallet?, field, onchain, ledger }`, read as
 * "Alice balance: chain 999,000, ledger 998,999.999999"; a diff without a wallet keeps its check name
 * ("suspense balance: …"). Anything else as JSON.
 */
function describe(d: unknown, names: ReadonlyMap<string, string>): string {
  if (typeof d === 'object' && d !== null) {
    const o = d as Record<string, unknown>;
    if ('onchain' in o && 'ledger' in o) {
      const subject = typeof o.wallet === 'string' ? (names.get(o.wallet.toLowerCase()) ?? shortAddr(o.wallet)) : String(o.check ?? '');
      return `${subject} ${String(o.field ?? '')}: chain ${amount(o.onchain)}, ledger ${amount(o.ledger)}`;
    }
  }
  return JSON.stringify(d);
}

export function render(view: SandboxView): void {
  const names = new Map(view.holders.map((r) => [r.address.toLowerCase(), NAMES[r.who as keyof typeof NAMES] ?? r.who]));
  empty.hidden = view.snapshots.length > 0;
  body.replaceChildren(
    ...view.snapshots.map((s) =>
      h(
        'tr',
        {},
        h('th', { scope: 'row' }, s.id),
        h('td', {}, h('span', { class: 'sb-status', 'data-status': s.status }, s.status)),
        h('td', {}, s.block),
        h('td', { class: 'sb-diffs' }, s.diffs.length === 0 ? '—' : h('ul', { class: 'plain' }, ...s.diffs.map((d) => h('li', {}, describe(d, names))))),
      ),
    ),
  );
}
