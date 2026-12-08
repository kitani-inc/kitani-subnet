# Demand-sized paid capacity

The roster limits **capacity-reward positions**, not registration or paid customer access.
A hotkey and its claimed GPUs can occupy one position for one model in an earning epoch.
Primary positions serve first, then paid reserves, then eligible non-roster overflow.
Overflow can earn funded usage rewards. Existing privacy, owner exclusion, health,
identity, hardware, refund and version controls still apply.

## Initial planning targets

| Model | Primary positions | Paid reserves | Reference concurrent requests per position | Reference GPU units per position |
|---|---:|---:|---:|---:|
| Qwen4 35B A3B | 8 | 2 | 4 | 1 |
| Qwen4 Uncensored | 8 | 2 | 4 | 1 |
| Qwen4 Abliterated | 4 | 1 | 4 | 1 |
| Qwen3.8 Uncensored | 3 | 1 | 4 | 1 |
| GLM 5.3 Flash Uncensored | 4 | 1 | 8 | 4 |

34 positions, including seven reserves, represent at most 49 reference GPU units.
These are provisional planning assumptions, not a validated per-GPU load benchmark,
GPU rental prices, a promise of income, or a requirement to rent a particular GPU.
A position's credited units are `min(reference GPUs, verified claimed GPUs) *
min(reference concurrency, observed concurrency) / reference concurrency`.
A four-GPU GLM position has four units at full demonstration; claiming additional
GPUs cannot increase that position's allowance.

The December 7, 2026 baseline used the preceding 24 hours of completed, charged,
net-funded jobs, excluding customers linked to registered or recently observed
miner wallets. Time-weighted p99 concurrent requests were 24, 24, 11, 9 and 18
respectively; peaks were 30, 29, 16, 13 and 32. Primary targets provide at least
25% headroom above p99 at the reference concurrency, plus reserves. This describes
observed customer traffic, not controlled matched-serving benchmark evidence.
Reassess demand before changing the versioned target policy; never reinterpret a
previously frozen roster using new targets.

## Eligibility and selection

A candidate must currently be admitted, not draining, on miner version >=0.2.5,
and not banned. It needs a successful identity-eligible liveness observation in the
last 15 minutes, a current manual or production Sumsub verification plus a qualifying
signed operator agreement, and a successful active SSH hardware result after its
current registration, no older than 24 hours. All GPU claims must still belong to
it. Recent non-admission verification failures exclude it.

Qualification also requires at least 100 charged, net-funded requests since the
current hardware registration within the last 24 hours, >=99% completed among
settled records, positive observed concurrency, and p95 completion time <=180 seconds.
This completion fraction does not measure failures that never became settled jobs.
Known miner-linked customers are excluded; this cannot prove that every undisclosed
self-funded account has been found. Requests/prompts/responses are never read.

Selection fills the scarcest model first, prefers operator diversity, then higher
observed concurrency (capped at the reference), lower measured normalized service time (prompt-adjusted time to first token plus the time to decode 32 tokens) and hotkey
order. One hotkey or physical GPU cannot earn positions across several models.
Distinct verified GPUs belonging to one operator can qualify for multiple positions.
There is no guaranteed assignment or income; do not rent equipment on that assumption.

## Notice and readiness

`KITANI_PAID_ROSTER_FROM_EPOCH` is an **earliest eligible epoch**, not an unconditional
cutoff. Leave it unset to disable the feature. Publish targets and give advance notice
before that epoch. The existing SSH hardware deadline is independent and unchanged.

Operators can check the [paid roster and hotkey lookup](https://subnet.kitani.ai/#roster).
The page distinguishes the current assignment, the next published assignment, and a provisional
preview. Enter a public hotkey to see qualification progress per model. For review, email
outreach@kitani.ai with the hotkey, model and epoch.

Assignments last 20 epochs (24 hours at the configured tempo). The gateway publishes the
whole term in one database transaction at least 24 hours before it begins. A missed
publication retains the previous payout formula for the affected term. Ordinary selection
cannot demote an assigned miner during its term. Integrity, privacy, service availability
and hardware checks continue throughout. The database application role can only read or
insert snapshots.

Every twentieth qualifying routing decision offers an opportunity to a healthy, verified
miner still below 100 funded requests. Opportunities rotate across available owners and
their hotkeys, respecting privacy, capacity, affinity and fastest-routing requests.
Qualification traffic earns the usual usage award on funded work. The opportunity depends
on real customer demand. Reliability also uses gateway dispatch failures and timeouts,
including failed attempts with no charge. With 20 or more attempts, failures above 1%
exclude a candidate. Dispatch observations cover the most recent 24 hourly buckets
since gateway startup. Speed ranking uses observations from at least five timed responses.

The new allocation applies only when the frozen roster covers **all five models**:
all primary and reserve positions, primary demonstrated slots >=125% of baseline
p99, at least two operators per model, and >=80% of reference GPU units overall.
An unready snapshot keeps the prior allocation for that epoch and reports
`paid_roster_status=waiting_for_coverage`. It also leaves routing unchanged. A missing snapshot retains the prior formula.
The same prospective rule is evaluated each epoch; a coverage shortfall restores the
previous allocation for that epoch. Existing signed epochs are never rewritten.

## Rewards

This rollout retains the existing **75% capacity / 25% usage ceilings**. In an active
roster epoch, an assigned unit earns its fraction of the fixed 49-unit capacity budget,
adjusted for uptime and the existing identity/version controls. Unassigned miners
receive no capacity retainer. Unfilled, partially demonstrated, failed or offline
units remain unearned; a small set of miners cannot absorb the whole capacity budget.

Genuine usage rewards remain bounded by 70% of eligible funded customer spend and
by the 25% usage budget. Self-linked traffic, receipt reversals and reward debt retain
their existing treatment. Unused budget is not redistributed into usage rewards.

This controls oversupply; it does not manufacture revenue, eliminate all burn, settle
previously disputed epochs or increase the overall reward pool. The initial readiness
gate prevents an empty roster from reducing payouts before enough operators qualify.

## Rollout

1. Run schema/107-paid-rosters.sql as the database owner and verify the app has only
   SELECT/INSERT on the new table.
2. Deploy gateway code with a sufficiently future `KITANI_PAID_ROSTER_FROM_EPOCH`.
3. Verify health, unchanged SSH cutoff, public capacity preview, and signed epoch
   continuity. Monitor readiness blockers and help operators complete verification.
4. At the earliest epoch, verify the frozen snapshot and signed payout status. A
   waiting status is not an activated payout policy. Do not announce it as active.
