-- SN132 v2 proven concurrency (docs/PAID-CAPACITY.md, "Proven concurrency"). Additive and idempotent. Run as the database owner.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- One row per gateway-run load test of a hotkey and model. Insert-only: a later test supersedes an earlier one,
-- nothing is rewritten. Synthetic requests only; no customer content and no job rows.
CREATE TABLE IF NOT EXISTS subnet_load_tests (
  id bigserial PRIMARY KEY,
  hotkey text NOT NULL,
  model text NOT NULL,
  tested_at timestamptz NOT NULL,
  -- false when the test was interrupted (customer work, disconnect) or no referee was available: no change in credit.
  conclusive boolean NOT NULL,
  proven integer NOT NULL CHECK (proven >= 0 AND proven <= 64),
  units numeric(8,3) NOT NULL CHECK (units >= 0),
  ceiling_units numeric(8,3) NOT NULL CHECK (ceiling_units >= 0),
  advertised integer NOT NULL CHECK (advertised >= 0),
  -- SSH registration time and sorted GPU UUIDs: a new registration needs a new test.
  hardware text NOT NULL,
  reason text,
  output_check text NOT NULL CHECK (output_check IN ('pass','fail','unavailable','skipped')),
  levels jsonb NOT NULL,
  group_hotkeys jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS subnet_load_tests_latest ON subnet_load_tests(hotkey, model, tested_at DESC) WHERE conclusive;

REVOKE ALL ON subnet_load_tests FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON subnet_load_tests FROM kitani_app;
GRANT SELECT, INSERT ON subnet_load_tests TO kitani_app;
GRANT USAGE ON SEQUENCE subnet_load_tests_id_seq TO kitani_app;
COMMIT;
