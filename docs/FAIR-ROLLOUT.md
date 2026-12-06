# SN132 miner rollout

Deploy the updated gateway and provider portal first. With default settings the gateway accepts legacy clients and signs the existing weights. The signed epoch also includes `scoring` and `preview_weights`. Compare both for several full epochs, by hotkey and by model coverage. Validators continue reading `weights`. Stored closed epochs are immutable.

Under work_v2 each eligible hotkey receives uptime multiplied by its 95% capped settled usage share plus its 5% verifier-work share, then weights normalize across eligible keys. Failed integrity checks still gate a miner. When nobody qualifies with positive work, the existing owner fallback applies. Splitting the same work and reliability across more keys creates no extra uptime allocation. Use the same future `KITANI_FAIR_FROM_EPOCH` on all gateways when ready. Roll back to legacy for subsequent unclosed epochs by unsetting it on all gateways.

## Volunteer canary

Configure one gateway with up to five consenting hotkeys in `KITANI_CAPACITY_CANARY_KEYS` and their model in `KITANI_CAPACITY_CANARY_MODEL`. Every 15 minutes it compares each endpoint alone with the whole group serving simultaneously. Phase order varies. Each key gets one or two simultaneous synthetic streams, bounded by its advertised slots. The gateway checks idle capacity before each phase and discards the comparison if interrupted. No synthetic job is billed or credited. Inspect `capacity_canary` events for content correctness, first-token latency, elapsed time, output tokens per wall second and the overlap rate divided by the sum of solo rates. A missing tokenizer, unsuccessful sample or interrupted phase leaves the ratio unknown. Set both `KITANI_CAPACITY_CANARY_MAX_TTFT_MS` and `KITANI_CAPACITY_CANARY_MAX_TPOT_MS` to per-model targets to also measure useful tokens per wall second delivered within those targets. Missing chunk timing leaves that metric unknown.

Repeat on a known shared card, two separate identical cards in one host, and independent hosts. Keep workloads matched and compare repeated windows under different load. The ratio is diagnostic and never gates routing or rewards. These small probes do not establish maximum capacity or physical identity.

To replay an existing epoch, save the JSON response from `/v1/subnet/epochs/latest` and run `bun tools/replay-split.ts /path/to/epoch.json` from `gateway/`. The replay holds total customer-capped paid work and other miners fixed, splits the median paid eligible miner five ways, and checks the one-key baseline against every published weight. Liveness fractions are reconstructed exactly. The replay refuses snapshots it cannot reproduce, including nontrivial verifier allocations.

## Hardware claims

Apply `gateway/schema/103-device-claims.sql` on the primary. Grant SELECT, INSERT, UPDATE on that table to the gateway role. Set the same secret random 32-byte hex `KITANI_DEVICE_HMAC_KEY` in each attestor's secret environment. Set `KITANI_DEVICE_MODE=observe` on gateway instances. Device claims apply to verified single-GPU identities with a recognized UUID and matching fresh nonce. Existing open miners and ambiguous multi-GPU evidence do not get classified as duplicates. Keys persist only as keyed fingerprints in the private table. Expired rows may be removed by maintenance.

Test reconnects, reboots and hotkey changes with real hardware before enforcement. Confirm a stable fingerprint, same GPU/different model acceptance and concurrent same GPU/same model conflicts on two gateways sharing Postgres. Absence of results is not proof of uniqueness. Look for duplicate_device_model events before deciding to switch to enforce. In enforce mode a conflicting *verified* claim or failed claim-store write excludes that model from the new session. Missing identity is still unknown. A claim stays reserved until attestation expiry, allowing reconnects with the original hotkey. Roll back to observe or off. Coordinate secret rotation across all attestors and wait out old leases before enforcing again.

## Operator upgrade

Publish a UTC window and allow at least 168 hours after gateway rollout and a successful canary. Watch admitted capacity per model, failures and reconnects throughout. Pause if any model loses required capacity. No automatic version penalty is configured. Use the pinned miner release instructions in its README. Check the provider portal for the reported version, drain state, active requests while draining and admitted models. Old clients cannot process a drain signal. For the first upgrade schedule a quiet maintenance window. Test rollback on one volunteer before broad rollout.

## Open-ZDR GPU observations (v0.2.3)

As of v0.2.5 the open NVIDIA identity pilot defaults to off. Set a comma-separated list of up to four hotkeys for a targeted diagnostic. The private-tier attestation requirement is independent of this setting. Restart the gateway after changing this setting.

