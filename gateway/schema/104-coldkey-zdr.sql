-- Coldkey identity is separate from each registered hotkey's routing preference.
BEGIN;
CREATE TABLE IF NOT EXISTS subnet_zdr_coldkeys (
    coldkey text PRIMARY KEY CHECK (coldkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
    status text NOT NULL CHECK (status IN ('verified', 'revoked')),
    verification_method text NOT NULL,
    verification_source text NOT NULL,
    source_application_id uuid,
    verified_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE subnet_zdr_providers
    ADD COLUMN IF NOT EXISTS coldkey text REFERENCES subnet_zdr_coldkeys(coldkey),
    ADD COLUMN IF NOT EXISTS operator_blocked boolean NOT NULL DEFAULT false,
    ALTER COLUMN enabled SET DEFAULT false;
CREATE INDEX IF NOT EXISTS subnet_zdr_providers_coldkey ON subnet_zdr_providers(coldkey);
-- Records the migration decision once, including enabled keys no longer on SN132.
CREATE TABLE IF NOT EXISTS subnet_zdr_legacy_migration (
    hotkey text PRIMARY KEY REFERENCES subnet_zdr_providers(hotkey),
    coldkey text,
    registry_block bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('mapped','unregistered','review_required','previously_disabled')),
    migrated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
