import type { SandboxView } from '../engine/view.js';
import { h, panel } from './dom.js';

const list = h('div', { class: 'sb-journal-list', tabindex: '0', 'aria-label': 'Journal entries, newest first' });

export function mount(parent: HTMLElement): void {
  parent.append(panel('journal', 'Journal', h('p', { class: 'sim-note' }, 'The latest 20 entries, newest first. Amounts are base units. The ledger refuses to change an entry once written.'), list));
}

/** Postings arrive as `CLASS:DIRECTION:AMOUNT`, comma-joined (view.ts). */
const postings = (s: string) =>
  h(
    'ul',
    { class: 'sb-postings' },
    ...s.split(',').map((p) => {
      const [cls = '', dir = '', amount = ''] = p.split(':');
      return h('li', {}, h('span', { class: 'sb-dir' }, dir), ` ${cls} `, h('span', { class: 'addr' }, amount));
    }),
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
        postings(e.postings),
      ),
    ),
  );
}
