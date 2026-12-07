-- SSH hardware verification (docs/HARDWARE.md). Additive: never touches kitani-api2's own tables.
-- The SSH login each hotkey registered, signed by that hotkey.
CREATE TABLE IF NOT EXISTS subnet_hardware_hosts (
  hotkey text PRIMARY KEY CHECK (hotkey ~ '^[1-9A-HJ-NP-Za-km-z]{47,48}$'),
  host text NOT NULL CHECK (char_length(host) BETWEEN 1 AND 253),
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  login text NOT NULL CHECK (login ~ '^[a-z_][a-z0-9_-]{0,31}$' AND login <> 'root'),
  inference_port integer CHECK (inference_port BETWEEN 1 AND 65535),
  gpus text NOT NULL DEFAULT '',
  signed_at timestamptz NOT NULL,
  signature text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now()
);
-- One GPU, one hotkey, subnet-wide, whatever the coldkey. A claim lapses after 7 days unchecked.
CREATE TABLE IF NOT EXISTS subnet_gpu_claims (
  uuid text PRIMARY KEY CHECK (uuid ~ '^GPU-[0-9a-f-]{36}$'),
  hotkey text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subnet_gpu_claims_hotkey ON subnet_gpu_claims(hotkey);
-- Every check, in shadow and active mode: what failed and what each GPU measured. No customer data.
CREATE TABLE IF NOT EXISTS subnet_hardware_results (
  id bigserial PRIMARY KEY,
  hotkey text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('shadow', 'active')),
  ok boolean NOT NULL,
  failures text NOT NULL DEFAULT '',
  warnings text NOT NULL DEFAULT '',
  gpus jsonb NOT NULL DEFAULT '[]',
  trigger text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subnet_hardware_results_hotkey ON subnet_hardware_results(hotkey, checked_at DESC);
CREATE INDEX IF NOT EXISTS subnet_hardware_results_time ON subnet_hardware_results(checked_at) WHERE ok AND mode = 'active';
