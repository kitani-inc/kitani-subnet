-- Operator review of uncorroborated spot-verifier disagreements. Keep the original check.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS subnet_verifier_reviews (
  check_id bigint PRIMARY KEY REFERENCES subnet_checks(id),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  -- Set only after ruling out every other cause of the historical epoch gate.
  restore_vesting boolean NOT NULL DEFAULT false,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON subnet_verifier_reviews FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kitani_app') THEN
    REVOKE ALL ON subnet_verifier_reviews FROM kitani_app;
    GRANT SELECT ON subnet_verifier_reviews TO kitani_app;
  END IF;
END $$;
COMMIT;
