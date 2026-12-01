#!/usr/bin/env bash
# One-command local demo: a real DvP is indexed and reconciled, a controlled off-chain discrepancy is
# injected, the reconciler detects it and the gate closes, and only a resolution signed by the
# ISSUER_ADMIN_ROLE holder reopens it. Every runner step goes through the CLI (`pnpm runner ...`).
#
# Prerequisites: docker (compose v2), foundry (anvil, forge, cast), node 22+, pnpm.
# Starts Postgres with `docker compose` (left running), Anvil on a free port (always stopped on exit),
# and uses a database of its own, dropped on exit. Never touches a remote chain or database.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Nothing is inherited from the caller's environment: every variable the CLI or demo-setup reads is
# cleared here and set explicitly below (an inherited NATIVE_TRANSFER_LOG_ADDRESS, RPC_URLS or
# DATABASE_URL would otherwise point the demo at something else).
unset CHAIN_ID RPC_URL RPC_URLS DATABASE_URL DB_DRIVER START_BLOCK FINALITY_DEPTH LOG_RANGE_SIZE \
  MAX_STALENESS_BLOCKS TOKEN_ADDRESS SETTLEMENT_ADDRESS IDENTITY_REGISTRY_ADDRESS ROLE_REGISTRY_ADDRESS \
  USDC_ADDRESS NATIVE_TRANSFER_LOG_ADDRESS MULTICALL3_ADDRESS DEMO_ADMIN_DATABASE_URL GITHUB_RUN_ID GITHUB_RUN_ATTEMPT

# PUBLIC TEST KEYS: Anvil's well-known default accounts (mnemonic "test test ... junk"). They are
# published in Foundry's docs and hold value on no real network. Never use them anywhere else.
ISSUER_TEST_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a   # account #2: ISSUER_ADMIN_ROLE
OUTSIDER_TEST_KEY=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97 # account #8: no role
ALICE=0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc                                     # account #5

ADMIN_URL="postgres://arc:arc_local_dev@127.0.0.1:5433/arc_treasury"
DB="demo_$(date +%s)_${RANDOM}"
WORK="$(mktemp -d)"
ANVIL_PID=""
DB_CREATED=""

setup() { pnpm --silent -F @arc-dvp/runner exec tsx scripts/demo-setup.ts "$@"; }

cleanup() {
  # Silent: the last line the demo prints must be the final gate line.
  if [ -n "$ANVIL_PID" ]; then kill "$ANVIL_PID" >/dev/null 2>&1 || true; wait "$ANVIL_PID" 2>/dev/null || true; fi
  if [ -n "$DB_CREATED" ]; then DEMO_ADMIN_DATABASE_URL="$ADMIN_URL" setup drop-db "$DB" >/dev/null 2>&1 || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

N=0
step() { N=$((N + 1)); printf '\n== %d. %s\n' "$N" "$1"; }
# Prints arguments for display, double-quoting those that contain spaces.
shown() { local out="" a; for a in "$@"; do case "$a" in *" "*) out+="\"$a\" " ;; *) out+="$a " ;; esac; done; echo "${out% }"; }
# runner WANT ARGS...: prints the command, runs it through the CLI, and fails the demo unless the exit code
# is WANT. Non-zero expected codes are acknowledged after the output.
runner() {
  local want="$1"; shift
  echo "\$ pnpm runner $(shown "$@")"
  local got=0
  pnpm --silent runner "$@" || got=$?
  if [ "$got" -ne "$want" ]; then echo "demo: expected exit code $want, got $got" >&2; exit 1; fi
  if [ "$want" -ne 0 ]; then echo "(exit code $got, as expected)"; fi
}

for tool in docker anvil forge cast node pnpm; do
  command -v "$tool" >/dev/null || { echo "demo: $tool is required (docker, foundry, node 22+, pnpm)" >&2; exit 1; }
done
[ -d node_modules ] || pnpm install --frozen-lockfile

step "Start PostgreSQL (docker compose) and wait until healthy; create database $DB"
echo "\$ docker compose up -d --wait postgres"
docker compose up -d --wait postgres
DB_CREATED=1 # set first: if the migration fails after CREATE DATABASE, cleanup still drops it
DEMO_ADMIN_DATABASE_URL="$ADMIN_URL" setup create-db "$DB"

