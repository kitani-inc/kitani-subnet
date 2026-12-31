# Deploying the subnet gateway

The gateway shares kitani-api2's database: same API keys, balances, holds, request log and key limits.
Run it on the API host (or anywhere that reaches that Postgres) as the API's database role.

## Components

| Service | Image | Listens | Notes |
|---|---|---|---|
| `gateway` | `gateway/Dockerfile` | 8090 (internal) | HTTP API + miner websocket. Applies `schema/100-subnet.sql` (additive) at start. |
| `attest` | `attest/Dockerfile` | 8091 (internal) | TDX (dcap-qvl, Intel PCS) + NVIDIA NRAS. Needs outbound HTTPS. |
| `registry` | `validator/Dockerfile` | 8092 (internal) | Metagraph view; fails closed if stale > 10 min. |
| `caddy` | `caddy:2.11.9 (rebuilt with Alpine updates)` | 80/443 | TLS for `SUBNET_DOMAIN`, streaming without buffering, `/metrics` blocked. |

## First deploy

```bash
cd deploy
cp .env.example .env                      # NETUID, OWNER_HOTKEY, SUBNET_DOMAIN, ...
umask 077
printf '%s' 'postgres://kitani@host.docker.internal:5432/kitani' > secrets/database_url
openssl rand -hex 32 > secrets/kitani_subnet_epoch_key       # back this up offline
openssl rand -hex 24 > secrets/kitani_subnet_metrics_token
: > secrets/kitani_subnet_reference_key                      # or the reference endpoint's key
mkdir -p fingerprints && cp /secure/fingerprints/*.json fingerprints/
# Each served model's Hugging Face tokenizer.json, named like its fingerprint (billing counts tokens with it):
mkdir -p tokenizers && cp /secure/tokenizers/*.json tokenizers/   # e.g. z-ai_glm-5.3-flash-uncensored.json
cp /secure/allowlist.json allowlist.json                     # released miner image measurements
docker compose up -d --build
```

Print the epoch public key that validators must pin:

```bash
docker compose logs gateway | grep -o 'epoch_pubkey=[0-9a-f]*'
```

DNS: `SUBNET_DOMAIN` → this host. Caddy obtains the certificate on first start.

## Upgrades

`docker compose up -d --build gateway` sends SIGTERM to the old container. It stops accepting
requests and miner connections, lets in-flight streams finish (up to 60 s, inside the 90 s grace
period), then tells miners to reconnect. Miners reconnect with backoff; run two gateway instances
behind one name and have miners pass `--gateway` twice for zero-downtime upgrades.

## Rotating the epoch key

Validators pin the epoch public key. To rotate: publish the new key, let validators update their
`--epoch-pubkey`, then swap `secrets/kitani_subnet_epoch_key` and restart. Until they update,
validators reject the new signatures and keep their previous weights (fail closed).

## Monitoring

Scrape `http://gateway:8090/metrics` from the internal network with
`Authorization: Bearer <kitani_subnet_metrics_token>`. Key series:
`kitani_subnet_requests_total{status}`, `kitani_subnet_miners{tier}`, `kitani_subnet_active_streams`,
`kitani_subnet_ttft_seconds`, `kitani_subnet_miner_failures_total`, `kitani_subnet_spot_checks_total{outcome}`.
Alert on: no private-tier miners, 5xx rate, `miner_caught` or `known_answer_failed` outcomes,
and `/v1/subnet/epochs/latest` older than two epochs.

## Local stack

`e2e/compose.sh` builds every image and runs the stack with `compose.dev.yml` (own Postgres, self-signed
TLS on :8443, no TEE, no chain), then tests a Python miner over `wss://`, completions over `https://`,
that `/metrics` is not public, and a graceful drain.

### Spot verifier reviews

Apply `gateway/schema/114-roster-preferences.sql` as the database owner before upgrading either the gateway or provider portal. Existing miners default to Auto.

