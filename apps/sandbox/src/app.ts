// Loaded on "Start the sandbox": starts the worker, builds the panels and wires every action.
import type { Stage } from './worker/messages.js';
import { GateClosedError, startSandbox, TradeInputError, type ActionLine, type ActionResult } from './worker/client.js';
import * as actions from './ui/actions.js';
import * as balances from './ui/balances.js';
import { h } from './ui/dom.js';
import { formatAmount, NAMES, type Holder } from './ui/format.js';
import * as gate from './ui/gate.js';
import * as journal from './ui/journal.js';
import * as log from './ui/log.js';
import * as snapshots from './ui/snapshots.js';
import * as tour from './ui/tour.js';

const E6 = 1_000_000n;
const cmd = (text: string): ActionLine => ({ text, kind: 'cmd' });
const ok = (text: string): ActionLine => ({ text, kind: 'ok' });
const err = (text: string): ActionLine => ({ text, kind: 'err' });

/** Rejects (and leaves `root` empty) when the worker fails to boot. */
export async function runApp(root: HTMLElement, onProgress: (stage: Stage) => void): Promise<void> {
  const sandbox = await startSandbox(onProgress);

  const busy = h('p', { class: 'sb-busy-text', role: 'status', 'aria-live': 'polite' });
  const bar = h('div', { class: 'sb-busy' }, busy);
  const left = h('div', { class: 'sb-col sb-col-tour' });
  const centre = h('div', { class: 'sb-col sb-col-actions' });
  const right = h('div', { class: 'sb-col sb-col-panels' });
  const bottom = h('div', { class: 'sb-col sb-col-log' });
  const app = h('div', { class: 'sb-app', 'data-testid': 'app', 'aria-busy': 'false' }, bar, left, centre, right, bottom);

  function setBusy(text: string | null) {
    app.setAttribute('aria-busy', String(text !== null));
    busy.textContent = text ?? '';
    for (const el of app.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select')) el.disabled = text !== null;
  }

  /**
   * Every action: disable the controls, print the result's lines, re-read the view, re-enable.
   * A refused trade (gate CLOSED, bad input) is printed as an error line under `title`.
   * Resolves false only when something failed unexpectedly (the worker died, say).
   */
  async function act(title: string, run: () => Promise<ActionResult>, busyText = `Working: ${title}…`): Promise<boolean> {
    setBusy(busyText);
    let completed = true;
    try {
      log.append((await run()).lines);
    } catch (e) {
      if (e instanceof GateClosedError || e instanceof TradeInputError) log.append([cmd(title), err(e.message)]);
      else {
        completed = false;
        log.append([cmd(title), err(`the sandbox failed: ${e instanceof Error ? e.message : String(e)}`)]);
      }
    }
    try {
      render(await sandbox.view());
    } catch (e) {
      completed = false;
      log.append([err(`could not read the sandbox state: ${e instanceof Error ? e.message : String(e)}`)]);
    }
    setBusy(null);
    return completed;
  }

  function render(view: Awaited<ReturnType<typeof sandbox.view>>) {
    gate.render(view);
    balances.render(view);
    journal.render(view);
    snapshots.render(view);
  }

  const name = (w: string) => NAMES[w as Holder] ?? w;
  const tradeTitle = (t: actions.Trade) =>
    `Settlement agent · Settle DvP: ${name(t.seller)} sells ${formatAmount(t.tokenAmount)} tTBILL to ${name(t.buyer)} for ${formatAmount(t.usdcAmount)} USDC`;
  const trade = (t: actions.Trade) => act(tradeTitle(t), () => sandbox.trade(t));
  const tourTrade: actions.Trade = { seller: 'alice', buyer: 'bob', tokenAmount: 1_000n * E6, usdcAmount: 995n * E6 };
  const check = () => act('Operator · Run check', () => sandbox.runCheck(), 'Working: sync, then reconcile…');
  const breakBooks = () => act('Operator · Break the books', () => sandbox.breakBooks('alice', 1n));
  const NOTE = 'simulate-break reversed after review';
  const sign = (as: 'issuer' | 'outsider') => act(`${as === 'issuer' ? 'Issuer' : 'Outsider'} · Sign the resolution`, () => sandbox.signResolution(as, NOTE));
  const registerBoth = () =>
    act('Compliance officer · Register Alice and Bob', async () => {
      const a = await sandbox.registerKyc('alice');
      const b = await sandbox.registerKyc('bob');
      return { ok: a.ok && b.ok, lines: [...a.lines, ...b.lines] };
    });
  const mintAlice = () => act('Issuer · Mint 1,000,000 tTBILL to Alice', () => sandbox.mint('alice', 1_000_000n * E6));

  const first = await sandbox.view();
  // One past the runner's staleness limit: the least that closes the gate as stale.
  const staleBlocks = (first.maxStalenessBlocks + 1n).toString(10);

  tour.mount(left, [
    { button: 'Compliance officer · Register Alice and Bob', text: 'The token only moves between verified investors, so both are registered first.', run: registerBoth },
    { button: 'Issuer · Mint 1,000,000 tTBILL to Alice', text: 'The issuer creates the unbacked demo token in Alice’s wallet.', run: mintAlice },
    { button: 'Settlement agent · Try a trade', text: 'Alice tries to sell 1,000 tTBILL to Bob. Refused: there has been no reconciliation yet, so the gate is CLOSED.', run: () => trade(tourTrade) },
    { button: 'Operator · Run the first check', text: 'Sync the chain into the ledger, then compare the two at one block. MATCH: the gate opens.', run: check },
    { button: 'Settlement agent · Alice sells 1,000 tTBILL to Bob for 995 USDC', text: 'Both investors sign the same ticket; the agent settles both legs in one transaction.', run: () => trade(tourTrade) },
    { button: 'Operator · Check the trade', text: 'The trade is indexed and the books still agree with the chain: MATCH.', run: check },
    { button: 'Operator · Break the books', text: 'Move 1 base unit of Alice’s ledger balance to SUSPENSE. The gate closes at once, before any check; a trade now is refused.', run: breakBooks },
    { button: 'Operator · Check the broken books', text: 'BREAK. The difference names Alice: the chain says one amount, the ledger one base unit less.', run: check },
    { button: 'Outsider · Sign the resolution', text: 'Someone without the issuer admin role signs the correction. Rejected, naming their address.', run: () => sign('outsider') },
    { button: 'Issuer · Sign the resolution', text: 'The issuer admin signs. A reversing entry is written beside the original. The gate stays CLOSED: a signature alone never reopens it.', run: () => sign('issuer') },
    { button: 'Operator · Check after the reversal', text: 'MATCH: the gate opens and trading works again.', run: check },
  ]);

  actions.mount(centre, { staleBlocks, limit: first.maxStalenessBlocks.toString(10) }, {
    registerKyc: (who) => void act(`Compliance officer · Register ${name(who)}`, () => sandbox.registerKyc(who)),
    mintAlice: () => void mintAlice(),
    trade: (t) => void trade(t),
    tradeWithCarol: () => void trade({ seller: 'alice', buyer: 'carol', tokenAmount: 1n * E6, usdcAmount: 1n * E6 }),
    runCheck: () => void check(),
    breakBooks: () => void breakBooks(),
    sign: (as) => void sign(as),
    tamper: () => void act('Database user · Try to tamper', () => sandbox.tamper()),
    letTimePass: () => void act(`Time · Let ${staleBlocks} blocks pass`, () => sandbox.letTimePass(), `Working: mining ${staleBlocks} blocks, about 5 seconds…`),
    reset: () =>
      void act(
        'Sandbox · Reset',
        async () => {
          await sandbox.reset();
          tour.reset();
          return { ok: true, lines: [cmd('Sandbox · Reset'), ok('a fresh chain and ledger, back to the genesis')] };
        },
        'Working: starting a fresh chain and ledger…',
      ),
  });

  gate.mount(right, bar);
  balances.mount(right);
  journal.mount(right);
  snapshots.mount(right);
  log.mount(bottom);

  render(first);
  log.append([ok('sandbox ready: a private chain and ledger in this tab; unbacked token, test keys')]);
  root.replaceChildren(app);
}
