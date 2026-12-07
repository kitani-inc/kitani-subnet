-- Apply as database owner after the provider 103/104/105 and gateway 100/101/104 schemas.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE VIEW public.subnet_signed_operator_agreements AS
SELECT coalesce(a.coldkey, legacy.coldkey) AS coldkey, a.id AS application_id,
       a.signed_at, a.status, a.agreement_version
FROM public.provider_applications a
LEFT JOIN public.subnet_zdr_coldkeys legacy
  ON a.coldkey IS NULL AND a.agreement_version IN ('v1','v2') AND legacy.source_application_id=a.id
     AND legacy.verification_method='manual' AND legacy.verification_source='portal_manual_review'
WHERE coalesce(a.coldkey,legacy.coldkey) IS NOT NULL
  AND a.signed_at IS NOT NULL AND btrim(a.signer_name)<>'' AND btrim(a.agreement_text)<>''
  AND a.agreement_sha256=encode(sha256(convert_to(a.agreement_text,'UTF8')),'hex')
  AND ((a.agreement_version IN ('v1','v2') AND a.status='approved' AND length(a.hotkey_signature)>0 AND length(a.hotkey_message)>0)
    OR (a.agreement_version='v3' AND a.status IN ('awaiting_id','pending_review','approved')
      AND a.coldkey IS NOT NULL AND length(a.coldkey_signature)>0 AND length(a.coldkey_message)>0));

-- This cutover is inserted once by the operator, after all scoring gateways run
-- the new code. A NULL on a historical probe means the old policy applied.
CREATE TABLE IF NOT EXISTS public.subnet_capacity_identity_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  effective_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.subnet_checks ADD COLUMN IF NOT EXISTS capacity_identity_eligible boolean;
CREATE OR REPLACE FUNCTION public.subnet_snapshot_capacity_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE registered_owner text;
BEGIN
  NEW.capacity_identity_eligible := NULL;
  IF NEW.kind <> 'liveness' OR NOT NEW.ok OR NOT EXISTS (
      SELECT 1 FROM public.subnet_capacity_identity_policy WHERE effective_at<=statement_timestamp()) THEN
    RETURN NEW;
  END IF;
  -- The gateway checked this owner against the registry for this probe.
  -- An absent, changed or invalid owner cannot inherit an earlier verification.
  registered_owner := substring(NEW.detail FROM '^miner_version=(?:[0-9.]{5,14}|\?);readiness_v1=([1-9A-HJ-NP-Za-km-z]{48}),(?:-|0|[1-9][0-9]{0,8})$');
  NEW.capacity_identity_eligible := EXISTS (
    SELECT 1 FROM public.subnet_zdr_coldkeys c
    WHERE c.coldkey=registered_owner AND c.status='verified' AND c.verified_at<=statement_timestamp()
      AND NOT public.kitani_coldkey_blocked(c.coldkey)
      AND (c.verification_method='manual' OR (c.verification_method='sumsub' AND c.verification_source='sumsub:production'
        AND EXISTS (SELECT 1 FROM public.provider_sumsub_enrollments e WHERE e.coldkey=c.coldkey
          AND e.environment='production' AND e.status='approved')))
      AND EXISTS (SELECT 1 FROM public.subnet_signed_operator_agreements a
                  WHERE a.coldkey=c.coldkey AND a.signed_at<=statement_timestamp())
  );
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.subnet_snapshot_capacity_identity() FROM PUBLIC;
DROP TRIGGER IF EXISTS subnet_snapshot_capacity_identity ON public.subnet_checks;
CREATE TRIGGER subnet_snapshot_capacity_identity BEFORE INSERT ON public.subnet_checks
  FOR EACH ROW EXECUTE FUNCTION public.subnet_snapshot_capacity_identity();
COMMIT;
