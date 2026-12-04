# In-Browser Sandbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A page at `https://orgsakigake-lang.github.io/plumbline/sandbox/` where a visitor, with nothing installed and no wallet, runs the whole Plumbline flow on the real contracts and the real ledger inside their own browser tab: KYC, mint, DvP, reconcile, break the books, a rejected outsider signature, an issuer-signed resolution, and the gate reopening.

**Architecture:** A Web Worker hosts three things: an in-memory EVM (tevm) that replays the real `Deploy.s.sol` deployment from a pre-recorded genesis; PGlite (Postgres compiled to WebAssembly) running the unchanged `packages/ledger/migrations`; and the unchanged `@arc-dvp/runner` functions (`runSync`, `runReconcile`, `simulateBreak`, `resolutionToSign`, `resolveBreak`, `readGate`). The page talks to the worker over a small RPC and renders the chain, the ledger and the gate side by side. No server, no keys leave the tab, and every visitor gets a private world.

**Tech Stack:** Vite 6 + TypeScript (vanilla DOM, like `site/`), `tevm@1.0.0-rc.151` with a pnpm override `"@tevm/actions": "1.0.0-rc.151"` (in-memory EVM, viem-compatible; see Spike findings for why it is pinned), `@electric-sql/pglite`, `buffer` (polyfill for the runner's `Buffer` use), viem 2, Vitest 3, Playwright (one end-to-end test).

**Spec:** This plan carries its own spec (the "Design" section below). The flow it reproduces is the one `packages/runner/test/e2e/demo.int.test.ts` and `scripts/demo-local.sh` already prove. Read that test before starting: the sandbox acceptance test in Task 5 is a port of it.

## Design

**Who plays what.** The visitor drives every role. Each action is labelled with the role that signs it, and the signer is a fixed Anvil default test account, as in the harness (`packages/runner/test/harness.ts`): #0 deployer (also mints MockUSDC), #1 admin Safe stand-in, #2 issuer admin, #3 transfer agent, #4 compliance officer, #5 Alice, #6 Bob, #7 Carol (never KYC'd), #8 outsider (no role). These are public test keys. They run only inside the tab, against a chain that exists only there.

**The gate binds the trade button**, as the design spec's console does (spec line 179: "The console will not build that transaction unless the API reports the gate OPEN"). `trade()` calls `readGate` first and refuses with the gate's reason. So the first trade only works after a first check (no snapshot means CLOSED). That teaches the rule; it is intended.

**The tour** (the order the guide suggests; every action stays available for free play):
1. Compliance officer registers Alice and Bob (KYC).
2. Issuer mints 1,000,000 tTBILL to Alice.
3. Try a trade → refused: "no reconciliation yet".
4. Run a check (sync + reconcile) → MATCH, gate OPEN.
5. Trade: Alice sells 1,000 tTBILL to Bob for 995 USDC (both sign the ticket, the agent settles).
6. Run a check → MATCH.
7. Break the books (1 base unit of Alice's ledger balance to SUSPENSE) → gate CLOSED at once; the trade button is refused.
8. Run a check → BREAK; the diff names Alice, chain vs ledger.
9. Outsider signs the resolution → rejected, naming the outsider's address.
10. Issuer signs → reversal written; gate still CLOSED.
11. Run a check → MATCH, gate OPEN; trading works again.

**Extra actions** that are cheap and each show one rule:
- **Try to tamper:** `UPDATE journal_postings SET amount = amount + 1` → the append-only trigger refuses it; the error is shown verbatim.
- **Trade with Carol:** the token refuses a transfer to an unverified identity; the revert reason is shown.
- **Let time pass:** mine `maxStalenessBlocks + 1` blocks → the gate closes as stale.
- **Reset:** a fresh chain and ledger without reloading.

**Panels:** the gate (state plus the runner's own reason string), chain vs ledger balances in one table with mismatches highlighted, the journal (latest entries with postings), snapshots (status, block, diff), and an activity log printing the runner's own output lines (`gateLine`, `formatResolutionPlan`, snapshot results).

**Not in scope:** a connected wallet, the on-chain pause, freezes and forced transfers in the UI, persistence across reloads, mobile-first layout (it must work on a laptop and degrade readably on a phone).

## Global Constraints

- The runner and ledger source are reused, not forked. Allowed changes: splitting `migrate` (Task 2) and adding new files and exports. No sandbox-specific branches in `packages/runner/src`.
- Migrations run unchanged on PGlite. If one does not, stop and report it; do not edit the SQL to suit PGlite.
- Sandbox chain id: `3_200_001` (outside the harness range `3_100_000..3_199_999` and the Arc ids `5042` / `5042002`).
- Sandbox `Config`: `finalityDepth 0n`, `logRangeSize 1000n`, `maxStalenessBlocks 100n`, `nativeTransferLog null`, `dbDriver 'pg'`, `databaseUrl ''`, `multicall3 0xcA11bde05977b3631167028862bE2a173976CA11`, other addresses from the genesis file.
- Amounts are `bigint` base units end to end; the UI formats with 6 decimals. Never `Number()` an amount.
- Copy keeps the site's disclaimers: on the page and in its `<title>`, say "sandbox", "unbacked" and "test keys"; never say "live" or "real money".
- The heavy bundle (PGlite and tevm) loads only after the visitor clicks "Start the sandbox". The page before that click stays under 100 KB.
- Node 22+, pnpm workspace (`apps/*` is already in `pnpm-workspace.yaml`), ESLint and `tsc` stay clean (`pnpm lint`, `pnpm typecheck`).

## Review Focus

1. **Rapid or double clicks while an action runs.** The worker holds one PGlite connection, so two overlapping ledger transactions would trip the runner's nested-transaction guard. Expect actions to queue, buttons to disable while busy, and no "nested transactions" error. Test: Task 5, `concurrent actions are serialized`.
2. **Browsers that cannot boot it** (no WebAssembly, out of memory, blocked worker). Expect a plain message and a link back to the replayed walkthrough on the landing page, not a blank panel. Test: Task 7, `boot failure shows fallback`.
3. **Bad trade input** (zero, more than the seller holds, non-numeric, more than 6 decimals). Expect a validation message before anything is signed, and a revert reason decoded to its error name if the chain refuses. Test: Task 5, `trade validation`; Task 7 covers the form.
4. **Reset mid-tour.** Expect a fresh world: gate CLOSED with "no reconciliation yet", no snapshots, chain at the genesis head. The old worker state must not leak. Test: Task 5, `reset gives a fresh world`.
5. **Staleness surprising the visitor.** Many actions without a check eventually close the gate as stale. Expect the runner's stale reason to be shown, plus a hint to run a check. Test: Task 5, `stale gate after letting time pass`.

---

### Task 1: Feasibility spike (decision gate) — DONE 2026-12-04, all passed

Ran ahead of the plan as a throwaway script (not in the repo). The findings are below; keep the steps only as a record. When `apps/sandbox` is created in Task 2/3, include the scaffolding listed under **Files** here.

#### Spike findings

What ran: Anvil recorded the real `deployStack(..., { verify: true })` at chain id 3200001. The raw transactions were replayed into a tevm memory client. Then the whole `demo.int.test.ts` sequence ran through the **unchanged** runner against tevm and PGlite: KYC, mint, Carol refused (`NotVerified`), DvP, MATCH, gate OPEN, break with the gate closing at once, BREAK with Alice's diff, outsider rejected, issuer accepted, MATCH, gate OPEN, UPDATE/DELETE/TRUNCATE refused by the triggers, gate stale after 101 blocks. Everything passed.

- **PGlite** (`@electric-sql/pglite@0.6.1`): all four migrations ran unchanged, including `CREATE ROLE ledger_app`, the advisory locks and `hashtextextended`. Parsers: `new PGlite({ parsers: { [types.INT8]: s => s, [types.NUMERIC]: s => s, [types.BYTEA]: s => Buffer.from(s.slice(2), 'hex') } })` (`types` from `@electric-sql/pglite`). A `Buffer` passed as a bytea parameter round-trips with no serializer needed. Adapter: `query(sql, params)` uses `pg.query` when there are params, else `(await pg.exec(sql)).at(-1)?.rows ?? []`; `tx` is `BEGIN`/`COMMIT`/`ROLLBACK` via `exec`; `session(fn)` is `fn(self)`.
- **tevm version:** `tevm@latest` (1.0.0-next.149) and `tevm@rc` (1.0.0-rc.153) both fail at import (`@tevm/errors` lacks `NoSignerAvailableError`). Working set: `tevm@1.0.0-rc.151` plus the override `@tevm/actions` → `1.0.0-rc.151`. Pin both exactly.
- **tevm client:** `createMemoryClient({ common: createCommon({ ...tevmDefault, id: 3200001, loggingLevel: 'warn' }), miningConfig: { type: 'manual' } })` (`createCommon` and `tevmDefault` from `tevm/common`), then `await tevm.tevmReady()`. Funding: `tevmSetAccount({ address, balance })`. Multicall3: `tevmSetAccount({ address, deployedBytecode })`. Replay: `request({ method: 'eth_sendRawTransaction', params: [raw] })` per tx, then `tevmMine({ blockCount: 1 })` per recorded block. The block numbers matched Anvil's; the timestamps did not need to.
- **The runner's `PublicClient`:** `createPublicClient({ chain, transport: custom({ request }), cacheTime: 0 })`, where `request` is the shim below. Pass it to `runSync({ client })` and to `runReconcile({ clients: [{ client, endpoint: 'sandbox' }] })`. **`runReconcile` must get `clients`**: without them it builds its own HTTP client from `cfg.rpcUrls` and writes an ERROR snapshot.
- **Gap 1: `eth_getLogs` with an address list.** tevm accepts only one address (`InvalidAddress` from `createAddress`). Shim in the transport: when `params[0].address` is an array, call once per address and merge, sorted by `(blockNumber, logIndex)`. That is all the shim does; every other method passes through.
- **Gap 2: gas estimates run slightly low.** `settle` estimated 228,895 gas, used 228,479, and reverted out of gas. Every sandbox write sends `gas: estimate * 3n / 2n` (from `estimateContractGas`). To get revert reasons, call `simulateContract` before sending; the decoded `errorName` (e.g. `NotVerified`) is in `err.cause.data.errorName`.
- **Genesis is not byte-deterministic:** three Anvil recordings gave 4, 6 and 7 blocks for the same 13 transactions (forge's batching varies). The contract addresses and `deploymentBlock` (1) were stable. Task 3 is changed accordingly.
- **Speed (Node, this laptop):** recording on Anvil about 5 s (build time only); tevm replay about 1.5 s; the four migrations on PGlite about 7 s; each sandbox transaction about 1–2 s (KYC×2, mint, the five-tx DvP: 9 s); one sync+reconcile under 1 s. That is too slow for a page left as it is; Task 5 now addresses it.

**Files:**
- Create: `apps/sandbox/package.json` (name `@arc-dvp/sandbox`, private, `type: module`; deps `tevm`, `@electric-sql/pglite`, `viem`, `buffer`, `@arc-dvp/core`, `@arc-dvp/ledger`, `@arc-dvp/runner`; devDeps `vite`, `vitest`, `@playwright/test`), `apps/sandbox/tsconfig.json` (copy `packages/runner/tsconfig.json`, add `"lib": ["ES2022", "DOM", "WebWorker"]`), `apps/sandbox/vitest.config.ts`
- Test: `apps/sandbox/test/spike.test.ts` (deleted at the end of Task 5)

- [ ] **Step 1: Write the spike tests**, one `it` per requirement:
  - `pglite applies the ledger migrations unchanged`: read `packages/ledger/migrations/*.sql` in order and `exec` each in its own `BEGIN/COMMIT` on `new PGlite()`. Then `SELECT 1 FROM pg_roles WHERE rolname = 'ledger_app'` returns one row.
  - `pglite advisory locks`: `SELECT pg_try_advisory_lock(3200001::bigint)` → `true`; `pg_advisory_unlock` → `true`; `hashtextextended('x', 0)` works.
  - `pglite type round-trip`: with the parsers from Task 2 Step 3, `SELECT 9007199254740993::int8, 123::numeric(38,0), '\x01ff'::bytea` returns `'9007199254740993'`, `'123'`, and a `Buffer` equal to `Buffer.from('01ff','hex')`; a `Buffer` passed as a `$1` parameter into a `bytea` column reads back equal.
  - `tevm replays raw transactions`: start a memory client with chain id `3_200_001`, fund an account with `tevm_setAccount`, `eth_sendRawTransaction` a signed contract creation from a viem local account, mine, and get the expected contract address.
  - `tevm historical eth_call`: after two blocks that change a storage slot, `readContract({ blockNumber: first })` returns the old value.
  - `tevm logs and block hashes`: `getLogs({ fromBlock, toBlock, address: [a, b] })` returns logs in order with `blockHash` equal to `getBlock({ blockNumber }).hash`, and the hash is stable across two calls.
  - `tevm setCode + multicall3`: set `packages/runner/test/fixtures/multicall3.bytecode.txt` at `0xcA11bde05977b3631167028862bE2a173976CA11`; `aggregate3` at a past `blockNumber` works.
  - `tevm block timestamps`: mine a block with a chosen timestamp, and read it back.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/sandbox exec vitest run test/spike.test.ts`. Expected: all pass. Fix the calls, not the requirements.
- [ ] **Step 3: Record the findings** as a "Spike findings" section appended to this plan: the exact tevm calls that worked (client constructor, how to get a viem `Transport` for `createPublicClient`, `setAccount`, `mine` with a timestamp) and the exact PGlite parser and serializer options. Tasks 2–4 use these names.
- [ ] **Step 4: Decision gate.** If any requirement cannot pass (most likely historical `eth_call` or migrations on PGlite), stop and report to the user with the failing assertion. Do not work around it in the runner.
- [ ] **Step 5: Commit** `chore(sandbox): feasibility spike for tevm and PGlite`.

### Task 2: Ledger runs on PGlite

**Files:**
- Create: `packages/ledger/src/migrate-core.ts`, `packages/ledger/src/pglite.ts`, `packages/ledger/src/browser.ts`
- Modify: `packages/ledger/src/migrate.ts` (becomes a thin fs wrapper), `packages/ledger/package.json` (add `"./browser": "./src/browser.ts"` to `exports`; add `@electric-sql/pglite` dependency)
- Test: `packages/ledger/test/pglite.test.ts`

**Interfaces:**
- Produces:
  - `interface Migration { version: string; sql: string }`
  - `migrateFrom(db: Db, migrations: Migration[]): Promise<void>` (`migrate-core.ts`): today's `migrate` body, sorted by `version`, same advisory lock and `schema_migrations` bookkeeping.
  - `migrate(db: Db): Promise<void>` (`migrate.ts`): reads the directory as now, calls `migrateFrom`. Its behaviour is unchanged.
  - `pgliteDb(pg: PGlite): Db` (`pglite.ts`).
  - `PGLITE_OPTIONS: { parsers; serializers }` (`pglite.ts`), for constructing `new PGlite(PGLITE_OPTIONS)`.
  - `@arc-dvp/ledger/browser` exports `type Db`, `type Migration`, `migrateFrom`, `pgliteDb`, `PGLITE_OPTIONS`. It must not import `pg`, `@neondatabase/serverless` or `node:*`.

- [ ] **Step 1: Write the failing tests** in `packages/ledger/test/pglite.test.ts` (each on a fresh `new PGlite(PGLITE_OPTIONS)` migrated with `migrateFrom`):
  - `migrations apply and are recorded`: `SELECT version FROM schema_migrations ORDER BY 1` → `['0001_schema','0002_triggers','0003_views','0004_roles']`; a second `migrateFrom` is a no-op.
  - `int8, numeric and bytea come back as node-postgres does`: string, string, `Buffer`.
  - `tx commits, rolls back on throw, refuses nesting`: rejects with `'ledger: nested transactions are not supported'`.
  - `append-only trigger refuses UPDATE`: insert a balanced entry the way the existing ledger tests do (copy the helper from `packages/ledger/test`), then `UPDATE journal_postings SET amount = amount + 1` rejects; the message matches the trigger's `RAISE` text.
  - `browser entry has no node imports`: read `src/browser.ts` and its transitive local imports; none contains `from 'pg'`, `@neondatabase` or `node:`.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/ledger exec vitest run test/pglite.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement.** `pgliteDb`: PGlite has one connection, so `session(fn)` is `fn(self)` and `tx` issues `BEGIN`/`COMMIT`/`ROLLBACK` through the same `runTx` logic as `db.ts` (move `runTx` to `migrate-core.ts`'s sibling `tx-core.ts` if sharing it needs a node-free home). `query(sql, params)`: with params use `pg.query`; without params use `pg.exec` and return the last result's rows, so multi-statement migration files work. Parsers: int8 (oid 20) and numeric (1700) → raw string; bytea (17) → `Buffer`. Use the option names recorded in Task 1. Import `Buffer` from `buffer`.
- [ ] **Step 4: Run** the new test and the existing `pnpm -F @arc-dvp/ledger test`. Expected: PASS, existing tests unchanged.
- [ ] **Step 5: Commit** `feat(ledger): PGlite adapter and fs-free migrateFrom`.

### Task 3: Sandbox genesis from the real deployment

Record the real deployment once, on Anvil with Foundry, so the browser can replay it byte for byte.

**Files:**
- Create: `scripts/build-sandbox-genesis.ts`, `apps/sandbox/src/generated/genesis.json` (generated, committed), `apps/sandbox/src/engine/genesis.ts`
- Modify: `.github/workflows/ci.yml` (drift check), root `package.json` (`"sandbox:genesis": "tsx scripts/build-sandbox-genesis.ts"`)
- Test: `apps/sandbox/test/genesis.test.ts`

**Interfaces:**
- Consumes: `deployStack(rpcUrl, chainId, { verify: true })` and `MULTICALL3` from `packages/runner/test/harness.ts`.
- Produces: `interface Genesis { chainId: 3200001; multicall3Code: Hex; fundedAccounts: Address[]; blocks: { number: string; timestamp: string; rawTransactions: Hex[] }[]; addresses: { token; settlement; identityRegistry; roleRegistry; usdc: Address }; deploymentBlock: string; mockUsdcAbi: Abi }`. Also `loadGenesis(): Genesis` (`genesis.ts`), which validates and checksums the JSON and turns the string numbers into `bigint` where the engine needs them.

- [ ] **Step 1: Write the failing test** `genesis.json is well formed`: `loadGenesis()` returns chain id `3200001`; every address is checksummed; `deploymentBlock` equals the last block's number or less; every block has at least one raw tx; `mockUsdcAbi` contains `mint` and `approve`.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/sandbox exec vitest run test/genesis.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the script.** Spawn `anvil --chain-id 3200001 --port <free> --silent`, then call `deployStack(..., { verify: true })`. Then, for blocks 1..head: `getBlock({ includeTransactions: true })`, and `eth_getRawTransactionByHash` for each tx. Write the JSON with sorted keys and 2-space indent. Always kill Anvil. Implement `loadGenesis` with a plain hand-written validator (no schema library).
- [ ] **Step 4: Run** `pnpm sandbox:genesis`, then the test. Expected: PASS. The block layout varies from run to run (Spike findings), so only `addresses` and `deploymentBlock` are expected to stay stable.
- [ ] **Step 5: Add a CI step** to the job that already has Foundry: `pnpm sandbox:genesis --check`. It records to a temp file and fails if `addresses`, `deploymentBlock` or the keccak of each deployed contract's runtime code differ from the committed genesis. Name it like the existing ABI drift check. To store the code hashes, add `codeHashes: Record<string, Hex>` to `Genesis`.
- [ ] **Step 6: Commit** `feat(sandbox): genesis recorded from Deploy.s.sol on Anvil`.

### Task 4: Sandbox chain (tevm)

**Files:**
- Create: `apps/sandbox/src/engine/chain.ts`, `apps/sandbox/src/engine/accounts.ts`
- Test: `apps/sandbox/test/chain.test.ts`

**Interfaces:**
- Consumes: `Genesis` / `loadGenesis` (Task 3); the tevm calls from the Task 1 findings; `identityRegistryAbi`, `treasuryTokenAbi`, `atomicDvPSettlementAbi` from `@arc-dvp/core`.
- Produces:
  - `accounts.ts`: `type Who = 'deployer' | 'adminSafe' | 'issuer' | 'agent' | 'officer' | 'alice' | 'bob' | 'carol' | 'outsider'`, and `ACCOUNTS: Record<Who, LocalAccount>` (Anvil mnemonic indexes 0,1,2,3,4,5,6,7,8, derived with `mnemonicToAccount` as in the harness).
  - `chain.ts`: `bootChain(g: Genesis): Promise<SandboxChain>` where `SandboxChain = { client: PublicClient; registerIdentity(w: Address): Promise<Hex>; mint(to: Address, amount: bigint): Promise<Hex>; settle(a: { seller: Who; buyer: Who; tokenAmount: bigint; usdcAmount: bigint }): Promise<Hex>; mine(n: number): Promise<void>; balanceOf(w: Address): Promise<bigint>; usdcBalanceOf(w: Address): Promise<bigint>; head(): Promise<bigint> }`. Every write goes through one `send(account, call)` helper. It runs `simulateContract` first (decoding the revert), sends with `gas: estimate * 3n / 2n`, then mines one block. The client's transport is the `eth_getLogs` shim from the Spike findings (export it as `sandboxTransport(tevm)` for Task 5). Each write waits for its receipt and throws `ChainRevertError { name: 'ChainRevertError'; errorName: string | null; txHash: Hex }` on revert, with the error name decoded against the ABIs above.
  - `settle` does what the harness `settle` does (mint MockUSDC to the buyer as the deployer, two approvals, a Trade ticket signed by seller and buyer under domain `ArcTreasuryDvP` v1, `settle` sent as the agent). The trade nonce is kept per `SandboxChain` instance.

- [ ] **Step 1: Write the failing tests:**
  - `boot replays the deployment`: after `bootChain(loadGenesis())`, `getCode` is non-empty at every genesis address and at Multicall3, and `head()` equals the last genesis block.
  - `KYC, mint and DvP work`: register Alice and Bob, mint `1_000_000n * 10n**6n` to Alice, settle 1,000 tTBILL for 995 USDC; Bob's token balance is `1_000n * 10n**6n` and Alice's USDC balance is `995n * 10n**6n`.
  - `unverified holder is refused`: mint to Carol rejects with `ChainRevertError`, and `errorName` is the token's verification error. Read the exact name from `contracts/src/TreasuryToken.sol` and assert it.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/sandbox exec vitest run test/chain.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Boot: fund `g.fundedAccounts` with `tevm_setAccount`, set the Multicall3 code, then for each genesis block send its raw txs and mine one block at the recorded timestamp. The block numbers must equal the recorded ones (assert this, and throw `GenesisReplayError` with the first mismatch).
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sandbox): tevm chain replaying the genesis, role helpers`.

### Task 5: Sandbox engine (the acceptance test)

**Files:**
- Create: `apps/sandbox/src/engine/sandbox.ts`, `apps/sandbox/src/engine/mutex.ts`, `apps/sandbox/src/engine/view.ts`
- Delete: `apps/sandbox/test/spike.test.ts`
- Test: `apps/sandbox/test/sandbox.test.ts`

**Interfaces:**
- Consumes: `bootChain`, `ACCOUNTS`, `Who` (Task 4); `pgliteDb`, `migrateFrom`, `PGLITE_OPTIONS` (Task 2); migrations as `Migration[]` (in Vite via `import.meta.glob('../../../../packages/ledger/migrations/*.sql', { query: '?raw', import: 'default', eager: true })`; in Vitest the same glob works through the Vite config); from `@arc-dvp/runner`: `runSync`, `runReconcile`, `simulateBreak`, `resolutionToSign`, `resolveBreak`, `readGate`, `gateLine`, `formatResolutionPlan`, `prepareResolution`, `NotAuthorizedError`.
- Produces:
  - `createSandbox(): Promise<Sandbox>`, with `Sandbox` as follows. Every method runs under one `Mutex` (`mutex.ts`: `run<T>(fn: () => Promise<T>): Promise<T>`, FIFO):
    - `registerKyc(who: 'alice' | 'bob'): Promise<ActionResult>`
    - `mint(who: Who, amount: bigint): Promise<ActionResult>`
    - `trade(a: { seller: Who; buyer: Who; tokenAmount: bigint; usdcAmount: bigint }): Promise<ActionResult>`. It checks inputs first and throws `TradeInputError` (amount `<= 0n`, or above the seller's chain balance). Then it reads the gate and throws `GateClosedError { reason: string }` when closed. Only then does it settle.
    - `runCheck(): Promise<ActionResult & { status: 'MATCH' | 'BREAK' | 'ERROR' }>` is the CLI's `run` (runSync then runReconcile, `runId: 'sandbox'`).
    - `breakBooks(holder: 'alice' | 'bob', amount: bigint): Promise<ActionResult>`
    - `signResolution(as: 'issuer' | 'outsider', note: string): Promise<ActionResult>`. It targets the latest unresolved BREAK, builds the typed data with `resolutionToSign`, signs as `ACCOUNTS[as]` and calls `resolveBreak`. A `NotAuthorizedError` is returned as a failed `ActionResult` carrying the runner's message, not thrown.
    - `tamper(): Promise<ActionResult>` runs the UPDATE and returns the database error text.
    - `letTimePass(): Promise<ActionResult>` mines `maxStalenessBlocks + 1n` blocks.
    - `view(): Promise<SandboxView>`
    - `reset(): Promise<void>` closes PGlite and replaces the chain and the database with fresh ones.
  - `ActionResult = { ok: boolean; lines: { text: string; kind: 'cmd' | 'out' | 'ok' | 'err' }[]; txHash?: Hex }`. The lines are what the activity log prints: the role and action as `cmd`, then runner output (gate line, plan lines, snapshot status and diff) as `out`/`ok`/`err`.
  - `SandboxView` (`view.ts`): `{ head: bigint; gate: { open: boolean; reason: string | null }; holders: { who: Who; address: Address; kyc: boolean; chainBalance: bigint; ledgerBalance: bigint; usdc: bigint }[]; journal: { entryId: string; source: string; memo: string | null; postings: string }[] /* latest 20, postings formatted like demo.int.test.ts */; snapshots: { id: string; status: string; block: string; diffs: unknown[] }[] /* latest 10 */; resolutions: number }`.

- [ ] **Step 1: Write the failing tests:**
  - `tour: the demo sequence on the sandbox`. Port the first `it` of `packages/runner/test/e2e/demo.int.test.ts` onto the `Sandbox` API, with the same expectations: MATCH and gate open; after `breakBooks('alice', 1n)` the gate reason is `ledger changed since last MATCH (manual entry N)`; `runCheck` gives BREAK, and the `view().snapshots[0].diffs` contain Alice's balance diff (chain vs chain − 1); outsider `signResolution` gives `ok: false`, the lines contain the outsider address, and `resolutions === 0`; issuer gives `ok: true` with the gate still closed; `runCheck` gives MATCH and the gate opens; the journal holds `HOLDER_AVAILABLE:DEBIT:1,SUSPENSE:CREDIT:1` and its reversal.
  - `trade is refused while the gate is closed`: before any check, `trade(...)` rejects with `GateClosedError`, and `reason` equals what `readGate` reports; no tx is sent (the head is unchanged).
  - `trade validation`: `0n`, and a seller balance plus one, both reject with `TradeInputError`, and nothing is signed.
  - `tamper is refused by the ledger`: `ok: false`, and the line text matches the trigger message asserted in Task 2.
  - `concurrent actions are serialized`: `Promise.all([runCheck(), runCheck(), breakBooks('alice', 1n), runCheck()])` all settle without `nested transactions`, and the snapshot ids increase.
  - `stale gate after letting time pass`: after a MATCH, `letTimePass()`; then `view().gate.reason` is the runner's staleness reason (take the exact string from `gateDecision` in `packages/runner/src/gate.ts`).
  - `reset gives a fresh world`: after a BREAK, `reset()`; the view has no snapshots, the gate is closed with the no-reconciliation reason, and the head equals the genesis head.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/sandbox exec vitest run test/sandbox.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Before the first `@arc-dvp/runner` import in the worker entry and in the test setup, set `globalThis.Buffer ??= Buffer` (from `buffer`). Build the `Config` from Global Constraints plus the genesis addresses, with `startBlock = genesis.deploymentBlock`. `runSync` already calls `ensureChainSetup`. Always pass `clients: [{ client, endpoint: 'sandbox' }]` to `runReconcile`.

  **Speed** (the spike measured about 7 s for migrations and 1–2 s per transaction): (a) boot the chain and migrate the ledger concurrently (`Promise.all`); (b) in `trade`, send the two approvals and the MockUSDC mint, then mine **one** block for the three of them before `settle`, instead of one block each; (c) add a test `boot completes under 10 s in Node` with a 10 s timeout. If the browser boot measured in Task 7 Step 5 is over 10 s, pre-build the migrated database at build time with PGlite's `dumpDataDir()` and load it with `loadDataDir`. In that case the page says "ledger migrations applied at build time".
- [ ] **Step 4: Run** the test file. Expected: PASS. Also run `pnpm -F @arc-dvp/runner test` to confirm the runner is untouched.
- [ ] **Step 5: Commit** `feat(sandbox): engine driving the real runner on tevm and PGlite`.

### Task 6: Worker and RPC

**Files:**
- Create: `apps/sandbox/src/worker/rpc.ts`, `apps/sandbox/src/worker/sandbox.worker.ts`, `apps/sandbox/src/worker/client.ts`
- Test: `apps/sandbox/test/rpc.test.ts`

**Interfaces:**
- Consumes: `createSandbox`, `Sandbox` (Task 5).
- Produces:
  - `rpc.ts`: `serve(port: MessagePortLike, target: object): void` and `connect<T>(port: MessagePortLike): Remote<T>`, where `Remote<T>` maps each method to `(...args) => Promise<Awaited<ReturnType>>`. Messages are `{ id: number; method: string; args: unknown[] }` and `{ id; ok: true; value } | { id; ok: false; error: { name: string; message: string; reason?: string } }`. Bigints pass through structured clone unchanged. The client side rebuilds `GateClosedError` and `TradeInputError` by `name`.
  - `client.ts`: `startSandbox(onProgress: (stage: 'loading' | 'chain' | 'ledger' | 'ready') => void): Promise<Remote<Sandbox>>`. It creates the worker with `new Worker(new URL('./sandbox.worker.ts', import.meta.url), { type: 'module' })`. The worker posts the progress stages before it answers RPC.
- [ ] **Step 1: Write the failing tests** with a `MessageChannel` and a fake target: `round-trips values including bigint`; `rejects with a rebuilt GateClosedError carrying reason`; `concurrent calls resolve to their own ids`.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/sandbox exec vitest run test/rpc.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `rpc.ts`, the worker entry (`createSandbox()`, then `serve(self, sandbox)`), and `client.ts`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(sandbox): worker and message RPC`.

### Task 7: Sandbox page

**Files:**
- Create: `apps/sandbox/index.html`, `apps/sandbox/src/main.ts` (light: boot screen and the dynamic `import('./app.js')` on click), `apps/sandbox/src/app.ts`, `apps/sandbox/src/ui/{gate,balances,journal,snapshots,log,tour,actions}.ts`, `apps/sandbox/src/sandbox.css`, `apps/sandbox/vite.config.ts`, `apps/sandbox/playwright.config.ts`
- Test: `apps/sandbox/e2e/tour.spec.ts`

**Interfaces:**
- Consumes: `startSandbox`, `Remote<Sandbox>`, `SandboxView`, `ActionResult` (Tasks 5–6).
- Produces: `render(view: SandboxView)` per panel module; `vite.config.ts` with `base: '/plumbline/sandbox/'`, `build.outDir: '../../site/sandbox'`, `emptyOutDir: true`, `worker.format: 'es'`, `optimizeDeps.exclude: ['@electric-sql/pglite']`.

Visual rules: import `../../site/assets/site.css` for the brand tokens and type; `sandbox.css` adds only layout. Read the design topic of the artifacts guide for spacing and hierarchy only if unsure; follow the landing page's look. Layout on wide screens: tour (left), actions grouped by role (centre), then the gate, balances, journal and snapshots (right), with the activity log full width below. Under 900 px, stack them in that order. Every button names its role ("Compliance officer · Register Alice"). The gate badge shows OPEN or CLOSED with the reason text under it. In the balance table, a row where chain ≠ ledger gets the mismatch style and the text "differs by N".

- [ ] **Step 1: Write the failing Playwright test** `tour.spec.ts` against `vite preview`:
  - `full tour`: click "Start the sandbox", wait for `ready`, then click through the 11 tour steps by their button labels. Assert the gate badge text after steps 3 (CLOSED, "no reconciliation yet"), 4 (OPEN), 7 (CLOSED, "ledger changed since last MATCH"), 8 (CLOSED, "latest snapshot is BREAK"), 9 (the log contains the outsider address), 10 (CLOSED), 11 (OPEN). After step 8, Alice's balance row has the mismatch style.
  - `boot failure shows fallback`: with `page.addInitScript(() => { delete (globalThis as any).WebAssembly })`, clicking start shows the text "This browser can't run the sandbox" and a link to `../#gate`.
  - `trade form validation`: entering `0` or `1.0000001` shows the validation message, and no log line is added.
- [ ] **Step 2: Run** `pnpm -F @arc-dvp/sandbox exec playwright test`. Expected: FAIL.
- [ ] **Step 3: Implement** the page. After every action: disable all action buttons, append `result.lines` to the log, then `render(await sandbox.view())`, then re-enable. Catch `GateClosedError` and `TradeInputError` and print them as `err` lines.
- [ ] **Step 4: Run** the Playwright test and `pnpm -F @arc-dvp/sandbox build`. Check `site/sandbox/index.html` plus its entry chunk come to under 100 KB, and that PGlite and tevm sit in lazily loaded chunks (`ls -la site/sandbox/assets`). Expected: PASS, size limit met.
- [ ] **Step 5: Look at it.** Serve with `python3 -m http.server -d site` and open `http://localhost:8000/sandbox/` (the base path differs locally, so for this check build with `--base /sandbox/`). Do the tour by hand at 1440 px and 390 px wide, and note the cold boot time on this machine.
- [ ] **Step 6: Commit** `feat(sandbox): sandbox page`.

### Task 8: Ship it on the site

**Files:**
- Modify: `.github/workflows/pages.yml` (setup pnpm and Node 22, `pnpm install --frozen-lockfile`, `pnpm -F @arc-dvp/sandbox build` before `upload-pages-artifact`; add `apps/sandbox/**`, `packages/**` and `pnpm-lock.yaml` to `paths`), `.github/workflows/ci.yml` (job `sandbox`: `pnpm -F @arc-dvp/sandbox test` plus Playwright with `npx playwright install --with-deps chromium`), `.gitignore` (add `site/sandbox/`), `site/index.html` (hero call to action "Try it yourself: run the whole flow in your browser" linking to `sandbox/`; relabel the existing walkthrough as "a replay of a recorded run"), `README.md` (a "Try it in the browser" section: what is real, which is the contracts, the ledger SQL and the runner code; and what differs, which is an in-memory EVM instead of Arc, PGlite instead of a Postgres server, and test keys in the page)
- Test: CI on the branch

- [ ] **Step 1: Make the changes above.**
- [ ] **Step 2: Run** `pnpm lint && pnpm typecheck && pnpm test`, then `pnpm -F @arc-dvp/sandbox exec playwright test`. Expected: all pass.
- [ ] **Step 3: Push the branch and confirm** the `ci` workflow is green, including the genesis drift check and the `sandbox` job.
- [ ] **Step 4: Commit** `feat(site): link the in-browser sandbox; build it on Pages`. After merge, open the live URL and do the tour once.

## Estimate

About 4–6 working days: Task 1 half a day; Tasks 2–4 a day and a half; Task 5 one day; Tasks 6–7 one and a half to two days; Task 8 half a day. The visitor downloads about 5–7 MB once (PGlite and tevm, lazily loaded after the click). Cold boot should be a few seconds on a laptop; Task 7 Step 5 measures it.

Task 1 is done and the feasibility risk is cleared (see Spike findings). What remains: the tevm releases are fragile (pin exactly; the override is required), and boot speed in a real browser (Task 7 Step 5 measures it; Task 5 has the fallback).
