# Arc Treasury DvP Rail — Slice 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Contracts, double-entry ledger and indexer/reconciler working end to end — locally with one command, and on Arc Testnet — ending at a demo where a real DvP is indexed, reconciled, broken on purpose, detected and resolved.

**Architecture:** Five immutable Solidity contracts (one role registry, identity registry, modular compliance, token, single-transaction DvP). An append-only PostgreSQL ledger whose invariants are enforced by triggers. A stateless TypeScript runner that turns each balance-moving log into exactly one journal entry, then reconciles ledger against chain at the block it just committed.

**Tech Stack:** Solidity ^0.8.28, Foundry 1.7, OpenZeppelin Contracts 5.x · TypeScript (strict), pnpm workspaces, viem, vitest, Drizzle ORM + raw SQL migrations · PostgreSQL 16 (Docker locally, Neon in production) · GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-01-arc-treasury-dvp-design.md` — read it first. Section numbers below (§) refer to it.

## Global Constraints

- Framing (§1): "unaudited reference implementation"; never "production-grade", "bank-grade", "institutional-grade". Token is unbacked.
- No floating point anywhere. Amounts are `uint256` on-chain, `bigint` in TypeScript, `NUMERIC(38,0)` in SQL, decimal strings in JSON. Lint bans `Number(`, `parseFloat`, `parseInt` and `Math.` in `packages/*/src`.
- No `UPDATE`/`DELETE` on financial tables. Corrections are new entries.
- Ordering is `(block_number, tx_index, log_index)` only. `recorded_at` is never used to order.
- Every RPC client asserts `eth_chainId` equals config before its first call. Arc Testnet 5042002, Arc Mainnet 5042.
- No `catch` that swallows: rethrow, or record an `ERROR` snapshot and exit non-zero.
- tTBILL has 6 decimals. USDC ERC-20 is `0x3600000000000000000000000000000000000000` (6 dec). Native transfer log emitter is `0xfffffffffffffffffffffffffffffffffffffffe` (18 dec). Multicall3 is `0xcA11bde05977b3631167028862bE2a173976CA11`.
- Role ids: `keccak256("ISSUER_ADMIN_ROLE")`, `keccak256("TRANSFER_AGENT_ROLE")`, `keccak256("COMPLIANCE_OFFICER_ROLE")`.
- Invariant fuzzing runs ≥ 10,000 runs in CI.
- No private key in any committed file or hosted secret. Local tests use Anvil's default keys only.

## Decisions this plan adds to the spec

1. **Repo location.** pnpm warns that a `:` in the path breaks `node_modules/.bin`. The repo is created at `/home/citrux/Sides/chained_blocks/arc-treasury-dvp/`, not in `[::]`. `docs/` moves there in Task 1.
2. **`bindToken(address token, address[] calldata initialModules)`** replaces `bindToken(address)`. Callable once, only by the deploying address. This lets the timelock be default admin from block one, so the deployer never holds a role.
3. **`IModularCompliance.token()`** view is added; modules read the token through it.
4. **`RoleRegistry` constructor grants the three operating roles.** `constructor(uint48 adminTransferDelay, address timelock, address issuerAdmin, address transferAgent, address complianceOfficer)`.
5. **Event order inside `forcedTransfer` and `recoveryAddress`** (the ledger needs available balance to cover each transfer): `TokensUnfrozen` (if any) → `Transfer` → annotation event → `TokensFrozen` on the new wallet (recovery only) → `AddressFrozen` on the new wallet (recovery only, if the old one was frozen).
6. **DB driver seam.** The runner takes a `pg`-compatible pool. `DB_DRIVER=pg` (local, CI) uses `pg`; `DB_DRIVER=neon` uses `@neondatabase/serverless` `Pool`. Same API, same transactions.
7. **Zero-amount `Transfer` logs** are stored in `chain_events` and produce no journal entry (postings must be > 0).
8. **Break-resolution signature.** EIP-712, domain `{name:"ArcTreasuryLedger", version:"1", chainId, verifyingContract: ROLE_REGISTRY_ADDRESS}` (binds the signature to the registry that authorises it: no replay against another deployment on the same chain, no verification against a swapped registry), type `Resolution(uint256 snapshotId,string note,bytes32 adjustmentHash)`. `adjustmentHash` is `keccak256` of the UTF-8 JSON array of the adjustment's postings `{asset,class,wallet,direction,amount}`, keys in that order, sorted by `(asset,class,wallet,direction)`; `0x00…00` when there is no adjustment.

## Posting rules (the whole ledger mapping)

Balance of a holder-class account = credits − debits. Ledger total supply = `ISSUANCE` debits − credits.

| Entry type | Anchor log | Debit | Credit | Asset |
|---|---|---|---|---|
| `MINT` | token `Transfer` from `0x0` | `ISSUANCE` | `HOLDER_AVAILABLE(to)` | TTBILL |
| `BURN` | token `Transfer` to `0x0` | `HOLDER_AVAILABLE(from)` | `ISSUANCE` | TTBILL |
| `TRANSFER` | token `Transfer`, no annotation | `HOLDER_AVAILABLE(from)` | `HOLDER_AVAILABLE(to)` | TTBILL |
| `FORCED_TRANSFER` | token `Transfer` followed at `log_index+1` by `ForcedTransfer` | same as TRANSFER; `reason_code` set | | TTBILL |
| `RECOVERY` | token `Transfer` followed at `log_index+1` by `RecoverySuccess` | same as TRANSFER; `reason_code` set | | TTBILL |
| `DVP_DELIVERY` | token `Transfer(seller→buyer, tokenAmount)` matched to a later `SettlementExecuted` in the same tx | same as TRANSFER; `settlement_id` set | | TTBILL |
| `DVP_PAYMENT` | USDC (`USDC_ADDRESS`) `Transfer(buyer→seller, usdcAmount)` matched to the same `SettlementExecuted` | `EXTERNAL_CASH(buyer)` | `EXTERNAL_CASH(seller)` | USDC |
| `PARTIAL_FREEZE` | `TokensFrozen` | `HOLDER_AVAILABLE(w)` | `HOLDER_FROZEN(w)` | TTBILL |
| `PARTIAL_UNFREEZE` | `TokensUnfrozen` | `HOLDER_FROZEN(w)` | `HOLDER_AVAILABLE(w)` | TTBILL |
| `NATIVE_MOVEMENT` in | native-log `Transfer` to settlement contract | `EXTERNAL_NATIVE(null)` | `SETTLEMENT_CONTRACT(settlement)` | USDC_NATIVE |
| `NATIVE_MOVEMENT` out | native-log `Transfer` from settlement contract | `SETTLEMENT_CONTRACT(settlement)` | `EXTERNAL_NATIVE(null)` | USDC_NATIVE |

DvP matching: for each `SettlementExecuted`, take the nearest preceding unmatched token `Transfer` and USDC `Transfer` in the same transaction with exactly matching parties and amounts. If either is missing, throw `ClassificationError` — the batch does not commit. All other USDC and native logs are ignored.

## File map

```
arc-treasury-dvp/
├── package.json, pnpm-workspace.yaml, tsconfig.base.json, eslint.config.js, .gitignore, README.md
├── docker-compose.yml                         # postgres:16 on 5433
├── contracts/
│   ├── foundry.toml, remappings.txt
│   ├── src/Roles.sol                          # the three role constants
│   ├── src/{RoleRegistry,IdentityRegistry,ModularCompliance,TreasuryToken,AtomicDvPSettlement}.sol
│   ├── src/interfaces/I*.sol                  # §6 + decisions 2–3
│   ├── src/modules/{JurisdictionModule,MaxHoldersModule,MaxBalanceModule}.sol
│   ├── test/unit/*.t.sol, test/invariant/{Handler.sol,Invariants.t.sol}, test/fork/ArcFork.t.sol
│   ├── test/mocks/MockUSDC.sol                # 6-dec ERC-20 with blocklist
│   └── script/Deploy.s.sol
├── packages/core/src/{amount.ts,config.ts,client.ts,abis.ts,index.ts}
├── packages/ledger/{migrations/000{1..4}_*.sql, src/{schema.ts,migrate.ts,db.ts}, test/*.test.ts}
├── packages/runner/src/{decode.ts,classify.ts,indexer.ts,reconcile.ts,break.ts,cli.ts}
├── packages/runner/test/{fixtures/arc-*.json, *.test.ts, e2e/demo.test.ts}
├── scripts/{demo-local.sh, arc-probe.ts}
├── docs/…                                     # moved from [::]; plus docs/slither-triage.md, docs/TESTNET_CHECKLIST.md
└── .github/workflows/{ci.yml,sync-reconcile.yml}
```

## Review Focus

1. **USDC blocklist or a failing USDC leg** — `settle` must revert whole; the tTBILL leg must not stick. (Task 6)
2. **Zero-amount and self transfers** — `transfer(x, 0)` and `transfer(self, n)` must not corrupt `holderCount` or crash the indexer. (Tasks 4, 12)
3. **Identity removed from a wallet that still holds tokens** — holder cannot send or receive; `forcedTransfer` out still works; ledger stays in parity. (Task 5)
4. **RPC refuses a log range or returns a different chain** — range halves and retries; the checkpoint never advances past what was fetched; wrong chain id aborts before any write. (Tasks 10, 13)
5. **Nothing new to index** (head not past last checkpoint, or empty database with `START_BLOCK` ahead of head) — exit 0, write no checkpoint row, still reconcile at the last checkpoint if one exists. (Task 13)

---

### Task 1: Repository scaffold and RoleRegistry

**Files:** Create repo root files, `docker-compose.yml`, `contracts/foundry.toml`, `contracts/src/Roles.sol`, `contracts/src/interfaces/IRoleRegistry.sol`, `contracts/src/RoleRegistry.sol`, `contracts/test/unit/RoleRegistry.t.sol`, `.github/workflows/ci.yml`. Move `docs/` from `/home/citrux/Sides/chained_blocks/[::]/docs`.

**Interfaces — Produces:** `RoleRegistry(uint48 adminTransferDelay, address timelock, address issuerAdmin, address transferAgent, address complianceOfficer)`; `emergencyRevoke(bytes32 role, address account)`; errors `NotComplianceOfficer()`, `RoleNotEmergencyRevocable(bytes32 role)`; `Roles.ISSUER_ADMIN_ROLE` etc.

- [ ] **Step 1:** `git init` the new directory, move `docs/`, add `.gitignore` (`node_modules`, `out`, `cache`, `broadcast`, `.env*`, `dist`). `forge init contracts --no-git`, delete the Counter sample, `forge install OpenZeppelin/openzeppelin-contracts@v5.4.0` (or latest 5.x), `foundry.toml`: `solc = "0.8.28"`, `optimizer = true`, `optimizer_runs = 200`, `evm_version = "cancun"`, `[invariant] runs = 256, depth = 50`, `[profile.ci.invariant] runs = 10000, depth = 25`. README with the §1 framing paragraph only.
- [ ] **Step 2: Write failing tests** in `RoleRegistry.t.sol`:
  - `test_constructor_grantsRoles`: `hasRole` true for each of the three holders; `defaultAdmin() == timelock`; deployer has no role.
  - `test_emergencyRevoke_byComplianceOfficer_revokesTransferAgentAndIssuer`: both revoked; emits `EmergencyRevoked(role, account, co)`.
  - `test_emergencyRevoke_revertsForNonOfficer`: `NotComplianceOfficer`.
  - `test_emergencyRevoke_cannotRevokeComplianceOfficerOrDefaultAdmin`: `RoleNotEmergencyRevocable`.
  - `test_grantRole_onlyDefaultAdmin`: issuer admin calling `grantRole` reverts.
- [ ] **Step 3:** Run `forge test --match-contract RoleRegistryTest` — expect compile failure.
- [ ] **Step 4:** Implement `RoleRegistry is AccessControlDefaultAdminRules, IRoleRegistry`.
- [ ] **Step 5:** Run the tests — expect PASS. Add `ci.yml` with one job: `forge build --sizes && forge test`.
- [ ] **Step 6:** Commit `chore: scaffold repo; feat: RoleRegistry`.

### Task 2: IdentityRegistry

**Files:** `contracts/src/interfaces/IIdentityRegistry.sol`, `contracts/src/IdentityRegistry.sol`, `contracts/test/unit/IdentityRegistry.t.sol`.

**Interfaces — Consumes:** `IRoleRegistry.hasRole`. **Produces:** §6 `IIdentityRegistry`; `constructor(IRoleRegistry roles)`; errors `NotComplianceOfficer()`, `AlreadyRegistered(address)`, `NotRegistered(address)`, `ZeroAddress()`, `InvalidCountry()`.

- [ ] **Step 1: Failing tests:**
  - `test_register_setsIdentityAndEmits` — `identityOf` round-trips `(true,true,840)`; `isVerified` true; `investorCountry == 840`; event matches.
  - `test_isVerified_requiresBothClaims` — `(true,false,840)` and `(false,true,840)` are not verified.
  - `test_register_revertsIfNotOfficer / IfAlreadyRegistered / IfZeroAddress / IfCountryZero`.
  - `test_update_changesClaims_andRevertsIfNotRegistered`.
  - `test_remove_clearsIdentity` — `contains` false, `isVerified` false, `investorCountry == 0`.
- [ ] **Step 2:** Run — expect FAIL. **Step 3:** Implement. **Step 4:** Run — PASS. **Step 5:** Commit `feat: IdentityRegistry`.

### Task 3: ModularCompliance and the three modules

**Files:** `contracts/src/interfaces/{IModularCompliance,IComplianceModule}.sol`, `contracts/src/ModularCompliance.sol`, `contracts/src/modules/*.sol`, `contracts/test/unit/{ModularCompliance,Modules}.t.sol`, `contracts/test/mocks/MockToken.sol` (settable `balanceOf`, `holderCount`, `identityRegistry`).

**Interfaces — Produces:**
- `ModularCompliance(IRoleRegistry roles)`; `bindToken(address token, address[] calldata initialModules)` (deployer only, once); `token()`; `addModule`/`removeModule` (`DEFAULT_ADMIN_ROLE`); `MAX_MODULES = 8`; `checkTransfer` returns the first failing module's reason; `canTransfer` is its bool. Errors `NotDeployer()`, `AlreadyBound()`, `NotAdmin()`, `TooManyModules()`, `ModuleAlreadyAdded(address)`, `ModuleNotFound(address)`.
- Modules, each `constructor(IModularCompliance compliance, …)` and admin-only setter:
  - `JurisdictionModule(compliance, uint16[] allowed)`; `setCountryAllowed(uint16, bool)`; fails with `bytes32("JURISDICTION")` when `to != 0` and `to`'s country is not allowed.
  - `MaxHoldersModule(compliance, uint256 cap)`; `setCap(uint256)`; fails with `bytes32("MAX_HOLDERS")` when `amount > 0`, `to != 0`, `balanceOf(to) == 0`, `to != from`, and `holderCount() + 1 − (from != 0 && balanceOf(from) == amount ? 1 : 0) > cap`.
  - `MaxBalanceModule(compliance, uint256 cap)`; `setCap(uint256)`; fails with `bytes32("MAX_BALANCE")` when `to != 0`, `to != from`, and `balanceOf(to) + amount > cap`.

- [ ] **Step 1: Failing tests:** `bindToken` once / deployer only / registers initial modules; add and remove by admin only; ninth module reverts; `checkTransfer` returns `(false, "JURISDICTION")` for a disallowed country and `(true, 0)` otherwise; MaxHolders: at cap, transfer to a new wallet fails, transfer of a *full* balance to a new wallet passes, transfer to an existing holder passes, self-transfer passes; MaxBalance: exactly at cap passes, cap + 1 fails; burns (`to == 0`) always pass every module.
- [ ] **Step 2–4:** Run (FAIL) → implement → run (PASS). **Step 5:** Commit `feat: ModularCompliance and modules`.

### Task 4: TreasuryToken — gating, freezes, pause, mint/burn

**Files:** `contracts/src/interfaces/ITreasuryToken.sol`, `contracts/src/TreasuryToken.sol`, `contracts/test/unit/TreasuryToken.t.sol`, `contracts/test/unit/Base.t.sol` (shared fixture deploying the full stack with addresses `timelock, issuer, agent, officer, alice, bob, carol`; alice and bob verified in country 840).

**Interfaces — Produces:** `TreasuryToken(string name, string symbol, IRoleRegistry roles, IIdentityRegistry identityRegistry, IModularCompliance compliance)`; everything in §6 `ITreasuryToken` except `forcedTransfer`/`recoveryAddress` (Task 5). Errors: `NotIssuerAdmin()`, `NotComplianceOfficer()`, `NotTransferAgent()`, `AddressIsFrozen(address)`, `NotVerified(address)`, `InsufficientFreeBalance(address wallet, uint256 free, uint256 needed)`, `ComplianceRejected(bytes32 reason)`, `FreezeExceedsBalance()`, `UnfreezeExceedsFrozen()`. Pause uses OpenZeppelin's `EnforcedPause`.

Implementation note: override `ERC20._update`. Maintain `holderCount` there (0→non-zero increments, non-zero→0 decrements, compare balances before and after so self-transfers and zero amounts are no-ops). Gating lives in a separate internal check called by the public paths, so Task 5's privileged paths can skip it and still share `_update`.

- [ ] **Step 1: Failing tests:**
  - `test_decimals_is6`.
  - `test_mint_toVerified_updatesSupplyAndHolderCount`; `test_mint_revertsIfNotIssuer / IfRecipientNotVerified / IfPaused / IfComplianceRejects`.
  - `test_transfer_happyPath`; reverts: sender frozen, recipient frozen, recipient unverified, sender unverified, paused, amount above free balance (`InsufficientFreeBalance`), module rejection (`ComplianceRejected("MAX_BALANCE")`).
  - `test_transferFrom_appliesSameGating`.
  - `test_freezePartial_reducesFreeBalance_andEmits`; over-freeze reverts; unfreeze more than frozen reverts; only officer.
  - `test_setAddressFrozen_emitsAddressFrozen(wallet, true, officer)`.
  - `test_pause_onlyOfficer_unpause_onlyIssuer` — officer cannot unpause.
  - `test_burn_onlyFreeBalance_worksWhilePaused`.
  - `test_holderCount_tracksEntriesAndExits` — mint to alice (1), alice→bob partial (2), alice→bob rest (1), burn bob (0).
  - **Review Focus 2:** `test_zeroAmountTransfer_leavesHolderCount` (`transfer(bob, 0)` to a zero-balance bob keeps count at 1) and `test_selfTransfer_leavesBalancesAndHolderCount`.
- [ ] **Step 2–4:** Run (FAIL) → implement → run (PASS). **Step 5:** Commit `feat: TreasuryToken gating, freezes, pause`.

### Task 5: TreasuryToken — forcedTransfer and recoveryAddress

**Files:** modify `contracts/src/TreasuryToken.sol`; create `contracts/test/unit/TreasuryTokenAgent.t.sol`.

**Interfaces — Produces:** `forcedTransfer(address from, address to, uint256 amount, bytes32 reasonCode)`, `recoveryAddress(address lostWallet, address newWallet, bytes32 reasonCode)`; event order per decision 5. Error `NothingToRecover()`.

- [ ] **Step 1: Failing tests** (use `vm.recordLogs()` and assert log positions):
  - `test_forcedTransfer_fromFrozenAddress_succeeds_whilePaused`.
  - `test_forcedTransfer_revertsIfNotAgent / IfRecipientNotVerified / IfAmountExceedsBalance`.
  - `test_forcedTransfer_ignoresModules` — recipient already at `MaxBalance` cap still receives.
  - `test_forcedTransfer_unfreezesShortfallFirst` — balance 100, frozen 80, force 50: logs are exactly `TokensUnfrozen(from,30)`, `Transfer(from,to,50)`, `ForcedTransfer(from,to,50,reason,agent)`; frozen is 50 after.
  - `test_forcedTransfer_annotationIsAdjacent` — `ForcedTransfer` is the log immediately after its `Transfer`.
  - `test_recovery_movesBalanceFrozenAndFlag` — lost wallet has 100, 40 frozen, address frozen: logs are `TokensUnfrozen(lost,40)`, `Transfer(lost,new,100)`, `RecoverySuccess(lost,new,100,reason,agent)`, `TokensFrozen(new,40)`, `AddressFrozen(new,true,agent)`; `holderCount` unchanged.
  - `test_recovery_revertsIfNewWalletNotVerified / IfZeroBalance / IfNotAgent`.
  - `test_emergencyRevokedAgent_cannotForceTransfer`.
  - **Review Focus 3:** `test_identityRemoved_holderCannotSendOrReceive_butForcedTransferOutWorks`.
- [ ] **Step 2–4:** Run (FAIL) → implement → run (PASS). **Step 5:** Commit `feat: forced transfer and recovery`.

### Task 6: AtomicDvPSettlement

**Files:** `contracts/src/interfaces/IAtomicDvPSettlement.sol`, `contracts/src/AtomicDvPSettlement.sol`, `contracts/test/mocks/MockUSDC.sol`, `contracts/test/unit/AtomicDvPSettlement.t.sol`.

**Interfaces — Produces:** `AtomicDvPSettlement(IRoleRegistry roles, ITreasuryToken token, IERC20 usdc)`; §6 interface with the amended `SettlementCancelled(bytes32 indexed settlementId, address indexed seller, address indexed buyer, uint256 nonce, address by)`. EIP-712 domain `("ArcTreasuryDvP","1")`. Signatures verified with OpenZeppelin `SignatureChecker` (EOA and ERC-1271). USDC pulled with `SafeERC20`. Errors: `NotTransferAgent()`, `Expired(uint64 deadline)`, `InvalidSignature(address signer)`, `SettlementNotOpen(bytes32 id, Status status)`, `InvalidTrade()` (zero party, `seller == buyer`, zero amount), `DeltaMismatch()`, `NotParty()`.

`settle` order: checks → mark `SETTLED` → `token.transferFrom(seller, buyer, tokenAmount)` → `usdc.safeTransferFrom(buyer, seller, usdcAmount)` → assert seller USDC and buyer tTBILL rose by exactly the amounts and the contract's own two balances are unchanged → emit `SettlementExecuted`.

`MockUSDC`: 6-dec ERC-20, `mint`, `setBlocked(address, bool)`; transfers involving a blocked address revert.

- [ ] **Step 1: Failing tests:**
  - `test_settlementId_matchesFormula` — equals `keccak256(abi.encode(block.chainid, address(dvp), nonce, seller, buyer))`.
  - `test_settle_movesBothLegsAtomically` — seller −1_000e6 tTBILL / +995e6 USDC, buyer the reverse; status `SETTLED`; contract balances 0; event fields match.
  - `test_settle_revertsIfNotAgent / IfExpired / IfSellerSigWrong / IfBuyerSigWrong / IfReplayed / IfCancelled / IfPaused / IfSellerEqualsBuyer / IfZeroAmount`.
  - `test_settle_revertsWhole_whenBuyerFrozen / whenSellerFrozen / whenBuyerUnverified / whenTokenPaused / whenModuleRejects` — after each, both parties' balances of both assets are unchanged and status is `NONE`.
  - **Review Focus 1:** `test_settle_revertsWhole_whenUsdcBlocksBuyer` and `…whenBuyerLacksAllowance` — seller still holds the tTBILL.
  - `test_settle_acceptsErc1271Signer` — buyer is a minimal 1271 wallet contract.
  - `test_signatureFromOtherChainIdRejected` — `vm.chainId` changed after signing.
  - `test_cancel_byEitherParty_blocksSettle_andEmitsParties`; `test_cancel_revertsForStranger / IfAlreadySettled`.
  - `test_donation_doesNotBlockSettle_andSweepRemovesIt` — 1 unit of MockUSDC sent to the contract; `settle` succeeds; `sweep(usdc, treasury)` by issuer empties it and emits `Swept`; non-issuer reverts.
- [ ] **Step 2–4:** Run (FAIL) → implement → run (PASS). **Step 5:** Commit `feat: AtomicDvPSettlement`.

### Task 7: Stateful invariant suite

**Files:** `contracts/test/invariant/Handler.sol`, `contracts/test/invariant/Invariants.t.sol`.

Handler actors: 6 investor addresses with known private keys (some verified, some not), plus the three role holders. Handler actions (each bounds inputs and uses `try`/ghost bookkeeping, never `vm.assume` on outcomes): `mint`, `burn`, `transfer`, `freezePartial`, `unfreezePartial`, `setAddressFrozen`, `registerIdentity`, `removeIdentity`, `forcedTransfer`, `recovery`, `pause/unpause`, `settle` (signs a fresh ticket for two actors), `cancel`, `donateUsdcToDvp`. Ghosts: `ghostDonated`, `ghostSwept`, set of every address ever credited.

- [ ] **Step 1: Write invariants (they fail to compile until the handler exists):**
  - `invariant_supplyEqualsSumOfBalances`.
  - `invariant_frozenNeverExceedsBalance`.
  - `invariant_holderCountMatchesNonZeroBalances`.
  - `invariant_dvpHoldsNoToken` — `token.balanceOf(dvp) == 0`.
  - `invariant_dvpUsdcEqualsDonationsMinusSweeps`.
  - `invariant_settledAndCancelledAreTerminal` — every id the handler saw leave `NONE` still has that status.
  - `invariant_usdcConserved` — sum of MockUSDC balances over all actors + dvp equals total minted.
  - `invariant_maxHoldersRespected` — `holderCount() <= cap` unless the last successful action was `forcedTransfer`/`recovery`.
- [ ] **Step 2:** Implement the handler; `targetContract(handler)`.
- [ ] **Step 3:** Run `forge test --match-path 'test/invariant/*'` — PASS at default runs; then `FOUNDRY_PROFILE=ci forge test --match-path 'test/invariant/*'` — PASS at 10,000 runs. Check the call summary shows `settle` succeeding in a non-trivial share of calls; if not, fix the handler's bounds.
- [ ] **Step 4:** Add the `ci` profile invariant run to `ci.yml`. Commit `test: invariant suite`.

### Task 8: Deploy script, fork tests, static analysis gate

**Files:** `contracts/script/Deploy.s.sol`, `contracts/test/fork/ArcFork.t.sol`, `contracts/test/unit/Deploy.t.sol`, `docs/slither-triage.md`, `contracts/slither.config.json`, modify `ci.yml`.

**Interfaces — Produces:** `Deploy.run()` reading env: `EXPECTED_CHAIN_ID, ADMIN_SAFE, ISSUER_ADMIN, TRANSFER_AGENT, COMPLIANCE_OFFICER, TIMELOCK_DELAY, ADMIN_TRANSFER_DELAY, USDC_ADDRESS, TOKEN_NAME, TOKEN_SYMBOL, ALLOWED_COUNTRIES (comma list), MAX_HOLDERS, MAX_BALANCE`. Writes `contracts/deployments/<chainId>.json` with the nine contract addresses (timelock, role registry, identity registry, compliance, token, three modules, settlement) and the deployment block number. `Deploy.deploy(Params) returns (Deployed)` is callable from tests.

Order: `TimelockController(TIMELOCK_DELAY, [ADMIN_SAFE], [ADMIN_SAFE], deployer)` → grant `CANCELLER_ROLE` to `COMPLIANCE_OFFICER` → deployer renounces timelock admin → `RoleRegistry` → `IdentityRegistry` → `ModularCompliance` → `TreasuryToken` → three modules → `compliance.bindToken(token, modules)` → `AtomicDvPSettlement`. Reverts unless `block.chainid == EXPECTED_CHAIN_ID`; on 5042 and 5042002 also unless `block.basefee >= 20 gwei` and `USDC_ADDRESS == 0x3600…0000`; on 5042 also unless `TOKEN_SYMBOL == "tTBILL-DEMO"` and `TIMELOCK_DELAY >= 172800`.

- [ ] **Step 1: Failing tests:**
  - `Deploy.t.sol`: after `deploy`, deployer has no role on `RoleRegistry` or the timelock; `defaultAdmin == timelock`; compliance has three modules and is bound; wrong `EXPECTED_CHAIN_ID` reverts; mainnet chain id with symbol `tTBILL` reverts.
  - `ArcFork.t.sol` (skipped unless `ARC_TESTNET_RPC_URL` is set; `vm.createSelectFork`): chain id 5042002; `block.basefee >= 20 gwei`; code exists at USDC, Multicall3 and Permit2; `IERC20Metadata(usdc).decimals() == 6`; full `deploy` succeeds on the fork.
- [ ] **Step 2–3:** Run (FAIL) → implement → run (PASS; fork test with `ARC_TESTNET_RPC_URL=https://rpc.testnet.arc.io`).
- [ ] **Step 4:** Install and run `slither . --fail-high --fail-medium` and `aderyn .` from `contracts/`. For every finding either fix it or add a row to `docs/slither-triage.md` (`ID | tool | detector | location | disposition | reasoning`) and the matching suppression. No blanket detector exclusions.
- [ ] **Step 5:** Add both tools as failing CI jobs. Commit `feat: deploy script; ci: static analysis gate`.

### Task 9: `packages/core`

**Files:** root `package.json` / `pnpm-workspace.yaml` / `tsconfig.base.json` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) / `eslint.config.js`; `packages/core/src/{amount,config,client,abis,index}.ts`; `packages/core/test/*.test.ts`; a `pnpm abis` script that regenerates `abis.ts` from `contracts/out`.

**Interfaces — Produces:**
```ts
export const NUMERIC_38_MAX: bigint;                       // 10n ** 38n - 1n
export function parseBaseUnits(s: string): bigint;         // /^(0|[1-9]\d*)$/ only, else InvalidAmountError
export function toDecimalString(v: bigint): string;
export function assertNumeric38(v: bigint): bigint;        // AmountOverflowError if v < 0n or > NUMERIC_38_MAX
export function scaleUp6to18(v: bigint): bigint;           // v * 10n ** 12n
export function scaleDown18to6(v: bigint): bigint;         // NonIntegralScaleError if v % 10n ** 12n !== 0n
export interface Config { chainId: number; rpcUrls: string[]; finalityDepth: bigint; startBlock: bigint;
  logRangeSize: bigint; maxStalenessBlocks: bigint; databaseUrl: string; dbDriver: 'pg' | 'neon';
  token: Address; settlement: Address; identityRegistry: Address; roleRegistry: Address;
  usdc: Address; nativeTransferLog: Address | null; multicall3: Address; }
export function loadConfig(env: Record<string, string | undefined>): Config; // ConfigError naming every missing/invalid key
export async function createVerifiedClient(url: string, chainId: number): Promise<PublicClient>; // ChainIdMismatchError
export async function firstWorkingClient(cfg: Config): Promise<{ client: PublicClient; url: string }>;
```
Env keys: `CHAIN_ID, RPC_URLS, FINALITY_DEPTH, START_BLOCK, LOG_RANGE_SIZE, MAX_STALENESS_BLOCKS, DATABASE_URL, DB_DRIVER, TOKEN_ADDRESS, SETTLEMENT_ADDRESS, IDENTITY_REGISTRY_ADDRESS, ROLE_REGISTRY_ADDRESS, USDC_ADDRESS, NATIVE_TRANSFER_LOG_ADDRESS (empty = null), MULTICALL3_ADDRESS`. `loadConfig` rejects `CHAIN_ID=1243`.

- [ ] **Step 1: Failing tests:** `parseBaseUnits` rejects `"1.5"`, `"1e6"`, `"-1"`, `" 1"`, `"01"`, `""`; accepts `"0"` and a 38-digit string; `scaleDown18to6(1_000_000_000_000n) === 1n` and throws on `1_000_000_000_001n`; `assertNumeric38(10n ** 38n)` throws; `loadConfig` lists all missing keys in one error and rejects chain id 1243; **Review Focus 4:** `createVerifiedClient` against a stub transport returning `0x1` for chain 5042002 throws `ChainIdMismatchError`; `firstWorkingClient` skips a failing first URL and never returns a mismatched one.
- [ ] **Step 2–4:** Run `pnpm -F core test` (FAIL) → implement → PASS; `pnpm lint` and `pnpm typecheck` clean. Add a CI job for lint, typecheck and unit tests. **Step 5:** Commit `feat: core package`.

### Task 10: `packages/ledger` — schema, triggers, views

**Files:** `packages/ledger/migrations/0001_schema.sql` (§7 DDL verbatim, with the `adjustment_hash` column), `0002_triggers.sql`, `0003_views.sql`, `0004_roles.sql`; `packages/ledger/src/{schema.ts,migrate.ts,db.ts}`; `packages/ledger/test/{balance,immutability,checkpoints,gate}.test.ts`; `docker-compose.yml`.

**Interfaces — Produces:**
```ts
export interface Db { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  tx<T>(fn: (c: Db) => Promise<T>): Promise<T>; end(): Promise<void>; }
export function connect(databaseUrl: string, driver: 'pg' | 'neon'): Db;
export async function migrate(db: Db): Promise<void>;       // applies migrations in order, records them in schema_migrations
```
SQL objects: functions `assert_entry_balanced()`, `assert_entry_open()`, `forbid_mutation()`, `assert_checkpoint_contiguous()`, `audit_chain()`; views `account_balances(account_id, chain_id, asset_id, class, wallet, balance)`, `settlement_gate(chain_id, state, latest_snapshot_id, latest_status)`, `address_freeze_status(wallet, is_frozen, block_number)`; function `balances_as_of(p_chain_id bigint, p_block bigint)` returning the `account_balances` shape. `0004` creates role `ledger_app` with `SELECT, INSERT` only on the append-only tables. The first checkpoint's allowed `from_block` comes from a one-row-per-chain `chain_config(chain_id, start_block)` table (insert-only).

"Entry is open" test: `SELECT 1 FROM journal_entries WHERE entry_id = NEW.entry_id AND xmin::text = pg_current_xact_id()::xid::text`; the runner must not use savepoints inside a batch.

- [ ] **Step 1: Failing tests** (each test runs against a fresh schema in the Docker Postgres):
  - `balanced entry commits`; `unbalanced entry (DR 100 / CR 99) fails at COMMIT`; `entry with one posting fails`; `entry with zero postings fails`; `entry balanced in total but not per asset fails` (DR 5 TTBILL / CR 5 USDC).
  - `posting added to an entry from an earlier transaction fails`.
  - `amount 0 and negative amounts are rejected`; `posting whose asset differs from its account's asset is rejected`.
  - `duplicate (tx_hash, log_index) is rejected`; `MANUAL entry with a tx_hash is rejected`; `CHAIN entry of type ADJUSTMENT is rejected`.
  - `UPDATE, DELETE and TRUNCATE fail` on each of the nine append-only tables (parameterised).
  - `checkpoint must start at start_block, then at previous to_block + 1`; a gap, an overlap and a duplicate `from_block` each fail.
  - `settlement_gate`: no snapshots → `CLOSED`; latest `MATCH` → `OPEN`; latest `ERROR` → `CLOSED`; `BREAK` then `MATCH` without resolution → `CLOSED`; `BREAK, BREAK`, resolution on the second, then `MATCH` → `OPEN`; resolution on the first only → `CLOSED`.
  - `account_balances` gives holder 70 and issuance 100 after mint 100, transfer 30 away; `balances_as_of` an earlier block gives 100.
  - `audit_log` rows chain: each `prev_hash` equals the previous `row_hash`.
- [ ] **Step 2–4:** `docker compose up -d` → run `pnpm -F ledger test` (FAIL) → write migrations and `migrate` → PASS. Add a CI job with a `postgres:16` service. **Step 5:** Commit `feat: double-entry ledger schema and triggers`.

### Task 11: Runner — decode and classify (pure)

**Files:** `packages/runner/src/{decode.ts,classify.ts,types.ts}`, `packages/runner/test/{classify.test.ts,arc-fixtures.test.ts}`, `packages/runner/test/fixtures/arc-mainnet-*.json`.

**Interfaces — Produces:**
```ts
export type AssetCode = 'TTBILL' | 'USDC' | 'USDC_NATIVE';
export type AccountClass = 'ISSUANCE'|'HOLDER_AVAILABLE'|'HOLDER_FROZEN'|'SETTLEMENT_CONTRACT'|'EXTERNAL_CASH'|'EXTERNAL_NATIVE'|'SUSPENSE';
export interface AccountRef { asset: AssetCode; class: AccountClass; wallet: Address | null; }
export interface PostingDraft { account: AccountRef; direction: 'DEBIT' | 'CREDIT'; amount: bigint; }
export interface Anchor { blockNumber: bigint; blockHash: Hex; txIndex: number; logIndex: number; txHash: Hex; }
export interface EntryDraft { entryType: EntryType; anchor: Anchor; settlementId: Hex | null; reasonCode: Hex | null; postings: PostingDraft[]; }
export interface ChainEventRow extends Anchor { address: Address; eventName: string; topics: Hex[]; data: Hex; decoded: Record<string, string | boolean>; }
export interface SettlementRow extends Anchor { settlementId: Hex; status: 'SETTLED' | 'CANCELLED'; seller: Address; buyer: Address;
  tokenAmount: bigint | null; usdcAmount: bigint | null; nonce: bigint; }
export interface ClassifiedTx { events: ChainEventRow[]; settlements: SettlementRow[]; entries: EntryDraft[]; }
export function decodeLogs(logs: Log[], cfg: Config): ChainEventRow[];   // only logs from token, settlement, identityRegistry, roleRegistry, usdc, nativeTransferLog; others dropped
export function classifyTransaction(events: ChainEventRow[], cfg: Config): ClassifiedTx; // events of ONE tx, ascending logIndex
```
Relevance filter for storage: USDC and native logs are kept in `events` only when they produce an entry.

- [ ] **Step 1: Save fixtures.** Fetch the receipts of mainnet transactions `0xfc432200b2ca0d130ca99cf76f115339256f5d4c4e971d96f199a2e744075c52` (native transfer) and `0x0057ec7f19b9db3e07d71b5097d455dbadfa16f3d8b5e23c50cf7945a83a33d5` (paired ERC-20 + native logs) with `cast receipt --json --rpc-url https://rpc.mainnet.arc.io` into `test/fixtures/`.
- [ ] **Step 2: Failing tests:**
  - One test per row of the posting-rules table asserting `entryType`, anchor `logIndex`, and both postings exactly.
  - `forced transfer with shortfall yields PARTIAL_UNFREEZE then FORCED_TRANSFER, in log order`.
  - `recovery yields PARTIAL_UNFREEZE, RECOVERY, PARTIAL_FREEZE`.
  - `DvP tx yields one DVP_DELIVERY, one DVP_PAYMENT, one SETTLED settlement row, all sharing settlementId; the paired native log yields nothing`.
  - `two settlements in one tx are matched to their own transfers`.
  - `SettlementExecuted without a matching USDC Transfer throws ClassificationError`.
  - `SettlementCancelled yields a CANCELLED row with seller, buyer, nonce and null amounts, and no entries`.
  - `AddressFrozen, IdentityRegistered, Paused are stored as events and yield no entries`.
  - **Review Focus 2:** `zero-amount token Transfer is stored and yields no entry`; `self-transfer yields a balanced entry on one account`.
  - `amount ≥ 10^38 throws AmountOverflowError`.
  - `arc-fixtures`: with `usdc`, `nativeTransferLog` set to the Arc addresses and `settlement` set to an address **not** in the fixture, both real receipts classify to zero entries; with `settlement` set to the fixture's recipient `0x3cc5ec63bb9f2a9f3894c21ffbb8c850e5348e38`, the native transfer yields one `NATIVE_MOVEMENT` of `0x781b0129bc66e78b8` base units; in the paired fixture every native log value equals the adjacent USDC log value × 10^12.
  - `with nativeTransferLog = null, native logs are ignored entirely`.
- [ ] **Step 3–5:** Run (FAIL) → implement → PASS. Commit `feat: log classifier`.

### Task 12: Runner — indexer

**Files:** `packages/runner/src/indexer.ts`, `packages/runner/test/indexer.test.ts` (Anvil + Docker Postgres; a test helper deploys the stack with `forge script` and exposes `mint/transfer/settle/freeze` helpers through viem).

**Interfaces — Consumes:** `classifyTransaction`, `Db`, `Config`. **Produces:**
```ts
export interface SyncResult { fromBlock: bigint | null; toBlock: bigint | null; batches: number; entriesWritten: number; skipped: 'LOCKED' | 'NOTHING_TO_DO' | null; }
export async function runSync(deps: { db: Db; client: PublicClient; cfg: Config; runId: string }): Promise<SyncResult>;
```
Behaviour: take `pg_try_advisory_lock(cfg.chainId)` (return `skipped: 'LOCKED'` if not acquired; release in `finally`). Target = `head − finalityDepth`. Loop from last checkpoint + 1 in ranges of `logRangeSize`: `eth_getLogs` with the six addresses; on an RPC error halve the range (minimum 1, then rethrow); group by transaction; classify; in **one** `db.tx`: insert events, settlements, accounts (get-or-create), entries, postings, then the checkpoint row with the range's end block hash. If `finalityDepth > 0`, before each batch verify the stored hash of the previous `to_block` still matches the chain; mismatch throws `ReorgDetectedError`.

- [ ] **Step 1: Failing tests:**
  - `indexes mint, transfer, freeze and a DvP into balanced entries; account_balances equal on-chain balanceOf for every holder`.
  - `running twice writes nothing the second time` (`NOTHING_TO_DO`, row counts unchanged).
  - `a batch that fails mid-way leaves no rows and no checkpoint` (inject a classifier throw on the second transaction).
  - `two concurrent runSync calls: one returns LOCKED, final state equals a single run`.
  - `with the advisory lock bypassed, the second committer fails on the checkpoint key and rolls back`.
  - **Review Focus 4:** `getLogs that rejects ranges > 5 blocks is handled by halving; all blocks end up indexed`.
  - **Review Focus 5:** `head behind last checkpoint returns NOTHING_TO_DO with no new checkpoint row`; `START_BLOCK ahead of head returns NOTHING_TO_DO`.
  - `FINALITY_DEPTH = 2 leaves the last two blocks unindexed`; after `anvil_reorg`-style snapshot/revert past a checkpoint, the next run throws `ReorgDetectedError`.
- [ ] **Step 2–4:** Run (FAIL) → implement → PASS. **Step 5:** Commit `feat: idempotent batch indexer`.

### Task 13: Runner — reconciler

**Files:** `packages/runner/src/reconcile.ts`, `packages/runner/test/reconcile.test.ts`.

**Interfaces — Produces:**
```ts
export interface ReconResult { snapshotId: bigint; status: 'MATCH' | 'BREAK' | 'ERROR'; block: bigint; warnings: string[]; }
export async function runReconcile(deps: { db: Db; cfg: Config; runId: string }): Promise<ReconResult | null>; // null when no checkpoint exists
```
Block `B` = latest checkpoint `to_block`. All chain reads use Multicall3 `aggregate3` at `blockNumber: B`, 200 calls per chunk. Checks and `checks` JSON keys: `totalSupply`, `holders`, `settlementContract`, `settlements`, `trialBalance`, `noNegativeBalances` — each `{ ok: boolean }`, `holders` also `checked`, `settlementContract` also `warnings`. `diff_payload`: `{ block, blockHash, diffs: [{ check, wallet?, field, onchain, ledger }] }` with all numbers as decimal strings. The block-hash comparison, an RPC that cannot serve `B` on any endpoint, or any thrown error yields an `ERROR` snapshot with the error message in `diff_payload`, then a non-zero exit from the CLI. Holder set = every wallet with a `HOLDER_AVAILABLE` or `HOLDER_FROZEN` account.

- [ ] **Step 1: Failing tests:**
  - `MATCH after a mixed history`, with `holders_checked` equal to the number of wallets and `onchain_total_supply == ledger_total_supply`.
  - `BREAK when a MANUAL adjustment moves 1 unit to SUSPENSE: diff names the wallet, field "balance", onchain and ledger values`.
  - `BREAK on frozen mismatch` (adjustment between AVAILABLE and FROZEN of one wallet: balance matches, `field: "frozen"` differs).
  - `reconciles at B even after later blocks changed balances on-chain` (mine a transfer after sync, do not re-sync, expect MATCH).
  - `donation of MockUSDC to the settlement contract: MATCH with a warning`.
  - `stored block hash differing from chain → ERROR`.
  - `all RPC endpoints failing → ERROR snapshot, gate CLOSED`.
  - `settlement row with a missing payment entry → BREAK on check "settlements"`.
  - `250 holders are read in two multicall chunks` (count transport calls).
- [ ] **Step 2–4:** Run (FAIL) → implement → PASS. **Step 5:** Commit `feat: point-in-time reconciler`.

### Task 14: Break tooling, CLI, local demo, scheduled workflow

**Files:** `packages/runner/src/{break.ts,cli.ts}`, `packages/runner/test/e2e/demo.test.ts`, `scripts/demo-local.sh`, `.github/workflows/sync-reconcile.yml`, modify `ci.yml` and `README.md`.

**Interfaces — Produces:**
```ts
export async function simulateBreak(deps, args: { holder: Address; amount: bigint }): Promise<{ entryId: bigint }>;
export function resolutionTypedData(cfg: Config, args: { snapshotId: bigint; note: string; adjustmentHash: Hex }): TypedDataDefinition;
export function adjustmentHash(postings: PostingDraft[]): Hex;
export async function resolveBreak(deps, args: { snapshotId: bigint; note: string; signature: Hex }): Promise<{ resolutionId: bigint; adjustingEntryId: bigint | null }>;
```
CLI (`pnpm runner <cmd>`): `sync`, `reconcile`, `run` (sync then reconcile), `gate` (prints `OPEN`/`CLOSED` and why; adds the staleness check `head − latest MATCH block <= maxStalenessBlocks`), `simulate-break --holder 0x… [--amount 1]`, `resolve-break --snapshot N --note "…" --print-typed-data`, `resolve-break --snapshot N --note "…" --signature 0x…`. Exit codes: 0 ok, 2 `BREAK`, 3 `ERROR`.

`resolveBreak`: finds unreversed `MANUAL` adjustments that explain the open break (those not yet referenced by `reverses_entry_id`), builds the reversing postings, recovers the signer from the EIP-712 signature, requires `RoleRegistry.hasRole(ISSUER_ADMIN_ROLE, signer)` at the latest block, then in one `db.tx` inserts the reversing entry and the `recon_resolutions` row pointing at the latest `BREAK` snapshot. `simulateBreak` posts `DR HOLDER_AVAILABLE(holder) / CR SUSPENSE(null)`, memo `simulate-break`, `block_number` = latest checkpoint.

- [ ] **Step 1: Failing e2e test `demo.test.ts`** (Anvil + Docker Postgres), in order: deploy → register alice and bob → mint 1,000,000e6 to alice → DvP 1,000e6 tTBILL for 995e6 USDC → `run` gives `MATCH`, gate `OPEN` → `simulateBreak(alice, 1n)` → `run` gives `BREAK`, exit code 2, diff names alice with ledger one unit below chain, gate `CLOSED` → a second `run` writes a second `BREAK` → `resolveBreak` signed by a non-issuer key is rejected and writes nothing → signed by the issuer key succeeds → `run` gives `MATCH`, gate `OPEN` → `journal_entries` contains the original adjustment and its reversal, both intact.
- [ ] **Step 2–4:** Run (FAIL) → implement → PASS.
- [ ] **Step 5:** `scripts/demo-local.sh`: starts Postgres and Anvil, runs the same sequence through the CLI with readable output, tears down. Verify by running it: the last line printed is `gate: OPEN`.
- [ ] **Step 6:** `sync-reconcile.yml`: `on: schedule: '17 * * * *'` and `workflow_dispatch`; `concurrency: sync-reconcile` (no cancel-in-progress); runs `pnpm runner run` with `DB_DRIVER=neon` and config from repository variables, `DATABASE_URL` from a secret; job fails on exit 2 or 3. Add the e2e test to `ci.yml`.
- [ ] **Step 7:** README: what it is (§1 framing), how to run `demo-local.sh`, what each step proves, residual risks list. Commit `feat: break tooling, CLI and local demo`.

### Task 15: Arc Testnet — probe, deploy, live demo (author-run checklist)

**Files:** `scripts/arc-probe.ts`, `packages/runner/test/fixtures/arc-testnet-*.json`, `docs/TESTNET_CHECKLIST.md`, modify `README.md`.

This task needs the author's wallets and accounts. The implementer writes the script and the checklist and runs everything that needs no key; the author runs the rest.

- [ ] **Step 1:** Write `scripts/arc-probe.ts`. Read-only part (no key): asserts chain id; reads `decimals`, base fee, code at the predeploys; scans the last 2,000 testnet blocks for one native-only transfer and one USDC ERC-20 transfer and saves both receipts as fixtures; reports whether `0xffff…fffe` logs appear on testnet. Signing part (`PROBE_PRIVATE_KEY` from the shell environment only, never a file): sends 1 wei of native USDC to a second address, then prints `eth_getBalance` and `balanceOf` for sender and recipient before and after, and the receipt.
- [ ] **Step 2:** Run the read-only part. Add the saved testnet receipts to `arc-fixtures.test.ts`. If testnet emits no native logs, record that in §2 of the spec and set `NATIVE_TRANSFER_LOG_ADDRESS` empty in the testnet config; the tests must still pass.
- [ ] **Step 3:** Write `docs/TESTNET_CHECKLIST.md` with exact commands: create four testnet wallets with `cast wallet new` (deployer, issuer, agent, officer) and two investors; fund from `https://faucet.circle.com`; create the GitHub repo (public) and push; create the Neon project and run `pnpm -F ledger migrate`; set repository variables and the `DATABASE_URL` secret; `forge script script/Deploy.s.sol --rpc-url https://rpc.testnet.arc.io --broadcast --with-gas-price 20gwei` with the testnet env (`TIMELOCK_DELAY=300`, `ADMIN_TRANSFER_DELAY=600`, `TOKEN_NAME="Demo Treasury Bill Token (unbacked)"`, `TOKEN_SYMBOL=tTBILL`); verify on `https://explorer.testnet.arc.io`; `cast send` commands for register identity ×2, mint, approvals, and a `settle` built from two `cast wallet sign --data` signatures; run the workflow; run the signing part of the probe.
- [ ] **Step 4 (author):** Work through the checklist. **Step 5:** With the author's results, update §2 of the spec ("Not yet verified" items), put deployed addresses and the first `MATCH` snapshot's block in the README, commit `docs: Arc Testnet deployment and probe results`.

---

## Self-review notes

- Spec coverage: ADR-001 → Tasks 1–5, 8; ADR-002 → 6; ADR-003 → 11, 15; ADR-004 → 12, 14 (runner, lock, workflow; the Worker is a later plan); ADR-005 → no hosted key anywhere in this slice, resolver check in 14 (console and API later); ADR-006 → 13; ADR-007 → 5, 11; §6 invariants → 7; §7 DDL and triggers → 10; `simulate-break` → 14; "Testing against Arc" → 11, 15.
- Not in this slice (own plans later): API Worker, console, ARCHITECTURE / THREAT_MODEL / INCIDENT_RUNBOOK docs, mainnet pre-flight and deployment.
