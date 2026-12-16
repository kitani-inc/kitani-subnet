# SN132 v2 emissions: environment variables and activation

This page covers configuration and rollout. The spec is in [PAID-CAPACITY.md](PAID-CAPACITY.md). All times are
US Eastern.

## Key times

| What | When (ET) | Epoch |
|---|---|---|
| v2 goes live (the epoch in effect at noon) | **Fri Dec 11 2026, 12:00 PM**, in the epoch running 11:48 AM to 1:00 PM | **415974** |
| First term's assignments published (24 h notice) | Thu Dec 10, between 10:36 AM and **11:48 AM**, before the noon commitment | for 415974 to 415993 |
| Split frozen | 3 months after activation, until about Thu Mar 11 2027 | none |

Epochs are 360 blocks × 12 s = 72 minutes of wall-clock time. To check any time, run:

```bash
bun gateway/tools/epoch-at.ts 2026-12-11T12:00:00-05:00
```

Epoch 415975 is the first one that *starts* after noon, at 1:00 PM. Use 415974 so that v2 is already in
force at 12:00 PM.

## Environment variables (gateway)

| Variable | Value | Meaning |
|---|---|---|
| `KITANI_V2_FROM_EPOCH` | `415974` (the `deploy/compose.yml` default) | The first earning epoch under v2. An empty value keeps the current policy. It must be at or after `KITANI_REWARDS_TRANSITION_FROM_EPOCH` and `KITANI_MINER_VERSION_FROM_EPOCH`, and it needs migration 108. |
| `KITANI_LOAD_TESTS` | on (default) | Gateway load tests for proven concurrency. They run whenever migration 109 exists, with or without v2. `off` stops them. |
| `KITANI_LOAD_TEST_CEILINGS` | optional, for example `b300:5,rtx5090:1` | Overrides the per-GPU unit ceilings in PAID-CAPACITY.md. |
| `KITANI_LOAD_TEST_FLOORS` | optional, for example `z-ai/glm-5.3-flash-uncensored:10` | Overrides the per-model decode floor (tokens/s of the 10th-percentile stream). |
| `KITANI_V2_P95_TTFT_MS` | `6000` (default) | The pass/fail p95 normalized-TTFT bar on US customers. Allowed range: 500 to 60000. |
| `KITANI_REFERENCE_RETAKE` | `qwen/qwen4-35b-a3b:rtxpro6000,qwen/qwen4-35b-a3b-uncensored:rtxpro6000` | The model and GPU-type references to re-take (fix 1). |
| `KITANI_REFERENCE_RETAKE_AFTER` | the deploy time as ISO, for example `2026-12-09T15:00:00-05:00` | Stored rows for those pairs created before this time are ignored. Rows that this re-take seeds are stamped with it, so they are never retired by it. |
| `KITANI_REFERENCE_RETAKE_HOTKEYS` | optional, comma-separated hotkeys | When set, only these hotkeys may seed the re-taken pairs, for example a Kitani-run PRO 6000 with MTP off. When unset, the first PRO 6000 miner close to the primary reference re-seeds it. |

All eight are passed through `deploy/compose.yml`. Unchanged and still required for v2:
`KITANI_REWARDS_MODE=active`, `KITANI_REWARDS_FROM_EPOCH`, `KITANI_REWARDS_TRANSITION_FROM_EPOCH` and
`KITANI_MINER_VERSION_FROM_EPOCH`. When v2 is configured the gateway ignores `KITANI_PAID_ROSTER_FROM_EPOCH`
(v1) entirely and logs `paid_roster_v1_disabled`, so the earlier live value 415939 (Wed Dec 9, 5:48 PM)
cannot start paid positions before Fri Dec 11. The API reports the start as `earliest_start`
(2026-12-11T16:48:00Z). The variables
`KITANI_CAPACITY_ROLLOVER_FROM_EPOCH` and `KITANI_IDENTITY_REDISTRIBUTE_FROM_EPOCH` no longer affect epochs
from v2 activation on.

## api2 change, needed for the US latency bar

api2 should send `x-kitani-customer-country: <ISO alpha-2>` (from `CF-IPCountry`) on
`/internal/v1/chat/completions` and `/internal/v1/zdr/chat/completions`. The gateway keeps only the two
letters. Without the header, every miner's bar falls back to all customers: still pass/fail, but not limited
to US customers. This is a separate change in kitani-api2 and is **not** part of this branch.

## Person map, needed for per-person verification

Fill `subnet_verified_persons(coldkey, person)` from the provider portal's Sumsub data. The `person` value is
the Sumsub applicant id, or the applicant Sumsub flagged as a duplicate. Run this as the database owner or
from the portal. The application role can only read the table. Until rows exist, each coldkey counts as its
own person, which was the old behaviour. If `provider_sumsub_enrollments` has an `applicant_id` or `person_id`
column, it is used automatically.

## Steps

Nothing here has been run. Every production step needs the user's explicit go-ahead.

