#!/usr/bin/env python3
"""Builds docs/plumbline-technical-review.pdf.

Writes a flat OpenDocument file and converts it with headless LibreOffice (the only PDF tool this
needs). Usage, from the repository root:

    python3 docs/review/build_review.py

The testnet section is filled from contracts/deployments/5042002.json and, if present,
docs/review/testnet-facts.json. Without them the section says that no deployment exists.
"""
import base64
import datetime
import json
import pathlib
import re
import subprocess
import sys
import tempfile
from xml.dom import minidom
from xml.sax.saxutils import escape

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "plumbline-technical-review.pdf"
EXPLORER = "https://explorer.testnet.arc.io"

SLATE, CHALK, BRASS, MUTED, RULE = "#1B2A3A", "#2A63C4", "#B4893A", "#4A5A6B", "#CFD5DB"
PANEL, CODE_BG, TRUE, BREAK = "#E7EDF7", "#F1F3F5", "#1C7A54", "#BF3A2B"

body: list[str] = []


def inline(text: str) -> str:
    """**bold** and `code` inside otherwise escaped text."""
    out = []
    for part in re.split(r"(\*\*.+?\*\*|`.+?`)", text):
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            out.append(f'<text:span text:style-name="B">{escape(part[2:-2])}</text:span>')
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            out.append(f'<text:span text:style-name="C">{escape(part[1:-1])}</text:span>')
        else:
            out.append(escape(part))
    return "".join(out)


def para(text: str, style: str = "Body") -> None:
    body.append(f'<text:p text:style-name="{style}">{inline(text)}</text:p>')


def h1(text: str) -> None:
    body.append(f'<text:h text:style-name="H1" text:outline-level="1">{escape(text)}</text:h>')


def h2(text: str) -> None:
    body.append(f'<text:h text:style-name="H2" text:outline-level="2">{escape(text)}</text:h>')


def bullets(items: list[str]) -> None:
    for item in items:
        body.append(f'<text:p text:style-name="Bullet">•<text:tab/>{inline(item)}</text:p>')


def steps(items: list[str]) -> None:
    for i, item in enumerate(items, 1):
        body.append(f'<text:p text:style-name="Bullet">{i}.<text:tab/>{inline(item)}</text:p>')


def panel(title: str, lines: list[str]) -> None:
    body.append(f'<text:p text:style-name="PanelHead">{escape(title)}</text:p>')
    for i, line in enumerate(lines):
        style = "PanelLast" if i == len(lines) - 1 else "Panel"
        body.append(f'<text:p text:style-name="{style}">{inline(line)}</text:p>')


def code(text: str) -> None:
    lines = text.strip("\n").split("\n")
    for i, line in enumerate(lines):
        style = "CodeOnly" if len(lines) == 1 else "CodeFirst" if i == 0 else "CodeLast" if i == len(lines) - 1 else "Code"
        spaced = re.sub(r" {2,}", lambda m: f' <text:s text:c="{len(m.group()) - 1}"/>', escape(line))
        if spaced.startswith(" "):
            spaced = '<text:s/>' + spaced[1:]
        body.append(f'<text:p text:style-name="{style}">{spaced}</text:p>')


_tables = 0
_colstyles: list[str] = []


def table(widths: list[float], head: list[str], rows: list[list[str]], narrow: bool = False) -> None:
    """widths in cm; they should sum to 17."""
    global _tables
    _tables += 1
    name = f"T{_tables}"
    cols = []
    for i, w in enumerate(widths):
        _colstyles.append(
            f'<style:style style:name="{name}.c{i}" style:family="table-column">'
            f'<style:table-column-properties style:column-width="{w}cm"/></style:style>'
        )
        cols.append(f'<table:table-column table:style-name="{name}.c{i}"/>')
    cell_style = "TdN" if narrow else "Td"
    out = [f'<table:table table:name="{name}" table:style-name="Tbl">', *cols]
    out.append('<table:table-header-rows><table:table-row>')
    for cell in head:
        out.append(f'<table:table-cell table:style-name="CellH" office:value-type="string">'
                   f'<text:p text:style-name="Th">{inline(cell)}</text:p></table:table-cell>')
    out.append('</table:table-row></table:table-header-rows>')
    for row in rows:
        out.append('<table:table-row>')
        for j, cell in enumerate(row):
            style = "TdB" if j == 0 and not narrow else cell_style
            out.append(f'<table:table-cell table:style-name="Cell" office:value-type="string">'
                       f'<text:p text:style-name="{style}">{inline(cell)}</text:p></table:table-cell>')
        out.append('</table:table-row>')
    out.append('</table:table>')
    body.append("".join(out))
    body.append('<text:p text:style-name="AfterTable"/>')


def page_break() -> None:
    body.append('<text:p text:style-name="Break"/>')


# --------------------------------------------------------------------------------------- content

def load_json(path: pathlib.Path):
    return json.loads(path.read_text()) if path.exists() else None


