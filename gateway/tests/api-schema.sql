-- Test stand-in for the Kitani API tables the gateway reads: a model's context window, what the API finally
-- charged for a job (credited to the miner that served it at epoch close), and which account owns each key.
CREATE TABLE IF NOT EXISTS models (id text PRIMARY KEY, context_length integer NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, status text NOT NULL, charged_cost_usd numeric, api_key_id text);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS api_key_id text;
CREATE TABLE IF NOT EXISTS api_keys (id text PRIMARY KEY, user_id text);
-- api2's self-traffic controls (schema/028-subnet-self-traffic.sql; a view over operator links and
-- TAO/alpha senders in api2, a table here).
CREATE TABLE IF NOT EXISTS subnet_miner_bans (account text PRIMARY KEY, kind text NOT NULL, uid integer, reason text NOT NULL DEFAULT 'test',
  created_at timestamptz NOT NULL DEFAULT now(), lifted_at timestamptz);
CREATE TABLE IF NOT EXISTS subnet_customer_wallets (user_id text NOT NULL, wallet text NOT NULL, PRIMARY KEY (user_id, wallet));
ALTER TABLE models ADD COLUMN IF NOT EXISTS created_at text, ADD COLUMN IF NOT EXISTS status text;
