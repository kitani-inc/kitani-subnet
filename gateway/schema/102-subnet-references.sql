-- Model-test references per GPU class, seeded by the first close-enough miner of that class.
-- Delete a row and restart the gateway to revoke one.
CREATE TABLE IF NOT EXISTS subnet_references (
  model text NOT NULL,
  hardware text NOT NULL CHECK (hardware ~ '^[a-z0-9]{1,40}$'),
  hotkey text NOT NULL,
  fingerprint jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (model, hardware)
);