def content() -> None:
    deployment = load_json(ROOT / "contracts" / "deployments" / "5042002.json")
    facts = load_json(ROOT / "docs" / "review" / "testnet-facts.json") or {}
    mark = base64.b64encode((ROOT / "brand" / "mark.svg").read_bytes()).decode()
    today = datetime.date.today().strftime("%-d %B %Y")

    # Cover
    body.append(
        '<text:p text:style-name="CoverMark"><draw:frame draw:style-name="fr" text:anchor-type="as-char" '
        'svg:width="2.4cm" svg:height="2.4cm"><draw:image draw:mime-type="image/svg+xml">'
        f'<office:binary-data>{mark}</office:binary-data></draw:image></draw:frame></text:p>'
    )
    para("Plumbline", "CoverName")
    para("Technical review", "CoverTitle")
    para("A delivery-versus-payment rail for a tokenised Treasury bill that checks its own ledger "
         "against the chain and closes the settlement gate when the two disagree.", "CoverSub")
    para(f"{today}. Proof of concept. Unaudited. Arc Testnet only. The demo token is unbacked: no Treasury "
         "bills behind it, no redemption right, no offer to anyone.", "CoverStatus")
    page_break()

    # 1
    h1("1. Summary")
    panel("What this document concludes", [
        "Plumbline shows one idea end to end: an off-chain book of record that is checked against the chain at "
        "an exact block, and a settlement gate that closes whenever that check fails, is stale, or has been "
        "overtaken by an unreviewed ledger change.",
        "The idea works as built. 525 automated tests pass, and one command runs the whole story locally: "
        "issue, settle, reconcile, break the ledger on purpose, watch the gate close, sign for the correction, "
        "reconcile again.",
        "It is a proof of concept. Nobody independent has audited it, it has no legal wrapper, and one person "
        "holds every key. Section 12 lists what a real deployment would still need.",
    ])
    para("The system has three parts. **Contracts** on Arc: a permissioned token (tTBILL) and a contract that "
         "swaps it for USDC in a single transaction. A **ledger** in PostgreSQL: append-only, double-entry, "
         "with its rules enforced by database triggers. A **runner**: a command-line program that books chain "
         "events into the ledger, compares the two, and reports whether the gate is open.")
    para("This review covers the reasoning behind the design (section 2), the technology choices (section 3), "
         "how each part was implemented (sections 4 to 8), how it was verified and what the reviews found "
         "(sections 9 and 10), the testnet deployment and operator onboarding (section 11), and the limits "
         "(section 12).")

    # 2
    h1("2. The mindset behind the design")
    para("Seven decision records were written before any code. Each one names the options that were considered, "
         "the one chosen, and the risk that remains. The same handful of principles runs through all of them.")
    h2("Fail closed")
    para("Every uncertain state reads as closed. No check yet, a failed sync, a difference between ledger and "
         "chain, a check that is too old, a manual entry nobody has compared: each one closes the gate. The "
         "system never has to prove that something is wrong before it stops. It has to prove that everything "
         "is right before it continues.")
    h2("Stopping is fast and single-role. Starting is slow.")
    para("The compliance officer can pause the token, freeze an address and revoke the two roles that can move "
         "value, immediately and alone. That role can never move, mint or burn anything, so giving it a fast "
         "stop is safe. Granting a role or changing a compliance rule goes through a timelock (48 hours on "
         "mainnet by design, 5 minutes on testnet). Unpausing needs a different key from the one that paused.")
    h2("No intermediate states")
    para("An escrow design has a moment where one leg of a trade is locked and the other is not. That moment is "
         "where every hard question lives: what if a party is frozen in between? On Arc there are two freeze "
         "authorities, this system's compliance officer and Circle's USDC blocklist. Plumbline settles both "
         "legs in one transaction, so the moment does not exist. If anything is wrong at execution time, the "
         "whole transaction reverts and nothing moved.")
    h2("Exact integers, everywhere")
    para("There is no floating-point number in the contracts, the SQL, the indexer or the command line. Amounts "
         "are base units held as integers (`uint256` on-chain, `NUMERIC(38,0)` in PostgreSQL, `bigint` in "
         "TypeScript). The price of a trade is stated in the signed ticket, so there is no on-chain division "
         "and no rounding.")
    h2("Append only")
    para("Nothing in the ledger is updated or deleted, by anyone, including the table owner. A mistake is "
         "corrected by a new entry that references the one it reverses. Both stay in the journal. Balances are "
         "never stored; they are sums over postings.")
    h2("Put each rule at the lowest layer that can enforce it")
    para("If the application enforces a rule, a bug in the application can skip it. So the token enforces who "
         "may hold it, the settlement contract enforces that both parties signed, and the database enforces "
         "that entries balance and history is immutable. The runner connects with a database role that can "
         "only SELECT and INSERT.")
    h2("The chain is the only role database")
    para("There is one role registry contract, and every other contract asks it. Off-chain, the runner does not "
         "keep a list of who is allowed to resolve a break. It recovers the signer from the signature and asks "
         "the registry on-chain whether that address holds the issuer admin role right now.")
    h2("Order by chain position, never by clock")
    para("Financial state is ordered by block number, transaction index and log index. Wall-clock time and "
         "`block.timestamp` are never used for ordering. The one timestamp in the contracts is the deadline on "
         "a trade ticket, which is a validity window.")
    h2("Say what it is")
    para("The design brief binds every public surface to the same wording: unaudited reference implementation, "
         "unbacked token, testnet only. A green dashboard that hides an unreconciled state was listed as a "
         "failure even if everything else worked. So was overclaiming.")

    # 3
    h1("3. Technology stack")
    table([3.6, 4.4, 9.0], ["Layer", "Choice", "Why"], [
        ["Chain", "Circle Arc Testnet (chain id 5042002)",
         "USDC is the native gas asset, so the cash leg of a trade is the chain's own currency. That also "
         "creates the hard edge this project is about: one USDC balance behind two decimal interfaces."],
        ["Contracts", "Solidity 0.8.28 (pinned exactly), OpenZeppelin 5.4, EVM target Cancun",
         "A pinned compiler makes builds reproducible. OpenZeppelin supplies the role registry base, the "
         "timelock, EIP-712 and safe token transfers, so the custom code stays small."],
        ["Contract tooling", "Foundry: forge, cast, anvil",
         "Unit, fuzz, invariant and fork tests in one tool. The deployment script is the same one the tests "
         "and the local demo run."],
        ["Static analysis", "Slither (fails on any finding) and Aderyn 0.6.8 (pinned source build)",
         "Two independent detector sets. Every finding is fixed or triaged in writing."],
        ["Ledger", "PostgreSQL (16 in tests, 18 hosted), plain SQL migrations, PL/pgSQL triggers",
         "Constraint triggers, advisory locks and transactional DDL let the database itself enforce the "
         "accounting rules."],
        ["Database drivers", "node-postgres locally and in CI; Neon serverless driver over WebSocket when hosted",
         "Both give real sessions and interactive transactions, which the per-chain lock and the one-batch-"
         "one-transaction indexer need."],
        ["Runner", "TypeScript 5 on Node 22+, viem 2, tsx",
         "viem returns `bigint` for every on-chain amount, which keeps the no-float rule easy to hold. One "
         "package serves the local demo, CI and the scheduled job."],
        ["Monorepo", "pnpm workspaces: core, ledger, runner",
         "`core` holds configuration, amount handling and the ABIs generated from the compiled contracts, with "
         "a CI check that fails if they drift."],
        ["Tests", "Vitest 3; forge test",
         "Ledger and runner integration tests run against a real PostgreSQL and a real local chain. Nothing "
         "at those layers is mocked."],
        ["Scheduling", "GitHub Actions: CI on push, hourly sync and reconcile",
         "The indexer needs minutes of compute, not milliseconds, and holds no signing key."],
        ["Chain reads", "Multicall3 at a pinned block",
         "Every balance in one reconcile is read at the same block, in chunks of 200 calls."],
        ["Signing", "EIP-712 typed data; Foundry encrypted keystores",
         "Trade tickets and break resolutions are both typed data a wallet can display. No key is ever "
         "placed in a hosted secret."],
    ])

    # 4
    h1("4. The contracts")
    para("Nine contracts are deployed. Six are written for this project and three are OpenZeppelin's timelock "
         "plus the three small compliance modules. All of them are immutable: there are no upgrade proxies.")
    table([4.2, 12.8], ["Contract", "What it does"], [
        ["RoleRegistry", "The single source of roles, built on OpenZeppelin's `AccessControlDefaultAdminRules`. "
                         "Three operating roles: issuer admin, transfer agent, compliance officer. The admin is "
                         "a timelock. The compliance officer can emergency-revoke the other two."],
        ["IdentityRegistry", "One claim per wallet: KYC verified, accredited, and an ISO-3166 numeric country. "
                             "Written by the compliance officer. No personal data is stored on-chain."],
        ["ModularCompliance", "Asks up to eight modules whether a transfer is allowed. Three are deployed: "
                              "allowed jurisdictions, maximum number of holders, maximum balance per holder."],
        ["TreasuryToken (tTBILL)", "A 6-decimal ERC-20 in the style of ERC-3643. Transfers only between "
                                   "verified wallets that pass the modules. Whole-address and partial "
                                   "freezes, forced transfer, lost-wallet recovery, pause."],
        ["AtomicDvPSettlement", "Swaps tTBILL for USDC in one transaction on a ticket signed by both parties."],
        ["TimelockController", "Delays role grants and module changes. Stock OpenZeppelin."],
    ])
    h2("Why an ERC-3643-style token and not the upstream suite")
    para("The upstream T-REX suite brings identity proxies, claim issuers and a trusted-issuers registry: "
         "several thousand lines that the author could not credibly claim to have reviewed. A plain allow-list "
         "ERC-20 has no jurisdiction rule, holder cap or forced-transfer path. Plumbline takes the middle: a "
         "small suite of its own that uses ERC-3643 function names and behaviour (`isVerified`, "
         "`forcedTransfer`, `recoveryAddress`, `setAddressFrozen`, `freezePartialTokens`). It is not "
         "interface-ID conformant, because it has no ONCHAINID, and the documentation says so.")
    h2("How a trade settles")
    steps([
        "Seller and buyer each sign the same EIP-712 ticket: seller, buyer, token amount, USDC amount, nonce, "
        "deadline. Contract wallets can sign through ERC-1271.",
        "Each approves the settlement contract for their own leg.",
        "The transfer agent submits both signatures. Only that role can call `settle`, so there is no public "
        "race to fill a ticket.",
        "In one transaction the contract pulls tTBILL from seller to buyer and USDC from buyer to seller, then "
        "asserts the exact balance change of both parties and that its own balances did not change.",
    ])
    para("The settlement id is a hash of the chain id, the contract, the nonce and the two parties. It can be "
         "settled or cancelled exactly once. Either party can cancel before settlement. Permit2 was left out on "
         "purpose: it would save one approval but add a second signature scheme to the review surface.")
    h2("Roles and what a compromise costs")
    table([3.2, 4.9, 4.3, 4.6], ["Role", "Can", "Cannot", "If compromised"], [
        ["Compliance officer", "Register identities; freeze; pause; emergency-revoke the transfer agent and "
                               "issuer admin", "Move, mint or burn; unpause; change modules",
         "Everything halts until the timelock replaces it. No funds move."],
        ["Transfer agent", "Submit doubly-signed trades; forced transfer; wallet recovery",
         "Mint; register identities", "Can seize tokens to a verified address until revoked, which takes one "
                                      "transaction."],
        ["Issuer admin", "Mint to verified wallets; burn; unpause; sweep; sign ledger resolutions",
         "Register identities; forced transfer", "Can inflate supply to an already-verified address until "
                                                 "paused and revoked."],
        ["Timelock (admin)", "Grant roles; change modules", "Act without the delay",
         "Takes effect only after the delay, and can be cancelled."],
    ], narrow=True)
    para("The deployment script ends with a separate read-only pass, `verify()`. It checks code at all nine "
         "addresses, that each contract points at the right siblings, that the settlement contract's USDC is "
         "the expected one, and that the deployer holds no role anywhere. Only then does it write the "
         "deployment record that the indexer starts from.")

    # 5
    h1("5. The Arc edge: one balance, two decimal interfaces")
    para("On Arc, USDC is both the native gas asset with 18 decimals and an ERC-20 at "
         "`0x3600000000000000000000000000000000000000` with 6 decimals. They are the same balance. A read-only "
         "probe was run against the live testnet before the design was fixed, and its receipts are replayed as "
         "test fixtures. It measured:")
    bullets([
        "A native transfer emits one `Transfer` log from the system address `0xffff…fffe`, with the value in "
        "18 decimals.",
        "An ERC-20 USDC transfer emits both that log and a 6-decimal `Transfer` from `0x3600…`.",
        "`balanceOf` is the native balance divided by 10^12, rounded down.",
        "Gas fees emit no log at all.",
    ])
    para("The last point decides the accounting boundary. Because fees leave no log, an investor's USDC balance "
         "cannot be rebuilt from events. Trying would produce false alarms. So the ledger reconciles USDC only "
         "where this system is responsible for it:")
    table([6.4, 5.6, 2.6, 2.4], ["Source log", "Used for", "Asset code", "Units"], [
        ["`0x3600…` Transfer in a settlement transaction", "The cash leg of the trade", "USDC", "6-decimal"],
        ["`0xffff…fffe` Transfer to or from the settlement contract", "The contract's own cash position",
         "USDC_NATIVE", "18-decimal"],
        ["Any other USDC log", "Ignored", "", ""],
    ])
    para("The two asset codes never post to the same class of account, so the paired logs cannot be counted "
         "twice. The settlement contract never sends a transaction, so it never pays gas and its native "
         "balance is fully explained by logs. The expected value is zero. If a stranger sends it one "
         "micro-USDC, that is indexed and reported as a warning on a MATCH; a stranger must not be able to "
         "close the gate. Converting 18 decimals to 6 is allowed only when it divides exactly. Otherwise the "
         "indexer halts.")

    # 6
    h1("6. The ledger")
    para("The ledger is the issuer's register. Every balance-moving log on-chain becomes exactly one journal "
         "entry, anchored on that log's transaction hash and log index, with at least two postings that balance "
         "per asset. Holder accounts are credit-normal: a mint debits the issuance account and credits the "
         "holder. Frozen tokens sit in a separate sub-account per holder, so the ledger can be compared with "
         "both `balanceOf` and `getFrozenTokens`.")
    h2("Rules the database enforces")
    table([4.6, 12.4], ["Trigger", "What it refuses"], [
        ["Balanced entries", "At commit, any entry with fewer than two postings, or whose debits and credits "
                             "differ for any asset."],
        ["Sealed entries", "A posting added to an entry in any transaction other than the one that created it, "
                           "or to an account on a different chain."],
        ["Immutability", "UPDATE, DELETE and TRUNCATE on twelve tables: the journal, events, settlements, "
                         "checkpoints, snapshots, resolutions and the reference data."],
        ["Contiguous checkpoints", "An indexer batch that does not start exactly where the previous one "
                                   "ended. Two indexers racing cannot both commit."],
        ["Audit chain", "Nothing; it overwrites. Each audit row's hash covers the previous row's hash, and a "
                        "unique index makes a fork impossible."],
        ["Resolution target", "A resolution that points at anything other than the latest BREAK of its chain."],
        ["Bounded manual entries", "A manual entry dated past the last indexed block, or on a chain with no "
                                   "checkpoint. It also re-draws the entry's id under the checkpoint lock."],
    ])
    para("Every trigger function pins its search path and schema-qualifies each name, so a caller cannot shadow "
         "a real table with a temporary one. The migrations create a role, `ledger_app`, with SELECT and INSERT "
         "on the financial tables and nothing else. The runner connects as a login that holds only that role. "
         "The owner credential is used for migrations and nowhere else.")
    h2("The gate is a view")
    para("`settlement_gate` has one row per chain. It reads OPEN only if the latest snapshot is a MATCH, no "
         "BREAK is newer than the last resolution, and no manual entry is newer than the ledger high-water "
         "mark that MATCH recorded. The runner adds one more condition from the chain: the last MATCH must be "
         "within a configured number of blocks of the tip.")

    # 7
    h1("7. The runner")
    h2("Indexing")
    para("The indexer reads logs in block ranges and books each range in one database transaction: raw events, "
         "journal entries, postings and the checkpoint commit together or not at all. Classification is per "
         "transaction. The token emits each annotation event (`ForcedTransfer`, `RecoverySuccess`, "
         "`SettlementExecuted`) immediately after the `Transfer` it describes, and a contract test pins that "
         "order. Only `Transfer` posts; annotations set the entry's type. A transaction the classifier cannot "
         "book stops the indexer at that block. It does not guess.")
    para("Two layers stop concurrent runs. A session advisory lock per chain makes a second run exit with code "
         "4. If that were ever bypassed, the contiguous-checkpoint trigger and a unique constraint on "
         "transaction hash and log index reject the second batch whole.")
    h2("Reconciling")
    para("The runner indexes first, then reconciles at the block it has just committed, B. Chain reads go "
         "through Multicall3 at block B. Ledger reads are sums over postings with block number at most B. It "
         "also re-reads block B's hash and compares it with the hash stored in the checkpoint. Eight checks "
         "produce one snapshot:")
    table([4.4, 12.6], ["Check", "Passes when"], [
        ["Total supply", "On-chain `totalSupply` equals the ledger's issued total. This also catches a holder "
                         "the ledger has never heard of."],
        ["Holders", "For every holder, `balanceOf` equals available plus frozen, and `getFrozenTokens` equals "
                    "frozen."],
        ["Settlement contract", "Its token and native balances equal the ledger's positions for it. A "
                                "donation is a warning."],
        ["Settlements", "Every settled trade has exactly one delivery entry and one payment entry with "
                        "matching amounts."],
        ["Trial balance", "Debits equal credits across the whole ledger."],
        ["No negative balances", "No account has gone below zero."],
        ["Suspense", "The suspense account is empty."],
        ["Non-holder token", "No token balance sits in an account class that should not hold tokens."],
    ])
    para("The result is MATCH, BREAK or ERROR. Only MATCH opens the gate. A failed sync also writes an ERROR "
         "snapshot, so the gate closes at once instead of staying open on an old MATCH until it goes stale.")
    h2("Command line and exit codes")
    table([5.4, 11.6], ["Command", "Effect"], [
        ["`runner run`", "Sync, then reconcile. Exit 0 on MATCH, 2 on BREAK, 3 on ERROR, 4 if another run "
                         "holds the lock."],
        ["`runner gate`", "Print OPEN or CLOSED with the reason. Exit 0 or 2."],
        ["`runner simulate-break`", "Post a deliberately false, balanced manual entry. Refused on mainnet "
                                    "without an explicit flag."],
        ["`runner resolve-break`", "Print the plan and typed data, or submit a signature."],
    ])

    # 8
    h1("8. Breaking it and fixing it")
    para("The demonstration that matters is the one where something goes wrong. `simulate-break` moves one "
         "base unit of a holder's ledger balance into suspense. The ledger still balances. It is simply no "
         "longer true. This is the output of the local demo script:")
    code("""$ pnpm runner simulate-break --holder 0x9965…A4dc --amount 1
simulate-break: entry 5 at block 14: DEBIT HOLDER_AVAILABLE / CREDIT SUSPENSE, 1 tTBILL base unit(s)
$ pnpm runner gate
gate: CLOSED — ledger changed since last MATCH (manual entry 5)
$ pnpm runner run
reconcile: BREAK at block 14 (snapshot 2)
  diff: holders 0x9965…A4dc balance: onchain=999000000000 ledger=998999999999
  diff: suspense TTBILL balance: onchain=- ledger=1""")
    para("The gate closed before any reconcile ran, because a manual entry was newer than the last MATCH. The "
         "reconcile then named the holder and the exact difference. Resolving it takes three steps:")
    steps([
        "**Print the plan.** The runner prints which entries it will reverse, with every posting, and the "
        "EIP-712 message to sign. The message contains a hash of exactly those postings. Nothing is written.",
        "**Sign.** The issuer admin signs with a hardware wallet or keystore. The signing domain includes the "
        "role registry's address, so a signature cannot be replayed against another deployment.",
        "**Submit.** The runner recovers the signer, asks the registry on-chain whether that address holds the "
        "issuer admin role, and only then writes the reversing entries and the resolution in one transaction.",
    ])
    code("""$ pnpm runner resolve-break --snapshot 3 --signature <key without the role>
error: NotAuthorizedError: recovered signer 0x2361…1E8f does not hold ISSUER_ADMIN_ROLE
$ pnpm runner resolve-break --snapshot 3 --signature <issuer admin>
resolve-break: resolution 1 for snapshot 3 signed by 0x3C44…93BC (ISSUER_ADMIN_ROLE); reversing entry 7
$ pnpm runner run
reconcile: MATCH at block 14 (snapshot 4)
$ pnpm runner gate
gate: OPEN""")
    para("Two details carry the weight. If the ledger changes between printing and submitting, the hash "
         "changes, the signature recovers to a different address and is refused. And the signature alone does "
         "not reopen the gate: the reversal is itself a manual entry, so the gate stays closed until a fresh "
         "reconcile has compared it with the chain.")

    # 9
    h1("9. Verification")
    table([5.4, 2.2, 9.4], ["Suite", "Tests", "What it exercises"], [
        ["Contracts (forge)", "176", "Unit and fuzz tests per contract, 11 invariant functions over a handler "
                                     "that drives random sequences, the deployment script, and a fork test "
                                     "against live Arc Testnet."],
        ["Core (vitest)", "69", "Configuration validation, exact amount parsing and formatting, RPC client "
                                "guards."],
        ["Ledger (vitest)", "95", "Every trigger and the gate view, against a real PostgreSQL, including "
                                  "concurrent writers."],
        ["Runner unit (vitest)", "107", "Decoding and classification, including replays of receipts captured "
                                        "from Arc Testnet."],
        ["Runner integration", "78", "Indexer, reconciler and break tooling against a local chain and a real "
                                     "database, under the restricted database role."],
        ["Total", "525", ""],
    ])
    bullets([
        "**Invariants at depth.** A CI profile runs the contract invariants for 10,000 runs.",
        "**Static analysis.** Slither reports no findings; ten were raised, three fixed in source and seven "
        "suppressed at the site with a written reason. Aderyn's seven categories are triaged against a "
        "committed baseline.",
        "**The demo is a test.** The one-command local demo runs in CI and must end on `gate: OPEN`.",
        "**Drift checks.** CI fails if the generated ABIs differ from the compiled contracts or if formatting "
        "differs.",
    ])
    para("What was not verified: the 10,000-run invariant profile was last run during its own task, not at the "
         "end. The scheduled reconcile workflow has run once on GitHub, by manual trigger; its hourly schedule has not been observed over time. No test covers a "
         "dishonest RPC endpoint.")

    # 10
    h1("10. How it was built, and what the reviews found")
    para("The project was built by its author working with an AI coding assistant (Claude Code), in a fixed "
         "order: a design specification with seven decision records, then a written plan, then implementation "
         "one task at a time with tests written first, then independent review passes that were given the "
         "code and not the conclusions. The first slice is 42 commits.")
    para("The reviews are the most useful part of the record, because every serious finding was a way for the "
         "central claim to be false: a path by which chain and ledger could disagree while the gate read open.")
    table([5.2, 6.0, 5.8], ["Finding", "Why it mattered", "Fix"], [
        ["A zero-value forced transfer from the zero address succeeded on-chain but emitted logs the "
         "classifier rejected.", "With an append-only ledger and an immutable token, one privileged call could "
                                 "halt indexing permanently.",
         "The token rejects zero-amount and zero-address forced transfers; the classifier ignores zero-value "
         "events."],
        ["A failed sync wrote no snapshot.", "The gate stayed open on the previous MATCH for hours, until it "
                                             "went stale.",
         "A failed sync writes an ERROR snapshot, which closes the gate at once."],
        ["The gate ignored ledger writes made after the last MATCH.", "A manual entry left the gate open until "
                                                                      "the next reconcile.",
         "Each MATCH records a ledger high-water mark; any newer manual entry closes the gate."],
        ["A manual entry dated past the last indexed block was covered by the next MATCH without being "
         "compared.", "The reconcile reads the ledger as of block B, but the mark covered every entry id.",
         "A trigger rejects manual entries beyond the latest checkpoint."],
        ["An entry id is assigned at insert, not at commit.", "A slow writer could commit beneath a mark "
                                                              "recorded in the meantime.",
         "The same trigger takes the checkpoint lock and re-draws the id under it."],
        ["A reversal plan reversed every unreversed manual entry.", "Resolving a new break would undo an "
                                                                    "earlier cure and break the ledger again.",
         "Only entries newer than the last MATCH are reversed."],
    ], narrow=True)
    para("Each fix has a test that failed before the change. One existing integration test had to be rewritten "
         "because it asserted the fourth gap as correct behaviour: it expected a MATCH over a manual entry "
         "dated past the checkpoint.")

    # 11
    h1("11. Testnet deployment and operator onboarding")
    if deployment:
        para(f"The contracts are deployed on Arc Testnet (chain id 5042002) at block "
             f"{deployment['deploymentBlock']}. The deployment record was written by the script's `verify()` "
             f"pass after its live-chain checks passed. Addresses can be opened at {EXPLORER}.")
        names = [("Token (tTBILL)", "token"), ("DvP settlement", "settlement"), ("Role registry", "roleRegistry"),
                 ("Identity registry", "identityRegistry"), ("Compliance engine", "compliance"),
                 ("Jurisdiction module", "jurisdictionModule"), ("Max holders module", "maxHoldersModule"),
                 ("Max balance module", "maxBalanceModule"), ("Timelock", "timelock")]
        table([5.0, 12.0], ["Contract", "Address"], [[n, f"`{deployment[k]}`"] for n, k in names])
        if facts.get("rows"):
            table([5.0, 12.0], ["Event", "Reference"], [[r[0], r[1]] for r in facts["rows"]])
        for line in facts.get("notes", []):
            para(line)
    else:
        para("**No testnet deployment exists at the time of writing.** The wallets are created and the "
             "deployment has been rehearsed on a local fork of Arc Testnet (fund, deploy, verify, register, "
             "mint), but the wallets have not been funded from the faucet. The fork cannot rehearse the "
             "settlement itself, because USDC transfers depend on behaviour built into the Arc chain.")
    h2("Onboarding an operator")
    para("`scripts/testnet.sh` turns the 19-step manual checklist into six commands. It refuses any chain id "
         "other than Arc Testnet.")
    table([4.6, 12.4], ["Command", "What it does"], [
        ["`testnet.sh wallets`", "Creates eight encrypted keystores, one per role plus a funder. Keys are "
                                 "generated inside the keystore and never displayed."],
        ["`testnet.sh fund`", "Shares the funder's faucet USDC out to the role wallets, so one faucet request "
                              "is enough."],
        ["`testnet.sh deploy`", "Deploys with the deployer key, then runs the read-only `verify()` pass that "
                                "writes the record."],
        ["`testnet.sh seed`", "The compliance officer registers both investors; the issuer admin mints."],
        ["`testnet.sh trade`", "Both investors approve and sign one ticket; the transfer agent submits it."],
        ["`testnet.sh env`", "Prints the runner's configuration. It contains addresses, no secrets."],
    ])
    para("Seven wallets, one job each: deployer, admin, issuer admin, transfer agent, compliance officer and two "
         "investors. The deployer must be a different address from the admin, and the deployment check fails "
         "if the deployer holds any role. For unattended use the script keeps one keystore password in a "
         "mode-600 file outside the repository. That is weaker than the manual checklist's hidden prompt per "
         "key, and is acceptable only because these keys hold testnet funds. They must not be reused.")

    # 12
    h1("12. Limits, and what a real deployment would need")
    bullets([
        "**Audit.** None. Static analysis and tests are not an audit.",
        "**Legal wrapper.** No issuer entity, offering document or custody agreement. The token is unbacked.",
        "**Real KYC.** Claims are set by a key. No provider, sanctions screening or accreditation check is "
        "behind them.",
        "**Custody.** Role keys are ordinary keys, not HSM or MPC custody with policy controls.",
        "**Independent operators.** Separation of duties is structural, not organisational. One person holds "
        "every key, so the controls do not protect against that person.",
        "**The off-chain gate is procedural.** A closed gate stops the operators' tooling. A transfer agent "
        "can still call `settle` directly. The hard stop is the on-chain pause.",
        "**The database credential is a trust root.** The signature and role checks on a resolution are "
        "enforced by the command line, not by the database. Whoever holds the connection string can insert a "
        "resolution directly, or write any row the triggers allow.",
        "**A dishonest RPC endpoint.** The reconciler pins a block and re-checks its hash, but an endpoint "
        "serving a consistent false view could fake a MATCH. A cross-check against a second endpoint is not "
        "built.",
        "**An indexer halt needs a code fix.** History is never rewritten, so a transaction the classifier "
        "cannot book is cured by fixing the classifier and running again.",
        "**No corrective adjustment tool.** `resolve-break` reverses manual entries or attests that a later "
        "MATCH cured a break. A real missed log needs a hand-written, reviewed adjustment.",
        "**Scheduling.** GitHub's cron is best effort. That is why staleness closes the gate.",
        "**The settlement path was not rehearsed before going live.** A local fork of Arc cannot execute USDC "
        "transfers, so the first real settlement was also the first test of that path on Arc. It succeeded.",
        "**Not built.** The HTTP API, the operations console, the threat model and the runbook from the "
        "original specification. The runner is a command line.",
        "**The name.** Plumbline has not been through a trademark search.",
    ])
    para("None of these is hidden by the implementation. Each is stated in the repository's README, and the "
         "testnet checklist refuses to take the system to mainnet.")


