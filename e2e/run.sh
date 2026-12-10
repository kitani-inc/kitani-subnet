#!/usr/bin/env bash
# End-to-end on one box: fake vLLM x2, gateway (dev mode: TEE off), Python miners, test DB.
# With API2_DIR set, also drives api2's real completion handler against this gateway (e2e/api2_bridge.ts).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PY=${PY:-/opt/kt/.venv-chain/bin/python}
# Test database: kitani_subnet_test (minimal stand-in schema), or with API2_DIR the kitani_api2_test database.
DB=${TEST_DATABASE_URL:?set TEST_DATABASE_URL to a test database}
WORK=$(mktemp -d); trap 'pkill -P $$ 2>/dev/null; kill $(jobs -p) 2>/dev/null; pkill -f "bun src/server.ts" 2>/dev/null; rm -rf "$WORK"; true' EXIT
MODEL=openai/gpt-oss-20b; INTERNAL=internal-e2e-key
pass() { echo "PASS  $*"; }; fail() { echo "FAIL  $*"; exit 1; }

$PY "$ROOT/e2e/fake_vllm.py" --port 9100 --seed real & $PY "$ROOT/e2e/fake_vllm.py" --port 9101 --seed cheap &
sleep 1
printf '%s' '["Describe a quiet morning.","List three colours.","What is a cat?","Explain rain to a child."]' > "$WORK/prompts.json"
(cd "$ROOT/gateway" && bun src/fingerprint.ts --endpoint http://127.0.0.1:9100 --model $MODEL --prompts "$WORK/prompts.json" --out "$WORK/fp")

if [ -n "${API2_DIR:-}" ]; then
psql "$DB" -q <<SQL
INSERT INTO providers(id,slug,name,created_at) VALUES('p_e2e','e2e','E2E','now') ON CONFLICT DO NOTHING;
INSERT INTO models(id,display_name,source_model,family,parameter_count,modalities_json,context_length,minimum_output_tps,status,launched_by_provider_id,created_at)
  VALUES('$MODEL','gpt-oss 20B','$MODEL','gpt-oss',20,'[]',32768,0,'approved','p_e2e','now') ON CONFLICT DO NOTHING;
SQL
else
psql "$DB" -q -f "$ROOT/gateway/tests/api-schema.sql"
psql "$DB" -q -c "INSERT INTO models(id,context_length) VALUES('$MODEL',32768) ON CONFLICT DO NOTHING"
fi

for schema in gateway/schema/{100-subnet,101-subnet-zdr,104-coldkey-zdr}.sql \
              provider/schema/{103-provider,104-provider-coldkeys,105-sumsub}.sql gateway/schema/106-verified-capacity.sql provider/schema/107-legacy-identity.sql provider/schema/108-kyc-sessions.sql provider/schema/110-kyc-handoffs.sql provider/schema/111-fraud-events.sql; do
  psql "$DB" -Xq -v ON_ERROR_STOP=1 -f "$ROOT/$schema"
done

export DATABASE_URL=$DB KITANI_SUBNET_INTERNAL_KEY=$INTERNAL KITANI_SUBNET_TEE=off KITANI_SUBNET_REGISTRY=${KITANI_SUBNET_REGISTRY:-off} PORT=8190 \
  KITANI_SUBNET_EPOCH_KEY=$(printf '22%.0s' {1..32}) KITANI_SUBNET_FINGERPRINTS="$WORK/fp" KITANI_SUBNET_LIVENESS_SECONDS=3 KITANI_SUBNET_OPEN_TIER=1 \
  KITANI_SUBNET_OWNER_HOTKEY=${OWNER_HOTKEY:-OWNER} KITANI_SUBNET_EPOCH_BLOCKS=${EPOCH_BLOCKS:-5} KITANI_SUBNET_NETUID=${NETUID:-129}
ss -ltn | grep -q ":8190 " && fail "port 8190 already in use (stale gateway?)"
(cd "$ROOT/gateway" && exec bun src/server.ts > "$WORK/gateway.log" 2>&1) &
for i in $(seq 30); do curl -fs localhost:8190/health >/dev/null && break; sleep 0.5; done

miner() { # name upstream [tier]
  $PY - "$@" <<PYEOF &
import asyncio, sys, logging
sys.path.insert(0, "$ROOT/miner")
from bittensor_wallet import Keypair
from kitani_miner.main import Miner
logging.basicConfig(level=logging.INFO, format=f"[{sys.argv[1]}] %(message)s")
kp = Keypair.create_from_uri("//" + sys.argv[1].capitalize())
tier = sys.argv[3] if len(sys.argv) > 3 else "private"
m = Miner(kp, "ws://127.0.0.1:8190/v1/subnet/miner", sys.argv[2], {"$MODEL": 4}, tee=False, tier=tier)
asyncio.run(m.run_once())
PYEOF
}
HONEST=${HONEST:-alice}; CHEAT=${CHEAT:-bob}
miner $HONEST http://127.0.0.1:9100 2> "$WORK/honest.log"
miner $CHEAT http://127.0.0.1:9101 2> "$WORK/cheat.log"
[ -n "${UNREGISTERED:-}" ] && miner $UNREGISTERED http://127.0.0.1:9100 2> "$WORK/unreg.log"
sleep 3
grep -q "admitted for \['$MODEL'\]" "$WORK/honest.log" && pass "honest Python miner admitted after token-spread test" || { cat "$WORK"/*.log; fail "honest miner not admitted"; }
grep -q "denied: no_verified_models" "$WORK/cheat.log" && pass "miner serving different weights denied" || { cat "$WORK/cheat.log"; fail "cheating miner not denied"; }
if [ -n "${UNREGISTERED:-}" ]; then grep -q "denied: not_registered" "$WORK/unreg.log" && pass "hotkey not registered on the subnet denied" || { cat "$WORK/unreg.log"; fail "unregistered admitted"; }; fi

IK=(-H "authorization: Bearer $INTERNAL" -H 'content-type: application/json')
[ "$(curl -s localhost:8190/internal/v1/models -H "authorization: Bearer $INTERNAL" | jq -r '.data[0].id')" = "$MODEL" ] && pass "model listed (internal)" || fail "models"
R=$(curl -s localhost:8190/internal/v1/chat/completions "${IK[@]}" -H 'x-kitani-job-id: e2e_json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":12}")
[ "$(echo "$R" | jq -r .usage.completion_tokens)" -gt 0 ] && pass "non-stream completion with gateway-counted usage: $(echo "$R" | jq -c .usage)" || { echo "$R"; fail "completion"; }
S=$(curl -sN localhost:8190/internal/v1/chat/completions "${IK[@]}" -H 'x-kitani-job-id: e2e_stream' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":12,\"stream\":true}")
echo "$S" | tail -1 | grep -q '\[DONE\]' && echo "$S" | grep -q '"usage"' && pass "streaming completion ends with usage and [DONE]" || fail "stream"
[ "$(curl -s -o /dev/null -w '%{http_code}' localhost:8190/internal/v1/chat/completions -H 'authorization: Bearer nope' -H 'content-type: application/json' -d '{}')" = 401 ] && pass "wrong internal key 401" || fail "auth"
for p in /v1/chat/completions /v1/models /v1/responses; do
  [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST localhost:8190$p -d '{}')" = 404 ] || fail "public $p served"; done; pass "no public customer API"
miner eve http://127.0.0.1:9100 open 2> "$WORK/open.log"; sleep 2
grep -q "admitted" "$WORK/open.log" && pass "open-tier Python miner admitted (signed tier, no TEE)" || { cat "$WORK/open.log"; fail "open miner"; }
T=$(curl -s -D - -o /dev/null localhost:8190/internal/v1/chat/completions "${IK[@]}" -H 'x-kitani-tier: open' -H 'x-kitani-job-id: e2e_open' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":4}" | grep -i '^x-kitani-tier' | tr -d '\r')
[ -n "$T" ] && pass "open-tier request served ($T)" || fail "open tier request"
SERVED=$(psql "$DB" -tAc "SELECT count(*) FROM subnet_served WHERE job_id LIKE 'e2e_%'")
[ "$SERVED" -ge 3 ] && pass "served jobs recorded for scoring by api2 job id ($SERVED)" || fail "served"
[ "$(psql "$DB" -tAc "SELECT count(*) FROM jobs WHERE id LIKE 'e2e_%'")" = 0 ] && pass "gateway did not bill (api2 does)" || fail "gateway billed"
if [ -n "${API2_DIR:-}" ]; then
  API2_DIR=$API2_DIR GATEWAY=http://127.0.0.1:8190 INTERNAL_KEY=$INTERNAL MODEL=$MODEL bun "$ROOT/e2e/api2_bridge.ts" || fail "api2 bridge"
fi
echo "gateway epoch key: $(grep -o 'epoch_pubkey=[0-9a-f]*' "$WORK/gateway.log")"
if [ -n "${HOLD:-}" ]; then echo "holding for $HOLD s"; sleep "$HOLD"; fi
echo ALL E2E CHECKS PASSED
