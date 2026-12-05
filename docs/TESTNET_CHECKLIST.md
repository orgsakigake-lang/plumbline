# Arc Testnet checklist (author-run)

An **unaudited reference implementation**. The token (tTBILL) is **unbacked**: no Treasury bills behind it, no redemption right, no offer to anyone. Everything below runs on **Arc Testnet only** (chain id `5042002`). Nothing in this document deploys to mainnet.

Network facts used here: RPC `https://rpc.testnet.arc.io`, explorer `https://explorer.testnet.arc.io` (this URL comes from the project brief and was not independently verified by the author of this document; that it is a Blockscout instance, and the `/api/` verifier path in step 8, are assumptions to confirm), faucet `https://faucet.circle.com`, base fee 20 gwei, USDC `0x3600000000000000000000000000000000000000` (native gas asset; 6-decimal ERC-20 interface), Multicall3 `0xcA11bde05977b3631167028862bE2a173976CA11`.

**Arc Testnet emits the `0xffff…fffe` native-transfer logs** (measured by the probe, see spec §2 and `packages/runner/test/fixtures/arc-testnet-probe.json`), so the testnet runner configuration sets `NATIVE_TRANSFER_LOG_ADDRESS=0xfffffffffffffffffffffffffffffffffffffffe`. Do not leave it empty on testnet.

## Rules for keys and secrets (read first)

- Private keys live only in Foundry keystores (`~/.foundry/keystores`), generated straight into the keystore with `cast wallet new ~/.foundry/keystores <name>` (the key is never displayed and never typed). Every later `cast` and `forge` command uses `--account <name>` and prompts for the keystore password. (If you already have a key, `cast wallet import <name> --interactive` imports it through a hidden prompt.)
- No command in this document takes a raw private key on the command line. The one place a key is needed in an environment variable (the `--sign` probe, step 19) is filled from the keystore by command substitution, so it never appears in a command line or in shell history; unset it right after.
- `DATABASE_URL` is read from a hidden prompt (`read -rs`) or from `gh secret set`'s prompt, never typed as an argument and never written to a file in the repo.
- Keep a shell that has `DATABASE_URL` exported out of any recording or screen share.

Conventions: run everything from the repository root unless a step says `cd contracts`. Placeholders in angle brackets are replaced by you.

---

## 1. Prerequisites

```sh
git --version && node --version && pnpm --version && forge --version && cast --version && gh --version
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm -F @arc-dvp/runner test
(cd contracts && forge build)
```

Success: every tool prints a version (node 22+), install finishes, lint, typecheck and the runner tests pass, `forge build` compiles with no errors.
If it fails: fix the local toolchain first (`foundryup`, `corepack enable`); do not continue on a red tree.

## 2. Create the wallets directly in the Foundry keystore

