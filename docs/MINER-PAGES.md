# Miner pages

subnet.kitani.ai (`deploy/site/index.html`) and provider.kitani.ai (`provider/public/index.html`) share one
script, `deploy/site/miner-guide.js`. The provider serves a copy at `provider/public/miner-guide.js`, and
`provider/tests/miner-guide.test.ts` fails if the two files differ. Edit the deploy copy, then copy it over.

A page places `<div data-mg="pay|rent|stand|setup|timeline|faq"></div>` and calls `KitaniMinerGuide.mount()`.
The provider passes its same-origin `/api/subnet/*` proxy paths, because its CSP allows only `connect-src 'self'`.

**Rules and dates live in one place:** the `RULES`, `TIMELINE`, `MODELS` and `RIGS` constants at the top of
`miner-guide.js`. The timeline is the official schedule. Change a date there and nowhere else.

Add `?mock=1` to either page to see every section with sample data (for example, a full model in red).

## Data the pages read

| Endpoint | Status | Used for |
|---|---|---|
| `GET /v1/subnet/leaderboard` | live | online, version, GPU, models served |
| `GET /v1/subnet/leaderboard?view=capacity` | live | open/filled positions per model |
| `GET /v1/subnet/leaderboard?view=capacity&hotkey=` | live | qualification evidence (requests, completion, p95) |
| `GET /v1/subnet/hardware/<hotkey>` | live | SSH hardware check |
| `GET /v1/subnet/economics` | v2 (codex/v2-emissions; 404 until `KITANI_V2_FROM_EPOCH`) | pool $/day, $/unit/day, paid units, TAO price. While it 404s the Dec 8 estimate ($2,470/day pool, 49 units) is shown, labelled "Estimate" |
| `v2` object on the `hotkey=` lookup | v2 (null until the hotkey passes SSH, liveness and GPU-claim pre-checks) | tier, KYC, 7-day uptime, vesting, load test, rank, challenge, projected earnings |
| `models[].tiers` at the top level of `view=capacity` | v2 (the v1 view moves under `v1`) | positions per model and tier |

### `GET /v1/subnet/economics`

```json
{ "updated": "ISO", "alpha_usd": null, "tao_usd": 412.5, "miner_tao_per_day": 5.99, "miner_pool_usd_per_day": 2470,
  "capacity_units": 66, "usd_per_unit_day": 28.07, "usage_revenue_usd_24h": 410.5, "leftover": "roster_capacity", "vesting_hours": 72 }
```

### `v2` on `view=capacity&hotkey=`

```json
{ "v2": { "tier": "zdr|open", "kyc": "verified|pending|none", "agreement": true, "uptime_7d": 0.994,
  "vesting": {"hours": 41, "of": 72},
  "position": {"model": "qwen/qwen4-35b-a3b", "role": "primary|reserve", "units": 1, "slots": 4} ,
  "rank": {"model": "qwen/qwen4-35b-a3b", "rank": 11, "positions": 10, "weakest_holder_gap": "uptime 0.4% lower"},
  "challenge": {"model": "...", "since": "ISO", "hours": 9, "of": 24},
  "load_test": {"model": "qwen/qwen4-35b-a3b", "proven_concurrency": 8, "units": 2, "ceiling_units": 2, "last_test_at": "2026-12-10T03:12:00Z", "note": null},
  "projected_usd_per_day": {"capacity": 37.8, "traffic": 4.1, "leftover": 1.2, "basis": "assigned|if_assigned"} } }
```

### `tiers` on each `view=capacity` model row

```json
{ "model": "qwen/qwen4-35b-a3b", "...": "...", "tiers": { "zdr": {"positions": 4, "filled": 2}, "open": {"positions": 6, "filled": 6} } }
```

`load_test` (added in 606f57b) may be missing or null; the checklist then says no test is on record. Each `evidence[]` row can carry its own `load_test`, used when `v2` has none.

The pages read both shapes: v1 (`preview.models[]` with primary/reserve counts) and v2 (top-level `models[].tiers`; evidence under `progress`).
Every field is optional. Missing fields fall back to derived values or a plain explanation.
`/v1/subnet/economics` is already on the Caddy allowlist.
