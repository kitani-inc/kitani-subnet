# Kitani subnet (Bittensor netuid 132)

Decentralised GPU supply behind the existing Kitani API: **one API, one bill**. Customers keep
using their Kitani API keys and balance. Open-tier miners can read the prompts and outputs they
process; private-tier miners require confidential-computing attestation. Zero-data-retention traffic requires an eligible provider and enabled hotkey.

**Start here:** [mine](https://github.com/kitani-inc/kitani-subnet-miner) ·
[validate](https://github.com/kitani-inc/kitani-subnet-validator). Those standalone repositories are
split from `miner/` and `validator/` here and carry the setup instructions.

```
customer ──HTTPS──▶ gateway ──websocket (miner dials out)──▶ miner (TDX + NVIDIA CC) ──▶ vLLM
                      │  kitani-api2 Ledger (same keys, balances, holds, request log)
                      ├─ attest/  : TDX quote (dcap-qvl) + GPU evidence (NVIDIA NRAS)
                      ├─ token-spread verification of every model before and during serving
                      └─ signed epoch results ──▶ validator ──set_weights──▶ subtensor
```

| Directory | What it is |
|---|---|
| `gateway/` | Bun/TypeScript. Internal endpoint api2 calls for subnet models, miner hub, verification, spot checks, scoring, ed25519-signed epochs. Billing stays in api2. |
| `attest/` | Python. Verifies Intel TDX quotes with dcap-qvl against Intel PKI and TCB collateral, checks image measurements against an allowlist, binds report_data to the challenge, burns nonces, verifies NVIDIA GPU CC evidence via nv-attestation-sdk. |
| `miner/` | Python. Signs in with its hotkey (sr25519), produces a TDX quote via configfs-tsm and GPU evidence, proxies requests to local vLLM. Outbound connection only. |
| `validator/` | Python. Fetches the gateway's signed epoch, checks it against a **pinned** public key, netuid, freshness and replay, maps hotkeys to UIDs, sets weights. Fails closed. Also `kitani-registry`, the metagraph view the gateway uses to require registration. |
| `e2e/` | `run.sh` (gateway + Python miners + real billing DB) and `localnet.sh` (adds a subtensor localnet subnet and an on-chain `set_weights`). |
| `docs/PROTOCOL.md` | Wire protocol, verification and scoring rules. |
| `docs/MINING.md`, `docs/VALIDATING.md` | How to run a miner (open or private tier) and a validator. |
| `docs/LAUNCH.md` | Localnet → testnet → mainnet runbook. |

## Model verification (token-spread test)

Every model a miner offers is probed **before** it gets traffic and again periodically. Probes are
ordinary-looking requests at temperature 0 with `top_logprobs=5`; the replies are compared with a
fingerprint taken from a Kitani-run reference deployment (`bun gateway/src/fingerprint.ts`):
greedy-token agreement ≥ 0.9, top-5 overlap ≥ 0.7, mean |Δlogprob| ≤ 0.35 over at least 8
positions. A model with no fingerprint is not admitted. A miner that fails is removed and its epoch
is gated to zero.

## Scoring

Check the [live paid roster](https://subnet.kitani.ai/#roster) before renting GPUs. It lists unfilled positions per model and lets you look up your public hotkey. Daily terms are published at least 24 hours ahead. Until a published roster meets the coverage requirements on all five models, the previous payout formula applies. See [capacity and usage rewards](docs/PAID-CAPACITY.md) and [required SSH hardware verification](docs/HARDWARE.md).

## Testing

```bash
# gateway (needs a kitani_subnet_test Postgres database)
cd gateway && bun install
TEST_DATABASE_URL=postgres://…/kitani_subnet_test bun test
# attestation, validator
cd attest && uv venv && uv pip install -e '.[test]' && .venv/bin/python -m pytest
cd validator && uv venv && uv pip install -e '.[test]' -e ../miner && .venv/bin/python -m pytest
# end to end, and end to end on a local chain (docker: ghcr.io/opentensor/subtensor-localnet)
TEST_DATABASE_URL=… e2e/run.sh
TEST_DATABASE_URL=… e2e/localnet.sh
```

## Not yet verified on real hardware

TDX verification is tested against Intel's published sample quote, and GPU evidence handling against
a stub. A full admission on an actual TDX + H100/B200 confidential VM, and building the miner image
whose measurements go into the allowlist, are the remaining hardware steps before mainnet.
`KITANI_SUBNET_TEE=off` exists for development and is refused when `KITANI_SUBNET_PRODUCTION=1`.

## Mainnet epoch verification key

For netuid **132**, pin this Ed25519 public key when validating gateway-signed epochs:

```text
81dce40251c3505738716aabcf4b711e5fd47fa13630408427684d8dab794d8f
```

Gateway: https://subnet.kitani.ai · Epochs: https://subnet.kitani.ai/v1/subnet/epochs/latest

Owner hotkey: `5CSEvx7KDfj47iSkwQoNVaT1WWkfw3uDmJgmNZZsAMQaJpgs`.
This is a public verification key, not a wallet or signing secret. Verify it against Kitani's
published announcement before pinning it; do not trust a replacement key supplied in an epoch response.

### ZDR verification and hotkey switches

Operators sign in to the [provider portal](https://provider.kitani.ai/#account) with their coldkey. Each person may verify one coldkey, and each coldkey may belong to one verified person. Live Sumsub verification, a signed ZDR Operator Agreement and hotkey management terms are required to enable additional registered hotkeys. Previously approved operators retain their enabled hotkeys. Their signed agreements continue to qualify them for uptime rewards. Unverified miners can earn paid request rewards. Confirmed cheating results in a permanent mining ban. New registrations start off. Existing enabled hotkeys with a confirmed current owner keep their setting. Reviewer suspensions take precedence.

API2 sends eligible ZDR requests to `/internal/v1/zdr/chat/completions`. For each dispatch and retry, the gateway checks the current registry ownership, the verified coldkey, the session owner and the hotkey switch, alongside the existing model and capacity checks. This also applies to TEE miners. Disabling a hotkey stops new ZDR dispatches. Requests in flight can finish. Without eligible capacity the gateway returns 429 to API2 for its existing ZDR-capable fallback.

See the [migration and recovery procedure](deploy/ZDR.md).
