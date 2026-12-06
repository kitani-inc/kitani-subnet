-- Apply after 103-provider.sql. Existing signed records retain their original proofs.
BEGIN;
ALTER TABLE provider_applications
  ADD COLUMN IF NOT EXISTS coldkey text,
  ADD COLUMN IF NOT EXISTS coldkey_message text,
  ADD COLUMN IF NOT EXISTS coldkey_signature text,
  ALTER COLUMN hotkey_message DROP NOT NULL,
  ALTER COLUMN hotkey_signature DROP NOT NULL;
CREATE INDEX IF NOT EXISTS provider_applications_coldkey ON provider_applications(coldkey, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS provider_coldkey_open_application
  ON provider_applications(coldkey) WHERE coldkey_signature IS NOT NULL AND status IN ('awaiting_id','pending_review');

CREATE TABLE IF NOT EXISTS provider_operator_challenges (
  digest text PRIMARY KEY, coldkey text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_operator_challenge_expiry ON provider_operator_challenges(expires_at);
CREATE TABLE IF NOT EXISTS provider_operator_sessions (
  digest text PRIMARY KEY, coldkey text NOT NULL, message text NOT NULL, signature text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_operator_session_expiry ON provider_operator_sessions(expires_at);
CREATE TABLE IF NOT EXISTS provider_operator_agreements (
  coldkey text NOT NULL, version text NOT NULL, agreement_text text NOT NULL, agreement_sha256 text NOT NULL,
  login_message text NOT NULL, login_signature text NOT NULL, accepted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(coldkey,version)
);
COMMIT;