After normal model admission the gateway challenges a participating, ZDR-approved open session with one admitted model. The full open-tier Linux v0.2.3 bootstrap enables participation for a single model on the official gateway. Existing supervisors preserve the previous consent setting. Count `open_gpu_pilot` events by outcome to distinguish issued challenges, empty evidence, expired or missing responses, verifier outages or saturation, unavailable identities and successful observations. Verified identities can produce `gpu_access_observed`, `same_device_reobserved`, `device_changed` or `shared_gpu_access`. New clients advertise refresh support. The gateway refreshes evidence about every five minutes with jitter. Only currently serving, approved, overlapping sessions on the same gateway and model can match. After both keys present fresh matching evidence again, the diagnostic becomes `shared_gpu_access_reconfirmed`. Missing evidence remains unknown. Results are observational and never grant ZDR approval, alter routing, or change scoring. Physical inference location remains unverified.

## Dispatch reliability

In the updated gateway the timeout window is local to each instance. Per hotkey and model it considers up to 32 settled customer dispatch attempts from the last five minutes. An idle stream timeout counts in the numerator. Caller aborts, gateway drains and synthetic probes are excluded. With at least five attempts, three miner failures (timeouts, disconnects, miner errors or invalid/oversized streams), and a combined failure rate of at least 50%, the picker prefers other eligible miners, including for sticky conversations. If only affected miners remain eligible it still uses them. Samples age out automatically. The support state exposes the counts and the preference flag. This affects routing, with no version multiplier in epoch scoring.

TTFT uses the first chunk carrying generated text, reasoning or tool output. Volunteer capacity-canary logs include visible decode tokens per second when the model tokenizer and multiple timed content chunks are available. The estimate excludes tokens delivered in the first content chunk. One probe does not certify concurrency or determine a miner's earnings.

For chat requests with a gateway tokenizer, a random 25% sample also measures decode speed between the first and last generated chunks. Only completed samples with at least eight subsequent tokens and 100 ms of decode time qualify. After five qualifying samples, the ordinary picker compares median estimated time for 32 generated tokens (prompt-adjusted TTFT plus decode time) across eligible miners serving that model. The capacity multiplier ranges from 0.5 to 2, with neutral weight for insufficient data. Healthy conversation affinity still takes precedence. These short-lived measurements change dispatch preference; they do not directly change epoch weights.

## Automatic paired capacity checks

Set `KITANI_AUTO_PAIR_CHECKS=1` on one gateway. Every 15 minutes it can choose a pair of distinct v0.2.5 open-tier hotkeys actively serving the same verified inference model. A shared connection address or registered on-chain coldkey qualifies the pair for measurement. Different reported GPU models can occur on the same host. A shared address can also belong to a rental provider. Larger groups rotate through bounded pairs. The first scheduling pass runs 75 seconds after startup. Sampled inference and any configured volunteer runs share this schedule.

The gateway measures each endpoint alone and both together, varying phase order. It sends one or two synthetic streams per endpoint and reserves a customer slot on each. Each stream allows 192 output tokens and 20 seconds. Other work on either session, a reconnect, an incorrect reply or missing throughput invalidates the comparison. Each endpoint’s retained throughput is its overlap rate divided by its solo rate. The aggregate compares overlap output tokens per wall second with the sum of the two solo rates.

A private review requires three consecutive qualifying rounds spaced at least 30 minutes apart. Each round must retain below 70% combined throughput and below 80% at both endpoints. For each hotkey the fastest solo baseline must be within 1.25 times the slowest across these rounds, at the same probe depth. The thresholds are provisional. The gateway logs `capacity_canary` for measurements and `capacity_review` for review referrals. In-progress evidence resets on gateway restart.

Store the reviewer-only Discord webhook URL as `deploy/secrets/capacity-review/webhook` on the gateway host (directory mode 0750, file mode 0440, readable by the container’s bun group). Compose mounts this directory read-only. Standalone deployments can use `KITANI_CAPACITY_REVIEW_WEBHOOK`. Each alert attaches the nomination reason, public keys, reported hardware, model, timestamps, complete synthetic timings and per-round ratios. The queue persists undelivered reports in the gateway’s `capacity_reviews` volume and retries with the same report ID. Customer content, raw addresses and KYC records stay outside reports. Shared infrastructure can produce the same timing pattern as a shared GPU. Verify independent evidence before taking action against an operator. This observer has no enforcement integration. To stop automatic probes, set `KITANI_AUTO_PAIR_CHECKS=0` and recreate the gateway.

