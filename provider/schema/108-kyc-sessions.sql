-- Session-bound KYC. Apply as schema owner after 107.
BEGIN;
CREATE TABLE IF NOT EXISTS provider_kyc_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment text NOT NULL CHECK(environment IN ('production','sandbox')),
  coldkey text NOT NULL, session_binding text NOT NULL CHECK(length(session_binding)=64),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  activated_at timestamptz, client_ip inet, country text, browser text,
  applicant_ip_country text, country_comparison text,
  vpn_acknowledged_at timestamptz, vpn_ack_version text,
  last_token_at timestamptz, token_count integer NOT NULL DEFAULT 0,
  UNIQUE(environment,coldkey)
);
ALTER TABLE provider_kyc_attempts ADD COLUMN IF NOT EXISTS vpn_acknowledged_at timestamptz, ADD COLUMN IF NOT EXISTS vpn_ack_version text;
-- NULL means the provider evidence was unavailable. An empty array means the
-- returned snapshot contained no allowlisted network indicators.
ALTER TABLE provider_kyc_attempts
  ADD COLUMN IF NOT EXISTS network_risk_labels text[],
  ADD COLUMN IF NOT EXISTS risk_observed_at timestamptz;
CREATE TABLE IF NOT EXISTS provider_kyc_challenges (
  environment text NOT NULL, coldkey text NOT NULL, session_binding text NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('start','activate')), attempt_id uuid,
  digest text NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY(environment,coldkey,session_binding,purpose)
);
CREATE TABLE IF NOT EXISTS provider_kyc_activity (
  environment text NOT NULL, coldkey text NOT NULL, session_binding text NOT NULL,
  attempt_id uuid, stage text NOT NULL, client_ip inet, country text, browser text,
  observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS provider_kyc_activity_retention ON provider_kyc_activity(observed_at);
CREATE INDEX IF NOT EXISTS provider_kyc_activity_session ON provider_kyc_activity(session_binding,observed_at DESC);
CREATE INDEX IF NOT EXISTS provider_kyc_activity_coldkey ON provider_kyc_activity(environment,coldkey,observed_at DESC) WHERE stage='started';
CREATE INDEX IF NOT EXISTS provider_kyc_activity_ip ON provider_kyc_activity(client_ip,observed_at DESC) WHERE stage='started';
CREATE INDEX IF NOT EXISTS provider_operator_sessions_key ON provider_operator_sessions(coldkey,expires_at);
COMMIT;