step "Start Anvil on a free port"
PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
CHAIN_ID=$((3100000 + RANDOM))
echo "\$ anvil --port $PORT --chain-id $CHAIN_ID --silent &"
anvil --port "$PORT" --chain-id "$CHAIN_ID" --silent &
ANVIL_PID=$!
RPC_URL="http://127.0.0.1:$PORT"
for _ in $(seq 1 100); do cast chain-id --rpc-url "$RPC_URL" >/dev/null 2>&1 && break; sleep 0.1; done
echo "anvil ready at $RPC_URL (chain id $(cast chain-id --rpc-url "$RPC_URL"))"

step "Deploy MockUSDC, Multicall3 and the stack (forge script script/Deploy.s.sol --broadcast), then verify() the record"
echo "\$ (cd contracts && forge build)"
(cd contracts && forge build >/dev/null)
echo "\$ (cd contracts && forge script script/Deploy.s.sol --broadcast ... && forge script script/Deploy.s.sol --sig \"verify()\" --rpc-url $RPC_URL)"
export RPC_URL CHAIN_ID
DEPLOY_ENV="$(setup deploy)"
eval "$DEPLOY_ENV"
export RPC_URLS="$RPC_URL" DATABASE_URL="postgres://arc:arc_local_dev@127.0.0.1:5433/$DB" DB_DRIVER=pg
export FINALITY_DEPTH=0 LOG_RANGE_SIZE=1000 MAX_STALENESS_BLOCKS=100
echo "token $TOKEN_ADDRESS, settlement $SETTLEMENT_ADDRESS, role registry $ROLE_REGISTRY_ADDRESS, deployed at block $START_BLOCK"

step "Register alice and bob, mint 1,000,000 tTBILL to alice, DvP 1,000 tTBILL for 995 USDC"
setup seed

step "Index and reconcile: expect MATCH"
runner 0 run

step "Gate: expect OPEN"
runner 0 gate

step "Inject a controlled off-chain discrepancy: 1 base unit of alice's ledger balance to SUSPENSE"
runner 0 simulate-break --holder "$ALICE" --amount 1

step "Gate: expect CLOSED at once, before any reconcile (a MANUAL entry is newer than the last MATCH)"
runner 2 gate

step "Index and reconcile: expect BREAK (exit 2) naming alice, ledger one unit below chain"
runner 2 run

step "Gate: expect CLOSED"
runner 2 gate

step "Run again (as the hourly job would): a second BREAK snapshot"
echo "\$ pnpm runner run"
got=0
OUT="$(pnpm --silent runner run)" || got=$?
echo "$OUT"
[ "$got" -eq 2 ] || { echo "demo: expected exit code 2, got $got" >&2; exit 1; }
echo "(exit code $got, as expected)"
SNAPSHOT="$(echo "$OUT" | sed -n 's/^reconcile: BREAK at block [0-9]* (snapshot \([0-9]*\))$/\1/p')"
[ -n "$SNAPSHOT" ] || { echo "demo: could not read the BREAK snapshot id" >&2; exit 1; }
NOTE="simulate-break of 1 base unit reversed after review"

step "Print the plan (stderr) and the EIP-712 typed data to sign (stdout) for snapshot $SNAPSHOT; writes nothing"
echo "\$ pnpm runner resolve-break --snapshot $SNAPSHOT --note \"$NOTE\" --print-typed-data > typed-data.json"
pnpm --silent runner resolve-break --snapshot "$SNAPSHOT" --note "$NOTE" --print-typed-data > "$WORK/typed-data.json"
cat "$WORK/typed-data.json"

step "Sign with a key WITHOUT ISSUER_ADMIN_ROLE (Anvil public test key #8): expect rejection, nothing written"
echo "\$ cast wallet sign --data --from-file typed-data.json --private-key <anvil-public-test-key-8>"
BAD_SIG="$(cast wallet sign --data --from-file "$WORK/typed-data.json" --private-key "$OUTSIDER_TEST_KEY")"
runner 1 resolve-break --snapshot "$SNAPSHOT" --note "$NOTE" --signature "$BAD_SIG"

step "Sign with the issuer admin key (Anvil public test key #2, ISSUER_ADMIN_ROLE) and submit"
echo "\$ cast wallet sign --data --from-file typed-data.json --private-key <anvil-public-test-key-2>"
SIG="$(cast wallet sign --data --from-file "$WORK/typed-data.json" --private-key "$ISSUER_TEST_KEY")"
runner 0 resolve-break --snapshot "$SNAPSHOT" --note "$NOTE" --signature "$SIG"

step "Index and reconcile: expect MATCH (the reversal restored alice's ledger balance)"
runner 0 run

step "Gate: expect OPEN"
runner 0 gate
