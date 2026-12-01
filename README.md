# Arc Treasury DvP Rail

A reference implementation of a permissioned tokenized-security rail on Circle's Arc: an ERC-3643-style token (tTBILL), atomic delivery-versus-payment against USDC, an append-only double-entry book of record in PostgreSQL, and a reconciler that halts operations when chain and ledger disagree.

This is an **unaudited reference implementation**, built as a portfolio and learning project. The token is **unbacked**: there are no Treasury bills behind it, no redemption right, and no offer to anyone.

## What this is

A thin, end-to-end slice of a tokenized-security settlement rail:

- **Contracts** (`contracts/`, Solidity 0.8.28, OpenZeppelin 5.4): a `RoleRegistry` with three operating roles (issuer admin, transfer agent, compliance officer) behind a timelocked admin; an `IdentityRegistry` of KYC claims; the ERC-3643-style `TreasuryToken` (tTBILL, 6 decimals, freezes, forced transfer, recovery, pause); `AtomicDvPSettlement`, which swaps tTBILL for USDC in one transaction on a ticket signed by both parties.
- **Ledger** (`packages/ledger`): an append-only double-entry book of record in PostgreSQL. Database triggers refuse UPDATE/DELETE, unbalanced entries and postings added to sealed entries; amounts are `NUMERIC(38,0)` base units.
- **Indexer** (`packages/runner`, `sync`): reads the contracts' logs in block ranges and books each transaction as journal entries, one database transaction per range, under a per-chain advisory lock.
- **Reconciler** (`reconcile`): at the latest indexed block B, compares total supply, every holder's balance and frozen amount, the settlement contract's positions and every settlement against the ledger as of B, and writes one `MATCH` / `BREAK` / `ERROR` snapshot.
- **Gate** (`settlement_gate` view + `gate`): open only if the latest snapshot is `MATCH`, no `BREAK` is unresolved, and the last `MATCH` is recent enough. A `BREAK` is resolved only by an EIP-712 resolution signed by the on-chain `ISSUER_ADMIN_ROLE` holder.

## Run the demo

