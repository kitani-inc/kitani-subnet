# Launch runbook: localnet → testnet → mainnet

Steps marked **(you)** need the owner's keys, funds or hardware and are not automated.

## 0. Before anything touches a public chain

- [ ] All CI jobs green on `main` (gateway, attest, validator + miner, images).
- [ ] `e2e/localnet.sh` passes: subnet created, miners registered, honest miner admitted, cheating and
      unregistered miners denied, validator sets weights, replay refused.
- [ ] `e2e/compose.sh` passes: whole stack in containers over TLS, graceful drain.
- [ ] Load test at the expected peak (`LOAD_REQUESTS`, `LOAD_CONCURRENCY`) reconciles exactly.

## 1. Fingerprints and models

- [x] Launch models: `z-ai/glm-5.3-flash-uncensored` (NVFP4), `qwen/qwen3.8-27b-uncensored` (NVFP4). Follow the [per-model runtime instructions](MINING.md#3-serve-a-model).
- [x] Pricing: same as the main API (`catalog/pricing.json` entries `z-ai/glm-5.3-flash-uncensored`, `qwen/qwen3.8-27b-uncensored`).
- [x] Reference fingerprints captured 2 Dec 2026 (on the VPS in `deploy/fingerprints`, not in git).
- [ ] Reproduce the GLM reference on a known build with a BF16 control. The historical capture label
  reports 0.27.1, which lacks GLM5-Next in stock vLLM. Treat the original build as unverified.
  Preserve the reference and record the actual image digest, GPU class and runtime on recapture.
- [ ] ~~Run each on two different reference GPUs plus one quantised variant and calibrate
      (`gateway/fingerprints/README.md`). Store the fingerprints and prompts in the secret store.

## 2. Private tier (skip to launch open-tier only)

- [ ] **(you)** Provide a TDX + H100/H200/B200 confidential VM. `kitani-miner-check` must pass.
- [ ] Build `miner/tee-image`, boot it there, capture measurements with `kitani-attest-measure`, and
      write `deploy/allowlist.json`.
- [ ] Confirm a real admission end to end against a dev gateway with `KITANI_SUBNET_TEE` on, and that a
      replayed or modified quote from that machine is rejected.

## 3. Testnet (netuid assigned on registration)

- [ ] **(you)** Fund an owner coldkey on testnet and register the subnet:
      `btcli subnet create --network test --wallet.name owner`.
- [ ] Deploy the gateway stack (`deploy/DEPLOYMENT.md`) with `SUBTENSOR_NETWORK=test`, the testnet netuid,
      a **testnet-only** epoch key, and `SUBNET_DOMAIN=subnet-test.kitani.ai`. It may point at a
      staging copy of the database, never production, while on testnet.
- [ ] Run one validator (owner hotkey with stake) and 2–3 miners, including one open-tier.
- [ ] Watch for a week: epochs every ~72 min, weights on chain match `/v1/subnet/epochs/latest`, spot-check
      outcomes, no 5xx, holds always released (`SELECT count(*) FROM jobs WHERE status IN ('queued','claimed')`
      returns to 0 when idle).
- [ ] Rehearse: gateway upgrade with miners connected, epoch key rotation, registry losing the chain
      (gateway must refuse new miners, keep serving admitted ones).

## 3b. Routing api.kitani.ai traffic to the subnet

- [ ] Merge the kitani-api2 change (subnet deployments) and deploy it on the API host.
- [ ] On the API host set `SUBNET_URL=https://subnet.kitani.ai`, the `subnet-key` secret (same value as the
      gateway's `kitani_subnet_internal_key`) and `SUBNET_SHARE` (start small, e.g. `0.05`).
- [ ] Gateway `.env`: `API_HOST_IP` = the API host's public IP.
- [ ] Watch: `x-kitani-provider`/latency unchanged for customers, subnet jobs completing, fallbacks on 429.

## 4. Mainnet

- [ ] **(you)** Register the subnet on finney with the owner coldkey (keep it offline afterwards).
      Set the real netuid everywhere it appears (`deploy/.env`, validator docs). Mainnet netuid is 132.
- [ ] **(you)** Generate the mainnet epoch key on the gateway host (`openssl rand -hex 32`), back it up
      offline, and publish the public key (site, Discord, README) before validators start.
- [ ] **(you)** DNS `subnet.kitani.ai` → gateway host.
- [ ] Deploy with `KITANI_SUBNET_PRODUCTION=1`, production database role. Open-tier-only launch (current
      plan): `OPEN_TIER=1` and `DEFAULT_TIER=open`, so customers reach open miners without a header.
      When TEE miners exist, switch back to `DEFAULT_TIER=private`.
- [ ] `start_call` on the subnet after the required delay; owner hotkey validates first.
- [ ] Announce to miners and validators with `docs/MINING.md` and `docs/VALIDATING.md`.
- [ ] Turn on alerts (see `deploy/DEPLOYMENT.md`, Monitoring).

## Rollback

The gateway's tables are additive (`schema/100-subnet.sql`). Stopping the gateway stops subnet
traffic only; the main API is unaffected and every hold is released by the Ledger's normal expiry.
Validators keep the last weights they set.
