-- Apply as owner after provider 105 and gateway 106. Only the owner issues exceptions.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE IF NOT EXISTS public.provider_zdr_exceptions (
  audit_id bigint PRIMARY KEY REFERENCES public.provider_audit(id),
  hotkey text NOT NULL CHECK(hotkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
  coldkey text NOT NULL REFERENCES public.subnet_zdr_coldkeys(coldkey),
  issued_by text NOT NULL DEFAULT session_user,
  issued_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz,
  revoked_at timestamptz
);
REVOKE ALL ON public.provider_zdr_exceptions FROM PUBLIC;
CREATE UNIQUE INDEX IF NOT EXISTS provider_zdr_one_pending ON public.provider_zdr_exceptions(hotkey)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
CREATE OR REPLACE VIEW public.provider_pending_zdr AS
 SELECT x.hotkey,x.coldkey FROM public.provider_zdr_exceptions x
 JOIN public.subnet_zdr_coldkeys c USING(coldkey)
 WHERE x.consumed_at IS NULL AND x.revoked_at IS NULL
   AND c.status='verified' AND c.verification_method='manual'
   AND NOT EXISTS (SELECT FROM public.provider_sumsub_enrollments e
     WHERE e.coldkey=x.coldkey AND e.environment='production');
REVOKE ALL ON public.provider_pending_zdr FROM PUBLIC;

-- Check after the actual write so INSERT ... ON CONFLICT UPDATE consumes only once.
CREATE OR REPLACE FUNCTION public.kitani_consume_zdr_exception() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE ticket bigint;
BEGIN
  IF NOT NEW.enabled THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND OLD.enabled AND OLD.coldkey IS NOT DISTINCT FROM NEW.coldkey
     AND OLD.hotkey=NEW.hotkey AND (NOT OLD.operator_blocked OR NEW.operator_blocked) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM public.subnet_zdr_coldkeys WHERE coldkey=NEW.coldkey AND verification_method='manual')
     THEN RETURN NULL; END IF;
  UPDATE public.provider_zdr_exceptions SET consumed_at=now()
    WHERE hotkey=NEW.hotkey AND coldkey=NEW.coldkey AND consumed_at IS NULL AND revoked_at IS NULL
    RETURNING audit_id INTO ticket;
  IF ticket IS NULL THEN RAISE EXCEPTION 'No active manual exception'; END IF;
  INSERT INTO public.provider_audit(actor,action,detail)
    VALUES(session_user,'manual_zdr_exception_consumed',ticket::text);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.kitani_consume_zdr_exception() FROM PUBLIC;
DROP TRIGGER IF EXISTS kitani_consume_zdr_exception ON public.subnet_zdr_providers;
CREATE TRIGGER kitani_consume_zdr_exception AFTER INSERT OR UPDATE OF enabled,coldkey,hotkey,operator_blocked
 ON public.subnet_zdr_providers FOR EACH ROW EXECUTE FUNCTION public.kitani_consume_zdr_exception();

CREATE OR REPLACE FUNCTION public.kitani_require_live_zdr_enrollment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT NEW.enabled THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.enabled AND OLD.coldkey IS NOT DISTINCT FROM NEW.coldkey AND OLD.hotkey=NEW.hotkey
       AND (NOT OLD.operator_blocked OR NEW.operator_blocked) THEN RETURN NEW; END IF;
  END IF;
  IF NOT NEW.operator_blocked AND EXISTS (
    SELECT FROM public.provider_pending_zdr x
    JOIN public.subnet_signed_operator_agreements a USING(coldkey)
    JOIN public.provider_operator_agreements m USING(coldkey)
    WHERE x.hotkey=NEW.hotkey AND x.coldkey=NEW.coldkey AND m.version='coldkey-v1'
      AND NOT public.kitani_coldkey_blocked(x.coldkey)
      AND NOT EXISTS (SELECT FROM public.subnet_zdr_providers p WHERE p.hotkey=x.hotkey AND p.operator_blocked)
  ) THEN
    IF to_regclass('public.subnet_miner_bans') IS NOT NULL THEN
      IF EXISTS (SELECT FROM public.subnet_miner_bans WHERE kind='hotkey' AND account=NEW.hotkey AND lifted_at IS NULL)
        THEN RAISE EXCEPTION 'Hotkey suspended'; END IF;
    END IF;
    RETURN NEW;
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
COMMIT;
