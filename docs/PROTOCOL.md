# Kitani subnet protocol (v1)

One API, one bill: customers only ever use `api.kitani.ai`. For subnet models, api2 sends a configured
share of requests to the subnet gateway as one more deployment, bills them exactly like its own servers,
and falls back to its own servers whenever the subnet cannot serve. Miners are paid in emissions for the
paid traffic they served. The gateway publishes a signed result every epoch; validators check the
signature and set it on chain.

| Tier | Hardware | Admission | Gets traffic from |
|---|---|---|---|
| `private` (default) | Intel TDX guest + NVIDIA H100/H200/B200 in CC mode | TEE attestation + model verification | every customer |
| `open` | any GPU | model verification only | requests api2 sends when the gateway default is `open` |

Both tiers are spot-checked continuously. On ties, routing prefers the private tier.

## 1. Miner session

One websocket to `wss://<gateway>/v1/subnet/miner`, JSON text frames with a `type`. The miner dials out.

1. Gateway → `{"type":"challenge","nonce":"<64 hex>","tee":true,"open_tier":false,"protocol":"kitani-subnet/v1"}`.
   Valid once, for 60 s.
2. Miner → `{"type":"hello","hotkey":"5F…","session_key":"<64 hex>","tier":"private","models":[{"id":"openai/gpt-oss-20b","max_concurrency":8}],"version":"0.1.0","signature":"<128 hex>"}`.
   `signature` = sr25519 by the hotkey over
   `kitani-subnet/v1/hello|<nonce>|<hotkey>|<session_key>|<sha256 hex of JSON.stringify(models)>|<tier>`.
   The nonce is consumed before checking. The hotkey must be registered (metagraph refreshed every 60 s,
   fails closed when stale). A new session for the same hotkey replaces the old one.
3. Private tier only: `{"type":"attest","nonce":…}` → `{"type":"attestation","tdx_quote":"<hex>","gpu_evidence":[…]}`.
   - `report_data` = `sha256("kitani-subnet/v1/attest|<nonce>|<session_key>") || 32 zero bytes`, computed by the gateway.
   - TDX quote verified with dcap-qvl against Intel PKI/TCB (`UpToDate` or `SWHardeningNeeded`), not debug,
     MRTD + RTMR0-2 in `allowlist.json`.
   - GPU evidence verified via NVIDIA NRAS (CC on, approved driver/VBIOS, debug off), nonce = first 32 bytes of `report_data`.
   - Each nonce accepted once. Attestation lasts 6 h, then reconnect.
4. Model verification (section 2) for each offered model.
5. `{"type":"admit","models":[…],"results":{…}}` or `{"type":"deny","reason":…}` and close.

## 2. Model verification (token-spread test)

Before traffic and about every 30 min, hidden probe prompts are sent as ordinary `serve` frames
(`temperature:0`, `top_logprobs:5`, `max_tokens:16`) and compared with a reference fingerprint along the
shared prefix: top-1 match ≥ 0.90, top-5 Jaccard overlap ≥ 0.70, mean |Δlogprob| ≤ 0.35, ≥ 8 positions
(per-model thresholds from `gateway/src/calibrate.ts`). No fingerprint → model refused.

## 3. Serving

- Gateway → `{"type":"serve","id":…,"body":{…OpenAI chat body…}}` (always `stream:true`, `logprobs:true`, `top_logprobs ≥ 5`;
  logprobs the customer did not ask for are stripped).
- Miner → `{"type":"chunk","id":…,"data":{…}}`…, then `{"type":"done","id":…}` or `{"type":"error","id":…,"message":…}`.
  For `upstream_400`, connectors may include fixed `reason` and `parameter` labels alongside `message`. Never forward raw errors, values or nested field paths. The gateway accepts only the categories in `rejection-audit.ts`. These are diagnostic hints and have no effect on scoring or retries. Older connectors may leave both unknown.
  The private gateway volume stores up to 50,000 dispatch refusals in `upstream-400.sqlite` (table `upstream_400`), swept hourly at 72 hours. Fields are UTC minute since Unix epoch, public miner hotkey, source, reason, parameter and retry outcome. An outcome of `served` means a retry succeeded. It does not prove the previous rejection was a miner fault.