1. **Merge** branch `codex/v2-emissions` once it is reviewed.
2. **Migrations**, as the database owner: `gateway/schema/108-emissions-v2.sql`, then
   `gateway/schema/109-load-tests.sql`, then `gateway/schema/112-challenge-pause.sql`. All are additive and idempotent. Check that `kitani_app` has SELECT
   and INSERT on `subnet_load_tests` and USAGE on its sequence. The gateway refuses to start with
   `KITANI_V2_FROM_EPOCH` set unless 109 is applied. Check that `kitani_app` has SELECT, INSERT and DELETE on `subnet_roster_challenges`, SELECT
   and INSERT on `subnet_capacity_vesting`, and SELECT on `subnet_verified_persons`.
3. **Deploy the gateway with `KITANI_V2_FROM_EPOCH=` (empty)**, overriding the compose default, as early as possible, ideally by Wed Dec 9. Once
   migration 108 exists, the gateway records the ZDR flag, customer country and normalized TTFT on every
   served job, and the latency bar needs at least 20 timed responses per miner and model. Set the
   `KITANI_REFERENCE_RETAKE*` variables in the same deploy.
   **Load tests start with this deploy, and they must.** Credit is based only on proven concurrency, so a miner
   with no conclusive load test by Thu Dec 10, 11:48 AM has no units in the first term. Check the startup line
   `load_tests` and then the `load_test` lines (`proven`, `units`, `reason`). Each test takes about a minute,
   at most 2 groups run at once, and a busy miner waits up to 6 hours before it is drained for its test. Deploy
   by **Wed Dec 9, 6:00 PM** so every miner has had its first test with margin. Then check coverage with
   `SELECT count(DISTINCT hotkey) FILTER (WHERE conclusive AND proven>0), count(DISTINCT hotkey) FROM subnet_load_tests`
   and compare that with the number of serving miners. Investigate `unknown_gpu_class` and `output_mismatch`
   reasons before Thursday.
   Make sure a referee exists: the reference endpoint (`KITANI_REFERENCE_URL`), an attested miner, or at least
   two owners per model. Without one, tests are inconclusive. Check that the log line `reference_retired` shows
   the two PRO 6000 rows, and that a PRO 6000 miner with MTP off passes admission (`reference seeded
   model=... hardware=rtxpro6000ref2`).
4. **Set `KITANI_V2_FROM_EPOCH=415974`** (or drop the empty override so the compose default applies) and restart **before Thu Dec 10, 10:36 AM**. The startup log line
   `emissions_v2` shows `activation` 2026-12-11T16:48:00Z and `publish_by` 2026-12-10T16:48:00Z. Until
   activation, v2 changes only the capacity view, the hotkey lookup, the leaderboard `v2` fields and the
   publication. Signed weights and routing are unchanged.
5. **Check the preview** (Wed and Thu): run `curl -s 'https://subnet.kitani.ai/v1/subnet/leaderboard?view=capacity' | jq '.preview.targets, .demand_7d, (.miners|length)'`.
   Ask miners to check their hotkeys with `?view=capacity&hotkey=`.
6. **Thursday, by 11:48 AM:** confirm that the publication exists and is frozen. The `preview_frozen` field
   is `true`, and `upcoming` or `preview` has `epoch` 415974. You can also confirm it in SQL with
   `SELECT count(*) FROM subnet_paid_rosters WHERE epoch BETWEEN 415974 AND 415993 AND plan->>'policy'='demand-roster-v2'`,
   which should return 20. If it is missing at 11:48 AM, the activation term cannot be published late. v2
   then starts with no assignment, and those epochs are skipped (not signed) until the next term is
   published. Decide before noon whether to move activation to the next term (`415994`) and announce it.
7. **Friday, after 1:10 PM** (the epoch closes at 1:00 PM plus a 10-minute grace): read the signed epoch at
   `/v1/subnet/epochs/latest`. Check that `rewards.allocation_basis` is `emissions_v2`, that `burn_micro_usd`
   equals `version_withheld_micro_usd + recovered_micro_usd` (plus at most a few µ$), and that validators
   submitted those weights.
8. **Announce** that the split is frozen for three months.

## Rollback

Set `KITANI_V2_FROM_EPOCH=` (empty) and restart. Epochs that are already signed stay as they are. The next unsigned
epoch uses the prior policy. Migration 108 is additive, so older code ignores it.

## Tests

On Bun 1.4.2 (1.4.5 breaks the DB tests), run `TEST_DATABASE_URL=postgres://…/kitani_subnet_test bun test`
in `gateway/`. The result is 398 pass, 0 fail, and `tsc --noEmit` is clean. The new tests are in
`tests/emissions-v2.test.ts` and `tests/load-test.test.ts` (ceilings, the ladder, level checks, a miner
advertising 64 streams that proves 4, a cheaper model caught by the referee, two hotkeys sharing one GPU,
inconclusive tests and the scheduler), plus two DB tests at the end of `tests/miner-rewards.test.ts`.