To reproduce the two-card control, run `python3 e2e/gpu_contention.py` on an idle test host with two CUDA GPUs and CUDA-enabled PyTorch. It runs local matrix multiplications in independent processes. The controls put two workers on one card, or one worker on each card with zero, one, or both cards acquiring unrelated load during overlap. Distinct cards slowing together can satisfy both review thresholds. This benchmark exercises compute contention only. It does not authenticate a miner or reproduce customer inference.

## Open-tier routing and epoch integrity

Upgrade the registry before the gateway. The internal registration response includes the coldkey from the same fresh chain snapshot as the hotkey registration. The gateway requires this field in production. Existing miners use the same signed hello and need no software update.

For each model, ordinary open-tier selection and exploration give each eligible coldkey one minimum share. An owner's routing weight is its strongest eligible endpoint's free slots, adjusted for recent service speed. Once selected, the owner's endpoints share the request in proportion to these adjusted slots. Conversation affinity and explicit fastest routing still use individual eligible endpoints. A shared coldkey identifies ownership; it cannot establish physical GPU identity. This policy changes the allocation of new traffic even for owners with several genuine GPUs. Independent coldkeys remain separate and a claimed slot count is not a capacity attestation.

Spot-check assignments sample distinct eligible owners. Sibling hotkeys cannot verify one another or provide both votes on the same request. Distinct coldkeys alone cannot establish independent operators. Unavailable attestation infrastructure still blocks private admission. Only attributable evidence failures trigger the private attestation epoch gate. An unanswered or truncated verifier known-answer test is inconclusive and earns no verifier credit. Signed closed epochs remain immutable.

On a failed model recheck the gateway reserves an idle retry. If the model is still busy at the deadline it defers the comparison. A transport failure or incomplete idle recheck can remove the unverified route. A complete, uncontended model distribution mismatch on retry can gate the epoch. Capacity-review observations stay separate from these integrity checks.

## Provider-independent GPU work pilot

The gateway can run a synchronized synthetic work trial on capable, admitted open-tier miners serving the same model. It uses the existing miner WebSocket and works without a hosting account, a hardware serial number or confidential computing. This is an observation tool. Routing and epoch scoring continue to use their existing inputs.

**Starting a pilot.** On a gateway with the open tier enabled, set `KITANI_GPU_WORK_MODE=observe` and set `KITANI_GPU_WORK_MODEL` to a model with a gateway fingerprint. Full v0.2.5 open-tier miners discover their assigned CUDA devices automatically. An operator can narrow the assignment with `--gpu-work-devices 0` or `--gpu-work-devices 0,1`. The connector process needs access to those devices, CUDA-enabled PyTorch, NumPy and NVRTC. An unmodified v0.2.4 miner can continue serving. Recreate the gateway for the configuration to take effect. Use `off` to stop sampling.

**Measurement.** The gateway attempts the first trial about one minute after startup, then every 10–20 minutes on idle, capable sessions serving the configured model. If more than 32 are idle, it draws 32 at random without replacement. Selection works across coldkeys and hosting networks. Each session receives its own fresh challenge in the same window. The miner has three seconds to complete batches of 48 fresh 2048×2048 integer matrix multiplications and commit to each summed output modulo 65,536 with a Merkle root. For each commitment the gateway chooses two rows, verifies their paths and independently checks eight randomly selected entries per row. It times commitments on its own clock. Customer work or a session change interrupts the comparison.

**Reading a result.** The private gateway event `gpu_work_round` records the number of eligible, capable, idle-capable and tested sessions as `eligible`, `capable`, `idle_capable` and `tested`. Each sampled hotkey has a status. A successful sample reports the count and rate of committed, spot-checked batches. The miner's signed `declared_cuda_devices` is diagnostic. Only completed work contributes to `share_of_tested_work`, the session's rate divided by the sum of rates in that complete sample. A coldkey contributes no base score. Shares are local to one sample and gateway. Adding shares across rounds, model pools or gateways can double-count the same hardware. The share is null for an interrupted, clipped or incomplete comparison.