Apply `gateway/schema/111-verifier-reviews.sql`, `gateway/schema/112-challenge-pause.sql` and `gateway/schema/113-deepseek-launch.sql` as the database owner before deploying the gateway. The last migration adds the persistent model launch time and tracks launch credits within existing pending balances. Leave the launch table empty until the first independent pass. Keep this state through deployments. Install the private DeepSeek reference in the read-only fingerprint mount before starting the gateway. See [operator instructions](../docs/MINING.md#deepseek-1214-admission).
An operator may append a review for an exact `disagreed_with_majority` verifier check ID after reviewing the evidence.
Set `restore_vesting` only when the signed uptime and contemporaneous hardware, ban and integrity records establish that this was the only reason for the gate.
The review affects future eligibility and vesting calculations. Signed epochs, settled payouts and published rosters are retained.

For a reviewed GLM first-token appeal predating the expanded check, an operator can place a single
`glm-appeal.json` in the existing read-only capacity review mount. Bind `checkId` (decimal string),
`miner` (hotkey), `epoch`, `auditMs` and `digest` (SHA-256 of the exact private audit evidence)
and record the decision in `reason`. Check ban history first. The gateway checks signed uptime,
other failures, hardware and subsequent rechecks. This grants no work credit or seat. Archive the
file after the affected epoch has left both lookbacks. Removing it withdraws the review.

The separate `glm-verifier-appeal.json` file uses the same fields for a reviewed historical GLM
known-answer pair recorded before 2026-12-27 20:21:03 UTC. Here `miner` identifies the verifier
on **both** failed probes. The audit row's miner is the request origin. The gateway requires a
unique matching audit row, one sole epoch failure, full uptime, active hardware passes before and
after the incident, three later model rechecks spanning an hour and a successful spot check within
12 hours. The decision affects only the vesting history and recent roster exclusion. It leaves the
verifier voting history, signed scores and settled payments intact. Neither file enables future appeals
automatically. Keep both files private and writable only by the operator.

### Operator capacity audits

With automatic pair checks enabled, the gateway container exposes a private Unix
socket at `/run/kitani-audit/gateway.sock`. From a Docker administrator shell,
use the following command with the two full registered hotkeys and a model ID.

```sh
docker exec kitani-subnet-gateway-1 bun -e '
  const [a,b,model] = process.argv.slice(1);
  const r = await fetch("http://localhost/pair", {
    unix:"/run/kitani-audit/gateway.sock", method:"POST",
    body:JSON.stringify({keys:[a,b],model})
  });
  console.log(r.status, await r.text())' "$HOTKEY_A" "$HOTKEY_B" "$MODEL"
```

Use `/peers` with `{"keys":[...]}` to inspect up to 32 currently observed
connection addresses. A null peer means no known serving connection. Addresses
may belong to a NAT or proxy. Keep the output private. The socket has no TCP
listener. Targeted tests accept two distinct keys, reserve normal serving
capacity, and yield to customer traffic. A busy or interrupted result is
inconclusive. Test requests are limited to one per minute and share the
automatic checker's concurrency limit. Results are returned to the operator
and do not change review history or emissions.

When automatic pair checks and the private review webhook are configured, three
consistent short rounds with stable solo baselines queue one synthetic essay
audit on that model. The gateway checks that both setups still match and takes
turns starting a companion stream on each peer. The private webhook includes
all three short rounds and before/during/after output tokens per second in
each direction, or the reason a window could not be measured. Idle availability
can be retried once. Discord delivery retries use the stored report. Customer
work takes priority and reviewers decide what the evidence supports. These
checks do not contribute to the capacity reward pool.

The `cat-essay` profile uses the signed `serving_probe_v1` capability from both
miners. With a compatible pre-0.2.5 connector, the gateway pauses new assignments
to both hotkeys and gives existing streams up to four seconds to finish. A busy
pair returns to routing after that wait. Otherwise the hold spans both test
directions and ends on completion, cancellation, disconnect, or the 55-second
deadline. If a customer needs the pair as its last eligible route, the audit ends
immediately. Stock 0.2.2 reports no probe capability and remains in rotation.

For stock miners, the private socket also accepts `POST /observe` with
`{"groups":[{"keys":["<hotkey A>","<hotkey B>"],"models":["<model ID>"]}]}`.
Use up to two IP groups, ten distinct hotkeys per group, four models per group
and 512 directed comparisons total. A 55-second observation waits for naturally
routed, non-ZDR streaming requests. Each comparison follows one target request.
The gateway counts its delivered tokens from first output to peer dispatch,
from the peer's first output to completion, and from completion to recovery.
Results include token counts, elapsed milliseconds and tokens per second.
No customer text, request identifiers or token sequences enter the report.

Before overlap the gateway routes normally. During measurement it holds new
assignments to just the two selected hotkeys for at most ten seconds. Existing
requests finish. Only one pair can hold routing at a time, with a 30-second
cooldown on each participating hotkey. The last eligible route, cancellation,
another dispatch, and disconnect release the hold immediately. A valid sample
requires at least 750 ms per phase and eight tokens in both baseline and
recovery. Zero during-overlap tokens are measurable. Other statuses withhold
rates. Coverage describes this gateway's traffic. Other gateways and workloads
on the host are outside its view. This observation does not alter miner scores.

### Verified capacity rewards on SN132

Install the gateway schemas through 104 and provider schemas through 105 (including Sumsub) first. As the database owner, apply `gateway/schema/106-verified-capacity.sql` and `deploy/grant-verified-capacity.sql` (psql variables `gateway_role` and `provider_role` are the actual service logins). The migration initially records no new eligibility decisions. Deploy all scoring gateway replicas, then activate the rule once as the owner:

```sql
INSERT INTO public.subnet_capacity_identity_policy(singleton) VALUES(true)
ON CONFLICT DO NOTHING;
SELECT effective_at FROM public.subnet_capacity_identity_policy;
```

For each successful gateway liveness check, the database records whether its observed registered coldkey held a manual or production Sumsub verification and a signed full operator agreement. Absent ownership, sandbox KYC and the hotkey-management addendum alone do not qualify. Fully verified operators qualify even when a particular hotkey's ZDR routing switch is off. Unverified samples earn no capacity or verifier reward. Their paid-request component follows the normal usage rules. During an epoch spanning activation, approval or revocation, the non-request award is prorated by eligible successful samples. Withheld funds go to the configured SN132 burn destination. Already signed epochs are immutable.

Monitor receipt of new probes and the next completed epoch:

```sql
SELECT capacity_identity_eligible, count(*) AS successful_probes
FROM public.subnet_checks
WHERE kind='liveness' AND ok AND created_at >= (SELECT effective_at FROM public.subnet_capacity_identity_policy)
GROUP BY capacity_identity_eligible;
SELECT epoch, payload::jsonb->'rewards'->>'identity_withheld_micro_usd' AS capacity_withheld_microusd,
       payload::jsonb->>'identity_withheld_weight' AS fallback_withheld_weight
FROM public.subnet_epochs ORDER BY epoch DESC LIMIT 3;
```

For a prospective rollback, remove the singleton as the owner. Keep the gateway version and historical snapshots through settlement of any affected epoch. Subsequent samples use the previous policy. The schema, including the signed-agreement view used by the portal, can stay in place.

### Review a possible historical identity match

Apply `provider/schema/107-legacy-identity.sql` as owner after provider 105. Then apply `deploy/grant-legacy-identity.sql` with the `provider_role` psql variable. The service can call the match predicates. Only the database owner or an authorized private reviewer can read the case tables or write a namesake clearance. The migration references historical approvals and their recorded coldkeys. An unresolved owner stays unknown. Historical ownership requires evidence from the original approval.

A cross-coldkey name match holds the live enrollment for review. Historical identity-document byte matches also hold an enrollment. The original manual images need not be retained for file comparison. Rephotographing a document changes its byte hash. A coldkey with no historical identity evidence cannot be matched by these checks. A hold alone never establishes cheating.

After confirming through separate evidence that two people are namesakes, a reviewer can clear the specific name match. In an owner-only psql session set `application_id`, `candidate`, `applicant_id`, `document_set_digest`, `reviewer` and `case_reference` from the private case. Examine pending cases first with a parameterized filter on the candidate coldkey. Do not copy identity documents, names or document digests into tickets.

```sql
SELECT application_id,applicant_id,document_set_digest,first_seen_at
FROM public.provider_legacy_name_reviews WHERE coldkey=:'candidate';
INSERT INTO public.provider_legacy_namesake_decisions
  (application_id,coldkey,applicant_id,document_set_digest,reviewed_by,evidence_reference)
SELECT r.application_id,r.coldkey,r.applicant_id,r.document_set_digest,:'reviewer',:'case_reference'
FROM public.provider_legacy_name_reviews r
WHERE r.application_id=:'application_id'::uuid AND r.coldkey=:'candidate'
  AND r.applicant_id=:'applicant_id' AND r.document_set_digest=:'document_set_digest'
ON CONFLICT DO NOTHING;
```

Resend the latest reviewed webhook in the Sumsub dashboard. A matching new clearance allows that event to be processed again. The portal rechecks the live applicant, signed agreement, approved document, duplicate status and bans. A clearance cannot override matching document bytes, conflicting document identities, signer replacement or a permanent ban.

### Session-bound ZDR verification and phone pairing

Deploy the provider and the website mobile page together. Apply the database changes as the schema owner before restarting the provider. Run from the subnet repository with the existing provider role name and an owner connection supplied locally.

```sh
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f provider/schema/108-kyc-sessions.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f provider/schema/110-kyc-handoffs.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -v provider_role="$PROVIDER_DB_ROLE" -f deploy/grant-kyc-sessions.sql
```

- Deploy the updated Caddy config. Only Caddy may reach the provider service port. It overwrites the direct-peer header, and the application trusts Cloudflare client headers only for a recognized Cloudflare peer.
- Allow the embedded WebSDK on `provider.kitani.ai` and `kitani.ai` in Sumsub. Disable distant link opening and set **Switch to phone** to **Off** in the WebSDK appearance assigned to the level. Keep Device Intelligence capture disabled. The Kitani QR is the supported handoff.
- Apply the mobile camera header exception described in the website repository's `ci/DEPLOYMENT.md`. Check the final public HTTPS response. A second restrictive proxy header blocks the camera even when the website emits the correct policy.
- Smoke-test with a designated sandbox coldkey on a real desktop and phone. Verify the warning, initial signature, camera and liveness prompt, desktop approval code, final coldkey signature and receipt of a signed webhook. A phone must lose renewal access after desktop logout. Never use real identity documents for the sandbox check.
- Review holds in the provider enrollment table using the existing restricted operations access. Recorded country disagreement is approximate. VPN, ordinary IP changes and a Telegram preview alone cannot establish outsourcing. Refer applicants with security holds to provider support. Do not clear a hold by editing a coldkey grant.
- For an incident, disable new enrollment with the existing Sumsub integration configuration. Preserve the verification records and the new tables while investigating. Re-enabling the former standalone-link flow would remove the session guarantees.

### First-party account activity

Apply the activity migration to the PostgreSQL database shared by the account API and provider reviewer **before** starting the new services. The migration is idempotent. Run as the schema owner and use the actual runtime role names. Keep the account API and provider roles distinct for insert-only access from the account service.

```sh
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -1 -f provider/schema/111-fraud-events.sql
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  -v api_role="$API_DB_ROLE" -v provider_role="$PROVIDER_DB_ROLE" -f deploy/grant-fraud-events.sql
```

Publish the website privacy notices before enabling collection. Start the provider with its existing reviewer allowlist and private Caddy ingress. The provider resolves its immediate Caddy peer using `KITANI_PROVIDER_PROXY_HOST` (default `caddy`). Caddy must overwrite `X-Kitani-Peer` with its actual socket peer. On the account API, set `API2_FRAUD_EVENTS_ENABLED=true` and restrict `AUTH_TRUSTED_PROXIES` to your private reverse proxies that overwrite `X-Real-IP`. Avoid public access to either service's internal port.

The optional `public.kitani_network_prefixes` table accepts operator-provided IP prefix data. Supply a CIDR, expiry timestamp and whichever of country, region, ASN, ISP and network classification your source actually establishes. Import using the schema owner. The longest current prefix wins. A missing or expired match leaves missing fields unknown. Provider requests can also carry a country from the trusted Cloudflare path. Ordinary client-supplied ASN, ISP, location or VPN headers are ignored. Server callbacks have no applicant browser or client IP.

In the provider review portal, open **Activity** and enter an exact account ID or coldkey. Results are newest first, 50 per page. A self-reported crawler agent describes the request. Correlation compares subsequent activity within the same signed attempt. Device and country changes are observations that require context, particularly for expected phone handoffs. Anonymous previews have no account timeline. Mark reviewed after inspecting the history. The hourly provider cleanup removes reviewed events within three days and all remaining events within 30 days under normal operation. Keep this service running and monitor purge errors. These deadlines apply to the activity table in the active database. Apply your backup expiry policy separately.

Smoke test with a test account sign-in and an authenticated reviewer lookup. A known preview crawler on the pairing route should receive an empty 204 and no session cookie. Check that the account API role cannot select events and that production roles cannot write enrichment prefixes. To roll back, turn off account collection and roll the provider back before removing grants or tables. Preserve scheduled deletion of existing activity if the new provider process is removed.

### Context-aware routing cutover

Dispatch health is a process-local rolling window. Earlier gateway builds
retained counts without recording whether an upstream 400 was specifically a
context error. A gateway recreation starts fresh dispatch windows for all
miners. Do not publish that reset as a per-error historical recomputation.
Save before/after qualification and support counters as part of the deployment
audit, with an empty sample shown as no observations. The new miner advertises
the engine's context limit from its authenticated local model list, and reports
typed context errors without forwarding upstream error bodies. A legacy Qwen
3.8 client reporting an RTX 5090 uses a 37,632-token cap until it reports its
actual engine limit. Other legacy clients may still have unknown limits.

Load tests default to a 500 ms gap between request starts, configurable via
`KITANI_LOAD_TEST_START_GAP_MS` (0–2000). Recorded level results include start
offsets. All measured decode intervals must overlap to pass a concurrent
level. Older output mismatches become due for retest on upgrade.

For an audited priority retest within the existing idle-capacity rules, set
`KITANI_LOAD_TEST_RETEST=HOTKEY|MODEL|UTC_CUTOFF` on the gateway. The cutoff
must be in the past and later than the result being reviewed. A newer
conclusive result satisfies the request across restarts, while an
inconclusive attempt follows the usual retry backoff. Remove the variable
at the next planned deploy. No historical test rows are changed.

### One-time manual ZDR exception

Apply provider/schema/113-manual-zdr.sql after provider 105 and gateway 106 as the schema owner.
Run deploy/grant-manual-zdr.sql with the provider_role psql variable before updating the provider.
Only the migration owner may insert into provider_zdr_exceptions. Record the approval in provider_audit
and use its audit_id with the exact registered hotkey and manually verified coldkey. Check the live
registry first. Never issue an exception based on UID alone. Set revoked_at to now() to cancel an unused
exception. The portal checks ownership again at enablement. Both signed agreements are required.
The first successful enable consumes the grant. An enabled key must be disabled separately to stop routing.

### Private verifier audit

Production stores spot-check summaries in `/var/lib/kitani-capacity/spot-audit.sqlite`
on the existing `capacity_reviews` volume. Preserve that volume when replacing the gateway.
Retention is 14 days with hourly cleanup and a 50,000-row cap. Monitor logs for
`spot_audit_unavailable`, `audit_unavailable` and `spot_audit_cleanup_failed`.
Audit failures leave scoring unchanged. No customer content, tokens, job IDs or IPs are stored.
The existing ZDR exclusion still applies.

For staff review, run this from the Compose directory with the production project selected.
Use the public miner hotkey and epoch. Times are UTC at check completion.

```sh
docker compose exec -T gateway bun -e '
  import {Database} from "bun:sqlite";
  const db=new Database("/var/lib/kitani-capacity/spot-audit.sqlite",{readonly:true});
  console.log(db.query("SELECT at_ms, model, outcome, evidence FROM spot_audit WHERE miner=? AND epoch=? ORDER BY at_ms DESC LIMIT 30").all(process.argv[1],Number(process.argv[2])));
' "$HOTKEY" "$EPOCH"
```

The `sampledTailBoundary` marker means the leading four choices agreed while a sampled fifth
choice fell outside the verifier's top five, with low distance on shared choices.
Version 1 recorded this for review only. In version 2, Qwen3.8 spot checks with only
this narrow disagreement across failed comparisons return inconclusive instead of
gating the miner. This requires five distinct choices, matching leading ranks,
close log probabilities at every rank and a single cutoff change at divergence.
Retries and reference checks still run. Other models retain their existing rules.
An inconclusive result grants no spot pass or verifier credit.

### Reviewed liveness gaps

The optional operator-owned file `deploy/secrets/capacity-review/liveness-reviews.json`
is mounted read-only at `/run/kitani-capacity/liveness-reviews.json`. Set mode 0640
with the gateway group. Use a JSON object with a numeric `epoch`, a `checkIds` array
of decimal strings (one successful liveness check ID per reviewed miner) and a
`reason`. Only use after verifying deployment times and clean readmissions.
The file applies to one epoch and has no effect once that epoch leaves the vesting
window. Retain it through the full 72-hour lookback and archive before replacing.

### Qwen3.8 spot review

Open Qwen3.8 rotates frequently repeated verifier pairs within each owner
rotation class. The same voting eligibility, privacy tiers, IP separation and
fallback coverage apply. Frequent voters receive additional blind controls.
Assignment volume alone cannot convict or suspend a verifier.

The gateway can mark a narrow greedy distance mismatch inconclusive only after
comparing complete matching tokens and the leading distributions on all four
runs, checking recent SSH and model evidence, and running two distinct hidden
controls on the serving miner. Both controls must pass against the same existing
RTX 5090 profile. Missing proof, a changed session or a failed control leaves
normal enforcement in place. The private audit records only the control outcome
in `greedyControls`. The shared daily cooldown permits one extra controlled
review within ten minutes on the same miner, owner and GPU. No additional pass,
payment or verifier credit is awarded by these checks.

Old scores cannot reconstruct this live proof. For historical pairs before
2026-12-27 21:45 UTC, the separate operator-only `qwen38-reviews.json` on the
read-only capacity review mount accepts an array of decisions. Each specifies
`miner`, `epoch`, `reason` and two ordered `checks` with decimal string `checkId`,
integer `auditMs` and SHA-256 `digest` of the exact private evidence string.
Both failures must be the sole gates, match the same voter pair on retries,
and have full uptime, clean hardware and sustained independent model rechecks.
Keep mode 0640 with the gateway group, retain through the vesting lookback,
then archive privately. Never edit the original signed records. This restores
continuity and removes only those exact checks from the 24-hour roster filter.
It does not alter voting history, published rosters or settled payments.


For an independent Open-tier review, run the pinned Qwen3.8 config on a
Kitani-controlled GPU outside the serving pool with request logging disabled.
Verify the model revision, tokenizer and calibration before enabling it.
Set gateway environment variable KITANI_QWEN38_REVIEW_URL to its full HTTPS
chat completions endpoint and KITANI_QWEN38_REVIEW_KEY_FILE to a mounted
read-only bearer secret. Never point it at customer routing or a miner endpoint.
Without these settings only the third-peer review is available. The review
cannot vote. Inspect spot_audit for independent_reference or third_peer
and review_vs_peer scores and check qwen38_review_conflict events.

## Security checks

The daily GitHub workflow and the checks on changes query OSV using public dependency names and versions. Image checks verify the Trivy download and fail on fixable high or critical findings. Keep the runner isolated from wallets, private prompts and production secrets. An unavailable scanner must block release. Inspect failures before updating the locks, wheel hashes or image digests. The proxy uses a pinned Go builder and patched dependency versions.

For an additional daily check of the deployed versions, generate a snapshot in each release checkout with `python3 ci/security-check.py --export /path/to/release.json`. Combine the API and subnet JSON lists into a single list, preserving all distinct entries. Install the combined list as `/opt/kitani-security/deployed.json` and the checker as `/opt/kitani-security/security-check.py`. Keep the directory and files root owned with read access for the unprivileged scanner. Refresh the snapshot at each release. Install the two units under `deploy/security` into `/etc/systemd/system`, reload systemd and enable the timer with `systemctl enable --now kitani-advisories.timer`. Monitor failures with `journalctl -u kitani-advisories.service`. This job reports findings and never updates services automatically.