- Gateway → `{"type":"cancel","id":…}` on customer disconnect. 120 s without a chunk ends the stream.

api2 → gateway: `POST /internal/v1/chat/completions` with the shared internal key and `x-kitani-job-id`
(api2's job id), reachable only from the API host's IP. The gateway picks a miner and returns an OpenAI
response whose usage it counted itself (miner-reported usage is ignored); api2 bills from it. Anything the
subnet cannot take before the first token (no miner, all miners failed, does not fit) is `429`, and api2
serves the request on its own servers. Zero-data-retention requests and requests pinning a provider never
go to the subnet. `subnet.kitani.ai` serves no customer API. Billing is kitani-api2's Ledger
(same keys, balances, holds, limits). Usage is counted by the gateway, never the miner. Up to 3 miners
are tried before the first token; if none answers the hold is released and nothing is charged.

## 4. Spot checks

A share of real requests (default 3%) is re-run greedily by a **verifier** miner and compared with
`agreement()` (`gateway/src/verify.ts`): the miner's token must be in the verifier's top-5 at each
compared position, up to the first divergence.

- Verifiers: ≥ 7 days of history, 30 days clear of integrity failures, never the same miner or IP;
  private requests only go to private-tier verifiers. The verifier does not learn whose output it checks.
- Disagreement escalates: second verifier, then the Kitani reference endpoint. Without a reference,
  Qwen4 35B A3B disagreements remain unconfirmed. For other models, including Qwen3.8,
  two independent verifiers can confirm a mismatch when both fail the miner after retries
  and agree with each other. Ambiguous sampled-tail cases remain inconclusive.
- If a sampled response diverges on the first token alone, four of five top
  alternatives overlap on both original checks and retries, and the two voters
  agree across a full replay, the gateway can request ten alternatives from
  each voter. Both must independently support the sampled token within the
  allowed ranks and reproduce the distributions within bounds. That result
  is inconclusive and awards no verifier credit. Missing or contradictory
  evidence preserves the existing decision. Greedy requests and deciding
  reference failures keep their existing rules. Only the confirmation flag
  is added to the audit, without the generated token or alternatives.
- For Open GLM 5.3 Flash, two complete greedy runs can diverge before
  position 16. If all four runs disagree with a sampled first token alone,
  the leading three alternatives match and the shared probabilities are
  close, the gateway may ask the same two independent voters for ten
  alternatives. Both must agree on all 16 greedy tokens, reproduce the
  distributions and corroborate the sampled token and its probability
  within the request's sampling limits. Only then is this check inconclusive.
  Missing evidence, a changed session owner or IP, or a conflicting result
  preserves the penalty. The gateway stores only the additional confirmation
  flag. Historical summaries cannot establish this evidence.
- For Open Qwen3.8, a rare disagreement in low-probability alternatives
  can be inconclusive when both peers agree, all four comparisons have
  identical leading output across 16 positions, and the meaningful portions
  of the distributions agree. The gateway checks the calibrated bounds on
  each comparison separately. A deciding reference takes precedence.
  This requires recent active RTX 5090 hardware evidence on three distinct
  devices, a recent routine model check and no recent integrity failure.
  A persistent 24-hour limit follows the miner, owner and GPU. Missing
  evidence keeps the original decision. Deferral earns no verification
  credit or successful check. Only a flag enters the audit trail.
- For Open Qwen3.8 penalties confirmed by two peers without a deciding reference,
  the gateway requests a separate review. An operator-configured reference can
  replay the request. Otherwise an eligible idle third peer with a different
  coldkey and IP from the miner and both verifiers can review it. The gateway
  compares the replay with all three outputs and flags conflicts for investigation.
  The reviewer receives no credit and cannot change the outcome. No prompt or
  generated tokens enter the audit log. A missing review leaves enforcement unchanged.
- The gateway compares synthetic probes from successful Open Qwen3.8 admissions
  to measure differences between deployments. It keeps at most 16 runs in memory,
  drops a run on disconnect or replacement, and logs only the participating hotkeys
  and aggregate counts. These comparisons involve no customer traffic and cannot
  change eligibility, votes, rewards or penalties.
- Verifiers are graded with known-answer tasks sent exactly like spot checks.
  A spread mismatch triggers one fresh probe with a distinct prompt on the same verifier.
  Only two complete spread mismatches in that pair record a confirmed failure.
  A passing, unavailable or incomplete retry earns no credit and causes no penalty.
  A reviewed legacy single-probe failure may be excluded from future vesting history
  by an explicit operator review. Signed epochs and past awards remain immutable.

## Verifier reliability

For each model the gateway prefers owners who appeared on fewer than 40 of the last
99 customer verification panels in the past seven days. With limited independent
coverage an eligible owner may exceed 40%. Among owners at or above
the target the fewest recent appearances come first, with random ties. Both voters must use separate owners and
network addresses. Private traffic stays within its existing tier.

One isolated SSH connection failure or insufficient-free-VRAM hardware proof
in the 30-day window can stop blocking verification after 72 hours. It must be
the only counted failure, with two later successful hardware checks at least an
hour apart and a later successful model recheck. Admission alone is insufficient.
Repeated or mixed failures keep the original exclusion. This changes voter
eligibility only and preserves all signed checks, rewards and vesting rules.

A peer split is symmetric. It selects neither peer as the guilty party. At least
70% disagreement over 20 or more conclusive pair comparisons triggers additional
randomized fingerprint audits. The gateway also requests a separate non-voting
review of peer-only penalties involving a monitored voter where available.
These additional controls do not grant credit, alter customer output, change
a miner's qualification or count missing results as failures.

For attributable evidence, the gateway counts the first scored result per
hidden fingerprint check. At 70% failures over at least 20 such checks it
replaces that voter before adjudication. A peer penalty still requires two
other eligible voters. A trusted deciding reference keeps its normal authority.
At 80% over at least 30 checks the verifier loses voting privileges for the model
for at least 24 hours, then must pass three distinct randomized probes. A failed
recovery probe restarts the hold. Holds survive gateway restarts. Existing
confirmed verification failures and other eligibility rules remain in effect.
Historical rosters, vesting and credits are unchanged.

## 5. Scoring and epochs

Epoch = `360 × 12 s` wall clock. **gate = 0** if, in the epoch, the hotkey failed attestation, model
verification, a confirmed spot check, a confirmed known-answer pair, or never passed liveness.

Current budgets are 75% eligible capacity and 25% funded usage. Actual awards are bounded by measured capacity, eligible spend and integrity checks. The daily assignment rule only applies to an epoch with a published roster that satisfies readiness. See the [capacity and usage policy](PAID-CAPACITY.md) and the signed result for the epoch in question.

`GET /v1/subnet/epochs/latest` →
`{"epoch":N,"payload":"<JSON string>","signature":"<ed25519 hex over payload bytes>","public_key":"…"}`,
payload `{"protocol":"kitani-subnet/v1/epoch","netuid":…,"epoch":N,"weights":[{"hotkey":…,"weight":…}],"stats":{…}}`.
Computed and signed once, never changed.

## 6. Validators

1. Verify the signature with the **pinned** key (the response's `public_key` is ignored).
2. Reject wrong protocol/netuid, `epoch ≤ last applied` (persisted), future or > 3 epochs old, bad weights.
3. Map hotkeys to UIDs; deregistered hotkeys' share goes to the owner UID.
4. `set_weights`. Any failure: set nothing, keep previous weights, retry next round.

See also [MINING.md](MINING.md), [VALIDATING.md](VALIDATING.md), [LAUNCH.md](LAUNCH.md).
