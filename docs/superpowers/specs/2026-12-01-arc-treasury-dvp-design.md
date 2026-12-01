# Arc Treasury DvP Rail — Phase 0 Design

Status: **slice 1 implemented** on branch `slice-1` (contracts, ledger, runner, local demo) · 2026-12-01 · No network deployment exists yet (nothing on Arc Testnet or Mainnet).

## 1. Intent and framing

**What this is.** A reference implementation of a permissioned tokenized-security rail on Circle's Arc: an ERC-3643-style token (tTBILL), atomic delivery-versus-payment against USDC, an append-only double-entry book of record in PostgreSQL, and a reconciler that halts operations when chain and ledger disagree.

**Why it exists.** It is a portfolio and learning project. Its job is to show, to engineers who build this for a living, that the author understands where such systems actually break — especially at Arc's specific hard edge (one USDC balance behind two decimal interfaces). The author must be able to defend every decision here in conversation; the ADRs are written to be learned from, not just filed.

**Framing rules (binding on README, docs, token metadata, and any public post):**

- Describe it as an **unaudited reference implementation**. Never "production-grade", "bank-grade", or "institutional-grade".
- The token is **unbacked**. No Treasury bills, no redemption right, no offer to anyone. On mainnet the token name says so on-chain (§4.3) and holders are limited to the author's own wallets.
- Every doc carries a "Residual risks / what a real deployment would still need" section (audit, legal wrapper, real KYC provider, HSM/MPC custody, independent operators).
- Separation of duties is **structural** (distinct roles, distinct keys, distinct powers). It is not organisational: one person holds all keys. Say so.

**Goals.** A live, publicly verifiable end-to-end flow on Arc Testnet; a ledger that reconciles to the exact base unit; a reviewer-runnable `simulate-break`; honest docs.

**Non-goals.** Real issuance, real investors, yield/NAV/coupon mechanics, redemption, secondary-market order book, cross-chain, upgradeable proxies, a polished UI.

**Anti-goals (failure even if it works).** Overclaiming; a mainnet token that could be mistaken for a real security; a privileged key in any hosted secret; a float or an in-place balance update anywhere; a green dashboard that hides an unreconciled state.

## 2. Verified facts (measured 2026-12-01 against the live RPCs)

| Fact | Testnet | Mainnet |
|---|---|---|
| `eth_chainId` | 5042002 | 5042 |
| Base fee | 20 gwei | 20 gwei |
| USDC `0x3600…0000` `decimals()` | 6 | 6 |
| Permit2, Multicall3, CREATE2 factory have code | yes | yes |
| Safe v1.3.0 / v1.4.1 singletons + v1.4.1 proxy factory have code | yes | yes |
| `eth_call` at block 1000 (tip ≈ 75.0M / 34.1M) | served | served |
| USDC exposes `isBlacklisted(address)` | not checked | yes |

Log behaviour observed in mainnet receipts:

1. A **native value transfer** emits one `Transfer(from,to,value)` log from the system address `0xffff…fffe`, value in **18 decimals**. Nothing from `0x3600…`.
2. An **ERC-20 USDC transfer** emits **two** logs, adjacent: first the `0xffff…fffe` log (18-dec), then a `0x3600…` log (6-dec) with the same from/to. In the samples the 18-dec value equals the 6-dec value × 10^12.
3. **Gas fees emit no log.** A wallet's USDC balance falls by `gasUsed × effectiveGasPrice` with nothing in the log stream.

Verified on Arc Testnet by the read-only probe (`pnpm probe`, `scripts/arc-probe.ts`; 2026-12-01; full record in `packages/runner/test/fixtures/arc-testnet-probe.json`; every claim below names a block or transaction hash). The explorer URL `https://explorer.testnet.arc.io` comes from the project brief and was not independently verified; the same data is retrievable from any testnet RPC (`cast receipt <tx> --rpc-url https://rpc.testnet.arc.io`).

4. **Arc Testnet emits the same `0xffff…fffe` logs as mainnet.** The scan covered blocks 75092958–75094957 (2,000 blocks): 3,022 `Transfer` logs from `0xffff…fffe`, 1,262 from `0x3600…`.
   - A native-only transfer (tx `0xa1e141efa9c250b69f558e06d080b8eb3a420770fd13829a8474763440408cc5`, block 75092960, 5,594,309,230,000,000 wei) has exactly one log, from `0xffff…fffe`, 18-dec value, nothing from `0x3600…`. Fixture `arc-testnet-native-transfer.json`.
   - An ERC-20 USDC transfer (tx `0x0364ec78963bf115c4e1d3bea60839ad8fe0195e0a32037aa880152396e55228`, block 75092961) has the `0xffff…fffe` log (logIndex 1) immediately followed by the `0x3600…` log (logIndex 2) with the same from/to and 18-dec value = 6-dec value × 10^12 (5,219,722,000,000,000,000 and 5,219,722). Fixture `arc-testnet-erc20-paired.json`.
