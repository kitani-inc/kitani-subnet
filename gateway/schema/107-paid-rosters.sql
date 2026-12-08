BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS subnet_paid_rosters (
  epoch bigint PRIMARY KEY CHECK (epoch > 0),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  plan jsonb NOT NULL CHECK (jsonb_typeof(plan)='object')
);
-- Frozen before the earning epoch. The app cannot rewrite an already published roster.
REVOKE ALL ON subnet_paid_rosters FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON subnet_paid_rosters FROM kitani_app;
GRANT SELECT, INSERT ON subnet_paid_rosters TO kitani_app;
COMMIT;
