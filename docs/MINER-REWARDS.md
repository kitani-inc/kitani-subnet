# SN132 capacity and usage rewards

This gateway release adds an optional scoring mode, `capacity_v3`. Its default is off. The validator reads the usual signed `weights` array. A miner can earn capacity through its existing native `gpu_work_v1` protocol. There is no booking list or per-GPU hourly rate.

## What earns weight

| Allocation | Calculation for each epoch |
| --- | --- |
| Serving capacity, up to 75% | Use measured GPU work and uptime. During the optional transition below, gateway readiness initially earns this pool while simultaneous measurements accumulate. |
| Paid usage, up to 25% | Credit each eligible miner up to 70% of the cash-backed price of requests it served. If those credits exceed the usage budget, scale them down by the same factor. |
| Burn | Assign all remaining weight, including rounding and recovered refunds, to the subnet owner’s registered UID 0. The quote requires the SN132 burn setting. |

For a miner holding its capacity score fixed, a $10 self-purchase can increase its modeled usage reward by at most $7. Buying requests earns no capacity score. Miner shares and dilution depend on the entire eligible fleet. A payout in alpha can realize a different USD value as prices, network emissions and validator consensus change.

### Capacity observations

One gateway samples its admitted fleet together in four jittered windows per epoch. Each connected hotkey enters once across all models and receives a fresh nonce. The gateway times the commitment and verifies sampled results. Product rate measures work on this benchmark. It does not identify physical cards or guarantee equivalent inference throughput across architectures.

A miner needs successful proofs in at least two usable windows of the preceding epoch. The sum of its verified rates divided by the number of usable fleet windows gives its average. The earning epoch supplies uptime and existing integrity gates. Windows need at least two successful miners and two-thirds of the eligible roster. Local verifier failure or excessive start skew makes a window unusable. A v0.2.5 worker that proves all 128 products earns its verified count divided by gateway elapsed time (at least three seconds). The round records that hotkey in `capped_hotkeys` and retains the other miners’ results. Two cards reaching the cap can have different peak speeds that this test cannot distinguish. The roster limit is 256. The gateway skips busy sessions and interrupts work when a customer needs the miner. Busy miners can therefore have fewer usable samples. Use shadow results to check that effect across traffic levels before activation.

### Transition with incomplete GPU coverage

Set `KITANI_REWARDS_TRANSITION_FROM_EPOCH` to the first full earning epoch for this policy. The first epoch uses the gateway’s scheduled liveness checks for the entire capacity budget. The gateway times the first generated output on an admitted model and records the registered coldkey alongside the check. Customer requests, purchased tokens, claimed GPU type and advertised concurrency do not earn readiness.

Each eligible coldkey gets one provisional allowance. Its strongest eligible hotkey determines how much it earns, and its hotkeys divide the allowance in proportion to their individual readiness. Readiness combines uptime, the fraction of successful probes that emitted a generated delta, and the median time to that delta. Three or more timed probes get full speed credit at up to 2 seconds, decreasing linearly to half credit at 8 seconds. Fewer timed probes get 75% speed credit. Failed integrity checks still gate the miner. The fixed thresholds apply to short gateway probes. They measure first output and say little about sustained decode performance. Unused weight burns.

The share of the capacity budget earned by simultaneous GPU work increases linearly over seven days, multiplied by the fraction of eligible registered coldkeys with repeat measurements for at least one of their hotkeys. At day seven, 30% coldkey coverage puts 30% of the capacity budget on measured work. Each earning-epoch coldkey counts once toward coverage, including when several of its hotkeys return GPU proofs. Missing coverage keeps the remainder on readiness. Miners need two distinct synchronized windows in the preceding epoch. Each counted window must include eligible hotkeys from at least two distinct registry-confirmed coldkeys. Verified product rates share a common window denominator and earning-epoch uptime discounts the result. The gateway accepts clean partial windows with at least two measured peers when they carry the new integrity marker. Untagged historical partial rows, local verifier failures and excessive dispatch skew cannot supply that evidence.

One coldkey with ten equally ready hotkeys has the same total provisional allowance as one with a single equally ready hotkey. Independent GPUs under one coldkey can receive additional credit in the measured component. Different coldkeys may belong to one operator, so readiness alone cannot prove physical GPU count. A busy miner skipped by the GPU sampler can still earn readiness. The gateway records no customer content for these checks.

### Cash backing and reversals

