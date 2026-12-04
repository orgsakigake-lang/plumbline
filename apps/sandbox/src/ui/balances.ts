import type { SandboxView } from '../worker/client.js';
import { h, panel } from './dom.js';
import { formatAmount, NAMES, shortAddr } from './format.js';

const body = h('tbody');

export function mount(parent: HTMLElement): void {
  parent.append(
    panel(
      'balances',
      'Chain against ledger',
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { 'data-testid': 'balances' },
          h('thead', {}, h('tr', {}, ...['Holder', 'KYC', 'tTBILL on chain', 'tTBILL in ledger', 'USDC'].map((t) => h('th', { scope: 'col' }, t)))),
          body,
        ),
      ),
      h('p', { class: 'sim-note' }, 'The ledger learns about chain events only when a check runs (sync, then reconcile), so the two can differ before a check. The check decides.'),
    ),
  );
}

const units = (n: bigint) => `${n.toString(10)} base unit${n === 1n ? '' : 's'}`;

/** One row per holder; a row where chain and ledger differ gets the mismatch style and says by how much. */
export function render(view: SandboxView): void {
  body.replaceChildren(
    ...view.holders.map((r) => {
      const diff = r.chainBalance - r.ledgerBalance;
      const off = diff === 0n ? null : diff < 0n ? -diff : diff;
      return h(
        'tr',
        { class: off === null ? undefined : 'mismatch' },
        h('th', { scope: 'row' }, NAMES[r.who as keyof typeof NAMES] ?? r.who, h('span', { class: 'addr sb-sub', title: r.address }, shortAddr(r.address))),
        h('td', {}, r.kyc ? 'verified' : 'no'),
        h('td', { class: 'amount-cell' }, formatAmount(r.chainBalance)),
        h('td', { class: 'amount-cell' }, formatAmount(r.ledgerBalance), off !== null && h('span', { class: 'sb-sub sb-differs' }, `differs by ${units(off)}`)),
        h('td', { class: 'amount-cell' }, formatAmount(r.usdc)),
      );
    }),
  );
}
