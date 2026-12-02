#!/usr/bin/env bash
# Plumbline on Arc Testnet: operator onboarding in one script.
#
#   scripts/testnet.sh wallets   create the eight keystores (idempotent) and print their addresses
#   scripts/testnet.sh fund      share the funder's faucet USDC out to the role wallets
#   scripts/testnet.sh deploy    deploy the contracts, then verify() and write the deployment record
#   scripts/testnet.sh seed      register alice and bob, mint tTBILL to alice
#   scripts/testnet.sh trade     approvals, two EIP-712 signatures, one DvP settlement
#   scripts/testnet.sh env       print the exports the runner needs (no secrets)
#   scripts/testnet.sh site      write site/assets/deployment.js from the deployment record
#
# TESTNET ONLY. The script refuses any chain id other than 5042002.
#
# Keys: generated straight into Foundry keystores named plumbline-<role>; no key is ever printed
# or passed on a command line. This script is non-interactive, so the keystores share one random
# password kept in a mode-600 file outside the repository. That is weaker than the per-key hidden
# prompt of docs/TESTNET_CHECKLIST.md and acceptable only because these keys hold testnet funds.
# Never reuse them anywhere else.
set -euo pipefail

CHAIN_ID=5042002
RPC="${RPC:-https://rpc.testnet.arc.io}"
EXPLORER="https://explorer.testnet.arc.io"
USDC=0x3600000000000000000000000000000000000000
KEYSTORES="${KEYSTORES:-$HOME/.foundry/keystores}"
PASS_FILE="${PLUMBLINE_PASS_FILE:-$HOME/.foundry/plumbline-testnet.pass}"
ROLES=(deployer admin issuer agent officer alice bob funder)
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RECORD="$ROOT/contracts/deployments/$CHAIN_ID.json"

TOKEN_NAME="${TOKEN_NAME:-Plumbline Demo T-Bill (unbacked, testnet)}"
TOKEN_SYMBOL="${TOKEN_SYMBOL:-tTBILL}"
MINT_AMOUNT="${MINT_AMOUNT:-1000000000}"     # 1,000 tTBILL (6 decimals)
TOKEN_AMOUNT="${TOKEN_AMOUNT:-10000000}"     # 10 tTBILL
USDC_AMOUNT="${USDC_AMOUNT:-9500000}"        # 9.5 USDC (6-decimal ERC-20 view)

die() { echo "testnet.sh: $*" >&2; exit 1; }
addr() { cast wallet address --account "plumbline-$1" --password-file "$PASS_FILE"; }
key() { echo --account "plumbline-$1" --password-file "$PASS_FILE"; }
field() { jq -er ".$1" "$RECORD"; }

check_chain() {
  local got; got=$(cast chain-id --rpc-url "$RPC")
  [ "$got" = "$CHAIN_ID" ] || die "RPC $RPC reports chain id $got, expected $CHAIN_ID (Arc Testnet)"
}

# Arc's base fee is 20 gwei and nodes suggest a 5 gwei tip. Both are set explicitly (an EIP-1559
# transaction with only a fee cap lets the client pick a tip, which can exceed the cap and is refused).
MAX_FEE="${MAX_FEE:-60gwei}"
TIP="${TIP:-5gwei}"
fees() { echo --gas-price "$MAX_FEE" --priority-gas-price "$TIP"; }

send() { # send <role> <to> <sig> [args...]
  local role=$1; shift
  cast send "$@" --rpc-url "$RPC" $(key "$role") $(fees) --json | jq -r '"  tx \(.transactionHash) status \(.status)"'
}

cmd_wallets() {
  mkdir -p "$KEYSTORES"
  if [ ! -f "$PASS_FILE" ]; then (umask 077; openssl rand -hex 24 > "$PASS_FILE"); fi
  chmod 600 "$PASS_FILE"
  for r in "${ROLES[@]}"; do
    [ -f "$KEYSTORES/plumbline-$r" ] || cast wallet new "$KEYSTORES" "plumbline-$r" --unsafe-password "$(cat "$PASS_FILE")" > /dev/null
    printf '%-9s %s\n' "$r" "$(addr "$r")"
  done
}

