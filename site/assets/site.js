/* global window, document */
// The gate walkthrough. Every output line is copied from a real run of scripts/demo-local.sh.
(() => {
  const sim = document.getElementById('sim');
  if (!sim) return;
  const term = document.getElementById('term');
  const gate = document.getElementById('gate');
  const ledgerAmt = document.getElementById('ledger-amt');
  const buttons = [...sim.querySelectorAll('button[data-act]')];
  const initialTerm = term.innerHTML;

  const TRUE_AMT = '999000000000';
  const FALSE_AMT = '998999999999';

  // state: match | dirty (false entry, not yet checked) | break | reversed (signed, not yet checked)
  const allowed = {
    match: ['break'],
    dirty: ['reconcile'],
    break: ['outsider', 'issuer'],
    reversed: ['reconcile'],
  };

  const gateText = {
    match: ['Gate open', 'Latest check is a MATCH at block 14.'],
    dirty: ['Gate closed', 'The ledger changed since the last MATCH (manual entry 5). No check has run yet.'],
    break: ['Gate closed', 'Latest check is a BREAK: the ledger is 1 base unit below the chain.'],
    reversed: ['Gate closed', 'The reversal is signed and written, but no check has seen it yet.'],
  };

  const line = (text, cls) => {
    const span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text + '\n';
    return span;
  };
  const print = (rows) => {
    term.append(document.createTextNode('\n'));
    for (const [text, cls] of rows) term.append(line(text, cls));
    term.lastChild.textContent = term.lastChild.textContent.replace(/\n$/, '');
    term.scrollTop = term.scrollHeight;
  };

  const render = () => {
    const state = sim.dataset.state;
    for (const b of buttons) {
      if (b.dataset.act === 'reset') continue;
      b.disabled = !allowed[state].includes(b.dataset.act);
    }
    const [head, why] = gateText[state];
    gate.replaceChildren(Object.assign(document.createElement('strong'), { textContent: head }),
      Object.assign(document.createElement('span'), { textContent: why }));
    ledgerAmt.textContent = state === 'dirty' || state === 'break' ? FALSE_AMT : TRUE_AMT;
  };

  const swing = () => {
    sim.removeAttribute('data-swing');
    void sim.offsetWidth;
    sim.setAttribute('data-swing', '');
  };

  const acts = {
    break() {
      print([
        ['$ pnpm runner simulate-break --holder alice --amount 1', 'cmd'],
        ['simulate-break: entry 5 at block 14: DEBIT HOLDER_AVAILABLE alice / CREDIT SUSPENSE, 1 tTBILL base unit(s)'],
        ['$ pnpm runner gate', 'cmd'],
        ['gate: CLOSED — ledger changed since last MATCH (manual entry 5)', 'bad'],
      ]);
      sim.dataset.state = 'dirty';
      swing();
    },
    reconcile() {
      if (sim.dataset.state === 'dirty') {
        print([
          ['$ pnpm runner run', 'cmd'],
          ['reconcile: BREAK at block 14 (snapshot 2)', 'bad'],
          ['  diff: holders alice balance: onchain=999000000000 ledger=998999999999', 'bad'],
          ['  diff: suspense TTBILL balance: onchain=- ledger=1', 'bad'],
        ]);
        sim.dataset.state = 'break';
      } else {
        print([
          ['$ pnpm runner run', 'cmd'],
          ['reconcile: MATCH at block 14 (snapshot 4)', 'good'],
          ['$ pnpm runner gate', 'cmd'],
          ['gate: OPEN', 'good'],
        ]);
        sim.dataset.state = 'match';
        swing();
      }
    },
    outsider() {
      print([
        ['$ pnpm runner resolve-break --snapshot 2 --signature <outsider>', 'cmd'],
        ['error: NotAuthorizedError: recovered signer does not hold ISSUER_ADMIN_ROLE in RoleRegistry', 'bad'],
        ['(nothing written)'],
      ]);
    },
    issuer() {
      print([
        ['$ pnpm runner resolve-break --snapshot 2 --signature <issuer admin>', 'cmd'],
        ['reversal 1: reverses entry 5 (memo "simulate-break")'],
        ['resolve-break: resolution 1 for snapshot 2 signed by issuer (ISSUER_ADMIN_ROLE); reversing entry 7'],
        ['$ pnpm runner gate', 'cmd'],
        ['gate: CLOSED — latest snapshot is BREAK (id 2, block 14)', 'bad'],
      ]);
      sim.dataset.state = 'reversed';
    },
    reset() {
      term.innerHTML = initialTerm;
      sim.dataset.state = 'match';
      swing();
    },
  };

  sim.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    acts[b.dataset.act]();
    render();
  });
  render();
})();

// The deployment section, filled from assets/deployment.js (generated from the deployment record).
(() => {
  const d = window.PLUMBLINE_DEPLOYMENT;
  if (!d) return;
  const link = (path, text) => {
    const a = document.createElement('a');
    a.href = `${d.explorer}/${path}`;
    a.textContent = text;
    a.className = 'addr';
    a.rel = 'noopener';
    return a;
  };
  document.getElementById('deploy-intro').textContent =
    `Deployed at block ${d.deploymentBlock} on chain ${d.chainId}. Each address opens in the Arc Testnet explorer.`;
  const table = document.getElementById('deploy-table');
  const body = table.querySelector('tbody');
  for (const [name, address] of d.contracts) {
    const tr = document.createElement('tr');
    const th = Object.assign(document.createElement('th'), { scope: 'row', textContent: name });
    const td = document.createElement('td');
    td.append(link(`address/${address}`, address));
    tr.append(th, td);
    body.append(tr);
  }
  table.hidden = false;
  const facts = document.getElementById('deploy-facts');
  for (const [label, text, path] of d.facts ?? []) {
    const dt = Object.assign(document.createElement('dt'), { textContent: label });
    const dd = document.createElement('dd');
    dd.append(path ? link(path, text) : document.createTextNode(text));
    facts.append(dt, dd);
  }
  facts.hidden = (d.facts ?? []).length === 0;
})();