Confirmed PayPal captures and finalized Bittensor payments fund credit lots. Completed positive charges on all of an account’s API keys consume those lots oldest first. Each job can consume each lot once. A discounted top-up earns on the amount paid. Promotional and internal credit create no lot. Only an eligible subnet job with no separate provider payout earns usage weight. The historical cutover uses cumulative debits to avoid reusing spent deposits. Cash backing is tracked before processor fees.

A refund reduces the relevant cash basis. After an epoch is signed, its refunds are offset against the same hotkey’s future rewards at the proportion actually credited. Unrecovered amounts carry forward. A miner that leaves can have outstanding debt. Prior on-chain distributions are final.

## Deploy and compare

1. On the shared API PostgreSQL primary, run the following commands once with a database owner. The funding migration installs triggers on the existing billing tables and bootstraps existing deposits in a single transaction. Schedule it during a low-write period and check the runtime on a snapshot first. A lock timeout rolls back the transaction.
2. Supply the gateway’s existing database login as `GATEWAY_DB_ROLE`. It needs only the additional grants below. Keep the funding lots, uses, and trigger functions owned by the database owner. Check default privileges for other logins.
3. Deploy the gateway with `KITANI_REWARDS_MODE=shadow` and an empty `KITANI_REWARDS_FROM_EPOCH`. Use one collecting gateway with a view of the entire fleet. Multiple gateways covering partial fleets would produce incomparable samples. Allow outbound HTTPS to the two quote sources and check connectivity to the local metagraph registry.
4. Compare complete shadow epochs. Review network coverage, idle versus busy miners, newer versus older hardware, one GPU split across multiple keys and two independent GPUs. Reconcile captured, refunded and separately compensated jobs against billing. Compare the proposed weights to the active weights and compare estimated pool USD against realized miner emissions.
5. When ready, announce a future Kitani **gateway epoch** and set `KITANI_REWARDS_MODE=active`, `KITANI_REWARDS_FROM_EPOCH=<epoch>`. Keep `OWNER_HOTKEY` pointing at the registered UID 0 and keep the subnet on burn. Verify the first signed document says `capacity_v3` and the validator accepts it. To return to the previous scoring policy for future closes, set mode to `off`, clear both activation epoch variables and restart the gateway. Deploy the transition before its selected earning boundary. Preserve the funding records, immutable signatures and refund carry.

Run in the repository root with the connection string and actual login supplied through the environment.

```sh
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f gateway/schema/105-rewards.sql
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f deploy/reward-funding.sql
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v gateway_role="$GATEWAY_DB_ROLE" -f deploy/grant-rewards.sql
```

### Monitor

```sql
SELECT slot, observed_at, eligible, attempted, verified, usable
FROM subnet_capacity_rounds ORDER BY slot DESC LIMIT 12;

SELECT epoch, quoted_at, pool_micro_usd, tao_usd, daily_miner_tao
FROM subnet_reward_quotes ORDER BY epoch DESC LIMIT 6;

SELECT epoch, payload::jsonb->>'scoring' AS scoring,
       payload::jsonb->'reward_preview'->'unavailable' AS preview_error,
       coalesce(payload::jsonb->'rewards',
                payload::jsonb->'reward_preview'->'summary') AS allocation
FROM subnet_epochs ORDER BY epoch DESC LIMIT 6;
```

The gateway pins an estimate in the ten minutes before each epoch using the last 24 hours of SN132 gross miner emissions in TAO and the Coinbase TAO/USD trade price. It checks quote freshness, the reported burn setting, and the fresh metagraph mapping of the configured owner hotkey to UID 0. When the version rule applies, successful liveness checks below v0.2.5 reduce the attributable capacity and usage by half, prorated across all successful checks. Refund accounting uses the usage amount actually awarded. The withheld portion is included in burn and reported separately in `version_withheld_micro_usd`. Each signed result reconciles as capacity plus usage minus recovered refunds plus burn equals pool. The public check is `GET /v1/subnet/epochs/latest`.

For epochs preceding the transition, before the first capacity payout, a missing quote or insufficient fleet evidence keeps the established weights and version rule in effect for that epoch. The signed document reports the reason under `reward_preview.unavailable`. For v2, if the pre-epoch quote is missing, the gateway may reuse the most recent real quote from the previous two v2 epochs. Its original ten-minute window, amount and timestamp must match the signed v2 source. The signed result preserves `quoted_at` and records `rewards.quote_fallback.source_epoch`. No synthetic quote is inserted. A fallback cannot extend this window. Current burn-mode and UID 0 ownership checks still apply. During catch-up, a recovered result stays on the latest endpoint for at least six minutes so validators can poll it. This cannot replay elapsed blocks.

