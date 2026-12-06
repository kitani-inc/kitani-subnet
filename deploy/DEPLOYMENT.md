# Deploying the subnet gateway

The gateway shares kitani-api2's database: same API keys, balances, holds, request log and key limits.
Run it on the API host (or anywhere that reaches that Postgres) as the API's database role.

## Components

| Service | Image | Listens | Notes |
|---|---|---|---|
| `gateway` | `gateway/Dockerfile` | 8090 (internal) | HTTP API + miner websocket. Applies `schema/100-subnet.sql` (additive) at start. |
| `attest` | `attest/Dockerfile` | 8091 (internal) | TDX (dcap-qvl, Intel PCS) + NVIDIA NRAS. Needs outbound HTTPS. |
| `registry` | `validator/Dockerfile` | 8092 (internal) | Metagraph view; fails closed if stale > 10 min. |
| `caddy` | `caddy:2.10.2` | 80/443 | TLS for `SUBNET_DOMAIN`, streaming without buffering, `/metrics` blocked. |

## First deploy

```bash
cd deploy
cp .env.example .env                      # NETUID, OWNER_HOTKEY, SUBNET_DOMAIN, ...
umask 077
printf '%s' 'postgres://kitani@host.docker.internal:5432/kitani' > secrets/database_url
openssl rand -hex 32 > secrets/kitani_subnet_epoch_key       # back this up offline
openssl rand -hex 24 > secrets/kitani_subnet_metrics_token
: > secrets/kitani_subnet_reference_key                      # or the reference endpoint's key
mkdir -p fingerprints && cp /secure/fingerprints/*.json fingerprints/
# Each served model's Hugging Face tokenizer.json, named like its fingerprint (billing counts tokens with it):
mkdir -p tokenizers && cp /secure/tokenizers/*.json tokenizers/   # e.g. z-ai_glm-5.3-flash-uncensored.json
cp /secure/allowlist.json allowlist.json                     # released miner image measurements
docker compose up -d --build
```

Print the epoch public key that validators must pin:

```bash
docker compose logs gateway | grep -o 'epoch_pubkey=[0-9a-f]*'
```

DNS: `SUBNET_DOMAIN` → this host. Caddy obtains the certificate on first start.

## Upgrades

`docker compose up -d --build gateway` sends SIGTERM to the old container. It stops accepting
requests and miner connections, lets in-flight streams finish (up to 60 s, inside the 90 s grace
period), then tells miners to reconnect. Miners reconnect with backoff; run two gateway instances
behind one name and have miners pass `--gateway` twice for zero-downtime upgrades.

## Rotating the epoch key

Validators pin the epoch public key. To rotate: publish the new key, let validators update their
`--epoch-pubkey`, then swap `secrets/kitani_subnet_epoch_key` and restart. Until they update,
validators reject the new signatures and keep their previous weights (fail closed).

## Monitoring

Scrape `http://gateway:8090/metrics` from the internal network with
`Authorization: Bearer <kitani_subnet_metrics_token>`. Key series:
`kitani_subnet_requests_total{status}`, `kitani_subnet_miners{tier}`, `kitani_subnet_active_streams`,
`kitani_subnet_ttft_seconds`, `kitani_subnet_miner_failures_total`, `kitani_subnet_spot_checks_total{outcome}`.
Alert on: no private-tier miners, 5xx rate, `miner_caught` or `known_answer_failed` outcomes,
and `/v1/subnet/epochs/latest` older than two epochs.

## Local stack

`e2e/compose.sh` builds every image and runs the stack with `compose.dev.yml` (own Postgres, self-signed
TLS on :8443, no TEE, no chain), then tests a Python miner over `wss://`, completions over `https://`,
that `/metrics` is not public, and a graceful drain.

### Operator capacity audits

With automatic pair checks enabled, the gateway container exposes a private Unix
socket at `/run/kitani-audit/gateway.sock`. From a Docker administrator shell,
use the following command with the two full registered hotkeys and a model ID.

```sh
docker exec kitani-subnet-gateway-1 bun -e '
  const [a,b,model] = process.argv.slice(1);
  const r = await fetch("http://localhost/pair", {
    unix:"/run/kitani-audit/gateway.sock", method:"POST",
    body:JSON.stringify({keys:[a,b],model})
  });
  console.log(r.status, await r.text())' "$HOTKEY_A" "$HOTKEY_B" "$MODEL"
```

Use `/peers` with `{"keys":[...]}` to inspect up to 32 currently observed
connection addresses. A null peer means no known serving connection. Addresses
may belong to a NAT or proxy. Keep the output private. The socket has no TCP
listener. Targeted tests accept two distinct keys, reserve normal serving
capacity, and yield to customer traffic. A busy or interrupted result is
inconclusive. Test requests are limited to one per minute and share the
automatic checker's concurrency limit. Results are returned to the operator
and do not change review history or emissions.

When automatic pair checks and the private review webhook are configured, three
consistent short rounds with stable solo baselines queue one synthetic essay
audit on that model. The gateway checks that both setups still match and takes
turns starting a companion stream on each peer. The private webhook includes
all three short rounds and before/during/after output tokens per second in
each direction, or the reason a window could not be measured. Idle availability
can be retried once. Discord delivery retries use the stored report. Customer
work takes priority and reviewers decide what the evidence supports. These
checks do not contribute to the capacity reward pool.

The `cat-essay` profile uses the signed `serving_probe_v1` capability from both
miners. With a compatible pre-0.2.5 connector, the gateway pauses new assignments
to both hotkeys and gives existing streams up to four seconds to finish. A busy
pair returns to routing after that wait. Otherwise the hold spans both test
directions and ends on completion, cancellation, disconnect, or the 55-second
deadline. If a customer needs the pair as its last eligible route, the audit ends
immediately. Stock 0.2.2 reports no probe capability and remains in rotation.

For stock miners, the private socket also accepts `POST /observe` with
`{"groups":[{"keys":["<hotkey A>","<hotkey B>"],"models":["<model ID>"]}]}`.
Use up to two IP groups, ten distinct hotkeys per group, four models per group
and 512 directed comparisons total. A 55-second observation waits for naturally
routed, non-ZDR streaming requests. Each comparison follows one target request.
The gateway counts its delivered tokens from first output to peer dispatch,
from the peer's first output to completion, and from completion to recovery.
Results include token counts, elapsed milliseconds and tokens per second.
No customer text, request identifiers or token sequences enter the report.

Before overlap the gateway routes normally. During measurement it holds new
assignments to just the two selected hotkeys for at most ten seconds. Existing
requests finish. Only one pair can hold routing at a time, with a 30-second
cooldown on each participating hotkey. The last eligible route, cancellation,
another dispatch, and disconnect release the hold immediately. A valid sample
requires at least 750 ms per phase and eight tokens in both baseline and
recovery. Zero during-overlap tokens are measurable. Other statuses withhold
rates. Coverage describes this gateway's traffic. Other gateways and workloads
on the host are outside its view. This observation does not alter miner scores.