Prerequisites: docker (with compose v2), [Foundry](https://getfoundry.sh) (`anvil`, `forge`, `cast`), Node 22+ and pnpm.

```sh
pnpm install
scripts/demo-local.sh
```

The script starts PostgreSQL with `docker compose` (and leaves it running), starts Anvil on a free port, deploys the stack with the same `forge script` flow the integration tests use, then runs every runner step through the CLI (`pnpm runner <command>`). It creates a database of its own and drops it on exit, and always stops Anvil. The last line it prints is `gate: OPEN`. Signing uses Anvil's well-known default accounts: public test keys that must never be used anywhere else.

What each step proves:

1. **Postgres up, migrations applied:** the schema, triggers and views are created from `packages/ledger/migrations`.
2. **Anvil up** on a random chain id (never a real network).
3. **Deploy:** the real deployment script, with distinct keys for the admin Safe stand-in, issuer admin, transfer agent and compliance officer.
4. **Register, mint, DvP:** alice and bob pass KYC, 1,000,000 tTBILL is minted to alice, and a DvP swaps 1,000 tTBILL for 995 USDC atomically.
5. **`run` → `MATCH`:** the indexer books the mint, the delivery and the payment, and the reconciler finds chain and ledger equal to the base unit at block B.
6. **`gate` → `OPEN`.**
7. **`simulate-break`:** a balanced `MANUAL` adjustment moves 1 base unit of alice's ledger balance to `SUSPENSE`. The ledger is still internally valid (it balances), but it no longer matches the chain.
8. **`run` → `BREAK` (exit 2):** the diff names alice, on-chain balance vs. ledger one unit lower, plus the unit parked in `SUSPENSE`.
9. **`gate` → `CLOSED`:** the latest snapshot is a `BREAK`.
10. **`run` again → a second `BREAK`:** an hourly job keeps reporting the break; one resolution covers all of them.
11. **`resolve-break --print-typed-data`:** prints the plan (one reversal of the `simulate-break` entry, with its postings) and the EIP-712 typed data for the latest unresolved `BREAK`, which includes the hash of those reversing postings. Nothing is written.
12. **A signature by a key without `ISSUER_ADMIN_ROLE` is rejected** (the recovered address is named), and nothing is written.
13. **The issuer admin's signature is accepted:** the reversing entry and the resolution row are written in one transaction.
14. **`run` → `MATCH`:** the reversal restored alice's ledger balance. The original adjustment and its reversal both stay in the journal.
15. **`gate` → `OPEN`.**

The same sequence runs in CI as `packages/runner/test/e2e/demo.int.test.ts`, which drives the functions directly.

## Resolving a break (`resolve-break`)

A resolution is an EIP-712 signature over `Resolution(uint256 snapshotId, string note, bytes32 adjustmentHash)`. The domain is `ArcTreasuryLedger`, version `1`, the chain id, and `verifyingContract` = the `RoleRegistry` address. That binds the signature to the registry that authorises it, so it cannot be replayed against another deployment on the same chain. The signer must hold `ISSUER_ADMIN_ROLE` in that registry at the latest block. The CLI checks this on-chain before it writes anything.

The target is always the latest unresolved `BREAK`, whatever snapshots follow it. A resolution is one of two kinds:

- **Attestation only.** A `MATCH` snapshot already follows the `BREAK` (for example, the break was cured by re-indexing). The ledger already agrees with the chain, so nothing is reversed and no journal entry is written. `adjustmentHash` is 32 zero bytes. The gate opens as soon as the resolution is recorded.
- **Reversal.** No `MATCH` follows the `BREAK`. Every unreversed `MANUAL` adjustment gets a reversing entry, and `adjustmentHash` commits to exactly those postings. The gate stays `CLOSED` until the next reconcile returns `MATCH`; that reconcile is the check on the reversals.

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

CLI exit codes: `0` ok (gate `OPEN`), `1` usage, refusal or unexpected error, `2` `BREAK` (gate `CLOSED`), `3` `ERROR` (including a failed sync), `4` another run holds the chain lock. The scheduled workflow `.github/workflows/sync-reconcile.yml` runs `pnpm runner run` hourly against the configured chain and the Neon database.

## Arc Testnet

**No testnet deployment exists yet.** The contracts have not been deployed to Arc Testnet (chain id 5042002), and the hourly workflow has no repository variables set. Deployed addresses and the first `MATCH` snapshot's block: *to be filled in after the author runs the checklist.*

What does exist: a read-only probe of the live testnet (`pnpm probe`, `scripts/arc-probe.ts`) whose receipts are replayed in `packages/runner/test/arc-fixtures.test.ts`, and the step-by-step, author-run procedure in [`docs/TESTNET_CHECKLIST.md`](docs/TESTNET_CHECKLIST.md) (wallets in a Foundry keystore, deploy, explorer verification, a live DvP on two signatures, the workflow, `simulate-break` / `resolve-break`, and the one-transaction signing probe `pnpm probe -- --sign`).

## Residual risks / what a real deployment would still need

- **Audit.** None of this has been audited. It is an unaudited reference implementation.
- **Legal wrapper.** There is no issuer entity, no offering document and no custody agreement. The token is unbacked and carries no redemption right.
- **Real KYC.** The identity registry holds claims set by a compliance-officer key. No KYC provider, sanctions screening or investor accreditation is behind them.
- **HSM/MPC custody.** Role keys are ordinary keys or browser wallets, not HSM- or MPC-backed custody with policy controls.
- **Independent operators.** Separation of duties is structural (distinct roles, keys and powers), not organisational: **one person holds every key** in this deployment, so the controls do not protect against that person.
- **Static analysis.** Aderyn is archived upstream (its release binaries are withdrawn). It is built from a pinned commit, and its findings are compared against a triaged baseline; it will not learn new detectors.
- **The off-chain gate is procedural; the on-chain pause is the hard stop.** A closed gate stops the operators' tooling, but a transfer agent can still call `settle` directly. Only `pause()` on the token stops transfers on-chain.
- **Lagging or lying RPC.** The reconciler reads at a pinned block and re-checks its hash, but an RPC endpoint that serves a consistent, false view could fake a `MATCH`. A cross-check against an independent endpoint is not yet implemented.
- **The runner's configuration is a trust root.** `ROLE_REGISTRY_ADDRESS` (and every other contract address) comes from the runner's environment. Whoever controls the runner's configuration and its database decides which registry authorises resolutions.
- **The database credential is a trust root.** The resolution signature and the `hasRole` check are enforced by the CLI, not by the database. Anyone holding `DATABASE_URL` could insert a resolution directly and reopen the gate, or write ledger rows the triggers allow.
- **Scheduling.** GitHub cron is best-effort (it can run late, or be disabled after 60 days without activity). The gate therefore treats staleness (`MAX_STALENESS_BLOCKS`) as closed.
