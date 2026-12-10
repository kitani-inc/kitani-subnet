CREATE TABLE IF NOT EXISTS provider_kyc_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES provider_kyc_attempts(id) ON DELETE CASCADE,
  external_referral boolean NOT NULL DEFAULT false,
  qr_digest text NOT NULL UNIQUE,
  desktop_session_digest text NOT NULL,
  desktop_country text,
  mobile_country text,
  mobile_ip inet,
  mobile_browser text,
  mobile_digest text UNIQUE,
  code_digest text,
  claimed_at timestamptz,
  approved_at timestamptz,
  token_count integer NOT NULL DEFAULT 0,
  last_token_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '60 seconds',
  revoked boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS provider_kyc_handoff_live ON provider_kyc_handoffs(attempt_id) WHERE NOT revoked;
CREATE INDEX IF NOT EXISTS provider_kyc_handoff_created ON provider_kyc_handoffs(created_at);
ALTER TABLE provider_kyc_handoffs ADD COLUMN IF NOT EXISTS external_referral boolean NOT NULL DEFAULT false;
