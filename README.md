# Plumbline

*Settlement that stops when the books stop being true.* (Repository and package names keep the working title, Arc Treasury DvP Rail.)

- Landing page: [`site/`](site/index.html) (static; `python3 -m http.server -d site` to view locally)
- Try it in the browser: [`apps/sandbox/`](apps/sandbox) (see [Try it in the browser](#try-it-in-the-browser)), served at `sandbox/` on the landing page
- Technical review: [`docs/plumbline-technical-review.pdf`](docs/plumbline-technical-review.pdf), built by `python3 docs/review/build_review.py`
- Brand sheet and logo: [`brand/`](brand/BRAND.md)
- Operator onboarding on Arc Testnet: [`scripts/testnet.sh`](scripts/testnet.sh) (wallets, fund, deploy, seed, trade), the scripted form of [`docs/TESTNET_CHECKLIST.md`](docs/TESTNET_CHECKLIST.md)

A reference implementation of a permissioned tokenized-security rail on Circle's Arc: an ERC-3643-style token (tTBILL), atomic delivery-versus-payment against USDC, an append-only double-entry book of record in PostgreSQL, and a reconciler that halts operations when chain and ledger disagree.

This is an **unaudited reference implementation**, built as a portfolio and learning project. The token is **unbacked**: there are no Treasury bills behind it, no redemption right, and no offer to anyone.

The contract suite is **ERC-3643-compatible in naming and behaviour** (`isVerified`, `forcedTransfer`, `recoveryAddress`, `setAddressFrozen`, `freezePartialTokens`, ...). It is **not** ERC-3643 interface-ID conformant and has no ONCHAINID: claims live directly in `IdentityRegistry` (spec ADR-001).

## What this is

A thin, end-to-end slice of a tokenized-security settlement rail:

- **Contracts** (`contracts/`, Solidity 0.8.28, OpenZeppelin 5.4): a `RoleRegistry` with three operating roles (issuer admin, transfer agent, compliance officer) behind a timelocked admin; an `IdentityRegistry` of KYC claims; the ERC-3643-style `TreasuryToken` (tTBILL, 6 decimals, freezes, forced transfer, recovery, pause); `AtomicDvPSettlement`, which swaps tTBILL for USDC in one transaction on a ticket signed by both parties.
- **Ledger** (`packages/ledger`): an append-only double-entry book of record in PostgreSQL. Database triggers refuse UPDATE/DELETE/TRUNCATE (on the journal, the snapshots and the insert-only reference data: `assets`, `ledger_accounts`, `chain_config`), unbalanced entries, postings added to sealed entries and `MANUAL` entries dated beyond the latest indexer checkpoint (reconcile could not compare them); amounts are `NUMERIC(38,0)` base units. The migrations create a `NOLOGIN` role `ledger_app` (SELECT and INSERT on the financial tables, nothing else): the runner connects as a login role that has been granted `ledger_app`, never as the owner, which is used only to run migrations.
- **Indexer** (`packages/runner`, `sync`): reads the contracts' logs in block ranges and books each transaction as journal entries, one database transaction per range, under a per-chain advisory lock.
- **Reconciler** (`reconcile`): at the latest indexed block B, compares total supply, every holder's balance and frozen amount, the settlement contract's positions and every settlement against the ledger as of B, and writes one `MATCH` / `BREAK` / `ERROR` snapshot.
- **Gate** (`settlement_gate` view + `gate`): open only if the latest snapshot is `MATCH`, no `BREAK` is unresolved, no `MANUAL` journal entry is newer than the ledger that `MATCH` compared (`checks.ledgerHighWater`), and the last `MATCH` is recent enough. A failed sync writes an `ERROR` snapshot, which closes it. A `BREAK` is resolved only by an EIP-712 resolution signed by the on-chain `ISSUER_ADMIN_ROLE` holder.

## Try it in the browser

`apps/sandbox` runs the whole flow (deploy, seed, trade, reconcile, break, resolve) in a web page, with nothing to install and no server.

What is real:

- The contracts: the deployment is the real `Deploy.s.sol` run, recorded once as a genesis and replayed.
- The ledger SQL: the migrations are applied at build time into a PGlite snapshot, then re-applied idempotently at boot.
- The runner code: the same indexer, reconciler and gate code as the CLI.

What differs:

- An in-memory EVM ([tevm](https://github.com/evmts/tevm)) instead of Arc.
- PGlite (Postgres compiled to WASM) instead of a Postgres server.
- Anvil's public test keys are in the page. They guard nothing.
- A download of about 20 MB on first start.

Run it locally: `pnpm -F @arc-dvp/sandbox build`, then `pnpm -F @arc-dvp/sandbox preview` (the build's base is `/plumbline/sandbox/`, so serving `site/` directly does not work), or use the dev server, `pnpm -F @arc-dvp/sandbox exec vite`. To regenerate the genesis after a contract change, run `pnpm sandbox:genesis` (needs Foundry); CI checks it with `--check`.

## Run the demo

Prerequisites: docker (with compose v2), [Foundry](https://getfoundry.sh) (`anvil`, `forge`, `cast`), Node 22+ and pnpm.

```sh
pnpm install
scripts/demo-local.sh
```

The script starts PostgreSQL with `docker compose` (bound to `127.0.0.1:5433`, so it does not clash with a Postgres already on 5432; left running), starts Anvil on a free port, deploys the stack with the same `forge script` flow the integration tests use, then runs every runner step through the CLI (`pnpm runner <command>`). It creates a database of its own and drops it on exit, and always stops Anvil. The last line it prints is `gate: OPEN`. Signing uses Anvil's well-known default accounts: public test keys that must never be used anywhere else.

What each step proves:

1. **Postgres up, migrations applied:** the schema, triggers and views are created from `packages/ledger/migrations`.
2. **Anvil up** on a random chain id (never a real network).
3. **Deploy:** the real deployment script (`--broadcast`, then the second step `verify()`, which checks the live chain and writes the deployment record the indexer starts from), with distinct keys for the admin Safe stand-in, issuer admin, transfer agent and compliance officer.
4. **Register, mint, DvP:** alice and bob pass KYC, 1,000,000 tTBILL is minted to alice, and a DvP swaps 1,000 tTBILL for 995 USDC atomically.
5. **`run` → `MATCH`:** the indexer books the mint, the delivery and the payment, and the reconciler finds chain and ledger equal to the base unit at block B.
6. **`gate` → `OPEN`.**
7. **`simulate-break`:** a balanced `MANUAL` adjustment moves 1 base unit of alice's ledger balance to `SUSPENSE`. The ledger is still internally valid (it balances), but it no longer matches the chain.
8. **`gate` → `CLOSED` at once (exit 2), before any reconcile:** a `MANUAL` entry is newer than the last `MATCH`.
9. **`run` → `BREAK` (exit 2):** the diff names alice, on-chain balance vs. ledger one unit lower, plus the unit parked in `SUSPENSE`.
10. **`gate` → `CLOSED`:** the latest snapshot is a `BREAK`.
11. **`run` again → a second `BREAK`:** each scheduled run keeps reporting the break; one resolution covers all of them.
12. **`resolve-break --print-typed-data`:** prints the plan (one reversal of the `simulate-break` entry, with its postings) and the EIP-712 typed data for the latest unresolved `BREAK`, which includes the hash of those reversing postings. Nothing is written.
13. **A signature by a key without `ISSUER_ADMIN_ROLE` is rejected** (the recovered address is named), and nothing is written.
14. **The issuer admin's signature is accepted:** the reversing entry and the resolution row are written in one transaction. The gate stays `CLOSED` (the latest snapshot is still a `BREAK`, and the reversal is a `MANUAL` entry no reconcile has seen).
15. **`run` → `MATCH`:** the reversal restored alice's ledger balance. The original adjustment and its reversal both stay in the journal.
16. **`gate` → `OPEN`.**

The same sequence runs in CI twice: as `packages/runner/test/e2e/demo.int.test.ts`, which drives the functions directly, and as `scripts/demo-local.sh` itself (its last line must be `gate: OPEN`).

Local tests use the same compose service: `TEST_DATABASE_URL` defaults to `postgres://arc:arc_local_dev@127.0.0.1:5433/arc_treasury`.

## Resolving a break (`resolve-break`)

A resolution is an EIP-712 signature over `Resolution(uint256 snapshotId, string note, bytes32 adjustmentHash)`. The domain is `ArcTreasuryLedger`, version `1`, the chain id, and `verifyingContract` = the `RoleRegistry` address. That binds the signature to the registry that authorises it, so it cannot be replayed against another deployment on the same chain. The signer must hold `ISSUER_ADMIN_ROLE` in that registry at the latest block. The CLI checks this on-chain before it writes anything.

The target is always the latest unresolved `BREAK`, whatever snapshots follow it. A resolution is one of two kinds:

- **Attestation only.** A `MATCH` snapshot already follows the `BREAK` (for example, the break was cured by a later sync or a manual adjustment: an append-only ledger cannot be re-indexed). The ledger already agrees with the chain, so nothing is reversed and no journal entry is written. `adjustmentHash` is 32 zero bytes. The gate opens as soon as the resolution is recorded. It is refused (`LedgerChangedSinceMatchError`) while a `MANUAL` entry is newer than that `MATCH`'s high-water mark: reconcile first, then resolve the latest `BREAK`.
- **Reversal.** No `MATCH` follows the `BREAK`. Every unreversed `MANUAL` adjustment newer than the last `MATCH` gets a reversing entry (earlier ones belong to a ledger that `MATCH` found in agreement with the chain, so they stay), and `adjustmentHash` commits to exactly those postings. The gate stays `CLOSED` until the next reconcile returns `MATCH`; that reconcile is the check on the reversals.

```sh
# 1. Print the plan (stderr) and the typed data to sign (stdout) for the latest unresolved BREAK.
#    Nothing is written. READ THE PLAN before signing: target snapshot and block, mode, and for each
#    reversal the entry it reverses, its memo and every posting.
pnpm --silent runner resolve-break --snapshot 42 --note "why this break is resolved" --print-typed-data > resolution.json

# 2. Sign it with the issuer admin key held in a hardware wallet or an encrypted keystore. Never paste a key.
cast wallet sign --data --from-file resolution.json --ledger                 # or: --keystore <path>

# 3. Submit the signature with the same snapshot and note. The plan is printed again before anything is written.
pnpm runner resolve-break --snapshot 42 --note "why this break is resolved" --signature 0x...
```

If the ledger changes between steps 1 and 3 (for example, another adjustment is posted), the signature no longer matches, recovers to another address and is rejected; nothing is written. Print the plan again, read it and re-sign.

**Live status.** After every run the workflow publishes one public JSON document, `status.json` on the repository's `status` branch (the output of `pnpm runner status`: gate, reason, chain head, latest snapshot; plus the time and the run id). The landing page reads it and asks the public RPC for the current block in the visitor's browser, so a check that has gone stale is shown as closed. The job that publishes has write access to the repository and never sees `DATABASE_URL`; the job that holds `DATABASE_URL` can only read the repository. The document is a convenience for readers, not a control: it is as trustworthy as the workflow and the database behind it.

CLI exit codes: `0` ok (gate `OPEN`), `1` usage, refusal or unexpected error, `2` `BREAK` (gate `CLOSED`), `3` `ERROR` (including a failed sync, which also records an `ERROR` snapshot at the latest checkpoint), `4` another run holds the chain lock. The scheduled workflow `.github/workflows/sync-reconcile.yml` runs `pnpm runner run` on an hourly cron against the configured chain and the Neon database, connected as a login role granted `ledger_app` (`docs/TESTNET_CHECKLIST.md`).

On Arc (chain ids 5042 and 5042002) the runner refuses to start unless `NATIVE_TRANSFER_LOG_ADDRESS`, `USDC_ADDRESS` and `MULTICALL3_ADDRESS` are Arc's fixed addresses, and it rejects the zero address for every contract address on any chain.

## Arc Testnet

**Deployed on Arc Testnet (chain id 5042002) at block 75187588.** The record is [`contracts/deployments/5042002.json`](contracts/deployments/5042002.json), written by `verify()` after its live-chain checks passed. Token `0xB53F0f6b653A33bf24eEe6C0bAD3daA4AAD09196`, settlement `0xb60478980D8E374719C61af60424122a2d736716`, role registry `0xafc39aD249863313eD97E62b357DeAdCdab1d75a` ([explorer](https://explorer.testnet.arc.io/address/0xB53F0f6b653A33bf24eEe6C0bAD3daA4AAD09196)).

- First DvP: 10 tTBILL for 9.5 USDC, transaction `0xff5943e4d02143439886e5682ebdedbb51378d410527a3e366888b9ef4f99949`.
- First `MATCH`: block 75187808 (snapshot 1). `simulate-break` then produced a `BREAK` at block 75187880; a resolution signed by a wallet without the role was refused; the issuer admin's was accepted; `MATCH` again at block 75187936. Transcript: [`docs/review/testnet-transcript.txt`](docs/review/testnet-transcript.txt).
- Those snapshots were written to a local PostgreSQL database. **The scheduled workflow now runs against a hosted Neon database** (PostgreSQL 18), connected as a login that holds only `ledger_app`. That ledger was indexed afresh from the deployment block; its first run recorded `MATCH` at block 75197337 (snapshot 1). The deliberate break and its resolution are therefore in the local history and the transcript, not in the hosted one.

What does exist: a read-only probe of the live testnet (`pnpm probe`, `scripts/arc-probe.ts`) whose receipts are replayed in `packages/runner/test/arc-fixtures.test.ts`, and the step-by-step, author-run procedure in [`docs/TESTNET_CHECKLIST.md`](docs/TESTNET_CHECKLIST.md) (wallets in a Foundry keystore, deploy, explorer verification, a live DvP on two signatures, the workflow, `simulate-break` / `resolve-break`, and the one-transaction signing probe `pnpm probe -- --sign`).

## Residual risks / what a real deployment would still need

- **Audit.** None of this has been audited. It is an unaudited reference implementation.
- **Legal wrapper.** There is no issuer entity, no offering document and no custody agreement. The token is unbacked and carries no redemption right.
- **Real KYC.** The identity registry holds claims set by a compliance-officer key. No KYC provider, sanctions screening or investor accreditation is behind them.
- **HSM/MPC custody.** Role keys are ordinary keys or browser wallets, not HSM- or MPC-backed custody with policy controls.
- **Independent operators.** Separation of duties is structural (distinct roles, keys and powers), not organisational: **one person holds every key** in this deployment, so the controls do not protect against that person.
- **Static analysis.** Aderyn is archived upstream (its release binaries are withdrawn). It is built from a pinned commit, and its findings are compared against a triaged baseline; it will not learn new detectors.
- **The off-chain gate is procedural; the on-chain pause is the hard stop.** A closed gate stops the operators' tooling, but a transfer agent can still call `settle` directly. The token's `pause()` stops `transfer`, `transferFrom` and `mint` on-chain; `forcedTransfer`, `recoveryAddress` and `burn` still work while it is paused (which is why the compliance officer can emergency-revoke the transfer-agent and issuer-admin roles that call them). The settlement contract has its own `pause()`, which stops `settle`.
- **Lagging or lying RPC.** The reconciler reads at a pinned block and re-checks its hash, but an RPC endpoint that serves a consistent, false view could fake a `MATCH`. A cross-check against an independent endpoint is not yet implemented.
- **The runner's configuration is a trust root.** `ROLE_REGISTRY_ADDRESS` (and every other contract address) comes from the runner's environment. Whoever controls the runner's configuration and its database decides which registry authorises resolutions.
- **The database credential is a trust root.** The resolution signature and the `hasRole` check are enforced by the CLI, not by the database. Anyone holding `DATABASE_URL` could insert a resolution directly and reopen the gate, or write ledger rows the triggers allow.
- **Scheduling.** The workflow asks for an hourly run, but GitHub cron is best-effort: on this repository runs have landed about 7 hours apart, and a schedule is disabled after 60 days without activity. The gate treats staleness (`MAX_STALENESS_BLOCKS`) as closed; on Arc Testnet it is set to 150,000 blocks, about 20 hours at roughly 2 blocks a second, so a late run does not close it but a stopped schedule does.
- **The gate is only as fresh as the last reconcile.** It reflects the chain as of the last snapshot (plus the staleness limit) and closes at once on a `MANUAL` journal entry newer than the last `MATCH`; anything that happens on-chain between reconciles is not seen until the next run.
- **An indexer halt needs a code fix.** A transaction the classifier or decoder cannot book stops the indexer at that block; the failed sync records an `ERROR` snapshot, so the gate closes. Because the ledger is append-only and the checkpoint does not move past the block, the cure is a code (or configuration) fix followed by a good run, never a rewrite of history.
- **A lagging load-balanced RPC can lose logs permanently.** If one backend behind a load balancer lags, `eth_getLogs` can return an incomplete range that the checkpoint then passes. An append-only ledger cannot re-index that range, so the result is a permanent `BREAK`. Mitigations: a single-backend RPC endpoint, and a larger `FINALITY_DEPTH`.
- **No tool posts a corrective adjustment.** `resolve-break` only reverses `MANUAL` adjustments or attests that a later `MATCH` cured the break. A real break (a missed log, a classifier fault) or an unlogged native credit to the settlement contract (a Circle mint straight to it, or a `SELFDESTRUCT` beneficiary: both unprobed) has no built-in cure path; it needs a hand-written, reviewed adjustment.
- **Every USDC and native `Transfer` log is downloaded.** The indexer fetches all `Transfer` logs of USDC and of the native-transfer emitter in each range (no topic filter) and drops the irrelevant ones. That is fine at testnet volume; the planned optimisation is to filter the native logs by the settlement address topic and to take the USDC legs from settlement transactions only.
- **Resolution signatures are EOA-only and narrowly bound.** A resolution is bound to the chain id, the role registry, the snapshot id, the note and the adjustment hash, but not to a specific database or to the snapshot's content (its diffs). ERC-1271 (Safe) signers are not supported.
- **The later HTTP API must share the lock.** Every API transaction that writes ledger or snapshot rows must take `pg_try_advisory_xact_lock(chain_id)` (the same lock space as the runner's per-chain session lock) and fail closed when it cannot.

## License

[Apache License 2.0](LICENSE). The licence covers the code only: it grants no rights in the Plumbline name or logo, and nothing here is an offer of securities.
