# SN132 v2 miner emissions: demand-sized paid capacity

Policy `demand-roster-v2` takes effect at `KITANI_V2_FROM_EPOCH`.
The December 14, 2026 rollover cap, December 22 leftover burn and December 23 changes below are exceptions to the original three-month freeze.
The original cap applied per operator. The per-position cap applies to settlements that report `leftover_position_cap` in the signed summary.
Already signed epochs stay unchanged. See [V2-ACTIVATION.md](V2-ACTIVATION.md) for activation steps.
Before activation, the [v1 policy](#before-activation-v1) stays in force.

## December 23 changes

Starting with earning epoch 416214 (December 23, 2026 at 16:48 UTC), previously published rosters remain fixed.
The gateway subtracts the cost of empty **published units** from residual capacity after vested pay,
version deductions and old releases. It burns at most the remaining capacity budget. Missed tests,
reduced uptime and unvested assignments do not create vacant units. The 50% rule applies to what remains. See [temporary vacancy payments](#temporary-vacancy-payments) for the exception after settlement.

For future plans, when seven-day peak concurrency is below 30% of a model and tier’s capacity,
primaries retained during notice can cover the peak without adding unnecessary new reserves.
A further reduction in reserve demand during a notice may start its own seven-day notice
(`reserveNotice`). The planner checks demand again before reducing capacity. Minimum primary and
reserve counts, peak headroom and growth rules still apply. Positions can be lost at a shrink.

### Connector adoption

The first approved target is the signed 0.2.8 connector bundle. Before promoting another release,
verify its signature using the miner repository’s `kitani_miner.patches.verify_manifest`, confirm
100% rollout and update the reviewed `STABLE` version and timestamp in `gateway/src/rollout.ts`
before distributing the update. Only one approved target is active. The gateway counts the version
reported on successful liveness probes. This does not attest to the running binary.

Use the later of policy activation and the approved release timestamp. For 24 hours and below 70%
adoption, the legacy 0.2.5 floor still applies. After grace, a 70% adoption rate burns 50% of new
capacity credit, traffic and rollover for nonmatching versions. At 90% adoption the cut rises to 75%.
The cut is prorated by sample count. Existing pending balances are never charged a second time.
After seven days, while the cut is active, the latest closed epoch also requires the approved
version for selection in future rosters. Previously signed rewards and assignments remain fixed.

Each linked person, or coldkey without a known identity link, counts once. Each qualifying hotkey
must have at least three successful owner-bound probes, at least 85% uptime and no gate.
All qualifying hotkeys of an operator must report the target throughout to count as upgraded.
Enforcement pauses for missing identity mapping, fewer than ten operators, a drop above 20% in
operator count from the prior epoch, no target reports or at least 10% unhealthy target reporters.
The signed `version_policy.rollout` publishes counts, pause status, cut percentage and eligibility.

## DeepSeek launch

DeepSeek V4.1 Flash 1214 Uncensored uses the Open tier. [Setup and hardware](MINING.md#deepseek-1214-admission).
After SSH and model verification, eligible funded traffic can earn emissions before a capacity seat is assigned. Provisional traffic earns nothing and does not count toward qualification.

The first conclusive, positive gateway load test with a passing output check starts a single seven-day window for the whole model. Normally a different operator on a different IP with matching verified hardware checks the output. During the launch window only, a sole operator-approved calibration host can instead prove up to four streams against the saved fingerprint. The gateway runs the regular speed test and checks the full set of saved probes in parallel batches on the same uninterrupted session. This measures consistency with the original calibration and cannot establish cross-host agreement. Check `deepseek_launch` on the public leaderboard for the phase and UTC dates. Waiting for a peer does not consume any of the seven days.

For rosters prepared during that window, new applicants need 50 eligible requests in the rolling week instead of 100. Other checks and ranking rules still apply. Once a miner qualifies, the gateway can select two primaries and one reserve for up to 12 Open units in total. Each can earn up to four units, limited by proven concurrency and hardware. A published roster stays fixed.

Capacity credits earned on these launch rosters vest after 24 outage-free hours (20 epochs). Existing balances and other models keep their original vesting schedule. A seat and a payout are never guaranteed. After seven days, new rosters use normal Open demand sizing, the 100-request entry threshold and 72-hour vesting. The launch cannot be restarted by reconnecting or changing hotkeys.

The miners' 41% of SN132 emissions (the *miner pool*) is valued in USD once per epoch, before the epoch
starts, and then split as follows:

| Budget | Share of the miner pool | Who earns it |
|---|---:|---|
| Capacity | 75% | Paid-roster positions, sized to customer demand |
| Traffic | 25% | Any admitted miner, for paid customer requests |
| Leftover | Whatever capacity or traffic does not pay out | Half burns from epoch 416198. Eligible positions share the rest by capacity, capped at 10% of rollover each |

The remaining funds roll over to eligible positions until each reaches the cap. Any remainder burns.
Earned capacity, released credit and traffic payments are outside this cap. Nothing in this policy promises
income, and you should not rent hardware on the assumption of an assignment.

All amounts are integer microdollars (µ$) until the signed weights are computed: `weight = paid / pool`.

## Epochs and terms

The gateway epoch is wall-clock time. One epoch is `KITANI_SUBNET_EPOCH_BLOCKS` × 12 s, which is 360 × 12 s =
72 minutes at SN132's tempo, so there are 20 epochs per day. Epoch `e` starts at `e × 4,320,000` ms after
the Unix epoch. `bun gateway/tools/epoch-at.ts <time>` converts a time to an epoch and its publication deadline.

An **assignment term** is 20 epochs (24 hours), aligned to `KITANI_V2_FROM_EPOCH`. Each term's roster is
published for all of its epochs in one database transaction **at least 24 hours before the term starts**.
After publication it is never rewritten: the application role has only SELECT and INSERT on
`subnet_paid_rosters`. If a term is not published in time, its epochs keep the latest earlier v2 assignment.

## Pay unit

The pay unit is the model's GPU need, not the card type.

| Model | Reference concurrency per position (`slots`) | GPU units per position (`gpuUnits`) |
|---|---:|---:|
| Qwen4 35B A3B | 4 | 1 |
| Qwen4 Uncensored | 4 | 1 |
| Qwen4 Abliterated | 4 | 1 |
| Qwen3.8 27B Uncensored | 4 | 1 |
| GLM 5.3 Flash Uncensored | 8 | 4 |

A unit is one reference Qwen position: 4 concurrent streams. A full GLM position is 4 units at 8 streams.
Credit follows **proven concurrency**, the highest level the gateway's own load test has passed on the miner's
current hardware. It is never what the miner advertises, and never what customers happened to send.

```
units = min(ceiling, gpuUnits × proven / slots)                    (in 1/8-unit steps)
ceiling = Σ over the SSH-verified GPUs of the class ceiling below
```

| GPU class (from the SSH check) | Ceiling per GPU (units) | Qwen streams that can count | Why |
|---|---:|---:|---|
| B300, B200 | 4 | 16 | ~4.5× the 5090's memory bandwidth and far more KV room |
| H200, GH200 | 3 | 12 | ~2.7× bandwidth |
| H100, RTX PRO 6000 | 2 | 8 | ~1.9× bandwidth; the PRO 6000 has the 5090's bandwidth with 3× its memory |
| RTX 5090, RTX PRO 5000 Blackwell, A100, RTX 6000 Ada, L40S | 1 | 4 | the reference card; the PRO 5000 (48 or 72 GB) has ~1.3 TB/s, below the 5090's ~1.8 TB/s |
| A6000, RTX 4090, RTX 3090 | 0.5 | 2 | |
| L4, A10 | 0.25 | 1 | |
| any other class | 0 | 0 | add it to the table first |

The ceilings scale with decode throughput (memory bandwidth) and KV-cache room against an RTX 5090, rounded
down. They are upper bounds only: the load test decides the credited level. Operators can change them without
a code change through `KITANI_LOAD_TEST_CEILINGS` (for example `b300:5`). Examples:

- An RTX 5090 that proves 4 Qwen streams earns **1** unit. Proving 16 still earns 1, because 1 is its ceiling.
- An RTX PRO 6000 that proves 8 Qwen streams earns **2**. One that proves 6 earns 1.5.
- A single B300 that proves 8 GLM streams earns the full **4** units of a GLM position, though it is one GPU.
- Four 5090s serving GLM have a ceiling of 4 but earn only what they prove. At 4 GLM streams that is 2 units.

### Proven concurrency: gateway load tests

The gateway sends N simultaneous synthetic requests to the miner. Qwen receives randomized inventory-ledger tasks and GLM receives randomized story prompts,
each with the model's pinned request shape, 96 tokens, temperature 0 and logprobs. N climbs the ladder 1, 2, 4,
6, 8, 12, 16, 24, 32, 48, 64. The last rung is the smaller of the class ceiling's concurrency and the miner's
advertised slots. A level **passes** only if:

1. every one of the N requests completes (finish reason `stop` or `length`, at least 24 tokens);
2. p95 TTFT at that level is within the v2 latency bar (`KITANI_V2_P95_TTFT_MS`, default 6,000 ms); and
3. the 10th-percentile stream decodes at or above the model's floor: 20 tokens/s for the three Qwen4 models,
   12 for Qwen3.8 27B and GLM 5.3 Flash (`KITANI_LOAD_TEST_FLOORS` overrides).

The climb stops at the first failed level. The gateway samples the highest passed level and a second distinct stream when available. A passing sample needs at least eight comparable positions with close top-five token distributions.

Qwen load tests use randomized inventory-ledger tasks so that two runs can be compared on calculated values. A conclusive distribution mismatch requires at least eight positions with the same preceding context. If outputs diverge earlier, an out-of-top-five token must recur on two independently sampled requests to establish a failure. One short comparison cannot assign zero. Historical mismatches from earlier checkers are queued for re-testing.

When the referee and miner have compatible token probabilities but their text diverges before eight comparable positions, the gateway can check one other stream from the same concurrency level. It selects that stream before seeing any verdict. A failed or disputed comparison cannot use a replacement. A pass still requires a full comparison. The public lookup identifies historical mismatches awaiting a corroborated re-test.

The gateway uses the Kitani reference endpoint when configured, then an attested miner, then an independent open-tier peer. If an open peer disagrees, another independent reviewer must corroborate the result before the test can record **proven = 0**. Both reviewers need recent passing SSH hardware checks. For a negative verdict both must match the candidate’s GPU class, and the reviewers must agree with each other for at least eight positions. An unavailable or divided panel produces an inconclusive attempt and leaves the previous conclusive result in place. A new miner earns proven units once it obtains a conclusive pass.

For Qwen4 35B batches of two to four streams, if the initial idle comparison
does not pass and no matching GPU class is available, two independent peers
can replay the original synthetic batch at the tested concurrency. Each must
have passed at that width or higher on its current hardware in the past day.
Both must match the miner and each other on at least eight comparable positions
under the existing thresholds. Missing or conflicting cross-class evidence
stays inconclusive. It cannot establish a failure or bypass the speed tests.


**Proven concurrency** is the highest level that passed the checks.
A failure that happens later, under the group's combined load, lowers an earlier pass.

**When tests run.**

- The first test runs as soon as the hotkey is serving with a passing SSH check. A new test runs after any
  hardware re-registration.
- After that, tests come at a **random, unannounced** time 12 to 24 hours after the last conclusive one, so
  at least daily.
- Qwen4 load tests can defer one isolated probability mismatch per hotkey and model
  per 24 hours when all 12 greedy tokens match, the top-five distributions overlap
  closely, and a separate sample passes. The result proves no new capacity.
  An idle retry is due after 30 minutes. Repeated mismatches still fail.
- After an output mismatch, the gateway schedules one early retry after 30 minutes
  if the previous conclusive test in the seven-day window passed on the same hotkey,
  model and registered hardware. Idle and group scheduling still apply. Capacity
  stays at zero until a pass. A second conclusive mismatch resumes normal scheduling.
- Results are kept insert-only in `subnet_load_tests`.
- Each epoch's credit is capped by the latest conclusive test that finished before the epoch closed. A
  failed spot re-test therefore drops pay to the level it actually passed, from that epoch on. A later,
  higher test never raises units already published for a term. Higher units apply from the next published
  term.
- Planning uses a test up to 72 hours old as is. An older test, up to 7 days old, counts only up to the
  customer concurrency observed in the last 7 days. Customers can confirm a level but never raise one.

**Safeguards against cheating and overload.**

- Hotkeys that share an IP address, a coldkey or a person are **tested together**. Start order is
  round-robin, and members that have stopped keep their proven load running while the others climb, so one
  GPU cannot answer for two hotkeys. Two hotkeys behind one GPU that handles 4 streams prove 2 each, not 4 each.
- Every claimed GPU must still belong to the hotkey (SSH UUIDs, one GPU per hotkey).
- A miner is tested only when idle. The gateway holds it, routing no new customers to it, and the test
  stops if any customer request starts. An interrupted test, or one with no referee available, is
  **inconclusive** and leaves capacity unchanged. Ordinary interruptions retry after 30 minutes.
- The gateway schedules all starts in a level within 400 ms. Missing decode overlap retries after
  10 minutes. A new miner may receive qualification traffic for up to one hour after a non-interrupted
  test if at least two concurrent streams passed at a lower level and the referee confirmed the samples.
  This requires the same registered hardware. Only conclusive results establish paid capacity.
- A busy miner is skipped until it has been due for 6 hours. Then the gateway drains it, waiting up to 90 s
  for in-flight requests.
- The gateway never takes the last free miner of a model away from customers unless that test has been
  overdue for 6 hours. A test takes about a minute.
- Bounds: at most 2 test groups and 128 synthetic streams at once gateway-wide, at most 8 hotkeys per group
  and 64 streams per hotkey.
- Synthetic requests are not customer jobs. They create no job row, no revenue, no traffic credit and
  nothing on the transparency page. The miner sees the normal request shape, not marked as a probe.

### Positions are filled by units

A group's target is `(primary + reserve) × gpuUnits` units. Members are taken in rank order (below), and each
is credited `min(its units, what the group still needs, group target − gpuUnits)`. The last term of that
minimum leaves at least one reference position for a second holder, so every group has redundancy. A member's role is
**primary** if its units start inside the first `primary × gpuUnits` units of the group, and otherwise
**reserve**. A big card can therefore fill several reference positions: a B300 proving 16 Qwen streams fills
3 of a 4-unit group, and the next-ranked miner fills the fourth.

If a ZDR group has only one qualified available miner, that miner can fill
otherwise vacant reserve units up to its proven capacity and the group
target. Those units still belong to the same primary. When a second miner
qualifies for a new term, the usual per-miner cap leaves room for redundancy.
Each hotkey and GPU still holds at most one assignment.

## Two tiers

Every model has two separately sized groups of positions.

| Tier | Extra requirement | Serves |
|---|---|---|
| ZDR | A current **production Sumsub** verification of the operator's coldkey (`verification_method='sumsub'`, `verification_source='sumsub:production'`, approved enrollment, not blocked) **and** a signed operator agreement, with ZDR routing enabled and unblocked for this hotkey under its current owner | Zero-data-retention requests first, then open requests |
| Open | None. No KYC. | Open requests. ZDR overflow only with separate, active ZDR approval. |

Verified owners can sign in with the registered coldkey at [Manage hotkeys](https://provider.kitani.ai/#account?manage=1) and set **Paid tier** per hotkey. **Auto** considers ZDR first if eligible, then Open. **Open only** removes that hotkey from ZDR selection and ends its ZDR challenge on the next refresh. Switching back requires a new challenge where applicable. Save before roster preparation. Published assignments, KYC and the separate ZDR routing switch stay unchanged. A hotkey or GPU can hold only one paid position. Changing tiers guarantees neither a seat nor a unit count.

Both tiers also need every check in [Eligibility](#eligibility-pass-or-fail). A ZDR-eligible miner can hold an
open position when the ZDR positions are full. One hotkey and one physical GPU hold at most one position
across all models and tiers. There is no per-operator limit on the number of positions.

## Sizing positions from demand

Each tier is sized from that tier's own paid traffic. ZDR jobs are the ones api2 sends through the ZDR
endpoint, and every other job is open traffic. Demand counts completed, charged, net-funded jobs from the last
7 days, and excludes customers linked to any registered or recently observed miner wallet.

For each model and tier, over the trailing 7 days:

- `p99`: the time-weighted 99th percentile of concurrent requests (the level the model is at or below for 99%
  of the time).
- `peak`: the maximum number of concurrent requests.

The positions each model and tier need are:

```
primary  = max(1, ceil(1.25 × p99  / slots))
reserve  = max(primary + 1, ceil(1.25 × peak / slots)) − primary
```

Primary positions therefore cover p99 with at least 25% headroom. Primary plus reserve positions cover the
peak with the same headroom. Every model and tier has at least one primary and one reserve position.

The **target units** (the denominator of capacity pay) are:

```
U = Σ over models and tiers of (primary + reserve) × gpuUnits
```

### Automatic growth

When a model's 7-day peak exceeds 80% of its roster capacity (`peak > 0.8 × (primary + reserve) × slots`, or
equivalently `ceil(1.25 × peak / slots) > primary + reserve`), the next published term adds positions
automatically. The same holds for p99 against primary capacity. Growth needs no notice, because new
positions are vacancies and the best-ranked candidates fill them.

### Shrinking needs 7 days' notice

When demand falls, the size holds and the published plan carries a public shrink notice for that model and
tier: `shrink: {primary, reserve, noticedEpoch, effectiveEpoch}`, with `effectiveEpoch = noticedEpoch +
ceil(7 days / epoch)` (140 epochs). The smaller size applies only to terms that start at or after
`effectiveEpoch`. If demand recovers during the notice, the notice is withdrawn. The size never drops below the
level that was announced 7 days earlier. A deeper cut needs a new notice. When a group shrinks, its
lowest-ranked members leave first.

## Eligibility: pass or fail

A candidate must pass all of these checks. None of them is a ranking.

1. Admitted and not draining, miner version 0.2.5 or newer, not banned (hotkey or coldkey).
2. A successful liveness probe in the last 15 minutes.
3. A passing **active SSH hardware check** after the current registration, no older than 24 hours, and every
   claimed GPU still belongs to this hotkey (one GPU per hotkey).
4. No failed non-admission verification (spot check, recheck, attestation) in the last 24 hours.
5. Qualification evidence since `max(now − 7 days, hardware registration)`, or earlier after a same-class move
   (see "Moving to the same GPU class" below), counting only completed, charged, net-funded, non-miner-linked jobs:
   - at least 100 requests;
   - at least 99% of settled requests completed;
   - p95 completion time of 180 s or less;
   - a passing gateway load test on the current hardware (proven concurrency of 1 or more and a known GPU class);
   - gateway dispatch failures at or below 1% at 20 or more attempts, and below 50% at
     5–19 attempts. Fewer than five attempts are inconclusive. The gateway uses the current
     and preceding 23 hourly buckets since restart. Gateway-confirmed context overflows, gateway send failures,
     delayed gateway timers (at least one second late), and corroborated input rejections
     (400/413/422 before generation from distinct hotkeys under two registered coldkeys
     with no successful retry) are excluded. The gateway checks sampling, stop strings,
     tool selection and structured output parameters before routing. A miner-supplied
     context label alone cannot exempt a refusal.
     If the gateway closes a session to enforce a response spot check, interrupted
     streams still count in immediate routing health. They add neither an attempt
     nor a failure to dispatch qualification. Earlier errors, ordinary disconnects,
     the spot decision and the re-admission requirement still apply.
     A successful retry counts prior input refusals against the refusing miners. Timeouts
     and server errors still count even if every attempted miner fails.
     The public leaderboard groups counted HTTP 400s by allowlisted reason and parameter
     in `dispatch_qualification[model].upstream_400`. Connector labels are diagnostic only.
     Missing or unrecognized labels appear as `unknown`. No prompts, values or upstream
     error text appear in this breakdown. Null and empty-list stop options are omitted.
     Invalid Unicode, non-finite numbers, empty stop strings and lists with more than four
     stop sequences fail before dispatch. The gateway returns HTTP 400 without truncating
     the list. Oversized lists increment only an aggregate diagnostic counter
     (`kitani_subnet_stop_limit_rejections_total`) and never enter miner qualification.
     If all three attempts for one request report the same recognized serialization
     error before any chunks, the gateway excludes those attempts from qualification
     only when all three hotkeys, registered owners and IPs are distinct. Short-term
     routing health still records the errors. Unknown and transport errors still count.
6. **Latency bar.** The p95 of normalized TTFT must be at or below `KITANI_V2_P95_TTFT_MS` (default
   6,000 ms). Normalized TTFT is `(time from dispatch to first token) / (1 + max(0, prompt tokens − 1000) /
   4000)`. The bar uses **US customers'** requests (the country api2 forwards in `x-kitani-customer-country`)
   once there are at least 20 timed US requests. Below that it uses all customers, and with fewer than 20
   timed requests in total the check fails. The bar is pass/fail, so a miner far from the Atlanta gateway is
   not ranked lower for distance once it clears the bar.

A seated ZDR miner can retain its assignment when its model's ZDR p99
concurrency is zero and customer traffic is too sparse to meet the sample
minimum. In either Open or ZDR, a returning reserve below the request minimum
can compete with at least 95% seven-day uptime and a passing load test within
72 hours covering its assigned slots. Ranking and challenges still apply.
The same hotkey, owner and verified GPU set must still qualify.
The gateway still requires current identity, agreement, hardware, liveness and
a passing load test. Available completion and latency evidence still applies.
When a reserve becomes a primary, the same sparse-traffic waiver applies to
one renewal decision because it happens before the first primary term starts.
The two consecutive published terms must show reserve then primary for the
same hotkey, operator, owner, GPU set, model and tier. A preview alone does
not qualify. A second consecutive primary term ends this grace. The separate
zero-demand ZDR rule still applies. New applicants must meet the normal minimum.

## Moving to the same GPU class

Rented GPUs are often reclaimed, so a miner that re-registers on identical hardware does not start again
from zero requests. The evidence window reaches back before the new registration when all of these hold:

- the GPU classes of the new registration (from the SSH check, for example one `rtx5090`) are the same as on
  every passing active SSH check since the start of an unbroken same-class run, and the last check before
  the move was on that class. Any GPU of unknown class means no carry-over;
- the new registration has passed a fresh SSH check (eligibility check 3);
- the gateway's load test on the new hardware passed, per model, at or above the last proven concurrency
  from before the move (and at least 1).

The window then starts at `max(now − 7 days, the first SSH check of that same-class run)`, so customer
requests served on the earlier same-class hardware still count. Uptime, SSH pass history and GPU-work rate
are per hotkey over 7 days and were never reset by a move. A move to a **different** GPU class still
starts from the registration. The forced load test after any re-registration still runs, and the proven
concurrency, units and pay come only from the new test. A model whose new test is pending or below the
old level counts only post-move evidence until a later test reaches the old level. Qualification traffic
rotation is unchanged. The hotkey lookup shows `progress.evidence_since` and
`progress.carried_from_previous_hardware` for each model.

From SN132 epoch 416036 (December 14, 2026 at 19:12 UTC), the gateway targets
5% of the last hour's qualifying paid completions per model and tier for unseated
miners, rising to 10% where assigned units fall short of the target. The prior
rule offered every twentieth ordinary paid selection. The minimum stays at
100 requests in seven days and 20 timing samples. These are targets, not quotas.

Only net-funded, completed, charged work without a known miner wallet link counts
toward the hourly target. Unseated overflow counts too. Positive sparse demand
rounds up to at least one opportunity. If behind, the gateway offers at most one
trial every five fresh eligible decisions, or the next opportunity after a minute
of inactivity. Existing conversations, fastest routing, customer restrictions,
ZDR permissions and health filters still take precedence.

After collecting 100 requests and timing evidence, an unseated miner that
misses only the p95 TTFT bar by at most 10% can still receive recovery trials.
The median must meet the original bar and a full passing load test is required.
An unseated miner failing only the seven-day completion-time bar can also
receive recovery trials with a fresh full load-test pass if the latest 50
eligible funded attempts all completed with valid durations and their p95
is at most 180 seconds. The original TTFT bar must pass in this case.
The two recovery paths share the same budget.
The gateway allows up to six confirmed recovery dispatches per hotkey and model in a trailing
hour across tiers, within the existing trial budget. It counts the greater of
confirmed dispatches in memory and qualifying completions in that hour. Picking a miner
or dropping a send costs no slot. A queued write temporarily holds a slot until
the miner responds or the stream fails. A confirmed send counts even if the
request later fails. Only settled
history survives a gateway restart. Demand may yield fewer or no picks.
The original latency bar and seven-day evidence window still apply to selection.

The gateway ranks operators by projected completions per observed online hour,
then ranks their hotkeys the same way. Linked identities share one turn, with
coldkey fallback when unlinked. Successful liveness intervals overlap only once
for an operator. Settled history survives restarts and disconnections. Pending
picks are provisional until the next refresh. Missing or stale evidence pauses
special routing. The dashboard projects time to 100 from the past day's pace,
without predicting expiry of earlier evidence or future demand. Concentration
(fewer than three paying accounts or over half from one in a day) is monitored
in aggregate only. No payout rule or miner software changes.

## Ranking

Valid candidates for a model and tier are ordered by:

1. Seven-day uptime uses the last 2,016 completed five-minute UTC slots, compared in 0.1% steps.
   Each slot counts once if the gateway recorded at least one successful liveness probe for the
   hotkey and no failed probe. Missing slots score zero. The denominator stays at 2,016.
   The gateway uses the probe completion time. A probe recorded at 14:25:00 UTC belongs to
   the slot that ends at 14:30 UTC. A fresh pass can satisfy the separate 15-minute liveness
   requirement immediately. The rule leaves signed epoch uptime and vesting calculations unchanged.
2. SSH-check pass history: passing active SSH checks divided by all active SSH checks in the last 7 days,
   compared in 1% steps;
3. verified GPU-work rate: the share of the last 7 days' joint GPU-work rounds in which the hotkey produced
   a verified rate, compared in 1% steps. The gateway excludes misses for GPU-work capable miners
   busy with paid customer traffic at sampling or interrupted by that traffic during a pending challenge.
   A paid dispatch must reach the miner socket. After the work window, an opening
   must still be within its deadline and have started or made validated progress
   within 1.5 seconds. Once the gateway has the complete proof, it finishes checking
   even if a customer request arrives. Excused rounds earn no verified work.
   Confirmed unpaid dispatches (free traffic, replays and probes) can excuse up to 2% of the remaining
   rounds, rounded down. Only active work within 15 seconds of dispatch or a direct interruption counts.
   A miner's own busy report alone earns no exemption. Unmarked historical rounds still count. The denominator is at least 25% of
   all rounds (rounded up) or 24 rounds, whichever is larger, capped at the total round count.

If the gateway has reserved a miner for a load test, hardware check or idle
verification when its liveness probe is due, the gateway can send the probe
after the hold ends in the same five-minute slot. Only a successful probe
earns uptime. A hold that lasts through the slot earns no credit. A failed
probe, timeout or miner-reported busy response gets no second attempt.

Ties on all three are broken by:

4. operator diversity (fewer positions already held in this group by the same person);
5. more proven units;
6. lower normalized service time (TTFT plus the time to decode 32 tokens);
7. hotkey order.

### Incumbency and challenges

Selection is not first-come-first-served, and there is no race at publication time.

- A valid incumbent (a member of the previous term's group) keeps its position.
  Existing units are reserved first, subject to current proof, member limits,
  group size and successful challenges. A vacancy filler can receive only
  remaining units, even if it ranks higher for dispatch.
- **Vacancies** go immediately to the best-ranked valid candidates. These are new positions from growth,
  incumbents that left, and incumbents that fail a pass/fail check.
- A **challenger** replaces the group's **weakest** valid incumbent only after it has been strictly ahead of
  that incumbent on criteria 1 to 3 at every refresh (every 5 minutes) for **24 hours of active challenge time**. Ties
  and tiebreaks never count as beating an incumbent. Losing qualification or failing to beat the weakest valid incumbent in
  a full group resets the clock. During a vacancy, an existing qualified challenger can pause for
  less than three consecutive hours. Paused time earns no progress. At three hours the clock resets.
  A paused clock cannot displace anyone. Vacancies are still filled in rank order.
  Each ready challenger replaces at most one incumbent per term.
  After returning holders retain their existing units, each successful challenger
  inherits the units previously credited to the holder it replaced, limited by
  its own proven capacity, the member cap and remaining group budget. Multiple
  winners inherit in challenge rank order. Only then can holders expand into
  spare capacity. The new credits carry forward under normal renewal rules.
  This applies to future selections in both tiers. Published rosters stay fixed.
- An Open holder can start or continue a ZDR challenge for the same model if
  fully ZDR-eligible. The usual 24-hour lead is required to replace a valid holder.
  Winning the ZDR position releases the Open position in that same plan.
- Challenge clocks are stored in `subnet_roster_challenges`, so they survive gateway restarts. They are
  public in the capacity view.

Within a group, units are filled in rank order (see [Positions are filled by units](#positions-are-filled-by-units)). Members whose units start inside the primary share are primary and the rest are paid reserves.

## Capacity pay (75%)

For epoch `E` with pool `P` (µ$):

```
capacity_budget = floor(P × 75 / 100)
score_h         = floor(min(units_h, units proven by the latest test before E closes) × 10^6 × uptime_h)
                                                       (0 if gated, re-owned or absent)
credit_h        = floor(capacity_budget × score_h / (U × 10^6))
```

`uptime_h` is the epoch's liveness uptime: successful probes divided by the larger of probes attempted and
probes expected. A ZDR-tier member's credit is further multiplied by the share of its successful liveness
samples that explicitly confirm identity and the agreement. Any amount cut this way goes to leftover.

Unfilled positions and partly demonstrated positions earn nothing directly. Their share of the budget
becomes leftover.

### Uptime vesting (72 hours)

An **outage epoch** for a hotkey is one where it was absent from the signed stats, failed an integrity gate,
or had uptime below 85% (more than about two missed 5-minute probes). An epoch that the gateway did not
sign is not counted against anyone.

Liveness probes use fixed five-minute windows with randomized timing. On startup the gateway
checks which miners have already been probed in the current window. A recorded failure still
counts, and reconnecting cannot generate a second attempt for that window. For reviewed restart
incidents, an operator can bridge a vesting gap only for an ungated miner with at least 75% uptime,
nine successful probes, repeated admissions and no failed checks that epoch. This affects streak
continuity only. Signed scores, rankings and settled payments stay unchanged.

For Qwen3.8 on RTX 5090, the gateway can preserve vesting continuity for an isolated
distance-only mismatch within the variation reproduced on its calibrated references.
The private audit must show full-length sampled comparisons, matching peer scores on
both retries, no out-of-set tokens, and no separate reference or third-peer verdict.
The signed epoch must have full uptime. A prior successful spot check, recent active
hardware verification and three subsequent model rechecks spanning at least an hour
are required. Missing evidence, repeated failures or another failure in the same
epoch prevent the correction. This does not clear the original gate, change verifier
eligibility, rewrite a published roster or issue a payment for the failed epoch.

For checks recorded before expanded first-token verification, a narrow
historical vesting review covers one isolated sampled-token mismatch on any
model. It requires four low-distance comparisons sharing four of five
alternatives, a full mutual replay, full uptime, clean surrounding history,
prior and subsequent successful spot and hardware checks, and at least
three passing model rechecks spanning an hour. Current failed expanded
checks cannot qualify for this historical review. Signed gates, settled
payments and verifier restrictions remain unchanged.

Both roster planners exclude the exact failed check from the rolling 24-hour
verification restriction when the signed epoch and the vesting review above
support a correction. This also applies to eligible, explicitly reviewed
verifier and stale GPU claim failures. A restored streak alone never grants
clearance. Other failures still count, including newer checks on the same
hotkey. Restart adjustments do not excuse verification failures. This affects
future selection only and does not guarantee a seat.

`streak_h` is the number of consecutive outage-free epochs ending at `E`, counted from the signed epochs.
`V = ceil(72 h / epoch) = 60` epochs.

| State at `E` | This epoch's credit | Pending balance |
|---|---|---|
| Outage at `E` (`streak_h = 0`) | added to pending | the previous pending balance is **forfeited**; only this hotkey's |
| `0 < streak_h < V` | added to pending | carried |
| `streak_h ≥ V` (vested) | paid now | released now, up to the room left in this epoch's capacity budget |

A release is bounded by `capacity_budget − version cut − credit paid now`. If that room is smaller than
all the releases due, they are scaled down in proportion and the rest stays pending: it is not lost.
Credit that is unpaid in an epoch, because it is pending, becomes that epoch's leftover. The ledger
`subnet_capacity_vesting` stores, per epoch and hotkey, the pending balance after the epoch, the amount
released and the amount forfeited. The first v2 epoch already counts streaks from the signed epochs before
activation, so a miner that has been up for 72 hours is vested at activation.

## Traffic pay (25%)

```
traffic_budget = P − capacity_budget
cash_h         = Σ positive funding credited in E for jobs h served (µ$), per customer, after the customer cap
due_h          = floor(7 × cash_h / 10)                           (70% of customer revenue)
usage_h        = due_h                                   if Σ due ≤ traffic_budget
               = floor(due_h × traffic_budget / Σ due)  otherwise  (scaled down, never up)
```

- Revenue is valued at the epoch in which it was funded (the existing funding ledger, which backs credit by
  cash received).
- **Self-traffic earns $0.** Jobs paid by an account linked to the serving miner's hotkey, or to the coldkey
  in that epoch's liveness evidence (api2 operator links and TAO or alpha senders), are excluded. Refunds of
  credit awarded before a link was found are still recovered.
- **No single customer counts for more than 25%.** Let `s_c` be customer `c`'s counted cash across qualifying
  (ungated) miners. Each customer counts for at most `L`, where `L` is the water-filling limit that
  satisfies `min(s_c, L) ≤ 0.25 × Σ min(s_c', L)`. A miner's cash from an over-limit customer is scaled by
  `L / s_c`. With fewer than four customers, everyone counts as the smallest of them. The limit is signed as
  `customer_cap`.
- Non-roster (overflow) miners earn traffic pay but no capacity or leftover.

## Rollover to eligible positions

```
allocated = Σ (credit paid now + released) + Σ usage + version cut
vacancy burn = min(unspent capacity after releases, floor(capacity budget × vacant units / target units)) from 416214
leftover  = P − allocated − vacancy burn
policy burn = floor(leftover / 2) from earning epoch 416198, zero before
rollover = leftover − policy burn
```

The change starts December 22, 2026 at 21:36 UTC, including for rosters already in effect. Rounding uses whole microdollars.

Leftover includes unfilled and under-demonstrated positions, pending credit, identity cuts and
unused traffic budget. A recipient needs positive capacity score, a current miner version (or a prorated cut under active adoption enforcement) and a vested
streak. If no such member has vested, all positive-score members on the current version qualify.

1. Each eligible paid roster member has one position for the cap. Multiple units credited
   to one hotkey share one cap. Distinct positions held by the same person each have their own cap.
2. Split the rollover in proportion to each position's capacity score, rounding by largest
   remainder with ties broken by hotkey. Each position can receive at most
   `floor(rollover × 10 / 100)` microdollars, based on the amount after the policy burn.
3. Fix each over-limit award at the cap. Redistribute the excess by score among the remaining
   positions and repeat until every award fits or all positions reach the cap.

For example, if $100 remains, $50 burns and $50 rolls over. Two eligible positions under one operator can receive up to $5 each.
With eight eligible positions, each receives $5 and another $10 burns. With at least ten eligible positions,
the full $50 rollover can be distributed apart from rounding. A miner's total weight can still exceed 10%
because payments for earned capacity, released credits and usage are separate.

## What burns

| Burned | Amount |
|---|---|
| Vacant published units | Remaining unused capacity attributable to empty units, starting at 416214 |
| Connector adoption | 50% or 75% of new awards, prorated by nonmatching samples while enforcement is active |
| Legacy outdated-version cut | `amount × outdated_samples / (2 × all_samples)` of each capacity credit and each traffic award |
| Refund recovery | `min(debt_h, base_h + usage_h)`, where debt is a reversal priced at the fraction originally credited plus carried debt |
| Rounding | At most a few µ$ per epoch |
| Policy burn | Half the leftover from epoch 416198 onward |
| Unallocated rollover | The remainder after all eligible positions reach their limit, including the full amount if nobody qualifies |

`burn_micro_usd` in the signed summary is the exact amount sent to UID 0.

## Worked example

The figures are illustrative. They assume today's miner pool of about **$2,470 per day** (20 epochs, so
**$123.50 per epoch**) and the Dec 7 baseline demand as open traffic: p99 / peak of 24/30, 24/29, 11/16, 9/13
and 18/32. They also assume negligible ZDR traffic. Actual sizes come from the 7-day data at publication.

**Positions.** For open Qwen4: `primary = ceil(1.25 × 24 / 4) = 8` and `reserve = ceil(1.25 × 30 / 4) − 8 = 2`.
The full open tier is Qwen4 8+2, Uncensored 8+2, Abliterated 4+1 and Qwen3.8 3+2, which is 30 Qwen units,
plus GLM 3+2 at 4 units each, which is 20. That makes **50 open units**. The ZDR tier is 1+1 for each model,
which is 8 Qwen units plus 8 GLM units, so **16 ZDR units**. **U = 66.**

**Budgets per epoch.** `capacity_budget = 123,500,000 × 75 / 100 = 92,625,000 µ$` and `traffic_budget =
30,875,000 µ$`. Per day, that is $1,852.50 for capacity and $617.50 for traffic.

**A vested RTX 5090 on an open Qwen4 primary position**, load-tested at 4 concurrent streams (1 unit) and 100% uptime:
`score = 1,000,000` and `credit = floor(92,625,000 × 10^6 / 66 × 10^6) = 1,403,409 µ$` per epoch, which is
**$28.07 per day**. It also served customers paying $30 per day, none of it its own and no customer over the
cap. That gives `usage = 0.7 × 30` = **$21.00 per day**, inside the traffic budget.

**Leftover.** Suppose 40 of the 66 units are filled and demonstrated, and traffic pay totals $200 per day.
Unused capacity is `26 × 28.07 = $729.77` and unused traffic is `617.50 − 200 = $417.50`. That makes $1,147.27
per day of leftover. Half rolls over. Assuming no position holds more than 4 units and all units qualify, this works out to **$14.34 per unit per day**.

**Total.** The 5090 earns `28.07 + 21.00 + 14.34 =` **$63.41 per day**. A GLM member that proves 8 streams,
whether one B300 or four 5090s, earns `4 × (28.07 + 14.34) = $169.64 per day` plus its traffic.

**Bigger cards.** An RTX PRO 6000 that proves 8 Qwen streams holds 2 units and earns `2 × (28.07 + 14.34) =
$84.82` per day before traffic. A B300 proving 16 Qwen streams in the 10-unit open Qwen4 group holds 4 units,
$169.64. One that advertises 64 slots but slows below 20 tokens/s per stream beyond 4 proves 4 and holds 1 unit,
the same as a 5090.

**A failed spot re-test.** If the PRO 6000's unannounced re-test on Thursday only passes 4 streams, its credit
from the next epoch on is 1 unit ($56.75 per day) until a later term publishes it at its new level. The unpaid
unit becomes leftover for the rest of the roster. If the miner ran outdated software for half of
an epoch's samples, 25% of that epoch's credit and traffic would burn instead.

**Vesting.** A newly assigned 1-unit miner with no 72-hour history accrues `1,403,409 µ$` pending per epoch.
After 60 outage-free epochs it is vested. Its **$84.20** of pending credit is released in that epoch, within the
capacity budget's room, and from then on it is paid every epoch. If it has an outage at hour 50, it forfeits
the roughly $58 pending at that point. Its streak restarts, but nothing it was already paid is touched, and
earned base and traffic pay stay intact while less may be available for rollover. Meanwhile its unpaid credit entered the leftover calculation in each earning epoch.

## Verification counts per person

The rule: **one person = one Sumsub identity = one coldkey, and all of that person's hotkeys go under it.
Share is counted per person.**

Identity counts **per person (one Sumsub identity)**, not per coldkey. The gateway maps each verified coldkey
to a person. It uses `subnet_verified_persons(coldkey, person)` first, written by the provider portal or an
operator from the Sumsub applicant, or from the applicant Sumsub matched as a duplicate. Next it uses the
production enrollment's `applicant_id` or `person_id` when the provider schema has one. An unlinked coldkey
counts as its own person. One person therefore:

- earns at most **one readiness unit** in the transition allocation, however many coldkeys it registers (the
  readiness share is divided per person, not per coldkey);
- counts as **one operator** for roster diversity tiebreaks.

One person may still hold many positions on merit.

## Routing

ZDR requests prefer ZDR primaries, then ZDR reserves. If neither can serve the request, other approved
miners can handle overflow, including Open holders on the same model. Each attempt and retry requires
current ZDR routing consent for the registered hotkey and owner. If no eligible route is available, the
gateway returns HTTP 429. It never sends the request to an unapproved miner.

Open requests prefer Open primaries, then Open reserves, then idle ZDR positions, then overflow. Both
types of traffic share the same assigned slot limit. Serving overflow earns no extra position or capacity
units. The normal funded usage rules apply once per job. Self-traffic exclusions and context limits still
apply. Published rosters stay fixed even if a miner turns off ZDR routing during a term.

## Public preview and endpoints

Everything below is public and contains no coldkeys, GPU ids, emails, IPs or prompts.

- `GET /v1/subnet/leaderboard?view=capacity` returns the policy, `activation` and `earliest_start` (both the ISO start of `KITANI_V2_FROM_EPOCH`), `publish_by`, the budget
  split, vesting, latency bar, ranking order, `demand_7d` per model and tier, and the `active`, `upcoming`
  (next published term) and `preview` rosters with targets and shrink notices. It also returns open
  `challenges` with effective `since`, `paused` and `ready_at` (null during a pause), and `miners`, a per-hotkey preview.
- `GET /v1/subnet/leaderboard?view=capacity&hotkey=<ss58>` returns, per model, the assignment (tier, role,
  rank, units, incumbent); the rank in each eligible tier and any challenge clock; qualification progress
  (requests, completion, p95, concurrency, `evidence_since`, `carried_from_previous_hardware`); `uptime_7d`, `ssh_pass_rate_7d` and `gpu_work_rate_7d`; normalized
  TTFT (p95, median, basis, bar); and **`projected_v2`**. That projection is a shadow estimate of USD per day
  for capacity, traffic and leftover at the latest pool quote, assuming full uptime and a vested streak. For
  unassigned miners there is `projected_v2_if_assigned` instead.
  The response also carries a `v2` object for the miner pages: `tier`, `kyc` (`verified`, `pending` or
  `none`), `agreement`, `uptime_7d`, `ssh_history_days`, `vesting` (`{hours, of: 72}`), `position`
  (`{model, role, units, slots}` or null), `rank` (`{model, rank, positions, weakest_holder_gap}` or null),
  `challenge` (`{model, since, hours, of: 24}` or null), `load_test` and `projected_usd_per_day` (`{capacity, traffic,
  leftover, basis}`). `load_test` is `{model, proven_concurrency, units, ceiling_units, last_test_at, note}`, and
  each evidence row carries one too. The next test time is never published. The capacity view also lists `models[].tiers` (`{zdr|open: {positions, filled}}`).
- `GET /v1/subnet/economics` (cached 60 s) returns pool economics from the latest pinned quote:
  `miner_pool_usd_per_day`, `tao_usd`, `miner_tao_per_day`, the shares (`miner_share` 0.41, `capacity_share`
  0.75, `usage_share` 0.25, `usage_cash_multiplier` 0.7, `customer_cap` 0.25), `capacity_units` (U of the
  current preview), `usd_per_unit_day` (the pool × 0.75 / U) and `usage_revenue_usd_24h`. The gateway prices
  the pool in TAO and does not quote alpha, so `alpha_usd` and `miner_alpha_per_day` are null. It returns 404
  until `KITANI_V2_FROM_EPOCH` is set.
- `GET /v1/subnet/leaderboard` adds a compact `v2` object per miner, with its assignment, ranks,
  qualification, the ranking evidence, TTFT and projected USD per day.

## Signed epoch summary

v2 epochs are signed with `scoring='capacity_v3'` and `allocation_basis='emissions_v2'`. The summary fields
are `v2_from_epoch`, `paid_roster_policy`, `paid_roster_epoch` (the published plan used, which can be an
earlier carried-forward term), `paid_positions`, `paid_units`, `load_tested_units` (the units actually credited after re-test caps) and
`target_units`. The money fields are
`capacity_credit_micro_usd`, `capacity_vested_micro_usd`, `capacity_released_micro_usd`,
`capacity_pending_micro_usd`, `capacity_forfeited_micro_usd`, `leftover_to_roster_micro_usd`, `leftover_burn_micro_usd` (policy burn when positive), `vacancy_burn_micro_usd` (when positive),
`leftover_recipients`, `leftover_position_cap`, `leftover_unallocated_micro_usd`, `usage_micro_usd`, `version_withheld_micro_usd`, `identity_withheld_micro_usd`,
`recovered_micro_usd`, `burn_micro_usd`, `vesting_epochs` and `customer_cap`. `capacity_micro_usd` includes
vested, released and leftover pay. Signed epochs are never rewritten.

## Data and privacy

The gateway reads metadata only: job status, timing, charge, funding, the ZDR flag, the customer's
two-letter country, and normalized TTFT. It never reads prompts or responses. Known miner-linked customers
are excluded from demand and evidence. This cannot prove that every undisclosed self-funded account has
been found. The 25% customer cap limits what any such account can earn.

## Before activation (v1)

v2 starts at epoch **415974**, the epoch in effect at Fri Dec 11 2026, 12:00 PM EST (it runs 11:48 AM to
1:00 PM), published as `earliest_start` 2026-12-11T16:48:00Z. When `KITANI_V2_FROM_EPOCH` is set the gateway
ignores `KITANI_PAID_ROSTER_FROM_EPOCH`, so no v1 paid term starts before that date. Without v2 configured,
the earlier `demand-roster-v1` policy applies if `KITANI_PAID_ROSTER_FROM_EPOCH` is set. That policy has fixed targets of 34 positions and 49 units, publishes only once all five models are
covered, and pays one combined tier with identity required. Otherwise the transition allocation applies.
From the v2 activation epoch on, v1 publishes no further terms, and v1 snapshots are never reinterpreted
under v2.

### Incoming seat protection on SN132

A miner without an active assignment can receive a temporary weight floor of
0.005% while waiting for a published primary or reserve seat. Only complete
epochs after publication that settle before activation qualify, for at most
24 hours. Preview seats, late catch-up settlements and active seats do not qualify.
The miner must have completed normal vesting before the lock, maintain the
same verified hardware and operator, pass current qualification without a
traffic waiver, have full epoch uptime, and meet version and identity checks.
Missing evidence, gates, debt or refund recovery prevent payment.

One seat per operator and GPU can receive protection in a rolling seven-day
window. The first award pins that seat for the term. The gateway checks the
coldkey, linked identity, hotkey and device IDs against signed award history.
Payments cover only the difference below the floor after normal rewards.
They draw exclusively from that epoch's leftover policy burn, capped at
0.05% of the total miner pool across all recipients. If funds are scarce,
each recipient has the same reduced maximum. Unused funds stay burned.
The signed rewards.seat_protection entry lists the target term, hotkeys
and total microdollars included in capacity. No private identifiers are added.

This reduces pruning risk. Chain registration rules, validator timing and
weight rounding still apply. No immunity, retroactive payment or seat change
is implied.

### Temporary vacancy payments

If a reviewed verification failure fell within the 24 hours before roster
preparation, a returning miner may temporarily fill unused units in the same
model and tier. The gateway checks the original failed check IDs against
approved vesting reviews. A later pass, a preview or a restored streak alone
cannot qualify. A reviewed `known_answer_confirmed`
counts as one blocking incident because the retry already confirmed the
mismatch. The older `known_answer_failed` requires two reviewed failures.

The miner must have held a seat in the previous term and have a published
seat in the next term before the earning epoch starts. The hotkey, owner,
verified identity and GPUs must match across those seats. The incoming seat
checks and seven-day limit also apply. The operator cannot already hold
this model in either tier. A regular seat on a different model is allowed
only on a distinct hotkey and GPUs. Every liveness sample must show the
current release and owner.

The live roster marks conditional seats with `temporary` and an exclusive
`until_epoch`. They expire at activation and confer no incumbency. Units
cannot exceed either assignment, proven capacity, the current per-member
cap or the unfilled group target. Published plans and signed epochs stay fixed.

The gateway calculates all ordinary rewards, releases and floor amounts first.
At settlement, a qualifying seat can receive the following amount, rounded down.

```
temporary payment = residual vacancy burn × temporary units / all published vacant units
```

The miner keeps the larger of this payment and its incoming seat top-up.
If releases leave no vacancy burn, no temporary payment is made. Temporary
units earn no rollover or deferred credit. The signed `rewards.vacancy_fill`
entry records the target term, public hotkeys, models, tiers, units and paid
microdollars. The remaining vacancy burn excludes those payments.