Seven accounts: `deployer`, `admin` (stand-in for the timelock's proposer/executor; on mainnet this would be a Safe), `issuer`, `agent`, `officer`, and two investors `alice` (seller) and `bob` (buyer). `deployer` must be a different address from `admin`: the deploy check fails if the deployer holds any role.

For each name in `deployer admin issuer agent officer alice bob`:

```sh
cast wallet new ~/.foundry/keystores deployer   # prompts for a keystore password (hidden); prints only the address
```

Then record the addresses (not secret):

```sh
for n in deployer admin issuer agent officer alice bob; do printf '%s ' "$n"; cast wallet address --account "$n"; done
```

Success: seven lines, each name with a distinct `0x…` address. `ls ~/.foundry/keystores` lists the seven files.
If it fails: if the directory does not exist, `mkdir -p ~/.foundry/keystores` first. If a name already exists, pick another name or delete the old file deliberately.

Export the addresses for the later steps (addresses only, no keys):

```sh
export DEPLOYER=$(cast wallet address --account deployer) ADMIN=$(cast wallet address --account admin)
export ISSUER=$(cast wallet address --account issuer) AGENT=$(cast wallet address --account agent)
export OFFICER=$(cast wallet address --account officer)
export ALICE=$(cast wallet address --account alice) BOB=$(cast wallet address --account bob)
export RPC=https://rpc.testnet.arc.io
```

## 3. Fund from the faucet

Open `https://faucet.circle.com`, choose Arc Testnet and request USDC for each of `deployer`, `issuer`, `agent`, `officer`, `alice`, `bob` (and `admin` if you will use the timelock). USDC is the gas asset, so every account that sends a transaction needs some. `bob` also needs USDC to pay for the trade (this checklist trades 9.5 USDC). The faucet is rate limited: request again later if a request is refused.

```sh
for n in deployer issuer agent officer alice bob; do printf '%s ' "$n"; cast balance "$(cast wallet address --account $n)" --rpc-url $RPC --ether; done
```

Success: each line shows a positive balance in USDC (this is the 18-decimal native view).
If it fails: wait and retry the faucet; the deployer needs enough for nine contract creations at 20 gwei.

## 4. Create the public GitHub repository and push

```sh
gh auth status
gh repo create <your-user>/arc-treasury-dvp --public --source . --remote origin
git push -u origin slice-1
```

Success: `gh repo view --web` opens the repository and `git log origin/slice-1 -1` equals your local `HEAD`.
If it fails: `gh auth login`; if the name is taken, choose another. The workflow in `.github/workflows/sync-reconcile.yml` does nothing until step 17 because its variables are unset; step 16 puts it on the default branch.

## 5. Create the Neon database and apply the migrations

In the Neon console create a project and a database. Open **Connect** and copy the **DIRECT (unpooled)** connection string: turn the "Connection pooling" toggle **off**; the host must **not** contain `-pooler`.

Why direct: `pnpm runner run` holds a session advisory lock (`pg_try_advisory_lock`) across several transactions on one connection, and the migrator does the same with `pg_advisory_lock`. A transaction-mode pooler (the `-pooler` host) hands out a different server connection per transaction, so the lock would not hold and two runs could overlap.

```sh
read -rs DATABASE_URL && export DATABASE_URL     # paste the direct connection string, press Enter (nothing is echoed)
export DB_DRIVER=neon
pnpm -F @arc-dvp/runner exec tsx --input-type=module -e "import { connect, migrate } from '@arc-dvp/ledger'; const db = connect(process.env.DATABASE_URL, process.env.DB_DRIVER); await migrate(db); await db.end(); console.log('migrations applied');"
```

(There is no `migrate` script in `packages/ledger`; the migrator is the exported function `migrate` that `scripts/demo-local.sh` also uses. The one-liner calls it and is safe to repeat: applied versions are recorded in `schema_migrations`.)

Success: prints `migrations applied`. In the Neon SQL editor, `select version from schema_migrations order by 1;` lists the migration files in `packages/ledger/migrations`.
If it fails: a connection error with `-pooler` in the host means you copied the pooled string; copy the direct one. `ECONNREFUSED`/timeout: check the project is not suspended and the string is complete (it ends with `?sslmode=require`).

## 5a. Create the application login (`ledger_app`) and use it for everything but migrations

The connection string from step 5 is the database **owner**. Use it only for migrations (step 5). The runner (the workflow and every local run) connects as a separate login that holds only the `ledger_app` role the migrations created: SELECT and INSERT on the financial tables, nothing else. It cannot UPDATE, DELETE or TRUNCATE them, and it cannot disable the triggers.

```sh
openssl rand -hex 24          # a password for the login; copy it into the SQL below and into the URL, nowhere else
```

In the Neon SQL editor (connected as the owner, on the database from step 5):

```sql
CREATE ROLE arc_runner LOGIN PASSWORD '<the password>';
GRANT ledger_app TO arc_runner;
```

Build the runner's connection string from the **direct** string of step 5 by replacing the user and password with `arc_runner` and the new password (same host, database and `?sslmode=require`). That string is the one you paste in step 9 (`DATABASE_URL` secret) and in steps 14 and 18 (local runs).

Success: in the SQL editor, `select pg_has_role('arc_runner', 'ledger_app', 'member');` returns `true`.
If it fails: `permission denied to create role` means you are not connected as the project owner. If the runner later reports `permission denied for table ...`, the grant is missing: re-run the `GRANT`.

## 6. Deploy the contracts

```sh
cd contracts
export EXPECTED_CHAIN_ID=5042002
export ADMIN_SAFE=$ADMIN ISSUER_ADMIN=$ISSUER TRANSFER_AGENT=$AGENT COMPLIANCE_OFFICER=$OFFICER
export TIMELOCK_DELAY=300 ADMIN_TRANSFER_DELAY=600
export USDC_ADDRESS=0x3600000000000000000000000000000000000000
export TOKEN_NAME="Demo Treasury Bill Token (unbacked)" TOKEN_SYMBOL=tTBILL
export ALLOWED_COUNTRIES=840 MAX_HOLDERS=1000 MAX_BALANCE=1000000000000000000000000000000
forge script script/Deploy.s.sol:Deploy --rpc-url https://rpc.testnet.arc.io --broadcast --account deployer --with-gas-price 20gwei
```

`ALLOWED_COUNTRIES=840` is ISO-3166 numeric for the United States (the demo investors are registered with it in step 10). `MAX_BALANCE` is 10^30 base units. `--with-gas-price 20gwei` matches Arc's base fee; the script reverts with `BaseFeeTooLow` below it. `forge` asks for the `deployer` keystore password.

Success: forge prints nine "Contract Deployed" style entries, then `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL` and every receipt is `Success`. A file `contracts/deployments/5042002.pending.json` now exists. **It is not a deployment record yet.**
If it fails: `WrongChainId`: `EXPECTED_CHAIN_ID` or `--rpc-url` is wrong. `BaseFeeTooLow`: keep `--with-gas-price 20gwei`. Underpriced or stuck transactions: re-run the same command with `--resume`. After a partial broadcast do **not** run step 7: delete `contracts/deployments/5042002.pending.json` and `contracts/broadcast/Deploy.s.sol/5042002`, and redeploy from a fresh nonce.

## 7. Verify the deployment and write the record

Still in `contracts/`, after every transaction has confirmed. No `--broadcast`:

```sh
forge script script/Deploy.s.sol:Deploy --sig "verify()" --rpc-url https://rpc.testnet.arc.io
cat deployments/5042002.json
cd ..
```

Success: the script exits 0 and `contracts/deployments/5042002.json` exists with `timelock`, `roleRegistry`, `identityRegistry`, `compliance`, `token`, `jurisdictionModule`, `maxHoldersModule`, `maxBalanceModule`, `settlement`, `usdc` and `deploymentBlock`. It checked that the recorded deployer is not the zero address, code at all nine addresses, that the token, identity registry and settlement point at the recorded siblings and role registry, that the settlement's USDC is the recorded one (and Arc's `0x3600…0000`), that the deployer holds no role anywhere, the admin wiring, the bound compliance modules and the settlement's token.
If it fails: a custom error (`ZeroDeployer`, `NoCode`, `WrongWiring`, `WrongUsdc`, `SettlementWrongUsdc`, `DeployerHasRole`, `WrongAdmin`, `ComplianceNotBound`, `WrongModules`, `SettlementWrongToken`) means the deployment is wrong. Do not write the file by hand; redeploy (step 6). The final file contains only public addresses and may be committed (`git add contracts/deployments/5042002.json`).

