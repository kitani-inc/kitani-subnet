-- SN132 v2 miner emissions (docs/PAID-CAPACITY.md). Additive and idempotent. Run as the database owner.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Per-request evidence for tier sizing and the latency bar. Metadata only: no prompt, response, key or IP.
-- region is the customer's ISO country as api2 forwards it (x-kitani-customer-country), NULL when unknown.
ALTER TABLE subnet_served ADD COLUMN IF NOT EXISTS zdr boolean;
ALTER TABLE subnet_served ADD COLUMN IF NOT EXISTS region text CHECK (region IS NULL OR region ~ '^[A-Z]{2}$');
ALTER TABLE subnet_served ADD COLUMN IF NOT EXISTS normalized_ttft_ms integer CHECK (normalized_ttft_ms IS NULL OR normalized_ttft_ms >= 0);
CREATE INDEX IF NOT EXISTS subnet_served_hotkey_created ON subnet_served(hotkey, created_at);
CREATE INDEX IF NOT EXISTS subnet_served_created ON subnet_served(created_at);

-- When each challenger started beating the weakest incumbent of a model and tier. A row exists
-- only while the challenge is continuous; a lapse deletes it and the 24-hour clock restarts.
CREATE TABLE IF NOT EXISTS subnet_roster_challenges (
  model text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('zdr','open')),
  hotkey text NOT NULL,
  since timestamptz NOT NULL,
  PRIMARY KEY (model, tier, hotkey)
);

-- Unvested capacity credit carried after each signed epoch (72-hour uptime vesting). Insert-only.
CREATE TABLE IF NOT EXISTS subnet_capacity_vesting (
  epoch bigint NOT NULL CHECK (epoch > 0),
  hotkey text NOT NULL,
  pending_micro_usd bigint NOT NULL CHECK (pending_micro_usd >= 0),
  released_micro_usd bigint NOT NULL CHECK (released_micro_usd >= 0),
  forfeited_micro_usd bigint NOT NULL CHECK (forfeited_micro_usd >= 0),
  PRIMARY KEY (epoch, hotkey)
);

-- One person per verified coldkey: the Sumsub identity (applicant, or the applicant Sumsub matched
-- as a duplicate). Written by the provider portal or an operator, never by the gateway.
CREATE TABLE IF NOT EXISTS subnet_verified_persons (
  coldkey text PRIMARY KEY CHECK (coldkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
  person text NOT NULL CHECK (length(person) BETWEEN 1 AND 200),
  source text NOT NULL DEFAULT 'sumsub',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subnet_verified_persons_person ON subnet_verified_persons(person);

REVOKE ALL ON subnet_roster_challenges, subnet_capacity_vesting, subnet_verified_persons FROM PUBLIC;
REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON subnet_roster_challenges FROM kitani_app;
GRANT SELECT, INSERT, DELETE ON subnet_roster_challenges TO kitani_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON subnet_capacity_vesting FROM kitani_app;
GRANT SELECT, INSERT ON subnet_capacity_vesting TO kitani_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON subnet_verified_persons FROM kitani_app;
GRANT SELECT ON subnet_verified_persons TO kitani_app;
COMMIT;
