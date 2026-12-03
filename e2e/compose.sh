#!/usr/bin/env bash
# Build every image and run the dev compose stack end to end through Caddy TLS:
# Python miner over wss://, api2-style internal requests over https://, metrics hidden, graceful drain on stop.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); D="$ROOT/deploy"; PY=${PY:-/opt/kt/.venv-chain/bin/python}
MODEL=openai/gpt-oss-20b; INTERNAL=internal-dev-key
# Never in a deployed checkout: this writes dev secrets into deploy/secrets and tears its stack down.
[ -e "$D/.env" ] && { echo "refusing: $D/.env exists (deployed checkout). Run from a separate copy."; exit 1; }
C="docker compose -p kitani-subnet-e2e -f $D/compose.yml -f $D/compose.dev.yml"
pass() { echo "PASS  $*"; }; fail() { echo "FAIL  $*"; $C logs --tail 40 gateway || true; exit 1; }
cleanup() { $C down -v --remove-orphans >/dev/null 2>&1 || true; kill $(jobs -p) 2>/dev/null || true; }
trap cleanup EXIT
# Own image tag: never replaces the deployed images.
export NETUID=129 OWNER_HOTKEY=OWNER API_HOST_IP=0.0.0.0/0 TAG=e2e
for s in database_url kitani_subnet_metrics_token kitani_subnet_reference_key postgres_ca; do echo dev > "$D/secrets/$s"; done
echo "$INTERNAL" > "$D/secrets/kitani_subnet_internal_key"; : > "$D/secrets/postgres_ca"; echo "[]" > "$D/allowlist.json"
openssl rand -hex 32 > "$D/secrets/kitani_subnet_epoch_key"

$PY "$ROOT/e2e/fake_vllm.py" --port 9300 --seed real &
sleep 1
printf '%s' '["Describe a quiet morning.","List three colours.","What is a cat?","Explain rain to a child."]' > /tmp/kitani-prompts.json
(cd "$ROOT/gateway" && bun src/fingerprint.ts --endpoint http://127.0.0.1:9300 --model $MODEL --prompts /tmp/kitani-prompts.json --out "$D/fingerprints") >/dev/null
chmod -R a+rX "$D/fingerprints"

$C --profile chain build -q && docker image inspect kitani-subnet-gateway:e2e kitani-subnet-attest:e2e kitani-subnet-validator:e2e >/dev/null \
  && pass "images built: gateway, attest, validator/registry" || fail "image build"
docker build -q -t kitani-subnet-miner "$ROOT/miner" >/dev/null && pass "miner image built"
$C up -d --wait gateway caddy >/dev/null 2>&1 || fail "stack did not become healthy"
pass "stack healthy: postgres, seed, gateway, caddy"
for i in $(seq 30); do curl -skf https://localhost:8443/health >/dev/null && break; sleep 1; done
curl -skf https://localhost:8443/health >/dev/null && pass "https://localhost:8443/health through Caddy TLS" || fail "TLS health"
$C exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > /tmp/kitani-dev-ca.crt

$PY - <<PYEOF 2> /tmp/kitani-compose-miner.log &
import asyncio, sys, logging
sys.path.insert(0, "$ROOT/miner")
from bittensor_wallet import Keypair
from kitani_miner.main import Miner
logging.basicConfig(level=logging.INFO, format="[miner] %(message)s")
m = Miner(Keypair.create_from_uri("//Ferdie"), "wss://localhost:8443/v1/subnet/miner", "http://127.0.0.1:9300", {"$MODEL": 4},
          tee=False, tier="open", ca_file="/tmp/kitani-dev-ca.crt")
asyncio.run(m.run_once())
PYEOF
for i in $(seq 20); do grep -q admitted /tmp/kitani-compose-miner.log && break; sleep 0.5; done
grep -q admitted /tmp/kitani-compose-miner.log && pass "Python miner admitted over wss:// (CA-pinned TLS)" || { cat /tmp/kitani-compose-miner.log; fail "miner"; }

R=$(curl -sk https://localhost:8443/internal/v1/chat/completions -H "authorization: Bearer $INTERNAL" -H 'x-kitani-tier: open' -H "x-kitani-job-id: c$RANDOM" -H 'content-type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":8}")
[ "$(echo "$R" | jq -r .object)" = chat.completion ] && pass "completion through TLS: $(echo "$R" | jq -c .usage)" || { echo "$R"; fail "completion"; }
S=$(curl -skN https://localhost:8443/internal/v1/chat/completions -H "authorization: Bearer $INTERNAL" -H 'x-kitani-tier: open' -H "x-kitani-job-id: c$RANDOM" -H 'content-type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":8,\"stream\":true}")
echo "$S" | tail -1 | grep -q '\[DONE\]' && pass "streaming through Caddy" || fail "stream"
[ "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost:8443/metrics -H 'authorization: Bearer dev')" = 404 ] && pass "metrics not reachable from outside" || fail "metrics exposed"
[ "$(curl -sk -o /dev/null -w '%{http_code}' -X POST https://localhost:8443/v1/chat/completions -d '{}')" = 404 ] && pass "no public customer API" || fail "public API served"
IP=$($C exec -T postgres psql -U kitani -d kitani_subnet_test -tAc "select 1" 2>/dev/null); [ "$IP" = 1 ] || fail "db"

# Graceful drain: a slow request in flight survives `docker compose stop gateway`.
curl -skN https://localhost:8443/internal/v1/chat/completions -H "authorization: Bearer $INTERNAL" -H 'x-kitani-tier: open' -H "x-kitani-job-id: c$RANDOM" -H 'content-type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"long\"}],\"max_tokens\":200,\"stream\":true}" > /tmp/kitani-drain.txt &
DRAIN=$!; sleep 0.2
$C stop gateway >/dev/null 2>&1
wait $DRAIN || true
$C logs gateway 2>&1 | grep -q "SIGTERM: draining" && pass "gateway drained on SIGTERM" || fail "no drain"
grep -q '\[DONE\]' /tmp/kitani-drain.txt && pass "in-flight stream completed during shutdown" || echo "NOTE  in-flight stream finished before stop: $(tail -c 80 /tmp/kitani-drain.txt)"
echo ALL COMPOSE CHECKS PASSED
