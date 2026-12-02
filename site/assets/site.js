/* global window, document, fetch, AbortSignal */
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

// The live gate. The hourly workflow publishes one JSON document to the repository's `status` branch
// (`pnpm runner status`, plus the time and run id). The chain head is read here, from the public RPC, so
// the staleness rule is applied at the moment of viewing. Anything unreadable is shown as not open.
(() => {
  const STATUS_URL = 'https://raw.githubusercontent.com/orgsakigake-lang/plumbline/status/status.json';
  const RUN_URL = 'https://github.com/orgsakigake-lang/plumbline/actions/runs/';
  const RPC_URL = 'https://rpc.testnet.arc.io';
  const CHAIN_ID = 5042002;
  const MAX_AGE_WITHOUT_HEAD_MS = 3 * 60 * 60 * 1000;

  const box = document.getElementById('live');
  if (!box) return;
  const gate = document.getElementById('live-gate');
  const facts = document.getElementById('live-facts');
  const digits = (v) => typeof v === 'string' && /^[0-9]{1,30}$/.test(v);
  const num = (v) => v.toLocaleString('en-GB');

  const ago = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 1) return 'less than a minute ago';
    if (m < 90) return `${m} minute${m === 1 ? '' : 's'} ago`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h} hours ago`;
    return `${Math.round(h / 24)} days ago`;
  };

  // Pure: what to show for a status document, a chain head (or null) and the current time.
  const view = (s, head, now) => {
    const ok =
      s && s.chainId === CHAIN_ID && (s.gate === 'OPEN' || s.gate === 'CLOSED') && digits(s.maxStalenessBlocks) &&
      (s.latest === null || (s.latest && digits(s.latest.block) && digits(s.latest.snapshotId) && typeof s.latest.status === 'string'));
    if (!ok) return { state: 'unknown', title: 'Status unavailable', detail: 'The status file could not be read. Treat the gate as closed.', rows: [] };

    const at = Date.parse(s.generatedAt);
    const age = Number.isFinite(at) ? now - at : null;
    const rows = [];
    const when = age === null ? 'time not recorded' : ago(age);
    rows.push(['Last check', /^[0-9]+$/.test(s.runId ?? '') ? { text: `${when} (run ${s.runId})`, href: RUN_URL + s.runId } : { text: when }]);
    if (s.latest) rows.push(['Result', { text: `${s.latest.status} at block ${num(BigInt(s.latest.block))} (snapshot ${s.latest.snapshotId})` }]);
    const limit = BigInt(s.maxStalenessBlocks);
    let behind = null;
    if (head !== null && s.latest) {
      behind = head - BigInt(s.latest.block);
      rows.push(['Chain head now', { text: `block ${num(head)}, ${num(behind < 0n ? 0n : behind)} blocks after that check` }]);
    }
    rows.push(['Goes stale after', { text: `${num(limit)} blocks without a new MATCH` }]);

    if (s.gate === 'CLOSED') return { state: 'closed', title: 'Gate closed', detail: `At the last check: ${s.reason ?? 'no reason recorded'}.`, rows };
    if (!s.latest || s.latest.status !== 'MATCH') return { state: 'unknown', title: 'Status unavailable', detail: 'The status file is inconsistent. Treat the gate as closed.', rows };
    if (behind !== null) {
      if (behind > limit) return { state: 'closed', title: 'Gate closed', detail: `Stale: the last MATCH is ${num(behind)} blocks behind the chain, over the limit of ${num(limit)}.`, rows };
      return { state: 'open', title: 'Gate open', detail: `Ledger and chain matched at block ${num(BigInt(s.latest.block))}, and that check is still fresh.`, rows };
    }
    if (age === null || age > MAX_AGE_WITHOUT_HEAD_MS) {
      return { state: 'unknown', title: 'Not confirmed', detail: `The last check passed ${when}, but the chain head could not be read to confirm it is still fresh.`, rows };
    }
    return { state: 'open', title: 'Gate open', detail: `Ledger and chain matched at block ${num(BigInt(s.latest.block))} (${when}).`, rows };
  };

  const show = (v) => {
    box.dataset.state = v.state;
    gate.replaceChildren(
      Object.assign(document.createElement('strong'), { textContent: v.title }),
      Object.assign(document.createElement('span'), { textContent: v.detail }),
    );
    facts.replaceChildren();
    for (const [label, value] of v.rows) {
      const dd = document.createElement('dd');
      if (value.href) dd.append(Object.assign(document.createElement('a'), { href: value.href, textContent: value.text, rel: 'noopener' }));
      else dd.textContent = value.text;
      facts.append(Object.assign(document.createElement('dt'), { textContent: label }), dd);
    }
    facts.hidden = v.rows.length === 0;
  };

  const timeout = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined);
  const readStatus = async () => {
    const r = await fetch(STATUS_URL, { cache: 'no-store', signal: timeout() });
    if (!r.ok) throw new Error(`status ${r.status}`);
    return r.json();
  };
  const readHead = async () => {
    const call = async (method) => {
      const r = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
        signal: timeout(),
      });
      const j = await r.json();
      if (typeof j.result !== 'string' || !/^0x[0-9a-f]+$/i.test(j.result)) throw new Error('bad rpc result');
      return BigInt(j.result);
    };
    if ((await call('eth_chainId')) !== BigInt(CHAIN_ID)) throw new Error('wrong chain');
    return call('eth_blockNumber');
  };

  Promise.all([readStatus().catch(() => null), readHead().catch(() => null)]).then(([s, head]) => {
    let v;
    try {
      v = view(s, head, Date.now());
    } catch {
      v = view(null, null, 0);
    }
    show(v);
  });
})();