**Limits.** Random openings check a sample of the arithmetic. The measured work includes input generation, matrix multiplication, hashing, device transfers and host overhead. It does not identify a physical device, certify TFLOPS, establish that inference ran on the same GPU, or measure a model's token throughput. A miner can forward the work to other compute it controls. Ten aliases competing for one saturated GPU should collectively deliver roughly the same work as one well-utilized session. That expectation requires empirical testing on each software and hardware configuration before using these observations for paid routing.

**Release compatibility.** This feature adds a Python module and a packaged CUDA kernel. The v0.2.4 connector-only patch feed carries a single Python entry point. Eligible existing updaters receive a signed v0.2.5 connector on their current channel. They support customer-priority inference probes using the installed serving runtime. Native CUDA measurements require the full v0.2.5 package and an accessible CUDA runtime. Read the signed capabilities on the live connection before interpreting a result. A version string alone cannot establish GPU readiness.

**Emission comparison.** Completed CUDA rounds include `capacity_only_shadow_weight`, the fraction of this gateway's measured batch rate within the tested model and round. Where the latest closed, signed epoch includes every tested hotkey, the report includes `signed_epoch_comparison`. It normalizes those miners' actual all-model epoch weights over the same cohort and shows the difference for each miner. Missing historical coverage, missing native support, an unavailable check or an inconclusive round leaves the relevant comparison unavailable. No capacity observation, software version or missed GPU challenge writes a penalty or changes signed epoch weights.

**Inference comparisons during migration.** With automatic pair checks and GPU observation enabled, the gateway also samples two idle open-tier routes on the target model independent of network address or owner. The capacity pilot targets sessions reporting exactly v0.2.5, including connector-only installs for inference comparisons. Older and unknown versions continue ordinary serving and integrity checks. GPU round logs include target_version and missing_native_capability for the configured model. Inspect samples[].status for invalid proofs, timeouts and unavailable responses. A measurement_ceiling or interrupted round is inconclusive. Review repeated pair observations privately before drawing conclusions about contention. Version is self-reported and cannot establish hardware identity. A sampled route keeps at least one customer slot. Connectors that authenticate the `serving_probe_v1` capability can preempt diagnostic requests for customers. The private `capacity_canary` event distinguishes sampled inference comparisons from repeated checks of a nominated pair. Synthetic calls earn no credit. A slowdown alone does not identify a shared device.

**Private operator report.** Run this on the gateway host after deploying the v0.2.5 cohort filter. It reads the last six hours of observer events. Each GPU round reports coverage and per-hotkey outcomes. Repeated contention goes to review. A missing capability, timeout or invalid sample by itself does not establish shared hardware.

```sh
docker logs --since 6h kitani-subnet-gateway-1 2>&1 |
  jq -Rc 'fromjson? | select(.target_version == "0.2.5") |
    if .event == "gpu_work_round" then
      {observed_at, model, eligible, missing_native_capability, tested, reason,
       issues: [.samples[] | select(.status != "verified") | {hotkey, status}]}
    elif .event == "capacity_canary" and .outcome == "capacity_review" then
      {model, pair, outcome, retained_rates}
    else empty end'
```

**Reproducing the hardware comparison.** Run `bun gateway/tools/capacity-trial.ts` from the subnet repository on an idle two-GPU host with the updated miner installed in the active Python environment. The driver exercises separate worker processes, assigns each its CUDA devices and validates the commitments with the gateway verifier. It emits JSON for each three-second work window. Each placement runs three times with a cooldown. The GPU UUIDs are used locally to verify the lab setup. The scoring input is completed work during each window.

### Two-card hardware trial, 5 December 2026

On one Lium rental with two non-CC RTX A6000s, the gateway verified the following batch counts. The ten-session row sums all ten independent processes. The two single-card sessions ran concurrently on separate devices. The three-window comparison for that placement followed the first three placements on the same rental.

| Miner placement | First window | Second window | Third window |
| --- | ---: | ---: | ---: |
| One miner on one GPU | 28 | 30 | 30 |
| Ten miners sharing one GPU | 20 | 20 | 20 |
| One miner using both GPUs | 57 | 54 | 60 |
| Two miners, each on its own GPU | 58 | 57 | 57 |

All 42 session challenges passed sampled numerical verification. No session hit the ceiling of 128 batches. Splitting one card ten ways lowered its total completed work in these short windows. Both configurations using two real cards delivered close to twice the single-card result. These are synthetic measurements from one hardware family. They establish neither a fleet-wide accuracy rate nor a change in paid emissions. Test other GPU families, hosting configurations and loaded inference servers before considering an incentive change.
