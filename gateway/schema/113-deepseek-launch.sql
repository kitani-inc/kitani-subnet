-- Additive. Apply as the database owner before deploying the gateway.
BEGIN;
SET LOCAL lock_timeout = '2s';
CREATE TABLE IF NOT EXISTS subnet_model_launches (
  model text PRIMARY KEY,
  started_at timestamptz NOT NULL
);
REVOKE ALL ON subnet_model_launches FROM PUBLIC;
GRANT SELECT, INSERT ON subnet_model_launches TO kitani_app;
-- Subset of pending_micro_usd. A hotkey changing models must never accelerate
-- an existing balance, or lose the benefit on credits already earned.
ALTER TABLE subnet_capacity_vesting ADD COLUMN IF NOT EXISTS launch_pending_micro_usd bigint NOT NULL DEFAULT 0
  CHECK (launch_pending_micro_usd BETWEEN 0 AND pending_micro_usd);
COMMIT;
