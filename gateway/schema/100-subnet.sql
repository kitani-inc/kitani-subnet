-- Kitani subnet tables. Additive only: never touches kitani-api2's own tables.
CREATE TABLE IF NOT EXISTS subnet_served (
  job_id text PRIMARY KEY,
  hotkey text NOT NULL,
  model text NOT NULL,
  epoch bigint NOT NULL,
  usd numeric(20,9) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subnet_served_epoch ON subnet_served(epoch, hotkey);
CREATE TABLE IF NOT EXISTS subnet_checks (
  id bigserial PRIMARY KEY,
  hotkey text NOT NULL,
  epoch bigint NOT NULL,
  kind text NOT NULL,
  model text,
  ok boolean NOT NULL,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subnet_checks_epoch ON subnet_checks(epoch, hotkey);
CREATE TABLE IF NOT EXISTS subnet_epochs (
  epoch bigint PRIMARY KEY,
  payload text NOT NULL,
  signature text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE subnet_checks DROP CONSTRAINT IF EXISTS subnet_checks_kind_check;
ALTER TABLE subnet_checks ADD CONSTRAINT subnet_checks_kind_check
  CHECK (kind IN ('liveness','verify','attest','spot','verifier','hardware'));
CREATE INDEX IF NOT EXISTS subnet_checks_hotkey ON subnet_checks(hotkey, created_at);
-- Verification work done by a miner acting as a spot-check verifier.
CREATE TABLE IF NOT EXISTS subnet_verifications (
  id bigserial PRIMARY KEY,
  hotkey text NOT NULL,
  epoch bigint NOT NULL,
  model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subnet_verifications_epoch ON subnet_verifications(epoch, hotkey);
