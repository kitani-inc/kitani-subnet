-- Preserve elapsed challenge time during a short vacancy without awarding the gap.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE subnet_roster_challenges ADD COLUMN IF NOT EXISTS paused_at timestamptz;
COMMIT;