cmd_fund() {
  check_chain
  local funder; funder=$(addr funder)
  echo "funder $funder holds $(cast balance "$funder" --rpc-url "$RPC" --ether) USDC (native view)"
  # role:amount in USDC. bob also pays the USDC leg of the trade.
  local plan=(deployer:${FUND_DEPLOYER:-2} admin:0.2 issuer:0.3 agent:0.5 officer:0.3 alice:0.3 bob:${FUND_BOB:-10.3})
  for item in "${plan[@]}"; do
    local r=${item%%:*} amt=${item##*:}
    echo "$r <- $amt USDC"
    cast send "$(addr "$r")" --value "${amt}ether" --rpc-url "$RPC" $(key funder) $(fees) --json \
      | jq -r '"  tx \(.transactionHash) status \(.status)"'
  done
  for r in "${ROLES[@]}"; do printf '%-9s %s\n' "$r" "$(cast balance "$(addr "$r")" --rpc-url "$RPC" --ether)"; done
}

cmd_deploy() {
  check_chain
  [ ! -f "$RECORD" ] || die "$RECORD already exists: this chain already has a verified deployment record"
  cd "$ROOT/contracts"
  export EXPECTED_CHAIN_ID=$CHAIN_ID USDC_ADDRESS=$USDC TOKEN_NAME TOKEN_SYMBOL
  export ADMIN_SAFE; ADMIN_SAFE=$(addr admin)
  export ISSUER_ADMIN; ISSUER_ADMIN=$(addr issuer)
  export TRANSFER_AGENT; TRANSFER_AGENT=$(addr agent)
  export COMPLIANCE_OFFICER; COMPLIANCE_OFFICER=$(addr officer)
  export TIMELOCK_DELAY=300 ADMIN_TRANSFER_DELAY=600
  export ALLOWED_COUNTRIES=840 MAX_HOLDERS=1000 MAX_BALANCE=1000000000000000000000000000000
  forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --broadcast --slow \
    $(key deployer) --sender "$(addr deployer)" --with-gas-price "$MAX_FEE" --priority-gas-price "$TIP"
  echo "== verify(): read-only checks against the live chain, then the record is written"
  forge script script/Deploy.s.sol:Deploy --sig "verify()" --rpc-url "$RPC"
  cat "$RECORD"
}

cmd_seed() {
  check_chain
  local reg token alice bob
  reg=$(field identityRegistry); token=$(field token); alice=$(addr alice); bob=$(addr bob)
  for w in "$alice" "$bob"; do
    if [ "$(cast call "$reg" 'isVerified(address)(bool)' "$w" --rpc-url "$RPC")" = true ]; then
      echo "already verified: $w"
    else
      echo "register $w (compliance officer)"
      send officer "$reg" 'registerIdentity(address,(bool,bool,uint16))' "$w" '(true,true,840)'
    fi
  done
  echo "mint $MINT_AMOUNT base units to alice (issuer admin)"
  send issuer "$token" 'mint(address,uint256)' "$alice" "$MINT_AMOUNT"
  echo "alice tTBILL: $(cast call "$token" 'balanceOf(address)(uint256)' "$alice" --rpc-url "$RPC")"
}

cmd_trade() {
  check_chain
  local token settlement alice bob nonce deadline work
  token=$(field token); settlement=$(field settlement); alice=$(addr alice); bob=$(addr bob)
  nonce=${NONCE:-$(date +%s)}; deadline=$(( $(date +%s) + 3600 ))
  work=$(mktemp -d)
  echo "approvals: alice $TOKEN_AMOUNT tTBILL, bob $USDC_AMOUNT USDC"
  send alice "$token" 'approve(address,uint256)' "$settlement" "$TOKEN_AMOUNT"
  send bob "$USDC" 'approve(address,uint256)' "$settlement" "$USDC_AMOUNT"
  cat > "$work/trade.json" <<EOF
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
  "domain": {"name":"ArcTreasuryDvP","version":"1","chainId":$CHAIN_ID,"verifyingContract":"$settlement"},
  "message": {"seller":"$alice","buyer":"$bob","tokenAmount":"$TOKEN_AMOUNT","usdcAmount":"$USDC_AMOUNT","nonce":"$nonce","deadline":"$deadline"}
}
EOF
  local seller_sig buyer_sig
  seller_sig=$(cast wallet sign --data --from-file "$work/trade.json" $(key alice))
  buyer_sig=$(cast wallet sign --data --from-file "$work/trade.json" $(key bob))
  echo "settle (transfer agent submits both signatures), nonce $nonce"
  send agent "$settlement" 'settle((address,address,uint256,uint256,uint256,uint64),bytes,bytes)' \
    "($alice,$bob,$TOKEN_AMOUNT,$USDC_AMOUNT,$nonce,$deadline)" "$seller_sig" "$buyer_sig"
  rm -rf "$work"
  echo "alice tTBILL: $(cast call "$token" 'balanceOf(address)(uint256)' "$alice" --rpc-url "$RPC")"
  echo "bob   tTBILL: $(cast call "$token" 'balanceOf(address)(uint256)' "$bob" --rpc-url "$RPC")"
}

cmd_env() {
  cat <<EOF
export CHAIN_ID=$CHAIN_ID RPC_URLS=$RPC
export TOKEN_ADDRESS=$(field token) SETTLEMENT_ADDRESS=$(field settlement)
export IDENTITY_REGISTRY_ADDRESS=$(field identityRegistry) ROLE_REGISTRY_ADDRESS=$(field roleRegistry)
export USDC_ADDRESS=$USDC NATIVE_TRANSFER_LOG_ADDRESS=0xfffffffffffffffffffffffffffffffffffffffe
export MULTICALL3_ADDRESS=0xcA11bde05977b3631167028862bE2a173976CA11
export START_BLOCK=$(field deploymentBlock) FINALITY_DEPTH=2 LOG_RANGE_SIZE=2000 MAX_STALENESS_BLOCKS=20000
EOF
}

cmd_site() {
  local facts="${SITE_FACTS:-[]}"
  jq --arg explorer "$EXPLORER" --argjson chain "$CHAIN_ID" --argjson facts "$facts" '{
      chainId: $chain, explorer: $explorer, deploymentBlock: .deploymentBlock,
      contracts: [["Token (tTBILL)", .token], ["DvP settlement", .settlement], ["Role registry", .roleRegistry],
                  ["Identity registry", .identityRegistry], ["Compliance engine", .compliance],
                  ["Jurisdiction module", .jurisdictionModule], ["Max holders module", .maxHoldersModule],
                  ["Max balance module", .maxBalanceModule], ["Timelock", .timelock]],
      facts: $facts }' "$RECORD" \
    | { printf '/* global window */\n// Generated by scripts/testnet.sh site from contracts/deployments/%s.json. Public addresses only.\nwindow.PLUMBLINE_DEPLOYMENT = ' "$CHAIN_ID"; cat; printf ';\n'; } \
    > "$ROOT/site/assets/deployment.js"
  echo "wrote site/assets/deployment.js"
}

case "${1:-}" in
  wallets|fund|deploy|seed|trade|env|site) "cmd_$1" ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
