import type { JournalLine, SandboxView } from '../worker/client.js';
import { h, panel } from './dom.js';
import { ASSET_LABEL, formatAmount } from './format.js';

const list = h('div', { class: 'sb-journal-list', 'data-testid': 'journal', tabindex: '0', 'aria-label': 'Journal entries, newest first' });

export function mount(parent: HTMLElement): void {
  parent.append(panel('journal', 'Journal', h('p', { class: 'sim-note' }, 'The latest 20 entries, newest first. The ledger refuses to change an entry once written.'), list));
}

/** One line per posting: direction, account class, amount in the asset's own decimals. */
const postings = (lines: readonly JournalLine[]) =>
  h(
    'ul',
    { class: 'sb-postings' },
    ...lines.map((l) =>
      h('li', {}, h('span', { class: 'sb-dir' }, l.direction), ` ${l.cls} `, h('span', { class: 'amount-cell' }, formatAmount(BigInt(l.amount), l.decimals)), ` ${ASSET_LABEL[l.asset] ?? l.asset}`),
    ),
  );

export function render(view: SandboxView): void {
  if (view.journal.length === 0) {
    list.replaceChildren(h('p', { class: 'sb-empty' }, 'No entries yet. A check indexes the chain into the journal.'));
    return;
  }
  list.replaceChildren(
    ...view.journal.map((e) =>
      h(
        'article',
        { class: 'sb-entry', 'data-source': e.source },
        h('p', { class: 'sb-entry-head' }, h('strong', {}, `#${e.entryId}`), ` ${e.source}`, e.memo !== null && h('span', { class: 'sb-sub' }, e.memo)),
        postings(e.lines),
      ),
    ),
  );
}
