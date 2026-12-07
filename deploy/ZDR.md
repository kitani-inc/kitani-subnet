# SN132 ZDR rollout

The provider portal owns operator verification. The gateway reads the same PostgreSQL database and the internal registry on every ZDR selection. The registry must expose a fresh SN132 `/v1/owners` snapshot with owners, UIDs, block and sync time.

1. Save the current service image IDs and back up the existing `subnet_zdr_providers` rows in a restricted location. Deploy the registry first. Verify its block advances and every UID has an owner.
2. As the database owner, apply `gateway/schema/104-coldkey-zdr.sql`, then `provider/schema/104-provider-coldkeys.sql` before the initial coldkey backfill. Apply the current grants after the Sumsub schemas below. The existing service login also needs its normal provider, audit sequence and gateway permissions. Existing wallet proofs remain valid.
3. Fetch fresh JSON directly from the internal registry. Run `psql -X -v snapshot="$SNAPSHOT" -f deploy/migrate-zdr-coldkeys.sql` for the dry run. Inspect the counts. Run the same command with `-v apply=true` to commit. The transaction records its decisions by hotkey and never resets a later switch choice. A former enabled key missing from the registry stays in the migration history. Review ownership before granting it or another coldkey any new privileges.
4. Deploy the gateway with the new policy, then the portal and updated API admin controls. Verify health, a fresh model/owner snapshot, anonymous management access returning 401, and that the enabled registered hotkeys still match before/after. Confirm signature login and cross-owner rejection against test wallets in a disposable environment.
5. For a portal problem, suspend self-service and retain its database records while rolling forward. Keep the ownership-aware routing check in place. Restoring the old gateway would bypass the new policy for TEE miners. Keep an audit of all changes made after migration before attempting database recovery.

An approved coldkey alone has no enabled routes. Kitani records previously approved hotkeys under their registered coldkey, with the manual review source when one exists. A new hotkey stays off until its owner completes live Sumsub verification and enables it. Once an ownership change or deregistration appears in a fresh snapshot, the previous owner’s consent stops applying. The current registry view is subject to on-chain sync latency. Historical approval does not prove who owns a key today.

## Sumsub and existing manual approvals

Use the provider dashboard for wallet sign-in, signing the full ZDR agreement, and verification. Sumsub hosts the document and liveness steps. The callback validates the original body against the webhook HMAC. The portal then fetches the applicant and duplicate-check results. A return to the dashboard only refreshes the displayed status.

For an existing installation, apply provider migration 105 and gateway migration 106, then the portal and verified-capacity grants. Install provider migration 107 for legacy identity matching. Use the activation and monitoring queries in [DEPLOYMENT.md](DEPLOYMENT.md). For the original 104 backfill, finish the historical mapping before enabling the new hotkey guard.

Set the following values in the deployment environment:

```dotenv
COMPOSE_FILE=compose.yml:compose.sumsub.yml
SUMSUB_ENVIRONMENT=sandbox
SUMSUB_LEVEL_NAME=id-and-liveness
SUMSUB_SANDBOX_COLDKEYS=<comma-separated public test coldkeys>
```

Mount the four private files declared in `compose.sumsub.yml`. Use a matched app token and secret, a separate webhook secret, and a stable 32-byte identity HMAC key encoded as 64 hexadecimal characters. Keep the HMAC key backed up for the lifetime of the stored identity claims. On this Compose deployment, keep the host secret directory private and make mounted files readable by the provider process (UID 1000). Keep independent secret sets for sandbox and production.

Configure an individual verification level with document verification, passive liveness and duplicate detection. The integration requires applicant creation, applicant and personal data access including approved profiles, original ID images, and check results. Configure an HTTP webhook at `https://provider.kitani.ai/api/sumsub/webhook` using HMAC-SHA256. Subscribe to applicantReviewed, applicantPending, applicantOnHold, applicantReset, applicantPersonalInfoChanged, applicantLevelChanged, applicantActivated, applicantDeactivated, applicantDeleted and applicantPersonalDataDeleted.

For a production launch, configure the production level and webhook in the Sumsub dashboard and install the production credentials directly in the service secret store. Recreate the provider and verify both service health and one end-to-end production review. Sandbox approvals stay in their own enrollment records. Existing manual operators can continue using already-enabled hotkeys and can sign a missing agreement from the account page. Each new enable, including re-enabling a previously disabled key, needs live Sumsub approval.

### Checking a prior manual approval

Migration 107 ties each previously approved application to its recorded coldkey. Once applied, run `deploy/grant-legacy-identity.sql` with the psql variable `provider_role` set to the portal login. The provider gets boolean comparisons for legacy evidence. The site never discloses another operator's name or address during verification. For production enrollment the service compares the signatory in the agreement with the name on the approved identity document, checks Sumsub's duplicate result and document-identifier claims, then screens other coldkeys' approved agreements and original ID upload hashes. A different photograph of the same document has a different file hash. Unknown, inconsistent, and incomplete evidence can require human review. Older approval records without an agreement or document fingerprint cannot identify a person across coldkeys.

A name match on a different coldkey holds new approval for review. Reviewers should direct returning operators to their original coldkey. A confirmed namesake decision is limited to the specific historic application, candidate coldkey, Sumsub applicant, and document set reviewed. The database owner records that decision and evidence reference, then requests redelivery of the authoritative applicant review. A namesake decision cannot clear a reused document file, a conflicting identity claim, a Sumsub duplicate or a permanent ban.
