-- Run with psql -X -v ON_ERROR_STOP=1 -v snapshot='<internal /v1/owners JSON>'
-- and -v apply=true to commit. The default is a dry run.
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply false
\endif
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';
SELECT pg_advisory_xact_lock(132,104);
LOCK TABLE subnet_zdr_providers, subnet_zdr_coldkeys, provider_applications IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE snap ON COMMIT DROP AS SELECT :'snapshot'::jsonb AS j;
DO $$
DECLARE s jsonb := (SELECT j FROM snap);
BEGIN
  IF (s->>'netuid')::int IS DISTINCT FROM 132 OR coalesce((s->>'block')::bigint,0)<=0
    OR coalesce(extract(epoch from now())-(s->>'synced_at')::numeric,-1) NOT BETWEEN 0 AND 180
    OR jsonb_typeof(s->'owners') IS DISTINCT FROM 'object' OR s->'owners'='{}'::jsonb
    OR jsonb_typeof(s->'uids') IS DISTINCT FROM 'object'
    OR EXISTS (SELECT 1 FROM jsonb_each_text(s->'owners') a WHERE a.key !~ '^[1-9A-HJ-NP-Za-km-z]{48}$'
                OR a.value IS NULL OR a.value !~ '^[1-9A-HJ-NP-Za-km-z]{48}$' OR NOT ((s->'uids') ? a.key))
    OR EXISTS (SELECT 1 FROM jsonb_each(s->'uids') x
               WHERE jsonb_typeof(x.value)<>'number' OR x.value::text !~ '^[0-9]{1,5}$' OR (x.value::text)::numeric > 65535)
    OR EXISTS (SELECT 1 FROM jsonb_each(s->'uids') x GROUP BY x.value HAVING count(*)>1)
    OR EXISTS (SELECT 1 FROM jsonb_object_keys(s->'uids') k WHERE NOT ((s->'owners') ? k))
  THEN RAISE EXCEPTION 'Incomplete, stale or wrong-subnet ownership snapshot'; END IF;
END $$;
CREATE TEMP TABLE decisions ON COMMIT DROP AS
SELECT p.hotkey, o.owner, a.id AS application_id, a.reviewed_at,
  CASE WHEN NOT p.enabled THEN 'previously_disabled'
       WHEN o.owner IS NULL THEN 'unregistered'
       WHEN p.operator_blocked OR c.status='revoked' OR a.status='rejected'
            OR (a.coldkey IS NOT NULL AND a.coldkey<>o.owner) THEN 'review_required'
       ELSE 'mapped' END AS outcome
FROM subnet_zdr_providers p CROSS JOIN snap
CROSS JOIN LATERAL (SELECT snap.j->'owners'->>p.hotkey AS owner) o
LEFT JOIN subnet_zdr_coldkeys c ON c.coldkey=o.owner
LEFT JOIN LATERAL (SELECT id,status,coldkey,reviewed_at FROM provider_applications
  WHERE hotkey=p.hotkey AND status IN ('approved','rejected') ORDER BY reviewed_at DESC NULLS LAST,created_at DESC,id LIMIT 1) a ON true
WHERE p.coldkey IS NULL AND NOT EXISTS (SELECT 1 FROM subnet_zdr_legacy_migration l WHERE l.hotkey=p.hotkey);
INSERT INTO subnet_zdr_coldkeys(coldkey,status,verification_method,verification_source,source_application_id,verified_at)
SELECT DISTINCT ON(owner) owner,'verified','manual',
  CASE WHEN application_id IS NULL THEN 'legacy_enabled_hotkey' ELSE 'portal_manual_review' END,
  application_id,coalesce(reviewed_at,now())
FROM decisions WHERE outcome='mapped' ORDER BY owner,reviewed_at DESC NULLS LAST,hotkey
ON CONFLICT(coldkey) DO NOTHING;
UPDATE subnet_zdr_providers p SET coldkey=d.owner
  FROM decisions d WHERE p.hotkey=d.hotkey AND d.outcome='mapped';
UPDATE provider_applications a SET coldkey=d.owner
  FROM decisions d WHERE a.id=d.application_id AND a.coldkey IS NULL AND a.status='approved' AND d.outcome='mapped';
-- Preserve prior administrative revocations. A deregistered key must never gain
-- its old switch automatically on re-registration with a different owner.
UPDATE subnet_zdr_providers p SET enabled=false,operator_blocked=(d.outcome IN ('previously_disabled','review_required')),updated_at=now()
  FROM decisions d WHERE p.hotkey=d.hotkey AND d.outcome<>'mapped';
INSERT INTO subnet_zdr_legacy_migration(hotkey,coldkey,registry_block,observed_at,outcome)
SELECT hotkey,owner,(j->>'block')::bigint,to_timestamp((j->>'synced_at')::double precision),outcome FROM decisions CROSS JOIN snap;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='subnet_zdr_enabled_bound' AND conrelid='subnet_zdr_providers'::regclass) THEN
    ALTER TABLE subnet_zdr_providers ADD CONSTRAINT subnet_zdr_enabled_bound CHECK (NOT enabled OR (coldkey IS NOT NULL AND NOT operator_blocked));
  END IF;
END $$;
SELECT outcome,count(*) AS hotkeys,count(DISTINCT owner) AS distinct_coldkeys FROM decisions GROUP BY outcome ORDER BY outcome;
\if :apply
  COMMIT;
\else
  ROLLBACK;
\endif
