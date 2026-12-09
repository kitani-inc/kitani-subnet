-- Run as the database owner as a standalone statement, outside a transaction.
-- The per-miner evidence query sums funding and reversals for individual served jobs.
CREATE INDEX CONCURRENTLY IF NOT EXISTS subnet_funding_events_job_delta
  ON public.subnet_funding_events (job_id) INCLUDE (delta);
