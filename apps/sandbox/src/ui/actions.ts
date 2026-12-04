import type { Who } from '../worker/client.js';
import { h, panel } from './dom.js';
import { parseAmount } from './format.js';

export interface Trade {
  seller: Who;
  buyer: Who;
  tokenAmount: bigint;
  usdcAmount: bigint;
}

export interface ActionHandlers {
  registerKyc(who: 'alice' | 'bob'): void;
  mintAlice(): void;
  trade(t: Trade): void;
  tradeWithCarol(): void;
  runCheck(): void;
  breakBooks(): void;
  sign(as: 'issuer' | 'outsider'): void;
  tamper(): void;
  letTimePass(): void;
  reset(): void;
}

const button = (label: string, onClick: () => void, title?: string) => {
  const b = h('button', { type: 'button', title }, label);
  b.addEventListener('click', onClick);
  return b;
};

const group = (role: string, note: string, ...children: Node[]) =>
  h('div', { class: 'sb-role', role: 'group', 'aria-label': role }, h('h3', {}, role), h('p', { class: 'sb-role-note' }, note), ...children);

const select = (name: string, options: [Who, string][], selected: Who) =>
  h('select', { name, id: `sb-${name}` }, ...options.map(([v, t]) => h('option', { value: v, selected: v === selected }, t)));

function tradeForm(onTrade: (t: Trade) => void): HTMLFormElement {
  const parties: [Who, string][] = [
    ['alice', 'Alice'],
    ['bob', 'Bob'],
    ['carol', 'Carol'],
  ];
  const seller = select('seller', parties, 'alice');
  const buyer = select('buyer', parties, 'bob');
  const tokens = h('input', { id: 'sb-tokens', name: 'tokens', inputmode: 'decimal', autocomplete: 'off', value: '1000' });
  const usdc = h('input', { id: 'sb-usdc', name: 'usdc', inputmode: 'decimal', autocomplete: 'off', value: '995' });
  const error = h('p', { class: 'sb-form-error', role: 'alert' });
  const field = (label: string, input: HTMLElement) => h('div', { class: 'sb-field' }, h('label', { for: input.id }, label), input);
  const form = h(
    'form',
    { class: 'sb-trade', 'aria-label': 'Trade', novalidate: true },
    h('div', { class: 'sb-fields' }, field('Seller', seller), field('Buyer', buyer), field('tTBILL amount', tokens), field('USDC amount', usdc)),
    error,
    h('button', { type: 'submit' }, 'Settlement agent · Settle the trade'),
  );
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const rule = 'more than zero, with at most 6 decimal places.';
    const tokenAmount = parseAmount(tokens.value);
    const usdcAmount = parseAmount(usdc.value);
    let message = '';
    if (tokenAmount === null) message = `Enter a tTBILL amount ${rule}`;
    else if (usdcAmount === null) message = `Enter a USDC amount ${rule}`;
    else if (seller.value === buyer.value) message = 'The seller and the buyer must be different holders.';
    error.textContent = message;
    if (message !== '' || tokenAmount === null || usdcAmount === null) return;
    onTrade({ seller: seller.value as Who, buyer: buyer.value as Who, tokenAmount, usdcAmount });
  });
  return form;
}

/** From the engine's config (SandboxView.maxStalenessBlocks), so the labels follow it. */
export interface ActionLabels {
  /** Blocks "Let time pass" mines: the staleness limit plus one. */
  staleBlocks: string;
  limit: string;
}

export function mount(parent: HTMLElement, labels: ActionLabels, a: ActionHandlers): void {
  parent.append(
    panel(
      'actions',
      'Actions',
      h('p', { class: 'sim-note' }, 'Everything the tour does, and a few things it does not, grouped by who may do them.'),
      group('Compliance officer', 'Registers investors with the identity registry (KYC).', button('Compliance officer · Register Alice', () => a.registerKyc('alice')), button('Compliance officer · Register Bob', () => a.registerKyc('bob'))),
      group('Issuer', 'Mints tTBILL and signs corrections to the ledger.', button('Issuer · Mint 1,000,000 tTBILL to Alice', a.mintAlice), button('Issuer · Sign the resolution', () => a.sign('issuer'))),
      group(
        'Settlement agent',
        'Settles a ticket both investors signed: tTBILL one way, USDC the other, in one transaction. Only while the gate is OPEN.',
        tradeForm(a.trade),
        button('Settlement agent · Trade with Carol', a.tradeWithCarol, 'Carol is not KYC-verified: the token refuses her. The test USDC for her side is minted first, so each try leaves her some'),
      ),
      group('Operator', 'Runs the runner: sync the chain into the ledger, then reconcile the two.', button('Operator · Run a check', a.runCheck), button('Operator · Break the books (1 base unit off Alice)', a.breakBooks)),
      group('Outsider', 'Holds no role on the chain.', button('Outsider · Sign the resolution', () => a.sign('outsider'))),
      group('Anyone with database access', 'Tries to rewrite history in the ledger.', button('Database user · Try to tamper', a.tamper)),
      group('The sandbox', 'Not a role: controls for this tab.', button(`Time · Let ${labels.staleBlocks} blocks pass`, a.letTimePass, `The gate closes when the last MATCH is more than ${labels.limit} blocks old`), button('Sandbox · Reset', a.reset)),
    ),
  );
}
