# SN132 v2 miner emissions: demand-sized paid capacity

Policy `demand-roster-v2`. It takes effect at `KITANI_V2_FROM_EPOCH` and is frozen for three months after
activation. Activation steps and environment variables are in [V2-ACTIVATION.md](V2-ACTIVATION.md).
Before activation, the [v1 policy](#before-activation-v1) stays in force.

The miners' 41% of SN132 emissions (the *miner pool*) is valued in USD once per epoch, before the epoch
starts, and then split as follows:

| Budget | Share of the miner pool | Who earns it |
|---|---:|---|
| Capacity | 75% | Paid-roster positions, sized to customer demand |
| Traffic | 25% | Any admitted miner, for paid customer requests |
| Leftover | Whatever capacity or traffic does not pay out | Roster miners, in proportion to capacity |

Leftover is **not burned**. Only penalties burn: the 50% outdated-version cut, refund recovery and rounding.
If no roster member can receive leftover (an empty roster), it burns. Nothing in this policy promises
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

A member's credited units are:

```
units = min(gpuUnits, verified GPUs claimed) × min(slots, observed concurrency) / slots
```

Observed concurrency is the peak number of the member's own completed, funded, non-miner-linked jobs
running at once over the last 7 days. A Qwen position earns at most 1 unit and a GLM position at most 4.
Claiming more GPUs than the model needs cannot raise a position's allowance.

## Two tiers

Every model has two separately sized groups of positions.

| Tier | Extra requirement | Serves |
|---|---|---|
| ZDR | A current **production Sumsub** verification of the operator's coldkey (`verification_method='sumsub'`, `verification_source='sumsub:production'`, approved enrollment, not blocked) **and** a signed operator agreement | Zero-data-retention requests first, then open requests |
| Open | None. No KYC. | Open requests |

Both tiers also need every check in [Eligibility](#eligibility-pass-or-fail). A ZDR-eligible miner can hold an
open position when the ZDR positions are full. One hotkey and one physical GPU hold at most one position
across all models and tiers. There is no per-operator cap.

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
5. Qualification evidence since `max(now − 7 days, hardware registration)`, counting only completed, charged,
   net-funded, non-miner-linked jobs:
   - at least 100 requests;
   - at least 99% of settled requests completed;
   - p95 completion time of 180 s or less;
   - an observed concurrency of 1 or more;
   - gateway dispatch failures at or below 1% when there are 20 or more attempts.
6. **Latency bar.** The p95 of normalized TTFT must be at or below `KITANI_V2_P95_TTFT_MS` (default
   6,000 ms). Normalized TTFT is `(time from dispatch to first token) / (1 + max(0, prompt tokens − 1000) /
   4000)`. The bar uses **US customers'** requests (the country api2 forwards in `x-kitani-customer-country`)
   once there are at least 20 timed US requests. Below that it uses all customers, and with fewer than 20
   timed requests in total the check fails. The bar is pass/fail, so a miner far from the Atlanta gateway is
   not ranked lower for distance once it clears the bar.

Miners still collecting evidence receive qualification traffic: every 20th ordinary routing decision for a
model goes to a healthy, unassigned miner that is still below 100 requests or 20 timed responses. These
opportunities rotate across owners and then hotkeys. That traffic earns the normal traffic reward.

## Ranking

Valid candidates for a model and tier are ordered by:

1. 7-day uptime: successful liveness probes over the last 7 days divided by the probes a miner online all
   week receives (`floor(7 days / liveness interval)`), compared in 0.1% steps;
2. SSH-check pass history: passing active SSH checks divided by all active SSH checks in the last 7 days,
   compared in 1% steps;
3. verified GPU-work rate: the share of the last 7 days' joint GPU-work rounds in which the hotkey produced
   a verified rate, compared in 1% steps.

Ties on all three are broken by:

4. operator diversity (fewer positions already held in this group by the same person);
5. higher observed concurrency (capped at `slots`);
6. lower normalized service time (TTFT plus the time to decode 32 tokens);
7. hotkey order.

### Incumbency and challenges

Selection is not first-come-first-served, and there is no race at publication time.

- A valid incumbent (a member of the previous term's group) keeps its position.
- **Vacancies** go immediately to the best-ranked valid candidates. These are new positions from growth,
  incumbents that left, and incumbents that fail a pass/fail check.
- A **challenger** replaces the group's **weakest** valid incumbent only after it has been strictly ahead of
  that incumbent on criteria 1 to 3 at every refresh (every 5 minutes) for **24 continuous hours**. Ties
  and tiebreaks never count as beating an incumbent. A lapse deletes the challenge, and its 24 hours restart.
  Each ready challenger replaces at most one incumbent per term.
- Challenge clocks are stored in `subnet_roster_challenges`, so they survive gateway restarts. They are
  public in the capacity view.

Within a group, the members ranked 1 to `primary` are primary and the rest are paid reserves.

## Capacity pay (75%)

For epoch `E` with pool `P` (µ$):

```
capacity_budget = floor(P × 75 / 100)
score_h         = floor(units_h × 10^6 × uptime_h)     (0 if gated, re-owned or absent)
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

## Leftover goes to the roster (not burned)

```
allocated = Σ (credit paid now + released) + Σ usage + version cut
leftover  = P − allocated
```

Leftover is split over roster members by `score_h`, using integer largest-remainder rounding with hotkey
order on exact ties. Recipients are the members with a positive score this epoch, a current miner version
and a vested streak. If no member is vested, all members with a positive score and a current version receive
it. Leftover includes unfilled and under-demonstrated positions, pending credit, identity cuts and the unused
traffic budget.

## What burns

| Burned | Amount |
|---|---|
| Outdated-version cut | `amount × outdated_samples / (2 × all_samples)` of each capacity credit and each traffic award |
| Refund recovery | `min(debt_h, base_h + usage_h)`, where debt is a reversal priced at the fraction originally credited plus carried debt |
| Rounding | At most a few µ$ per epoch |
| Leftover with no eligible roster member | All of it (only with an empty or fully gated roster) |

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

**A vested RTX 5090 on an open Qwen4 primary position**, at 4 observed concurrent requests and 100% uptime:
`score = 1,000,000` and `credit = floor(92,625,000 × 10^6 / 66 × 10^6) = 1,403,409 µ$` per epoch, which is
**$28.07 per day**. It also served customers paying $30 per day, none of it its own and no customer over the
cap. That gives `usage = 0.7 × 30` = **$21.00 per day**, inside the traffic budget.

**Leftover.** Suppose 40 of the 66 units are filled and demonstrated, and traffic pay totals $200 per day.
Unused capacity is `26 × 28.07 = $729.77` and unused traffic is `617.50 − 200 = $417.50`. That makes $1,147.27
per day of leftover, split by score over 40 units, so **$28.68 per unit per day**.

**Total.** The 5090 earns `28.07 + 21.00 + 28.68 =` **$77.75 per day**. A fully demonstrated 4-GPU GLM position
earns `4 × (28.07 + 28.68) = $227.00 per day` plus its traffic. If the miner ran outdated software for half of
an epoch's samples, 25% of that epoch's credit and traffic would burn instead.

**Vesting.** A newly assigned 1-unit miner with no 72-hour history accrues `1,403,409 µ$` pending per epoch.
After 60 outage-free epochs it is vested. Its **$84.20** of pending credit is released in that epoch, within the
capacity budget's room, and from then on it is paid every epoch. If it has an outage at hour 50, it forfeits
the roughly $58 pending at that point. Its streak restarts, but nothing it was already paid is touched, and
no other miner loses anything. Meanwhile its unpaid credit was leftover, paid to vested roster members in the
epochs it was earned.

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

Neither rule is a cap: one person may still hold many positions on merit.

## Routing

From activation, ZDR requests go to free ZDR-tier primary positions, then ZDR-tier reserves, then other
approved ZDR miners. Open requests go to open primaries, then open reserves, then idle ZDR positions, then
overflow. Assigned members get at most their position's `slots` concurrent requests through this preference.
Customer tiers, ZDR approvals, self-traffic exclusion, affinity and TTFT-first routing still apply before
this preference.

## Public preview and endpoints

Everything below is public and contains no coldkeys, GPU ids, emails, IPs or prompts.

- `GET /v1/subnet/leaderboard?view=capacity` returns the policy, `activation` and `earliest_start` (both the ISO start of `KITANI_V2_FROM_EPOCH`), `publish_by`, the budget
  split, vesting, latency bar, ranking order, `demand_7d` per model and tier, and the `active`, `upcoming`
  (next published term) and `preview` rosters with targets and shrink notices. It also returns open
  `challenges` with `since` and `ready_at`, and `miners`, a per-hotkey preview.
- `GET /v1/subnet/leaderboard?view=capacity&hotkey=<ss58>` returns, per model, the assignment (tier, role,
  rank, units, incumbent); the rank in each eligible tier and any challenge clock; qualification progress
  (requests, completion, p95, concurrency); `uptime_7d`, `ssh_pass_rate_7d` and `gpu_work_rate_7d`; normalized
  TTFT (p95, median, basis, bar); and **`projected_v2`**. That projection is a shadow estimate of USD per day
  for capacity, traffic and leftover at the latest pool quote, assuming full uptime and a vested streak. For
  unassigned miners there is `projected_v2_if_assigned` instead.
  The response also carries a `v2` object for the miner pages: `tier`, `kyc` (`verified`, `pending` or
  `none`), `agreement`, `uptime_7d`, `ssh_history_days`, `vesting` (`{hours, of: 72}`), `position`
  (`{model, role, units, slots}` or null), `rank` (`{model, rank, positions, weakest_holder_gap}` or null),
  `challenge` (`{model, since, hours, of: 24}` or null) and `projected_usd_per_day` (`{capacity, traffic,
  leftover, basis}`). The capacity view also lists `models[].tiers` (`{zdr|open: {positions, filled}}`).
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
earlier carried-forward term), `paid_positions`, `paid_units` and `target_units`. The money fields are
`capacity_credit_micro_usd`, `capacity_vested_micro_usd`, `capacity_released_micro_usd`,
`capacity_pending_micro_usd`, `capacity_forfeited_micro_usd`, `leftover_to_roster_micro_usd`,
`leftover_recipients`, `usage_micro_usd`, `version_withheld_micro_usd`, `identity_withheld_micro_usd`,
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
