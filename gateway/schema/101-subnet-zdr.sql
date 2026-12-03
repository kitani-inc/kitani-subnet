-- Operator approvals for no-retention subnet providers. No TEE attestation is implied.
CREATE TABLE IF NOT EXISTS subnet_zdr_providers (
  hotkey text PRIMARY KEY CHECK (hotkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
  label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 100),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