Export what the next steps need:

```sh
D=contracts/deployments/5042002.json
export TOKEN_ADDRESS=$(jq -r .token $D) SETTLEMENT_ADDRESS=$(jq -r .settlement $D)
export IDENTITY_REGISTRY_ADDRESS=$(jq -r .identityRegistry $D) ROLE_REGISTRY_ADDRESS=$(jq -r .roleRegistry $D)
export START_BLOCK=$(jq -r .deploymentBlock $D)
```

## 8. Verify the source on the explorer

**First confirm the explorer and its verifier API URL.** `https://explorer.testnet.arc.io` and its Blockscout-style `/api/` path were taken from the project brief and not independently verified. Open the explorer in a browser, open any contract address, and check that it offers a "Verify & Publish" option; Blockscout instances also serve `<explorer>/api/v2/stats` as JSON (`curl -s https://explorer.testnet.arc.io/api/v2/stats | head -c 200`). If the API base differs, adjust `--verifier-url` below (and `--verifier` if it is Etherscan-compatible: `--verifier etherscan` with an API key). If you cannot get `forge verify-contract` to work, skip verification, note which contracts are unverified (item 5 of "What to send back"), and continue: nothing later depends on it.

For each contract (shown for the token; repeat for the others, taking the constructor arguments from the `broadcast` run file or the explorer's creation transaction):

```sh
cd contracts
forge verify-contract "$TOKEN_ADDRESS" src/TreasuryToken.sol:TreasuryToken \
  --chain-id 5042002 --verifier blockscout --verifier-url https://explorer.testnet.arc.io/api/ --watch \
  --constructor-args "$(cast abi-encode 'constructor(string,string,address,address,address)' "$TOKEN_NAME" "$TOKEN_SYMBOL" "$ROLE_REGISTRY_ADDRESS" "$IDENTITY_REGISTRY_ADDRESS" "$(jq -r .compliance deployments/5042002.json)")"
cd ..
```

Contracts to verify: `TimelockController`, `RoleRegistry`, `IdentityRegistry`, `ModularCompliance`, `TreasuryToken`, `JurisdictionModule`, `MaxHoldersModule`, `MaxBalanceModule`, `AtomicDvPSettlement`.

Success: each address page on `https://explorer.testnet.arc.io/address/<address>` shows a green "Contract Source Code Verified" tab.
If it fails: if `forge verify-contract` is rejected by the explorer API, use the explorer's "Verify & Publish" page with the standard JSON input (`forge verify-contract --show-standard-json-input` is not needed: `forge build --extra-output-files metadata` writes it under `contracts/out`). Verification is cosmetic for the demo: an unverified contract does not block any later step, but note which ones you could not verify.

## 9. Set the repository variables and the secret

The workflow `.github/workflows/sync-reconcile.yml` reads exactly these names:

| Name | Kind | Value | Where it comes from |
|---|---|---|---|
| `DATABASE_URL` | secret | Neon **direct** connection string of the `arc_runner` login (**not** the owner) | step 5a |
| `CHAIN_ID` | variable | `5042002` | fixed |
| `RPC_URLS` | variable | `https://rpc.testnet.arc.io` | fixed (if you ever use a keyed URL, set a **secret** `RPC_URLS` instead; the secret wins) |
| `TOKEN_ADDRESS` | variable | `token` | `contracts/deployments/5042002.json` |
| `SETTLEMENT_ADDRESS` | variable | `settlement` | `contracts/deployments/5042002.json` |
| `IDENTITY_REGISTRY_ADDRESS` | variable | `identityRegistry` | `contracts/deployments/5042002.json` |
| `ROLE_REGISTRY_ADDRESS` | variable | `roleRegistry` | `contracts/deployments/5042002.json` |
| `USDC_ADDRESS` | variable | `0x3600000000000000000000000000000000000000` | fixed |
| `NATIVE_TRANSFER_LOG_ADDRESS` | variable | `0xfffffffffffffffffffffffffffffffffffffffe` | fixed (testnet emits these logs; see top) |
| `MULTICALL3_ADDRESS` | variable | `0xcA11bde05977b3631167028862bE2a173976CA11` | fixed |
| `START_BLOCK` | variable | `deploymentBlock` | `contracts/deployments/5042002.json` |
| `FINALITY_DEPTH` | variable | `2` | a conservative choice, not a measured value |
| `LOG_RANGE_SIZE` | variable | `2000` | measured: in the probe a single `getLogs` over 2,000 blocks was accepted for both emitters with no refusal (`getLogsRequests` in `arc-testnet-probe.json`; the largest accepted range equals the largest tried, so this is a safe value, not a discovered limit). Lower it if the RPC ever refuses |
| `MAX_STALENESS_BLOCKS` | variable | `150000` | Arc Testnet's block time is about 0.5 s, so an hour is about 7,000 blocks. GitHub's scheduler has left gaps of about 7 hours between the hourly runs, so 150,000 (about 20 hours) tolerates late runs; a stopped schedule still closes the gate |

The workflow sets `DB_DRIVER=neon` itself.

```sh
gh secret set DATABASE_URL                         # prompts for the value (hidden); paste the arc_runner direct string (step 5a)
gh variable set CHAIN_ID --body 5042002
gh variable set RPC_URLS --body https://rpc.testnet.arc.io
gh variable set TOKEN_ADDRESS --body "$TOKEN_ADDRESS"
gh variable set SETTLEMENT_ADDRESS --body "$SETTLEMENT_ADDRESS"
gh variable set IDENTITY_REGISTRY_ADDRESS --body "$IDENTITY_REGISTRY_ADDRESS"
gh variable set ROLE_REGISTRY_ADDRESS --body "$ROLE_REGISTRY_ADDRESS"
gh variable set USDC_ADDRESS --body 0x3600000000000000000000000000000000000000
gh variable set NATIVE_TRANSFER_LOG_ADDRESS --body 0xfffffffffffffffffffffffffffffffffffffffe
gh variable set MULTICALL3_ADDRESS --body 0xcA11bde05977b3631167028862bE2a173976CA11
gh variable set START_BLOCK --body "$START_BLOCK"
gh variable set FINALITY_DEPTH --body 2
gh variable set LOG_RANGE_SIZE --body 2000
gh variable set MAX_STALENESS_BLOCKS --body 20000
```

Success: `gh variable list` shows the 13 variables and `gh secret list` shows `DATABASE_URL`.
If it fails: `gh` needs the `repo` scope (`gh auth refresh -s repo`). A mistyped address is caught by the runner's config validation on the first run (it names the key, never the value of `DATABASE_URL`). On Arc the runner refuses to start unless `USDC_ADDRESS`, `NATIVE_TRANSFER_LOG_ADDRESS` and `MULTICALL3_ADDRESS` are exactly the fixed values above, and it rejects the zero address for the four contract addresses.

## 10. Register the two investors (compliance officer)

`registerIdentity(address, (kycVerified, accreditedInvestor, country))`, called by the `officer` key. Country 840 must match `ALLOWED_COUNTRIES`.

```sh
for W in $ALICE $BOB; do
  cast send "$IDENTITY_REGISTRY_ADDRESS" "registerIdentity(address,(bool,bool,uint16))" "$W" "(true,true,840)" \
    --rpc-url $RPC --account officer --gas-price 20gwei
done
cast call "$IDENTITY_REGISTRY_ADDRESS" "isVerified(address)(bool)" "$ALICE" --rpc-url $RPC
cast call "$IDENTITY_REGISTRY_ADDRESS" "isVerified(address)(bool)" "$BOB" --rpc-url $RPC
```

Success: both sends print `status 1 (success)`; both calls print `true`.
If it fails: `NotComplianceOfficer` means the wrong `--account`. Do not retry blindly: read the revert name.

## 11. Mint tTBILL to alice (issuer admin)

1,000 tTBILL = `1000000000` base units (6 decimals).

```sh
cast send "$TOKEN_ADDRESS" "mint(address,uint256)" "$ALICE" 1000000000 --rpc-url $RPC --account issuer --gas-price 20gwei
cast call "$TOKEN_ADDRESS" "balanceOf(address)(uint256)" "$ALICE" --rpc-url $RPC
```

Success: `status 1 (success)`; the call prints `1000000000 [1e9]`.
If it fails: `NotIssuerAdmin`: wrong account. A compliance revert: alice is not registered (step 10).

## 12. Approvals

Alice approves the settlement contract for the tTBILL she sells (10 tTBILL = `10000000`); bob approves it for the USDC he pays (9.5 USDC = `9500000`, the 6-decimal ERC-20 interface of `0x3600…`).

```sh
cast send "$TOKEN_ADDRESS" "approve(address,uint256)" "$SETTLEMENT_ADDRESS" 10000000 --rpc-url $RPC --account alice --gas-price 20gwei
cast send 0x3600000000000000000000000000000000000000 "approve(address,uint256)" "$SETTLEMENT_ADDRESS" 9500000 --rpc-url $RPC --account bob --gas-price 20gwei
cast call "$TOKEN_ADDRESS" "allowance(address,address)(uint256)" "$ALICE" "$SETTLEMENT_ADDRESS" --rpc-url $RPC
cast call 0x3600000000000000000000000000000000000000 "allowance(address,address)(uint256)" "$BOB" "$SETTLEMENT_ADDRESS" --rpc-url $RPC
```

Success: both sends succeed; the allowances print `10000000` and `9500000`.
If it fails: bob's USDC balance must be at least 9.5 USDC for the swap later (`cast call 0x3600… "balanceOf(address)(uint256)" $BOB` must be ≥ `9500000`); top up from the faucet.

## 13. Settle the DvP (two signatures, then the transfer agent submits)

The ticket is the EIP-712 `Trade` of `AtomicDvPSettlement` (domain name `ArcTreasuryDvP`, version `1`, chain id, verifying contract = the settlement address). Both parties sign the same typed data; the `agent` key (transfer agent) submits both signatures.

```sh
W=$(mktemp -d)                                   # outside the repo; the ticket holds no secret
export DEADLINE=$(( $(date +%s) + 3600 ))
cat > "$W/trade.json" <<EOF
{
  "types": {
    "EIP712Domain": [
      {"name":"name","type":"string"},{"name":"version","type":"string"},
      {"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}
    ],
    "Trade": [
      {"name":"seller","type":"address"},{"name":"buyer","type":"address"},
      {"name":"tokenAmount","type":"uint256"},{"name":"usdcAmount","type":"uint256"},
      {"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint64"}
    ]
  },
  "primaryType": "Trade",
  "domain": {"name":"ArcTreasuryDvP","version":"1","chainId":5042002,"verifyingContract":"$SETTLEMENT_ADDRESS"},
  "message": {"seller":"$ALICE","buyer":"$BOB","tokenAmount":"10000000","usdcAmount":"9500000","nonce":"1","deadline":"$DEADLINE"}
}
EOF
SELLER_SIG=$(cast wallet sign --data --from-file "$W/trade.json" --account alice)
BUYER_SIG=$(cast wallet sign --data --from-file "$W/trade.json" --account bob)
echo "$SELLER_SIG"; echo "$BUYER_SIG"
cast send "$SETTLEMENT_ADDRESS" "settle((address,address,uint256,uint256,uint256,uint64),bytes,bytes)" \
  "($ALICE,$BOB,10000000,9500000,1,$DEADLINE)" "$SELLER_SIG" "$BUYER_SIG" \
  --rpc-url $RPC --account agent --gas-price 20gwei
```

`cast` prompts for the `alice`, `bob` and `agent` keystore passwords in turn. The deadline is one hour; sign and submit within it. The nonce is part of the settlement id: use a new nonce for every new trade.

Optional cross-check that your JSON matches the contract's own digest (nothing is signed or sent): `cast call "$SETTLEMENT_ADDRESS" "hashTrade((address,address,uint256,uint256,uint256,uint64))(bytes32)" "($ALICE,$BOB,10000000,9500000,1,$DEADLINE)" --rpc-url $RPC` prints the digest both signatures commit to.

Success: `status 1 (success)`. Then:

```sh
cast call "$TOKEN_ADDRESS" "balanceOf(address)(uint256)" "$BOB" --rpc-url $RPC            # 10000000
cast call "$TOKEN_ADDRESS" "balanceOf(address)(uint256)" "$ALICE" --rpc-url $RPC          # 990000000
```

Record the settlement transaction hash and open it on the explorer: it shows the tTBILL leg and the USDC leg.
If it fails: `InvalidSignature(addr)` names the party whose signature does not recover to them (wrong `--account`, or the JSON differs from the arguments to `settle`: the amounts, nonce and deadline must be identical in both). `Expired`: the deadline passed; regenerate the file. `NotTransferAgent`: wrong submitting account. `DeltaMismatch` or an allowance error: step 12 was not completed, or bob's USDC is below 9.5. A token revert about identity/compliance: step 10.

## 14. Run the indexer and reconciler locally against testnet first

```sh
read -rs DATABASE_URL && export DATABASE_URL        # paste the arc_runner string from step 5a (NOT the owner string of step 5)
export DB_DRIVER=neon CHAIN_ID=5042002 RPC_URLS=https://rpc.testnet.arc.io
export USDC_ADDRESS=0x3600000000000000000000000000000000000000 NATIVE_TRANSFER_LOG_ADDRESS=0xfffffffffffffffffffffffffffffffffffffffe
export MULTICALL3_ADDRESS=0xcA11bde05977b3631167028862bE2a173976CA11
export FINALITY_DEPTH=2 LOG_RANGE_SIZE=2000 MAX_STALENESS_BLOCKS=20000
pnpm runner run
pnpm runner gate
```

(`TOKEN_ADDRESS`, `SETTLEMENT_ADDRESS`, `IDENTITY_REGISTRY_ADDRESS`, `ROLE_REGISTRY_ADDRESS` and `START_BLOCK` are still exported from step 7; re-run that block in a new shell.)

Success: `run` prints `reconcile: MATCH at block <B> (snapshot <id>)` and exits 0; `gate` prints `gate: OPEN` and exits 0. **Note block `<B>` and the snapshot id.**
If it fails: exit 1 with `invalid configuration: KEY: …` names a missing or malformed variable. Exit 3 (`ERROR`) is a sync or RPC failure: once a checkpoint exists it records an `ERROR` snapshot at the latest checkpoint block, which closes the gate until the next good run (before the first checkpoint it says there is nothing to anchor one to). Re-run; if it persists check `RPC_URLS`, and if the output names a `ClassificationError` or `UnknownEventError` the indexer has halted on a transaction it cannot book: capture the output and stop (the fix is in code, the ledger is append-only). Exit 2 (`BREAK`) on a fresh deployment is a real finding: do not edit the database; capture the output and stop. Exit 4 means another run holds the chain lock: wait and re-run.
With `FINALITY_DEPTH=2` the very latest blocks are not indexed yet: if you just ran step 13, wait a few seconds and run again so the settlement is included before reading the result.

## 15. Check the ledger from Neon (optional)

In the Neon SQL editor: `select snapshot_id, status, block_number from recon_snapshots order by snapshot_id desc limit 3;` should show your `MATCH`. Capture it for the write-up.

## 16. Put the workflow file on the default branch

GitHub runs `schedule` triggers only from the repository's default branch, and `gh workflow run` can dispatch only a workflow file that exists there. The deployment record from step 7 must be on the branch too if you want it published.

```sh
git add contracts/deployments/5042002.json && git commit -m "docs: Arc Testnet deployment record"   # only if you want it in the repo
gh repo view --json defaultBranchRef --jq .defaultBranchRef.name       # note the name, usually main
git push origin slice-1:<default-branch>                              # or open a pull request and merge it
git ls-tree -r origin/<default-branch> --name-only | grep sync-reconcile.yml
```

Success: the last command prints `.github/workflows/sync-reconcile.yml`. If you keep `slice-1` as the working branch instead, change the default branch in the repository settings to `slice-1`.
If it fails: a rejected push means the default branch has history you do not have: fetch it and merge, or use a pull request.

## 17. Enable the workflow

```sh
gh workflow run sync-reconcile.yml
gh run watch
```

Success: the run finishes green; `pnpm runner gate` (locally) shows `gate: OPEN` and a new `MATCH` snapshot exists. The cron (`17 * * * *`) then asks for an hourly run; GitHub's scheduler is best-effort and often starts it hours late. Exit 4 is reported as a notice, not a failure.
If it fails: open the failing step's log (it prints only sanitised, line-oriented output). An empty `${{ vars.X }}` surfaces as `invalid configuration: X: missing`: set the variable (step 9). A `DATABASE_URL` pointing at the pooled host surfaces as lock or connection errors: replace the secret with the direct string.

## 18. The public demo on testnet: `simulate-break` and `resolve-break`

`simulate-break` posts a deliberately false, balanced `MANUAL` adjustment into the ledger (1 base unit of alice's tTBILL to `SUSPENSE`); the gate closes at once (a `MANUAL` entry is newer than the last `MATCH`), the next reconcile must `BREAK`; only an `ISSUER_ADMIN_ROLE` holder's signature reopens it. Use the shell from step 14.

```sh
pnpm runner simulate-break --holder "$ALICE" --amount 1
pnpm runner gate                 # expect: gate: CLOSED — ledger changed since last MATCH (manual entry <id>) (exit code 2)
pnpm runner run                  # expect: reconcile: BREAK ... (exit code 2)
pnpm runner gate                 # expect: gate: CLOSED ... (exit code 2)
```

Resolve with the **two-step signing flow** (nothing is written until step c):

```sh
W=$(mktemp -d)
SNAP=<snapshot id printed by the BREAK run>
NOTE="simulate-break of 1 base unit reversed after review"

# a. print the plan (stderr: READ IT) and the typed data (stdout); writes nothing
pnpm --silent runner resolve-break --snapshot "$SNAP" --note "$NOTE" --print-typed-data > "$W/resolution.json"

# b. sign with the issuer admin keystore (the key that holds ISSUER_ADMIN_ROLE)
SIG=$(cast wallet sign --data --from-file "$W/resolution.json" --account issuer)

# c. submit: the CLI re-prints the plan, checks on-chain that the signer holds ISSUER_ADMIN_ROLE, then writes the reversal and the resolution
pnpm runner resolve-break --snapshot "$SNAP" --note "$NOTE" --signature "$SIG"

pnpm runner run                  # expect: MATCH
pnpm runner gate                 # expect: gate: OPEN
```

Success: the BREAK run exits 2 and names alice (chain balance vs ledger one unit lower); `resolve-break` prints `resolve-break: resolution <id> for snapshot <SNAP> signed by <issuer address> (ISSUER_ADMIN_ROLE); reversing entry <id>`; the next `run` is `MATCH` (exit 0) and `gate` is `OPEN`.
If it fails: a signature that recovers to an address without `ISSUER_ADMIN_ROLE` is refused and nothing is written (sign again with `--account issuer`). If the ledger changed between steps a and c (for example the scheduled workflow ran and added a snapshot, or another adjustment was posted), the signature no longer matches: repeat from step a. While the BREAK is open each scheduled workflow run exits 2 and shows red: that is the demo. Resolve it before leaving the repository unattended. Never run `simulate-break` on mainnet (the CLI refuses it without an explicit flag; do not pass it).

## 19. The signing probe (one 1-wei transfer)

The read-only probe has already been run and its results are committed (spec §2 and `packages/runner/test/fixtures/arc-testnet-*.json`). The signing probe sends **one** native transfer of 1 wei (10^-18 USDC) and prints `eth_getBalance` and `balanceOf` for both parties before and after: this settles how a sub-micro-USDC balance change appears through the 6-decimal interface. (A third party's 1-wei transfer was observed in the read-only probe's stdout to emit a `0xffff…fffe` log of value 1; that observation is not recorded in the fixture, so it is not evidence yet: spec §2.)

Use a throwaway account that holds only a little faucet USDC, never one of the role keys:

```sh
cast wallet new ~/.foundry/keystores probe        # note the printed address, then fund it from the faucet (step 3)
export PROBE_PRIVATE_KEY=$(cast wallet decrypt-keystore probe | awk '{print $NF}')   # prompts for the keystore password
export PROBE_RECIPIENT=$BOB                        # any address other than the sender
OUT=$(mktemp -d)                                   # outside the repository
pnpm probe -- --sign | tee "$OUT/probe-sign-output.txt"   # sends exactly one transaction; asks nothing else
unset PROBE_PRIVATE_KEY
```

The key reaches the script only through the `PROBE_PRIVATE_KEY` environment variable of this shell (command substitution: it is not part of any command line and not written to history). The script refuses to run without it, refuses any chain id other than 5042002, prints the sender address and sends no other transaction. The output file is in the temporary directory printed by `echo "$OUT"` (it holds addresses and balances, no key); copy it out and delete the directory when done.

Success: the output ends with the receipt (`status success`) and shows, for sender and recipient, native, ERC-20, `native/10^12`, `native%10^12` and whether `erc20 == floor(native/10^12)`. Note whether the receipt contains a `0xffff…fffe` log for the 1-wei transfer.
If it fails: `PROBE_PRIVATE_KEY is not set`: the export did not run (wrong keystore password). `insufficient funds`: fund the probe account.

---

## What to send back

1. `contracts/deployments/5042002.json` (deployed addresses and `deploymentBlock`).
2. The block number and snapshot id of the **first `MATCH`** snapshot (step 14), and the explorer link of the settlement transaction (step 13).
3. The `simulate-break` / `resolve-break` transcript from step 18 (the terminal output, including the `BREAK` diff, the printed plan, the resolution line and the final `MATCH`/`OPEN`).
4. The signing-probe output from step 19 (`$OUT/probe-sign-output.txt`).
5. A list of the contracts you could not verify on the explorer (step 8), if any.

## Do not

- **Do not deploy to mainnet from this checklist.** Mainnet needs its own pre-flight (a Safe, a 48-hour timelock, the `tTBILL-DEMO` symbol) that is not covered here.
- **Do not reuse testnet keys** for mainnet or for anything else; they have been typed into prompts and shown on screens during this procedure.
- **Do not put any private key or `DATABASE_URL` in a file under the repository** (not in `.env`, a script or a note); the tree must not contain either. Keys stay in the Foundry keystore, the connection string in the GitHub secret and your shell's memory.
- Do not pass a private key as a command-line argument (`--private-key`): it lands in shell history and in the process list. Use `--account`.
- Do not edit the database by hand to clear a `BREAK`; resolve it with `resolve-break`.
- Do not describe the token as backed, redeemable or offered: it is an unbacked demo token on a test network.