5. **Three shapes account for every USDC `Transfer` log in the range** (counts in `pairing`; the three sum to 1,262, none unexplained), each with a recorded sample in `pairing.samples`:
   - 1,136 are *adjacent*: the `0xffff…fffe` log at `logIndex - 1` has the same from/to and value × 10^12 (sample: the tx of item 4's ERC-20 transfer). None of these goes to the zero address.
   - 33 are the *`logIndex - 2` shape*: the `0xffff…fffe` log, then one other log from `0x3600…` with topic0 `0xcc16f5db…7ca5` (equal to the keccak-256 of `Burn(address,uint256)`; only the topic0 hash was matched, not the parameter names or indexing), then the `Transfer`. All 33 go to the zero address. Sample: tx `0x3564f8c832c5d39c0c9c4453eb4fee2bce30f65f6a102c38fdba7a7fd76222ce`, block 75093060, logs 17 (native, 3×10^16 from `0x591e…4cc7` to the zero address), 18 (the topic0 above), 19 (`Transfer`, value 30,000).
   - 93 are *zero-value* transfers with no `0xffff…fffe` log (nothing moved; none goes to the zero address). Sample: tx `0x61193b4e043f9961757f8ed400adb7d4c4e70bf418e0f768c5f567da9505eebb`, block 75093491, logIndex 8.
   Consequence for the indexer: a zero-value USDC transfer has no native counterpart, and in the `logIndex - 2` shape the native log is not adjacent to its USDC `Transfer`.
6. **`balanceOf` floors.** `eth_getBalance` and `balanceOf` were read at the same block (75094957) for 10 addresses (`rounding.addressesRead: 10`, probe verdict `floor`). The fixture records 8 of them as samples (`rounding.samples`), 6 of those with a non-zero remainder `native % 10^12` (for example `0x7124aE6E7cFe4E55821806A3eF73Af4aC490e642`: native 234623059825992986000, `balanceOf` 234623059 = ⌊native / 10^12⌋, remainder 825992986000); for every one of the 8 recorded samples, `balanceOf == ⌊native / 10^12⌋`. The other 2 addresses are covered only by the verdict, not by recorded values.
7. **Gas fees emit no log on testnet, and the fee goes to the block's miner.** Tx `0x8f6217a33f929acc882f9e9072ca915e8e2c4ee581cd14378252bfc54407a0cd` (block 75093106, a native transfer of 1 wei): the sender's balance at block 75093105 minus at block 75093106 equals value + gasUsed 21000 × effectiveGasPrice 27.5 gwei (577,500,000,000,001 wei), and the receipt has a single log (`receiptLogCount: 1`), none equal to the fee. In the same block the miner `0xa693CC18Aa09d33dD388013B7A02E5Ff863b8760` gained 577,500,000,000,000 wei, exactly the block's gasUsed × effectiveGasPrice, with no log naming the miner. The effective gas price can exceed the base fee (27.5 gwei against 20 gwei).
8. **The public testnet RPC served deep history at the time of the probe** (head 75,094,957): `eth_call` `decimals()` on `0x3600…` at block 1000 returned 6, and `eth_getBalance` and `eth_getBlockByNumber` at block 1000 were served; none needed a retry. **`eth_getLogs` accepted a 2,000-block range in one request** (one request per emitter, none refused, so no halving occurred; the largest range accepted is the largest range tried: nothing larger was asked).

Observed in the probe's stdout, not recorded in the fixture: the single log of tx `0x8f6217a33f929acc882f9e9072ca915e8e2c4ee581cd14378252bfc54407a0cd` (item 7, a 1-wei native transfer by a third party) is a `0xffff…fffe` log with value 1. The fixture records only the log count, so treat this as unverified. Still unverified (needs the signing probe, `pnpm probe -- --sign`, run by the author with a funded key; see `docs/TESTNET_CHECKLIST.md` step 19): how the sender's and recipient's `balanceOf` move across a transfer of less than 10^12 wei, under our own control. That the public RPC *keeps* serving deep history is a standing assumption: it holds as of this date only.

## 3. Approaches considered (scope)

1. **Everything as specified, phase by phase.** Complete, but nothing is demoable until late and a stall leaves a half-built repo.
2. **Same full design, built as a thin live slice first — chosen.** Phase 0 covers all seven ADRs. Build order then gets token + DvP + ledger + reconciler + `simulate-break` live on Arc Testnet first; console, mainnet and the remaining docs follow as increments.
3. **Contracts only, very deep.** Drops the accounting and reconciliation work, which is the differentiator.

Chosen: 2 (assistant's recommendation; the author did not object). Build order is in §8.

## 4. ADR resolutions

### ADR-001 — ERC-3643 scope, claims, upgradeability

**Options.** (a) Upstream T-REX + ONCHAINID. (b) Minimal own suite using ERC-3643 function names and semantics. (c) Plain allowlist ERC-20. For upgradeability: (x) UUPS proxies on core contracts; (y) immutable core, swappable compliance modules behind a timelock.

**Decision: (b) + (y).**

- (a) brings identity proxies, claim issuers, a trusted-issuers registry and implementation authorities — several thousand lines the author cannot credibly claim to have reviewed. (c) has no jurisdiction, holder-cap or forced-transfer story.
- Claims are stored directly in `IdentityRegistry` as `(kycVerified, accreditedInvestor, country)`, written by `COMPLIANCE_OFFICER_ROLE`. `country` is ISO-3166-1 numeric (`uint16`). No PII on-chain or in Postgres; the off-chain KYC table stores only an evidence reference hash.
- The suite is **ERC-3643-compatible in naming and behaviour** (`isVerified`, `canTransfer`, `forcedTransfer`, `recoveryAddress`, `setAddressFrozen`, `freezePartialTokens`, …). It is **not** interface-ID conformant, because it has no ONCHAINID. Docs say exactly that.
- `TreasuryToken`, `AtomicDvPSettlement`, `IdentityRegistry`, `RoleRegistry` are immutable. Rule changes happen by adding/removing modules on `ModularCompliance` (max 8 modules, bounded gas).
- **One `RoleRegistry`** (OpenZeppelin `AccessControlDefaultAdminRules`) is the single source of roles; every other contract asks it. This avoids four role tables drifting apart during an incident.

**Governance delays.**

| Action | Who | Delay (mainnet / testnet) |
|---|---|---|
| Pause token or DvP; freeze address; partial freeze | Compliance Officer | immediate |
| Emergency-revoke `TRANSFER_AGENT_ROLE` or `ISSUER_ADMIN_ROLE` from an account | Compliance Officer | immediate |
| Unpause | Issuer Admin | immediate, but a different key from the one that paused |
| Add/remove compliance module; grant any role; revoke Compliance Officer | `TimelockController` (proposer/executor: Admin Safe; canceller: Admin Safe and Compliance Safe) | 48 h / 5 min |
| Transfer `DEFAULT_ADMIN_ROLE` | built-in two-step | 3 days / 10 min |

Principle: **stopping is fast and single-role; starting, loosening and granting are slow.** The Compliance Officer holds only stop/gate powers and can never move value, so it is safe to let it revoke the two roles that can.

**Residual risks.** A bug in an immutable token means pause → snapshot → redeploy → re-mint, which is a documented runbook procedure, not a hot fix. 48 h is too slow for a same-day sanctions-rule change; the answer is freeze/pause now, change modules later. A compromised Compliance Officer can halt everything for up to 48 h (denial of service, no loss of funds).

### ADR-002 — DvP state machine and mid-settlement freeze

**Options.** (a) Two-step on-chain escrow with expiry. (b) Single-transaction settlement from signed EIP-712 trade tickets. (c) Partial-freeze reservation, then swap.

**Decision: (b), with plain allowances, submitted by the transfer agent.**

- Seller and buyer each sign the same EIP-712 `Trade{seller,buyer,tokenAmount,usdcAmount,nonce,deadline}`. ERC-1271 signatures are accepted so either side can be a Safe.
- `settle(trade, sellerSig, buyerSig)` is callable only by `TRANSFER_AGENT_ROLE`. In one transaction it pulls tTBILL seller→buyer and USDC buyer→seller via `transferFrom`, then asserts exact balance deltas and that the contract's own tTBILL and USDC balances did not change.
- `settlementId = keccak256(abi.encode(block.chainid, address(this), nonce, seller, buyer))`. States: `NONE → SETTLED` or `NONE → CANCELLED`. Either party can `cancel` before settlement. A used id can never be reused. The id does not cover the amounts or the deadline, so a re-quote between the same parties must use a fresh nonce: two tickets sharing (nonce, seller, buyer) share one id, only one can settle, and a `cancel` kills both.
- The USDC amount is stated in the ticket. There is no on-chain price, no division, no rounding.
- `deadline` is a `block.timestamp` bound. This is a validity window, not ordering; ordering everywhere is `(block_number, tx_index, log_index)`.

**Why not escrow.** Escrow creates a state where one leg is locked and the other is not. That state is exactly where a freeze question arises — and on Arc there are **two** freeze authorities: this system's Compliance Officer, and Circle's USDC blocklist, which could freeze the escrow contract itself. With (b) there is no intermediate state.

**Mid-settlement freeze — answered.** There is no "after leg 1, before leg 2". If either party is frozen, unverified, blocklisted by USDC, or fails any module at execution time, the whole transaction reverts and nothing moved. Nothing needs unwinding, so nothing can bypass a freeze.

**Why not Permit2.** It would save the buyer an approval transaction but adds a second signature scheme and an external dependency to the audit surface. Left out; noted as a possible later increment.

**Griefing and front-running.** The counterparty is named in the ticket, so nobody else can fill it. Only the transfer agent can submit, so there is no public mempool race. A party can still let a ticket lapse or pull their allowance — the cost is a failed settlement, never a lost leg. The free option is bounded by `deadline` (console default: 10 minutes) and `cancel`.

**Residual risks.** Standing allowances to the settlement contract are a risk if that contract has a bug; mitigated by its small size, invariant tests, and the fact that it can only move funds along a doubly-signed ticket. A compromised transfer agent can submit validly signed tickets at a time of its choosing, but cannot invent one.

### ADR-003 — Dual decimals and EIP-7708 accounting boundary

**Options.** (a) Model gas on every tracked wallet so ledger USDC equals `balanceOf` exactly. (b) Reconcile USDC only where this system is responsible for it; record investor USDC as flows.

**Decision: (b).**

Per §2, gas fees leave no log. Option (a) would need a receipt for every transaction a tracked wallet ever sends to any contract, plus a rounding rule for sub-micro-USDC dust. That is not derivable from this system's event stream and would produce false breaks.

Partition rules for the indexer:

| Source log | Used for | Asset code | Units |
|---|---|---|---|
| `0x3600…` `Transfer` in a transaction containing `SettlementExecuted` | the DvP cash leg | `USDC` | 6-dec |
| `0xffff…fffe` `Transfer` where from or to is the settlement contract | the contract's own cash position | `USDC_NATIVE` | 18-dec |
| any other USDC log | ignored | — | — |

- The two asset codes never post to the same account class, so the paired logs in §2 cannot be double-counted.
- The paired `0xffff…fffe` log of a DvP cash leg does not touch the settlement contract (funds go buyer→seller directly), so it is ignored by rule 2 automatically.
- Investor USDC accounts are class `EXTERNAL_CASH`: flow-only, **not** balance-reconciled. tTBILL is reconciled for every holder.
- The settlement contract never sends a transaction, so it never pays gas; its native balance is fully explained by `0xffff…fffe` logs. Reconciliation asserts `eth_getBalance(settlement) == ledger USDC_NATIVE position`; a mismatch is a BREAK. The expected value is zero. The contract has no `receive`/`fallback`, but anyone can still send it USDC through the ERC-20 interface. Such a donation is indexed, so chain and ledger still agree: the snapshot stays `MATCH` and carries a **warning** in `checks` until the Issuer Admin sweeps it (a logged transfer). A stranger with one micro-USDC must not be able to close the gate.
- Decimal handling is integer-only: 6→18 is `× 10^12`; 18→6 is allowed only when `value % 10^12 == 0`, otherwise the indexer halts.
- Portability: `NATIVE_TRANSFER_LOG_ADDRESS` is nullable. On Anvil/Besu (no EIP-7708) the native check degrades to "balance is zero at the pinned block". On Arc (chain ids 5042 and 5042002) it is required: the runner refuses to start unless it is `0xffff…fffe`, and unless `USDC_ADDRESS` and `MULTICALL3_ADDRESS` are Arc's fixed addresses.

**Residual risks.** The ledger cannot tell whether a buyer could afford a trade; it only records what settled. Testnet 7708 behaviour (native-transfer logs from `0xffff…fffe`, the paired ERC-20 logs, the flooring `balanceOf`) is verified by the read-only probe (§2). What remains unverified is the behaviour of transfers below 10^12 wei under our own control (how `balanceOf` moves for sender and recipient), pending the author's signing probe (`pnpm probe -- --sign`).

### ADR-004 — Execution split, driver, locking

**Options.** (a) Worker Cron runs the indexer. (b) Worker is the API only; GitHub Actions runs the batch.

**Decision: (b).**

- Workers Free allows about 10 ms CPU and 50 subrequests per invocation; a multi-range catch-up plus a few hundred Multicall reads does not fit predictably. GitHub Actions on a public repository is free and has minutes, not milliseconds.
- The runner is one TypeScript package with injected RPC and DB clients. Entry points: a Node CLI (used by Actions and locally). A Worker entry point is not built now.
- Schedule: hourly cron, plus `workflow_dispatch`. The console's **Sync & Reconcile** button calls the Worker, which calls GitHub's dispatch API. The Worker therefore holds one GitHub token scoped to "run workflows on this repo" — not a signing key.
- Neon wakes for a few minutes per run and sleeps otherwise. No polling loops anywhere. The compute budget is a config value the builder must check against Neon's current free quota.

**Driver.**

| Where | Driver | Why |
|---|---|---|
| Runner (Node, Actions) | `@neondatabase/serverless` `Pool` over WebSocket, **direct (unpooled)** endpoint | Interactive transactions: read checkpoint, insert entries and postings, insert checkpoint, commit — one ACID unit. Session advisory locks need a real session. |
| Worker API | `@neondatabase/serverless` HTTP, `sql.transaction([...])` | One round trip, atomic, no connection to hold. Worker writes are small fixed sets (audit row, KYC event, resolution). |
| Hyperdrive | not used | Adds a component without solving anything the above does not. |

**Serialisation — two independent layers.**

1. The runner takes `pg_try_advisory_lock(<chain_id>)` on its session. If it is held, the run logs "another run is active" and exits 0. A crashed run releases the lock with its connection — no stale lease to clean up.
2. Checkpoints are **append-only rows**, one per committed batch, with `UNIQUE(chain_id, from_block)` and a trigger requiring `from_block = previous to_block + 1`. If two runners ever raced, the second commit fails on the unique constraint and rolls back its whole batch. Combined with `UNIQUE(tx_hash, log_index)` on entries, a replayed batch cannot write twice.

The Worker debounces dispatches (one in flight per chain, tracked in a small table) so repeated clicks do not queue runs.

**Residual risks.** GitHub cron is best-effort (can run late; is disabled after 60 days without repo activity). Staleness is therefore a first-class state: the gate closes when the last MATCH is more than `MAX_STALENESS_BLOCKS` behind the chain tip (checked at approval time, in blocks).

### ADR-005 — Custody and signing boundary

**Options.** (a) Role keys in Worker secrets. (b) Worker holds no chain keys; humans sign.

**Decision: (b).**

- The Worker never signs a chain transaction. Its secrets are the Neon URL and the GitHub dispatch token.
- The console builds calldata with viem and hands it to the operator's wallet (wagmi) or produces a Safe transaction. The three operating roles are **separate EOAs** (hardware wallet on mainnet) on every network, so testnet exercises the same path as mainnet. Only the timelock's proposer is a Safe, driven from the runbook with `cast`; the console does not build Safe transactions and no Safe transaction service is assumed.
- Operators authenticate to the API with Sign-In with Ethereum, signed by the role-holding EOA itself. The Worker authorises each request by reading `RoleRegistry.hasRole` on-chain — the chain is the only role database.
- Every API mutation appends to a hash-chained `audit_log`.
- **How the off-chain breaker stops on-chain settlement without a key:** `settle` needs the transfer agent's signature on the transaction. The console will not build that transaction unless the API reports the gate OPEN. This is a procedural control. The hard control is the on-chain pause, which the Compliance Officer signs after a BREAK (runbook step 1).

- **Break resolutions** are EIP-712 signatures by the `ISSUER_ADMIN_ROLE` holder over `Resolution(uint256 snapshotId,string note,bytes32 adjustmentHash)` in the domain {name `ArcTreasuryLedger`, version `1`, `chainId`, `verifyingContract` = the `RoleRegistry` that authorises the signer} (plan Decision 8), so a signature cannot be replayed against another deployment on the same chain. The signer is recovered and `hasRole` is read on-chain before anything is written.

**Residual risks.** A transfer agent who ignores the console can call `settle` directly during a BREAK — the docs say this plainly. One person holds every key in this deployment. Browser-wallet signing is not HSM/MPC custody.

### ADR-006 — Point-in-time reconciliation

**Decision.**

- The runner always indexes first, then reconciles at **the block it just committed as checkpoint** (`B`), so `B` is seconds old, not days.
- On-chain reads go through Multicall3 `aggregate3` with `blockNumber: B`: `totalSupply`, then `balanceOf` and `getFrozenTokens` for every ledger holder with a non-zero position or any history, in chunks of 200 calls, plus the settlement contract's tTBILL balance and `eth_getBalance`. Ledger reads are `SUM` over postings with `block_number <= B`.
- The runner fetches block `B`'s hash and compares it with the hash stored in the checkpoint. A mismatch is an `ERROR` (wrong chain, or a reorg on a non-Arc network).
- Holders unknown to the ledger are caught by the `totalSupply` check: the per-holder sum cannot reach it.
- `RPC_URLS` is an ordered list. Every endpoint has its chain ID asserted before use. On a state-unavailable error: the next endpoint. If none can serve `B`, the snapshot is written as `ERROR`. *Implementation deviation:* failover is immediate; there is no explicit backoff beyond the HTTP transport's own retries.
- Snapshot status is `MATCH`, `BREAK` or `ERROR`. **Only MATCH opens the gate.** A failed sync (classifier or decoder fault, reorg, RPC outage) also writes an `ERROR` snapshot at the latest checkpoint block, so the gate closes at once instead of staying OPEN on the previous MATCH until it goes stale; ERROR needs no resolution, the next good run reopens the gate. With no checkpoint yet there is nothing to anchor a snapshot to (the gate is already CLOSED: no reconciliation yet).
- Every MATCH and BREAK records the ledger high-water mark it compared (`checks.ledgerHighWater`, the chain's max `entry_id` visible to the reconcile). The gate is also CLOSED while any `MANUAL` journal entry is newer than the latest MATCH's mark: an off-chain ledger change no reconcile has seen yet.
- `MULTICALL3_ADDRESS` is config; the Anvil/Besu setup script deploys it.

**Residual risks.** A lying RPC can fake a MATCH; a second endpoint cross-check is a cheap later increment. A very large holder set would need paging across runs (not a concern at demo scale).

### ADR-007 — Ledger semantics for forced transfer, recovery, freezes

**Decision.**

- **One journal entry per balance-moving log, anchored on that log's `(tx_hash, log_index)`.** For tTBILL that is always the ERC-20 `Transfer` log. Annotation events (`ForcedTransfer`, `RecoverySuccess`, `SettlementExecuted`) never create a second movement; they set the entry's `entry_type`, `reason_code` and `settlement_id`. No double count is possible because only `Transfer` posts.
- The token emits each annotation event **immediately after** the `Transfer` it describes. The indexer classifies per transaction by that adjacency; a Foundry test pins the ordering. A `Transfer` with no annotation is `MINT` (from zero), `BURN` (to zero) or `TRANSFER`.
- A DvP produces two entries — `DVP_DELIVERY` (tTBILL) and `DVP_PAYMENT` (USDC) — both carrying the `settlement_id`, plus one row in `settlements`. Reconciliation checks every SETTLED row has exactly one of each with matching amounts.
- **Frozen balances are a segregated sub-account.** Each holder has `HOLDER_AVAILABLE` and `HOLDER_FROZEN` for tTBILL. `TokensFrozen` posts available→frozen; `TokensUnfrozen` posts back. Parity checks: `balanceOf(w) == AVAILABLE + FROZEN` and `getFrozenTokens(w) == FROZEN`.
- A whole-address freeze is a status, not a movement (on-chain it is a boolean). It is kept in the raw event log and shown as a view; it creates no postings.
- A forced transfer that exceeds the free balance first unfreezes the shortfall on-chain (emitting `TokensUnfrozen`), then transfers. The ledger simply follows the logs in order.
- Bookkeeping convention: the ledger is the issuer's register. Holder accounts are credit-normal. Mint is `DR ISSUANCE / CR HOLDER_AVAILABLE`.
- Corrections are new `ADJUSTMENT` entries that reference what they reverse. Nothing is ever updated or deleted.

**Residual risks.** Adjacency is a convention between this token and this indexer; a different ERC-3643 token would need its own classifier. `reason_code` is a `bytes32` reference to an off-chain legal document that this system does not store.

## 5. Role and blast-radius summary

| Role | Can | Cannot | If compromised |
|---|---|---|---|
| Compliance Officer | register/update/remove identities; freeze; partial freeze; pause; emergency-revoke TA and Issuer | move, mint or burn tokens; unpause; change modules | everything halts until the timelock replaces it; no funds move |
| Transfer Agent | submit doubly-signed settlements; `forcedTransfer`; `recoveryAddress` | mint; register identities; act when revoked | can seize tokens to a *verified* address until the CO revokes it (one transaction) |
| Issuer Admin | mint to verified addresses; burn; unpause; sweep settlement contract | register identities; forced transfer | can inflate supply to an already-verified address until the CO pauses and revokes |
| Timelock (default admin) | grant roles; change modules | act without the delay | Admin Safe compromise becomes effective only after 48 h, and is cancellable |

Pause blocks `transfer`, `transferFrom`, `mint` and `settle`. `forcedTransfer`, `recoveryAddress` and `burn` still work while paused, which is why the Compliance Officer can revoke the roles that hold them.

## 6. Solidity interface signatures

Solidity `^0.8.28`, OpenZeppelin 5.x. tTBILL has **6 decimals**. Custom errors throughout; names below are final, error lists are left to the builder.

```solidity
// RoleRegistry is AccessControlDefaultAdminRules
bytes32 constant ISSUER_ADMIN_ROLE       = keccak256("ISSUER_ADMIN_ROLE");
bytes32 constant TRANSFER_AGENT_ROLE     = keccak256("TRANSFER_AGENT_ROLE");
bytes32 constant COMPLIANCE_OFFICER_ROLE = keccak256("COMPLIANCE_OFFICER_ROLE");

interface IRoleRegistry /* is IAccessControlDefaultAdminRules */ {
    event EmergencyRevoked(bytes32 indexed role, address indexed account, address indexed by);
    /// COMPLIANCE_OFFICER only; role must be TRANSFER_AGENT_ROLE or ISSUER_ADMIN_ROLE.
    function emergencyRevoke(bytes32 role, address account) external;
}

interface IIdentityRegistry {
    struct Identity { bool kycVerified; bool accreditedInvestor; uint16 country; }
    event IdentityRegistered(address indexed wallet, uint16 indexed country, bool kycVerified, bool accreditedInvestor);
    event IdentityUpdated(address indexed wallet, uint16 indexed country, bool kycVerified, bool accreditedInvestor);
    event IdentityRemoved(address indexed wallet);
    function registerIdentity(address wallet, Identity calldata id) external; // COMPLIANCE_OFFICER
    function updateIdentity(address wallet, Identity calldata id) external;   // COMPLIANCE_OFFICER
    function removeIdentity(address wallet) external;                         // COMPLIANCE_OFFICER
    function isVerified(address wallet) external view returns (bool);         // registered && kyc && accredited
    function identityOf(address wallet) external view returns (Identity memory);
    function investorCountry(address wallet) external view returns (uint16);
    function contains(address wallet) external view returns (bool);
}

interface IComplianceModule {
    function name() external pure returns (string memory);
    function moduleCheck(address from, address to, uint256 amount) external view returns (bool ok, bytes32 reason);
}
// Modules are STATELESS apart from their own parameters: they read balances and holderCount()
// from the token. A module added later is therefore correct from its first call, and
// forcedTransfer / recoveryAddress cannot desynchronise anything.
// Modules: JurisdictionModule (allowed-country set), MaxHoldersModule (holder count cap),
// MaxBalanceModule (per-wallet cap). Module parameters are set through the timelock.

interface IModularCompliance {
    event ModuleAdded(address indexed module);
    event ModuleRemoved(address indexed module);
    event TokenBound(address indexed token);
    function bindToken(address token) external;          // once, at deployment
    function addModule(address module) external;         // DEFAULT_ADMIN (timelock); max 8
    function removeModule(address module) external;      // DEFAULT_ADMIN (timelock)
    function getModules() external view returns (address[] memory);
    function canTransfer(address from, address to, uint256 amount) external view returns (bool);
    function checkTransfer(address from, address to, uint256 amount) external view returns (bool ok, bytes32 reason);
}

interface ITreasuryToken /* is IERC20, IERC20Metadata */ {
    event AddressFrozen(address indexed wallet, bool indexed isFrozen, address indexed by);
    event TokensFrozen(address indexed wallet, uint256 amount);
    event TokensUnfrozen(address indexed wallet, uint256 amount);
    /// Emitted immediately after the Transfer log it annotates.
    event ForcedTransfer(address indexed from, address indexed to, uint256 amount, bytes32 indexed reasonCode, address operator);
    /// Emitted immediately after the Transfer log it annotates.
    event RecoverySuccess(address indexed lostWallet, address indexed newWallet, uint256 amount, bytes32 indexed reasonCode, address operator);
    // Paused(address) / Unpaused(address) from OpenZeppelin Pausable.

    function mint(address to, uint256 amount) external;   // ISSUER_ADMIN; to must be verified; not when paused
    function burn(address from, uint256 amount) external; // ISSUER_ADMIN; free balance only

    function pause() external;    // COMPLIANCE_OFFICER
    function unpause() external;  // ISSUER_ADMIN

    function setAddressFrozen(address wallet, bool frozen) external;         // COMPLIANCE_OFFICER
    function freezePartialTokens(address wallet, uint256 amount) external;   // COMPLIANCE_OFFICER
    function unfreezePartialTokens(address wallet, uint256 amount) external; // COMPLIANCE_OFFICER

    /// to must be verified. Ignores sender freeze and modules; unfreezes any shortfall first.
    function forcedTransfer(address from, address to, uint256 amount, bytes32 reasonCode) external; // TRANSFER_AGENT
    /// Moves the full balance, the frozen amount and the address-frozen flag to newWallet (must be verified).
    function recoveryAddress(address lostWallet, address newWallet, bytes32 reasonCode) external;   // TRANSFER_AGENT

    function isFrozen(address wallet) external view returns (bool);
    function getFrozenTokens(address wallet) external view returns (uint256);
    function freeBalanceOf(address wallet) external view returns (uint256);
    function holderCount() external view returns (uint256); // wallets with non-zero balance, maintained on every balance change
    function identityRegistry() external view returns (IIdentityRegistry);
    function compliance() external view returns (IModularCompliance);
    function roles() external view returns (IRoleRegistry);
}
// transfer / transferFrom require: not paused; neither party address-frozen; both verified;
// amount <= free balance; compliance.canTransfer.

interface IAtomicDvPSettlement {
    enum Status { NONE, SETTLED, CANCELLED }
    struct Trade {
        address seller; address buyer;
        uint256 tokenAmount;  // tTBILL base units (6 dec)
        uint256 usdcAmount;   // USDC base units (6 dec, ERC-20 interface)
        uint256 nonce; uint64 deadline;
    }
    // EIP-712 domain: name "ArcTreasuryDvP", version "1", chainId, verifyingContract.
    // TRADE_TYPEHASH = keccak256("Trade(address seller,address buyer,uint256 tokenAmount,uint256 usdcAmount,uint256 nonce,uint64 deadline)")

    event SettlementExecuted(bytes32 indexed settlementId, address indexed seller, address indexed buyer,
                             uint256 tokenAmount, uint256 usdcAmount, uint256 nonce);
    event SettlementCancelled(bytes32 indexed settlementId, address indexed seller, address indexed buyer,
                              uint256 nonce, address by);
    event Swept(address indexed asset, address indexed to, uint256 amount);

    function settle(Trade calldata t, bytes calldata sellerSig, bytes calldata buyerSig)
        external returns (bytes32 settlementId);            // TRANSFER_AGENT; nonReentrant; whenNotPaused
    function cancel(Trade calldata t) external;             // msg.sender is seller or buyer
    function settlementIdOf(address seller, address buyer, uint256 nonce) external view returns (bytes32);
    function statusOf(bytes32 settlementId) external view returns (Status);
    function hashTrade(Trade calldata t) external view returns (bytes32);
    function pause() external;                              // COMPLIANCE_OFFICER
    function unpause() external;                            // ISSUER_ADMIN
    function sweep(address asset, address to) external;     // ISSUER_ADMIN; asset is the token, USDC, or address(0) for native
    function token() external view returns (ITreasuryToken);
    function usdc() external view returns (IERC20);
}
```

**Invariants the fuzz suite must hold (≥ 10,000 runs in CI):** total supply equals the sum of balances; frozen ≤ balance for every wallet; no unverified address ever has a non-zero balance except via a later identity removal; no call other than `sweep` changes the settlement contract's own tTBILL or USDC balance, and with no outside donation both are zero; a settlement id is terminal once SETTLED or CANCELLED; a settlement moves exactly `tokenAmount` and `usdcAmount` or nothing; `holderCount()` equals the number of wallets with a non-zero balance.

## 7. PostgreSQL DDL

PostgreSQL 16. Addresses and hashes are `BYTEA`. Amounts are `NUMERIC(38,0)`; the indexer halts on any value ≥ 10^38. `recorded_at` columns are informational and never used for ordering.

```sql
CREATE TYPE posting_direction AS ENUM ('DEBIT','CREDIT');
CREATE TYPE entry_source      AS ENUM ('CHAIN','MANUAL');
CREATE TYPE entry_type        AS ENUM ('MINT','BURN','TRANSFER','DVP_DELIVERY','DVP_PAYMENT',
                                       'FORCED_TRANSFER','RECOVERY','PARTIAL_FREEZE','PARTIAL_UNFREEZE',
                                       'NATIVE_MOVEMENT','ADJUSTMENT');
CREATE TYPE account_class     AS ENUM ('ISSUANCE','HOLDER_AVAILABLE','HOLDER_FROZEN',
                                       'SETTLEMENT_CONTRACT','EXTERNAL_CASH','EXTERNAL_NATIVE','SUSPENSE');
CREATE TYPE settlement_status AS ENUM ('SETTLED','CANCELLED');
CREATE TYPE recon_status      AS ENUM ('MATCH','BREAK','ERROR');

CREATE TABLE assets (
  asset_id         SMALLINT PRIMARY KEY,
  chain_id         BIGINT   NOT NULL,
  code             TEXT     NOT NULL,          -- 'TTBILL' | 'USDC' | 'USDC_NATIVE'
  contract_address BYTEA    CHECK (contract_address IS NULL OR octet_length(contract_address) = 20),
  decimals         SMALLINT NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  UNIQUE (chain_id, code)
);

CREATE TABLE ledger_accounts (
  account_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id        BIGINT        NOT NULL,
  asset_id        SMALLINT      NOT NULL REFERENCES assets,
  class           account_class NOT NULL,
  wallet          BYTEA         CHECK (wallet IS NULL OR octet_length(wallet) = 20),
  opened_at_block BIGINT        NOT NULL,
  UNIQUE NULLS NOT DISTINCT (chain_id, asset_id, class, wallet),
  UNIQUE (account_id, asset_id)
);

CREATE TABLE chain_events (                     -- every decoded log the indexer consumed
  tx_hash      BYTEA  NOT NULL CHECK (octet_length(tx_hash) = 32),
  log_index    INT    NOT NULL,
  chain_id     BIGINT NOT NULL,
  block_number BIGINT NOT NULL,
  tx_index     INT    NOT NULL,
  block_hash   BYTEA  NOT NULL,
  address      BYTEA  NOT NULL,
  event_name   TEXT   NOT NULL,
  topics       BYTEA[] NOT NULL,
  data         BYTEA  NOT NULL,
  decoded      JSONB  NOT NULL,                 -- integers as decimal strings
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX chain_events_order ON chain_events (chain_id, block_number, tx_index, log_index);

CREATE TABLE settlements (
  settlement_id BYTEA PRIMARY KEY CHECK (octet_length(settlement_id) = 32),
  chain_id      BIGINT NOT NULL,
  status        settlement_status NOT NULL,
  seller        BYTEA NOT NULL,
  buyer         BYTEA NOT NULL,
  token_amount  NUMERIC(38,0),                  -- NULL when CANCELLED
  usdc_amount   NUMERIC(38,0),
  nonce         NUMERIC(78,0),
  block_number  BIGINT NOT NULL,
  tx_index      INT    NOT NULL,
  log_index     INT    NOT NULL,
  tx_hash       BYTEA  NOT NULL,
  UNIQUE (tx_hash, log_index),
  FOREIGN KEY (tx_hash, log_index) REFERENCES chain_events
);

CREATE TABLE journal_entries (
  entry_id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id          BIGINT       NOT NULL,
  source            entry_source NOT NULL,
  entry_type        entry_type   NOT NULL,
  block_number      BIGINT       NOT NULL,      -- for MANUAL: the block the entry takes effect at
  tx_index          INT,
  log_index         INT,
  tx_hash           BYTEA,
  block_hash        BYTEA,
  settlement_id     BYTEA REFERENCES settlements,
  reason_code       BYTEA,
  reverses_entry_id BIGINT REFERENCES journal_entries,
  memo              TEXT,
  recorded_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT journal_entries_log_uq UNIQUE (tx_hash, log_index),
  CONSTRAINT journal_entries_source_ck CHECK (
    (source = 'CHAIN'  AND tx_hash IS NOT NULL AND log_index IS NOT NULL AND tx_index IS NOT NULL
                       AND block_hash IS NOT NULL AND entry_type <> 'ADJUSTMENT')
 OR (source = 'MANUAL' AND tx_hash IS NULL AND log_index IS NULL AND tx_index IS NULL
                       AND entry_type = 'ADJUSTMENT' AND memo IS NOT NULL)),
  FOREIGN KEY (tx_hash, log_index) REFERENCES chain_events
);
CREATE INDEX journal_entries_order ON journal_entries (chain_id, block_number, tx_index, log_index, entry_id);

CREATE TABLE journal_postings (
  posting_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id   BIGINT   NOT NULL REFERENCES journal_entries,
  account_id BIGINT   NOT NULL,
  asset_id   SMALLINT NOT NULL,
  direction  posting_direction NOT NULL,
  amount     NUMERIC(38,0)     NOT NULL CHECK (amount > 0),
  FOREIGN KEY (account_id, asset_id) REFERENCES ledger_accounts (account_id, asset_id)
);
CREATE INDEX journal_postings_account ON journal_postings (account_id);
CREATE INDEX journal_postings_entry   ON journal_postings (entry_id);

CREATE TABLE indexer_checkpoints (              -- append-only: one row per committed batch
  chain_id        BIGINT NOT NULL,
  from_block      BIGINT NOT NULL,
  to_block        BIGINT NOT NULL CHECK (to_block >= from_block),
  to_block_hash   BYTEA  NOT NULL,
  entries_written INT    NOT NULL,
  run_id          TEXT   NOT NULL,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, from_block)
);

CREATE TABLE recon_snapshots (
  snapshot_id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id              BIGINT NOT NULL,
  block_number          BIGINT NOT NULL,
  block_hash            BYTEA,
  status                recon_status NOT NULL,
  onchain_total_supply  NUMERIC(78,0),
  ledger_total_supply   NUMERIC(38,0),
  holders_checked       INT   NOT NULL DEFAULT 0,
  checks                JSONB NOT NULL,         -- per-check pass/fail summary
  diff_payload          JSONB,                  -- required when status <> 'MATCH'
  rpc_endpoint          TEXT  NOT NULL,
  run_id                TEXT  NOT NULL,
  recorded_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status = 'MATCH' OR diff_payload IS NOT NULL)
);

CREATE TABLE recon_resolutions (
  resolution_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  snapshot_id        BIGINT NOT NULL UNIQUE REFERENCES recon_snapshots,  -- the latest BREAK; covers it and every earlier unresolved BREAK
  resolved_by        BYTEA  NOT NULL CHECK (octet_length(resolved_by) = 20),
  note               TEXT   NOT NULL,
  adjusting_entry_id BIGINT REFERENCES journal_entries,
  adjustment_hash    BYTEA,                     -- keccak256 of the canonical postings of the adjustment, NULL if none
  signature          BYTEA  NOT NULL,           -- EIP-712 signature over (chain_id, snapshot_id, note, adjustment_hash)
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE kyc_events (                       -- off-chain KYC state; no PII
  kyc_event_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wallet        BYTEA NOT NULL CHECK (octet_length(wallet) = 20),
  status        TEXT  NOT NULL CHECK (status IN ('SUBMITTED','APPROVED','REJECTED','REVOKED')),
  country       SMALLINT,
  evidence_hash BYTEA,
  actor         BYTEA NOT NULL,
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (                        -- hash-chained
  seq         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor       BYTEA NOT NULL,
  action      TEXT  NOT NULL,
  payload     JSONB NOT NULL,
  prev_hash   BYTEA NOT NULL,
  row_hash    BYTEA NOT NULL,                   -- sha256(prev_hash || actor || action || payload)
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

Operational tables that are not financial records and may be mutable: `siwe_nonces`, `sync_dispatches`.

**Triggers and constraints (raw SQL migrations):**

1. **Balanced entries.** `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` on `journal_postings` (after insert) and on `journal_entries` (after insert). At commit, for the affected entry: there are at least two postings, and for every `asset_id`, `SUM(amount) FILTER (DEBIT) = SUM(amount) FILTER (CREDIT)`. Otherwise raise.
2. **Sealed entries.** `BEFORE INSERT` on `journal_postings`: the parent entry must have been inserted by the current transaction. An entry cannot gain postings later.
3. **Immutability.** `BEFORE UPDATE OR DELETE` (row) and `BEFORE TRUNCATE` (statement) raise on `journal_entries`, `journal_postings`, `chain_events`, `settlements`, `indexer_checkpoints`, `recon_snapshots`, `recon_resolutions`, `kyc_events`, `audit_log`, and on the insert-only reference data `chain_config`, `assets` and `ledger_accounts` (an UPDATE of an account's class would flip the sign of its balance). The application role also has only `INSERT` and `SELECT` on them.
4. **Contiguous checkpoints.** `BEFORE INSERT` on `indexer_checkpoints`: `from_block` equals the chain's previous `MAX(to_block) + 1`, or the configured start block for the first row.
5. **Audit chain.** `BEFORE INSERT` on `audit_log` sets `prev_hash` and `row_hash` under a table-level advisory transaction lock.

**Views:**

- `account_balances` — per account, signed sum of postings (credit-normal for holder classes). `balances_as_of(block)` is the same with `block_number <= $1`.
- `settlement_gate` — one row per chain: `OPEN` only if the latest snapshot is `MATCH`, no `BREAK` snapshot is newer than the latest resolved one (a resolution covers its snapshot and all earlier BREAKs, so an hourly cron that re-reports the same break needs one resolution, not one per run), and no `MANUAL` journal entry is newer than the latest MATCH's `checks.ledgerHighWater` (a missing or malformed mark counts as 0). The API adds the staleness check against the chain tip.
- `address_freeze_status` — latest `AddressFrozen` per wallet from `chain_events`.

**Reconciliation checks at block `B`:** (1) `totalSupply` equals ledger issuance; (2) for every holder, `balanceOf` equals available + frozen and `getFrozenTokens` equals frozen; (3) settlement contract tTBILL balance and native balance equal their ledger positions (mismatch = BREAK; equal but non-zero = warning recorded in `checks`, status stays MATCH); (4) every SETTLED settlement has exactly one delivery and one payment entry with the event's amounts; (5) the trial balance per asset is zero.

**`simulate-break`:** a CLI command that inserts one balanced `MANUAL` `ADJUSTMENT` moving 1 base unit of tTBILL from a chosen holder to `SUSPENSE`. The ledger stays internally valid but no longer matches the chain. The gate closes at once (a `MANUAL` entry is newer than the last MATCH), and the next reconcile must write `BREAK` with a `diff_payload` naming that holder and amount. `resolve-break` posts the reversing entry and the signed resolution in one transaction (the signature is over the adjustment's content hash, not its generated id). The resolver must hold `ISSUER_ADMIN_ROLE` — the same "restart" key that unpauses; the CLI and later the API verify the signature and `hasRole` on-chain before inserting. Anyone holding the database URL could bypass that check: the database credential is a trust root, and the threat model says so. After it, the following reconcile must return `MATCH` and reopen the gate (a reversal is a `MANUAL` entry too, so the gate stays CLOSED until that MATCH). If a MATCH already follows the BREAK, the resolution is an attestation only; it is refused while a `MANUAL` entry is newer than that MATCH's high-water mark (reconcile first). Reviewers run the whole sequence locally with one command against Anvil and a local Postgres; the same sequence runs in CI. `simulate-break` is refused on Arc Mainnet (chain 5042) unless an explicit flag (`--i-understand-this-is-mainnet`) is passed, and it **is** run against the testnet deployment (and its database) as the public demo (`docs/TESTNET_CHECKLIST.md`).

## 8. Monorepo tree and build order

```
arc-treasury-dvp/
├── README.md                     # framing per §1, live testnet addresses, how to verify
├── contracts/                    # Foundry project
│   ├── src/{RoleRegistry,IdentityRegistry,ModularCompliance,TreasuryToken,AtomicDvPSettlement}.sol
│   ├── src/interfaces/           # §6
│   ├── src/modules/{JurisdictionModule,MaxHoldersModule,MaxBalanceModule}.sol
│   ├── test/{unit,invariant,fork}/
│   └── script/{Deploy,ConfigureRoles}.s.sol   # asserts chain id and 20 gwei floor
├── packages/
│   ├── core/                     # bigint amount type, decimal scaling, ABIs, config + chain-id assertion
│   ├── ledger/                   # Drizzle schema, raw SQL migrations (triggers), DB integration tests
│   ├── runner/                   # indexer, classifier, reconciler; CLI: sync, reconcile, simulate-break, resolve-break
│   └── api/                      # Cloudflare Worker: SIWE, gate, snapshots, KYC events, audit log, dispatch
├── apps/console/                 # Vite + React + wagmi (later increment)
├── docs/{ARCHITECTURE,THREAT_MODEL,INCIDENT_RUNBOOK,slither-triage,MAINNET_PREFLIGHT}.md
├── docs/adr/ADR-001…007.md       # the resolutions in §4, one file each
└── .github/workflows/{ci,sync-reconcile}.yml
```

TypeScript is strict. Amounts are `bigint` in code and decimal strings in JSON; a lint rule bans `Number()`, `parseFloat` and arithmetic on `number` in `core`, `ledger`, `runner` and `api`. Every RPC client asserts `eth_chainId` against config before its first call. No `catch` without rethrow or a recorded `ERROR`.

**Build order (thin slice first):**

1. **Contracts** — all five plus modules, unit tests, invariant suite, fork tests, Arc probe script, deploy script, Slither + Aderyn with triage doc. Deploy to Arc Testnet.
2. **Ledger** — migrations, triggers, integration tests for every trigger.
3. **Runner** — indexer, classifier, reconciler, `simulate-break`. CI and the hourly workflow. **First public demo: a real testnet DvP, indexed, reconciled, broken on purpose, detected, resolved.**
4. **API Worker** — SIWE, gate, read endpoints, dispatch.
5. **Console.**
6. **Docs** — architecture, threat model, runbook.
7. **Mainnet** — pre-flight checklist, deploy as an explicitly unbacked demo token held only by the author's wallets.

**Testing against Arc.** Arc's coupling of the `0x3600…` interface to the native balance, and its `0xffff…fffe` logs, are node behaviour; a Foundry or Anvil fork is not expected to reproduce them. So:

- Fork tests cover what a fork can: chain id, gas floor, predeploy addresses, deployment.
- A **probe script** sends a few small real transactions on Arc Testnet (a native transfer, an ERC-20 transfer, a sub-micro-USDC native transfer) and saves the receipts and before/after balances as fixtures. This pins the three unknowns in §2.
- Local and CI runs use a `MockUSDC` (plain 6-decimal ERC-20). The indexer's partition and decimal logic is unit-tested by replaying the recorded Arc receipts, including the mainnet ones from §2.
- Besu is a configuration-level portability note in the docs, not a CI target.

**Who does what.** The repo is this directory (`git init` here). The first plan covers build steps 1–3, ending at the first public demo; later steps get their own plans. Anything needing the author's accounts or keys — creating the GitHub repo, Neon project and Cloudflare account, funding testnet wallets, deploying, the live DvP — is written as an exact checklist for the author to run.

### 4.3 Token metadata (referenced from §1)

| Network | Name | Symbol |
|---|---|---|
| Testnet / Anvil / Besu | `Demo Treasury Bill Token (unbacked)` | `tTBILL` |
| Mainnet | `UNBACKED DEMO - Treasury Bill Rail Reference` | `tTBILL-DEMO` |

Mainnet `MaxHoldersModule` cap is set to the number of the author's own wallets.

## 9. Left to the builder

Custom error names; module parameter setters; `eth_getLogs` range size and adaptive halving; Multicall chunk tuning; API route shapes; console layout; exact Neon compute budget against the current free quota; CI job layout.
