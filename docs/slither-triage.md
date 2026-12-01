# Static analysis triage

This is an unaudited reference implementation; static analysis is not an audit.

Tools run from `contracts/`: `slither . --fail-medium` (config `slither.config.json`, paths `lib/` and `test/` filtered, no detector exclusions) and Aderyn. Every Slither finding below is suppressed inline at the site with a `slither-disable` comment that names the detector and points back to the ID here. Slither reports 0 results after suppression.

## Slither

| ID | tool | detector | location | disposition | reasoning |
|----|------|----------|----------|-------------|-----------|
| SL-01 | slither | reentrancy-balance (High, x4) | `AtomicDvPSettlement._swap` | Suppressed (intended) | The balances read before the legs are the baseline for the exact post-condition check; they are meant to be compared with the state after the external calls. A reentrant balance change makes the check fail and reverts the whole settlement. `settle` is `nonReentrant`, and `token` and `usdc` are immutable. |
| SL-02 | slither | arbitrary-send-erc20 (High, x2) | `AtomicDvPSettlement._swap` | Suppressed (intended) | `transferFrom(t.seller, ...)` and `safeTransferFrom(t.buyer, ...)` move funds from third parties by design. The caller must hold `TRANSFER_AGENT_ROLE`, and both parties' EIP-712 (or ERC-1271) signatures over the exact trade are verified before `_swap`; the buyer must also have approved USDC. Nonce/status prevents replay. |
| SL-03 | slither | incorrect-equality (Medium) | `MaxHoldersModule.moduleCheck` | Suppressed (intended) | `balanceOf(from) == amount` detects a sender exiting completely, which frees a holder slot. It is exact by definition. A donation to `from` can only be made through compliance-gated transfers, and a mismatch errs on the strict side (counts one more holder), not the permissive one. |
| SL-04 | slither | uninitialized-local (Medium) | `AtomicDvPSettlement.sweep` | Fixed | `amount` is now explicitly initialised to 0. No behaviour change; every non-reverting branch assigns it. |
| SL-05 | slither | calls-loop (Low, x2) | `ModularCompliance.checkTransfer` | Suppressed (intended) | The loop calls modules the admin registered. The list is capped at `MAX_MODULES = 8`, and the call is a `view`, so cost is bounded and state is not touched. |
| SL-06 | slither | timestamp (Low) | `AtomicDvPSettlement.settle` | Suppressed (intended) | `block.timestamp > t.deadline` is a validity window on a signed ticket, never used for ordering (ADR-002). A few seconds of block-time skew only moves the cutoff. |
| SL-07 | slither | reentrancy-events (Low) | `AtomicDvPSettlement.sweep` | Suppressed (intended) | `Swept` is emitted after the transfer. `sweep` is `onlyIssuerAdmin`, the assets are the ETH balance, the immutable `usdc` or the immutable `token`, and the contract holds no funds in normal operation. Event order is not security relevant here. |
| SL-08 | slither | costly-loop (Info) | `ModularCompliance.removeModule` | Suppressed (intended) | `pop()` runs once, followed by `break`; the loop is bounded by `MAX_MODULES = 8`. |
| SL-09 | slither | naming-convention (Info) | `IdentityRegistry.ROLES` | Suppressed (deliberate) | The public immutable is named in upper case. Renaming changes the public getter and ABI, which is a behavioural/interface change outside this task. Recommendation: rename to `roles` in a later, deliberate interface change. |
| SL-10 | slither | shadowing-local (Low) | `IModularCompliance.bindToken` parameter `token` | Fixed | Interface parameter renamed to `token_` (the implementation already used it). ABI selector is unchanged. |

## Aderyn

Aderyn v0.6.8 (retired upstream; built from the tagged source with a nightly toolchain, since release binaries are withdrawn). Run: `aderyn . -o report.md` from `contracts/`, defaults scan `src/` only (`lib/` and `test/` are outside the source directory). Result: 2 High, 5 Low categories. Aderyn has no inline suppression and detector exclusions are not allowed, so the CI job diffs `contracts/aderyn-summary.sh` output against the triaged `contracts/aderyn-baseline.txt` and fails on any new or changed finding. Update both the baseline and this table together.

| ID | tool | detector | location | disposition | reasoning |
|----|------|----------|----------|-------------|-----------|
| AD-01 | aderyn | H-1 Arbitrary `from` passed to `transferFrom` | `TreasuryToken.transferFrom` | Accepted (intended) | This is the standard ERC-20 `transferFrom` override. It applies the same gating as `transfer` and then defers to OpenZeppelin, which enforces the allowance of `msg.sender`. Nothing is moved without that allowance. |
| AD-02 | aderyn | H-2 State change after external call (x5) | `TreasuryToken` (freeze/recovery paths), `JurisdictionModule.setCountryAllowed`, `MaxBalanceModule.setCap`, `MaxHoldersModule.setCap` | Accepted (false positive) | The "external call" is a `view` call to the identity registry or the role registry (`hasRole`, `isVerified`), both fixed at deploy time. A view call cannot reenter state-changing code, and the modules only write after the admin check. |
| AD-03 | aderyn | L-1 Costly operations inside loop (x2) | `ModularCompliance.bindToken`, `removeModule` | Accepted | Loops are bounded by `MAX_MODULES = 8`; the writes are the module bookkeeping itself. |
| AD-04 | aderyn | L-2 Modifier invoked only once (x2) | `AtomicDvPSettlement.onlyTransferAgent`, `onlyComplianceOfficer` | Accepted | Style only. The modifier names document the role at the call site. |
| AD-05 | aderyn | L-3 Loop contains revert | `ModularCompliance.bindToken` | Accepted (intended) | A bad initial module (duplicate, zero address, more than 8) must fail the one-shot binding rather than be skipped silently. |
| AD-06 | aderyn | L-4 Unchecked return (x3) | `RoleRegistry` constructor `_grantRole` | Accepted | `_grantRole` returns whether the role was newly granted; in the constructor all grants are to a fresh registry, so the value carries no information. |
| AD-07 | aderyn | L-5 Unsafe ERC20 operation (x2) | `TreasuryToken.transfer` (super call), `AtomicDvPSettlement.sweep` | Accepted | `TreasuryToken` is an OpenZeppelin ERC-20 that returns `true` or reverts; `sweep` checks the return value of the call (`ITreasuryToken.transfer`), and USDC uses `SafeERC20`. |
