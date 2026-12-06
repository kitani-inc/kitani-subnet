-- Test stand-in for the Kitani API tables the gateway reads: a model's context window, what the API finally
-- charged for a job (credited to the miner that served it at epoch close), and which account owns each key.
CREATE TABLE IF NOT EXISTS models (id text PRIMARY KEY, context_length integer NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, status text NOT NULL, charged_cost_usd numeric, api_key_id text);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS api_key_id text;
CREATE TABLE IF NOT EXISTS api_keys (id text PRIMARY KEY, user_id text);
