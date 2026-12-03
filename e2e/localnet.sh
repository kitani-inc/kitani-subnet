#!/usr/bin/env bash
# Full chain test: localnet subnet, real metagraph registry, gateway, miners, validator set_weights.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); PY=${PY:-/opt/kt/.venv-chain/bin/python}
CFG=$($PY "$ROOT/e2e/localnet_setup.py")
echo "subnet: $CFG"
NETUID=$(echo "$CFG" | jq .netuid)
$PY -c "import sys;sys.argv=['r','--network','ws://127.0.0.1:9944','--netuid','$NETUID','--port','8192'];sys.path.insert(0,'$ROOT/validator');from kitani_validator.registry import main;main()" &
REG=$!; trap 'kill $REG $(jobs -p) 2>/dev/null || true' EXIT
for i in $(seq 30); do curl -fs localhost:8192/health >/dev/null && break; sleep 1; done
LOG=$(mktemp)
NETUID=$NETUID KITANI_SUBNET_REGISTRY=on KITANI_SUBNET_REGISTRY_URL=http://127.0.0.1:8192 HONEST=bob CHEAT=charlie UNREGISTERED=dave \
  OWNER_HOTKEY=$(echo "$CFG" | jq -r .owner) EPOCH_BLOCKS=5 HOLD=200 "$ROOT/e2e/run.sh" > "$LOG" 2>&1 &
for i in $(seq 120); do grep -q "holding for" "$LOG" && break; grep -q FAIL "$LOG" && break; sleep 1; done
grep -E "PASS|FAIL" "$LOG"
grep -q FAIL "$LOG" && { cat "$LOG"; exit 1; }
PUB=$(grep -o 'epoch_pubkey=[0-9a-f]*' "$LOG" | cut -d= -f2)
echo "waiting for the gateway epoch (60s) to close..."; sleep 65
$PY "$ROOT/e2e/localnet_validate.py" "$ROOT/validator" "$CFG" http://127.0.0.1:8190 "$PUB" 5
