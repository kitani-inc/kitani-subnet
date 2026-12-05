# SN132 miner rollout

Deploy the updated gateway and provider portal first. With default settings the gateway accepts legacy clients and signs the existing weights. The signed epoch also includes `scoring` and `preview_weights`. Compare both for several full epochs, by hotkey and by model coverage. Validators continue reading `weights`. Stored closed epochs are immutable.

Under work_v2 each eligible hotkey receives uptime multiplied by its 95% capped settled usage share plus its 5% verifier-work share, then weights normalize across eligible keys. Failed integrity checks still gate a miner. When nobody qualifies with positive work, the existing owner fallback applies. Splitting the same work and reliability across more keys creates no extra uptime allocation. Use the same future `KITANI_FAIR_FROM_EPOCH` on all gateways when ready. Roll back to legacy for subsequent unclosed epochs by unsetting it on all gateways.

## Volunteer canary

Start with an open-tier operator, an attested single-GPU operator and a multi-GPU operator. Set `KITANI_CAPACITY_CANARY_KEYS` to up to four consenting comma-separated hotkeys and `KITANI_CAPACITY_CANARY_MODEL` to their shared model ID on one gateway. Every 15 minutes it checks that all are admitted, idle for that model and accepting work, then sends one short synthetic stream to each concurrently. Inspect capacity_canary events for first content time, elapsed milliseconds and completed responses. Skip busy groups. Timing alone cannot identify hardware. Remove these environment variables to stop probes. These comparisons do not set payouts or establish a miner’s maximum throughput.

## Hardware claims

Apply `gateway/schema/103-device-claims.sql` on the primary. Grant SELECT, INSERT, UPDATE on that table to the gateway role. Set the same secret random 32-byte hex `KITANI_DEVICE_HMAC_KEY` in each attestor's secret environment. Set `KITANI_DEVICE_MODE=observe` on gateway instances. Device claims apply to verified single-GPU identities with a recognized UUID and matching fresh nonce. Existing open miners and ambiguous multi-GPU evidence do not get classified as duplicates. Keys persist only as keyed fingerprints in the private table. Expired rows may be removed by maintenance.

Test reconnects, reboots and hotkey changes with real hardware before enforcement. Confirm a stable fingerprint, same GPU/different model acceptance and concurrent same GPU/same model conflicts on two gateways sharing Postgres. Absence of results is not proof of uniqueness. Look for duplicate_device_model events before deciding to switch to enforce. In enforce mode a conflicting *verified* claim or failed claim-store write excludes that model from the new session. Missing identity is still unknown. A claim stays reserved until attestation expiry, allowing reconnects with the original hotkey. Roll back to observe or off. Coordinate secret rotation across all attestors and wait out old leases before enforcing again.

## Operator upgrade

Publish a UTC window and allow at least 168 hours after gateway rollout and a successful canary. Watch admitted capacity per model, failures and reconnects throughout. Pause if any model loses required capacity. No automatic version penalty is configured. Use the pinned miner release instructions in its README. Check the provider portal for the reported version, drain state, active requests while draining and admitted models. Old clients cannot process a drain signal. For the first upgrade schedule a quiet maintenance window. Test rollback on one volunteer before broad rollout.

## Open-ZDR GPU observations (v0.2.3)

The production compose default for KITANI_OPEN_GPU_PILOT_KEYS is `all-approved`. Set a comma-separated list of up to four hotkeys for a smaller rollout, or explicitly set it to an empty string to disable challenges. Restart the gateway after changing this setting.

After normal model admission the gateway challenges a participating, ZDR-approved open session with one admitted model. The full open-tier Linux v0.2.3 bootstrap enables participation for a single model on the official gateway. Existing supervisors preserve the previous consent setting. Count `open_gpu_pilot` events by outcome to distinguish issued challenges, empty evidence, expired or missing responses, verifier outages or saturation, unavailable identities and successful observations. Verified identities can produce `gpu_access_observed`, `same_device_reobserved`, `device_changed` or `shared_gpu_access`. Compare hotkeys serving the same model on the same gateway within 15 minutes. Results are observational and never grant ZDR approval, alter routing, or change scoring. Physical inference location remains unverified.

## Dispatch reliability

In the updated gateway the timeout window is local to each instance. Per hotkey and model it considers up to 32 settled customer dispatch attempts from the last five minutes. An idle stream timeout counts in the numerator. Caller aborts, gateway drains and synthetic probes are excluded. With at least five attempts, three miner failures (timeouts, disconnects, miner errors or invalid/oversized streams), and a combined failure rate of at least 50%, the picker prefers other eligible miners, including for sticky conversations. If only affected miners remain eligible it still uses them. Samples age out automatically. The support state exposes the counts and the preference flag. This affects routing, with no version multiplier in epoch scoring.

TTFT uses the first chunk carrying generated text, reasoning or tool output. Volunteer capacity-canary logs include visible decode tokens per second when the model tokenizer and multiple timed content chunks are available. The estimate excludes tokens delivered in the first content chunk. One probe does not certify concurrency or determine a miner's earnings.

For chat requests with a gateway tokenizer, a random 25% sample also measures decode speed between the first and last generated chunks. Only completed samples with at least eight subsequent tokens and 100 ms of decode time qualify. After five qualifying samples, the ordinary picker compares median estimated time for 32 generated tokens (prompt-adjusted TTFT plus decode time) across eligible miners serving that model. The capacity multiplier ranges from 0.5 to 2, with neutral weight for insufficient data. Healthy conversation affinity still takes precedence. These short-lived measurements change dispatch preference; they do not directly change epoch weights.