# ------------------------------------------------------------------------------------------ document

def p_style(name, size, color=SLATE, bold=False, font="Noto Sans", before=0, after=0.2, extra="", text_extra="",
            parent=None):
    weight = ' fo:font-weight="bold"' if bold else ""
    par = f' style:parent-style-name="{parent}"' if parent else ""
    return (f'<style:style style:name="{name}" style:family="paragraph"{par}>'
            f'<style:paragraph-properties fo:margin-top="{before}cm" fo:margin-bottom="{after}cm" {extra}/>'
            f'<style:text-properties style:font-name="{font}" fo:font-size="{size}pt" fo:color="{color}"{weight} '
            f'{text_extra}/></style:style>')


def document() -> str:
    box = f'fo:background-color="{PANEL}" fo:padding-left="0.4cm" fo:padding-right="0.4cm"'
    side = f'fo:border-left="1.4pt solid {CHALK}" fo:border-right="none"'
    cbox = f'fo:background-color="{CODE_BG}" fo:padding-left="0.3cm" fo:padding-right="0.3cm" fo:border="none"'
    styles = "".join([
        p_style("Body", 10, after=0.24, extra='fo:line-height="140%" fo:orphans="2" fo:widows="2"'),
        p_style("H1", 17, bold=True, before=0.75, after=0.3,
                extra=f'fo:keep-with-next="always" fo:border-bottom="0.8pt solid {SLATE}" fo:padding-bottom="0.1cm"'),
        p_style("H2", 11.5, bold=True, before=0.35, after=0.12, extra='fo:keep-with-next="always"'),
        p_style("Bullet", 10, after=0.14,
                extra='fo:line-height="138%" fo:margin-left="0.6cm" fo:text-indent="-0.6cm"'),
        p_style("PanelHead", 10.5, color=CHALK, bold=True, before=0.1, after=0,
                extra=f'{box} {side} fo:border-top="none" fo:border-bottom="none" fo:padding-top="0.3cm" '
                      'fo:padding-bottom="0.12cm" fo:keep-with-next="always"'),
        p_style("Panel", 10, after=0,
                extra=f'{box} {side} fo:border-top="none" fo:border-bottom="none" fo:padding-top="0cm" '
                      'fo:padding-bottom="0.16cm" fo:line-height="138%"'),
        p_style("PanelLast", 10, after=0.45,
                extra=f'{box} {side} fo:border-top="none" fo:border-bottom="none" fo:padding-top="0cm" '
                      'fo:padding-bottom="0.3cm" fo:line-height="138%"'),
        p_style("CodeFirst", 7.6, font="Liberation Mono", after=0,
                extra=f'{cbox} fo:padding-top="0.2cm" fo:padding-bottom="0cm" fo:keep-with-next="always"'),
        p_style("Code", 7.6, font="Liberation Mono", after=0,
                extra=f'{cbox} fo:padding-top="0cm" fo:padding-bottom="0cm" fo:keep-with-next="always"'),
        p_style("CodeLast", 7.6, font="Liberation Mono", after=0.35,
                extra=f'{cbox} fo:padding-top="0cm" fo:padding-bottom="0.2cm"'),
        p_style("CodeOnly", 7.6, font="Liberation Mono", after=0.35,
                extra=f'{cbox} fo:padding-top="0.2cm" fo:padding-bottom="0.2cm"'),
        p_style("Th", 8.5, color=MUTED, bold=True, after=0),
        p_style("Td", 9, after=0, extra='fo:line-height="130%"'),
        p_style("TdB", 9, bold=True, after=0, extra='fo:line-height="130%"'),
        p_style("TdN", 8.5, font="Liberation Sans Narrow", after=0, extra='fo:line-height="128%"',
                text_extra='style:font-name-asian="Liberation Sans Narrow"'),
        p_style("AfterTable", 4, after=0.2),
        p_style("Break", 2, after=0, extra='fo:break-before="page"'),
        p_style("CoverMark", 10, before=5.2, after=0.5),
        p_style("CoverName", 40, bold=True, after=0, text_extra='fo:letter-spacing="-0.02cm"'),
        p_style("CoverTitle", 22, color=CHALK, after=0.9),
        p_style("CoverSub", 13, after=6.5, extra='fo:line-height="140%" fo:margin-right="3.5cm"'),
        p_style("CoverStatus", 9.5, color=MUTED, after=0,
                extra=f'fo:border-top="0.8pt solid {SLATE}" fo:padding-top="0.25cm" fo:line-height="140%"'),
        p_style("Footer", 8, color=MUTED, after=0, extra='fo:text-align="end"'),
        f'<style:style style:name="B" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
        f'<style:style style:name="C" style:family="text"><style:text-properties style:font-name="Liberation Mono" '
        f'fo:font-size="88%"/></style:style>',
    ])
    cell = 'fo:padding-top="0.13cm" fo:padding-bottom="0.13cm" fo:padding-left="0cm" fo:padding-right="0.3cm"'
    auto = "".join([
        '<style:style style:name="Tbl" style:family="table"><style:table-properties style:width="17cm" '
        'table:align="left" fo:margin-top="0.1cm" fo:margin-bottom="0cm"/></style:style>',
        f'<style:style style:name="CellH" style:family="table-cell"><style:table-cell-properties {cell} '
        f'fo:border="none" fo:border-bottom="0.8pt solid {SLATE}"/></style:style>',
        f'<style:style style:name="Cell" style:family="table-cell"><style:table-cell-properties {cell} '
        f'fo:border="none" fo:border-bottom="0.5pt solid {RULE}"/></style:style>',
        '<style:style style:name="fr" style:family="graphic"><style:graphic-properties fo:border="none" '
        'style:vertical-pos="top" style:vertical-rel="baseline"/></style:style>',
        *_colstyles,
        '<style:page-layout style:name="pm"><style:page-layout-properties fo:page-width="21cm" '
        'fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="1.6cm" fo:margin-left="2cm" '
        'fo:margin-right="2cm"/><style:footer-style><style:header-footer-properties fo:min-height="0.8cm" '
        'fo:margin-top="0.4cm"/></style:footer-style></style:page-layout>',
    ])
    ns = ('xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
          'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" '
          'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
          'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" '
          'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
          'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" '
          'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" '
          'xmlns:xlink="http://www.w3.org/1999/xlink" '
          'xmlns:dc="http://purl.org/dc/elements/1.1/"')
    fonts = "".join(f'<style:font-face style:name="{f}" svg:font-family="&apos;{f}&apos;"/>'
                    for f in ("Noto Sans", "Liberation Mono", "Liberation Sans Narrow"))
    return (f'<?xml version="1.0" encoding="UTF-8"?>\n<office:document {ns} office:version="1.3" '
            f'office:mimetype="application/vnd.oasis.opendocument.text">'
            f'<office:meta><dc:title>Plumbline technical review</dc:title></office:meta>'
            f'<office:font-face-decls>{fonts}</office:font-face-decls>'
            f'<office:styles>{styles}</office:styles>'
            f'<office:automatic-styles>{auto}</office:automatic-styles>'
            f'<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm">'
            f'<style:footer><text:p text:style-name="Footer">Plumbline technical review. Unaudited proof of '
            f'concept.<text:tab/> Page <text:page-number text:select-page="current"/></text:p></style:footer>'
            f'</style:master-page></office:master-styles>'
            f'<office:body><office:text>{"".join(body)}</office:text></office:body></office:document>')


def main() -> None:
    content()
    doc = document()
    minidom.parseString(doc)
    with tempfile.TemporaryDirectory() as tmp:
        src = pathlib.Path(tmp) / "plumbline-technical-review.fodt"
        src.write_text(doc, encoding="utf-8")
        subprocess.run(["soffice", "--headless", f"-env:UserInstallation=file://{tmp}/lo",
                        "--convert-to", "pdf", "--outdir", tmp, str(src)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pdf = src.with_suffix(".pdf")
        if not pdf.exists():
            sys.exit("LibreOffice produced no PDF")
        OUT.write_bytes(pdf.read_bytes())
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
