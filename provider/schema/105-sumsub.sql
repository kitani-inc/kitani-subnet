-- Apply as schema owner after the coldkey migrations. Sandbox data is separate
-- even when testing the portal against the same database as the gateway.
BEGIN;
CREATE TABLE IF NOT EXISTS provider_sumsub_enrollments (
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  coldkey text NOT NULL CHECK (coldkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
  external_user_id uuid NOT NULL DEFAULT gen_random_uuid(),
  applicant_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','retry','review','rejected')),
  reason text NOT NULL DEFAULT 'started',
  last_event_at timestamptz,
  last_event_digest text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(environment,coldkey), UNIQUE(environment,external_user_id), UNIQUE(environment,applicant_id)
);
ALTER TABLE provider_sumsub_enrollments ADD COLUMN IF NOT EXISTS reviewed_agreement_id uuid REFERENCES provider_applications(id);
-- Keyed document digests survive a rejection, revocation or ban. These claims
-- are append-only for the service role. No raw document or biometric is stored.
CREATE TABLE IF NOT EXISTS provider_sumsub_identity_claims (
  environment text NOT NULL,
  identity_digest text NOT NULL CHECK (identity_digest ~ '^[a-f0-9]{64}$'),
  coldkey text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(environment,identity_digest), FOREIGN KEY(environment,coldkey) REFERENCES provider_sumsub_enrollments(environment,coldkey)
);
CREATE INDEX IF NOT EXISTS provider_sumsub_identity_owner ON provider_sumsub_identity_claims(environment,coldkey);
CREATE TABLE IF NOT EXISTS provider_identity_bans (
  coldkey text PRIMARY KEY CHECK (coldkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
  banned_at timestamptz NOT NULL DEFAULT now(), reviewed_by text NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 2000)
);
CREATE OR REPLACE FUNCTION public.kitani_coldkey_blocked(key text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.provider_identity_bans WHERE coldkey=key) THEN RETURN true; END IF;
  IF to_regclass('public.subnet_miner_bans') IS NOT NULL THEN
    RETURN EXISTS(SELECT 1 FROM public.subnet_miner_bans WHERE account=key AND kind='coldkey' AND lifted_at IS NULL);
  END IF;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION public.kitani_coldkey_blocked(text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION public.kitani_require_live_zdr_enrollment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT NEW.enabled THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.enabled AND OLD.coldkey IS NOT DISTINCT FROM NEW.coldkey AND OLD.hotkey=NEW.hotkey
       AND (NOT OLD.operator_blocked OR NEW.operator_blocked) THEN RETURN NEW; END IF;
  END IF;
  IF NEW.coldkey IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.subnet_zdr_coldkeys c JOIN public.provider_sumsub_enrollments e USING(coldkey)
    WHERE c.coldkey=NEW.coldkey AND c.status='verified' AND c.verification_method='sumsub'
      AND c.verification_source='sumsub:production' AND e.environment='production' AND e.status='approved'
      AND NOT public.kitani_coldkey_blocked(c.coldkey)
  ) THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Live Sumsub verification is required for a new ZDR enable'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.kitani_require_live_zdr_enrollment() FROM PUBLIC;
DROP TRIGGER IF EXISTS kitani_live_zdr_enable ON subnet_zdr_providers;
CREATE TRIGGER kitani_live_zdr_enable BEFORE INSERT OR UPDATE OF enabled,coldkey,hotkey,operator_blocked ON subnet_zdr_providers
FOR EACH ROW EXECUTE FUNCTION public.kitani_require_live_zdr_enrollment();
COMMIT;