After the first capacity payout, an unavailable valuation or insufficient evidence leaves that epoch unsigned. The endpoint serves the last signed result if available. Watch epoch age as well as HTTP status. Validators keep their usual freshness checks and previously applied on-chain weights can persist. The next healthy close resumes automatically. It carries outstanding refund adjustments forward and only awards usage for its own window. In shadow mode a failed preview is labeled unavailable and the established scoring policy continues.

From the transition epoch onward, sparse GPU samples still permit settlement. A missing pre-epoch quote or an unverified burn destination defers signing and never restores spend-based scoring for that epoch. Look for `allocation_basis=readiness_to_measured_v1`, `readiness_groups`, `measured_groups`, `measured_miners`, `measured_windows` and `measured_fraction_of_capacity` in the signed rewards object. The measured fraction is expressed as a fraction of the 75% capacity budget.

### Matched serving capacity on the open tier

`KITANI_JOINT_CAPACITY_FROM_EPOCH` enables a gateway-only rollout at a full earning epoch. The gateway compares useful inference under fixed total concurrency levels of 4, 8, 16, 32 and 64 across a model. A probe leaves at least one advertised slot free. Ordinary work or a changed session invalidates the measurement. The gateway uses synthetic prompts, its own clock and the model tokenizer. Each five-second wave counts completed output that meets a 3-second first-token and 80-millisecond decode-per-token target. A resource limit or incomplete stream can leave a wave inconclusive.

A model qualifies after two separate quarter-epoch observations of the same complete open roster. Each route's useful throughput must stay within 10% between two successive load levels. The gateway checks a random completed synthetic request per tested route against its independent reference URL or a separately attested private session serving that model. A partial or unchecked run cannot qualify. The initial collector limits a full roster to 32 routes and 16 simultaneous requests on one route. Larger rosters are sampled for diagnostics. Successful GPU arithmetic alone cannot qualify a serving profile. Output rates from eligible observations are normalized per model and averaged over the qualifying common windows.

Qualified ordinary open-tier picks use the rate of each available hotkey on the requested model. Coldkey count and advertised slots do not set the lottery weight. Conversation affinity, explicit fastest routing, health exclusions and admission checks still apply. Changing the model roster requires new evidence. Observations travel with the following quarter's append-only GPU record, so a restart can lose a pending serving observation without delaying financial proof storage. The routing plan uses closed slots and refreshes at each epoch boundary.

The signed reward summary reports `fair_status`, `fair_from_epoch`, `fair_eligible`, `fair_covered` and `fair_serving_windows`. With complete eligible coverage, measured work and earning-epoch uptime allocate the 75% capacity pool. With partial coverage, only the previously earned capacity budget of the measured cohort is redistributed. The uncovered miners keep the existing calculation, including its coldkey grouping. With insufficient evidence the summary reports `awaiting_matched_serving_evidence`. Paid usage, refund recovery, version deductions and the burn destination retain their existing rules. A matched profile measures delivered service under the tested loads. It cannot identify a physical GPU.

To roll back for future epochs, clear `KITANI_JOINT_CAPACITY_FROM_EPOCH` and recreate only the gateway. The prior signed results remain immutable.

### Self traffic and bans

A job earns no usage credit, in any scoring mode, when the paying account is linked to the serving miner.
An account is linked to a wallet when an operator ties them in api2, or when the wallet paid the account in
TAO or alpha. The miner is linked when its hotkey, or the coldkey in its liveness readiness evidence, is one
of those wallets. Such requests are never routed to a linked miner in the first place: api2 sends the
account's wallets in `x-kitani-avoid-wallets`. The signed result reports `self_traffic.excluded_jobs` and
`excluded_usd` when any job was left out.

Miners banned in api2's `subnet_miner_bans`, or in `KITANI_BANNED_HOTKEYS` / `KITANI_BANNED_COLDKEYS`, are
refused at connection, skipped by routing, disconnected within a minute of a new ban, and gated at epoch
close, so their weight is zero. A coldkey ban covers every hotkey whose readiness evidence names it.
Conversation affinity is scoped to the paying account.

Self-traffic exclusions also cover requests served in an earlier epoch but settled in the earning
epoch. Coldkey links use the serving epoch's recorded ownership evidence. Refund reversals still
recover previously awarded usage credit even if the payer is subsequently linked to the miner.
Database bans must load successfully before the gateway starts accepting connections; a missing
pre-migration ban table retains the environment-only behavior.
