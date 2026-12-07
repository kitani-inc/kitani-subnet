-- Owner migration after 105-sumsub. Take a one-time snapshot of historic manual
-- review bindings. Never infer the owner of an old ID from today's metagraph.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE IF NOT EXISTS public.provider_legacy_identity_refs (
  application_id uuid PRIMARY KEY REFERENCES public.provider_applications(id) ON DELETE CASCADE,
  coldkey text CHECK (coldkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$')
);
INSERT INTO public.provider_legacy_identity_refs(application_id,coldkey)
SELECT a.id, owner.coldkey
FROM public.provider_applications a
CROSS JOIN LATERAL (
  SELECT CASE WHEN count(DISTINCT c)=1 THEN min(c) END coldkey FROM (
    SELECT a.coldkey AS c
    UNION ALL SELECT k.coldkey FROM public.subnet_zdr_coldkeys k
      WHERE k.source_application_id=a.id AND k.verification_method='manual'
  ) evidence WHERE c ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'
) owner
WHERE (a.status='approved' AND a.reviewed_at IS NOT NULL AND coalesce(a.reviewed_by,'') NOT LIKE 'sumsub:%')
   OR EXISTS (SELECT 1 FROM public.provider_audit l WHERE l.application_id=a.id AND l.action IN ('approve','revoke'))
   OR EXISTS (SELECT 1 FROM public.subnet_zdr_coldkeys c WHERE c.source_application_id=a.id AND c.verification_method='manual')
ON CONFLICT(application_id) DO NOTHING;

-- A human can clear *only a particular name collision*. Bind it to this live
-- applicant and the HMAC document identity they reviewed. A different document,
-- coldkey, applicant or conflicting legacy application needs a fresh review.
CREATE TABLE IF NOT EXISTS public.provider_legacy_namesake_decisions (
  application_id uuid NOT NULL REFERENCES public.provider_legacy_identity_refs(application_id),
  coldkey text NOT NULL CHECK (coldkey ~ '^[1-9A-HJ-NP-Za-km-z]{48}$'),
  applicant_id text NOT NULL CHECK (applicant_id ~ '^[a-z0-9]{24}$'),
  document_set_digest text NOT NULL CHECK (document_set_digest ~ '^[0-9a-f]{64}$'),
  reviewed_by text NOT NULL CHECK (length(trim(reviewed_by)) BETWEEN 1 AND 200),
  evidence_reference text NOT NULL CHECK (length(trim(evidence_reference)) BETWEEN 1 AND 250),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(application_id,coldkey,applicant_id,document_set_digest)
);
-- Exists so the reviewer can address the exact collision without exporting
-- historical names, identity HMACs, documents or a decryption key.
CREATE TABLE IF NOT EXISTS public.provider_legacy_name_reviews (
  application_id uuid NOT NULL REFERENCES public.provider_legacy_identity_refs(application_id),
  coldkey text NOT NULL, applicant_id text NOT NULL, document_set_digest text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(application_id,coldkey,applicant_id,document_set_digest)
);
REVOKE ALL ON public.provider_legacy_identity_refs, public.provider_legacy_namesake_decisions, public.provider_legacy_name_reviews FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.kitani_legacy_name_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog,pg_temp AS $$
  SELECT string_agg(word,' ' ORDER BY word COLLATE "C") FROM regexp_split_to_table(
    normalize(regexp_replace(translate(lower(normalize(value,NFKD) COLLATE "unicode"),'''’ʼʻ',''),
      U&'[\0300-\036F]','','g'),NFC), '[[:space:][:punct:]]+') AS word WHERE length(word)>0
$$;

CREATE OR REPLACE FUNCTION public.kitani_legacy_name_review(
  candidate text, applicant text, names jsonb, document_set text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE incoming text[];
BEGIN
  IF candidate !~ '^[1-9A-HJ-NP-Za-km-z]{48}$' OR applicant !~ '^[a-z0-9]{24}$'
    OR document_set !~ '^[0-9a-f]{64}$' OR jsonb_typeof(names)<>'array' OR jsonb_array_length(names)>64 THEN RETURN true; END IF;
  SELECT array_agg(name) FILTER (WHERE name IS NOT NULL) INTO incoming FROM
    (SELECT public.kitani_legacy_name_key(n) AS name FROM jsonb_array_elements_text(names) n WHERE length(n) BETWEEN 1 AND 240) n;
  IF coalesce(cardinality(incoming),0)=0 THEN RETURN true; END IF;
  -- A newly signed agreement cannot substitute another person for an existing
  -- signatory on the same coldkey. A different historical signatory needs review.
  IF EXISTS (SELECT 1 FROM public.provider_legacy_identity_refs l JOIN public.provider_applications a ON a.id=l.application_id
    WHERE l.coldkey=candidate AND NOT coalesce(public.kitani_legacy_name_key(a.signer_name)=ANY(incoming),false))
  THEN RETURN true; END IF;
  INSERT INTO public.provider_legacy_name_reviews(application_id,coldkey,applicant_id,document_set_digest)
  SELECT l.application_id,candidate,applicant,document_set
  FROM public.provider_legacy_identity_refs l JOIN public.provider_applications a ON a.id=l.application_id
  WHERE l.coldkey IS DISTINCT FROM candidate AND
    (public.kitani_legacy_name_key(a.signer_name)=ANY(incoming) OR public.kitani_legacy_name_key(a.legal_name)=ANY(incoming))
  ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT 1 FROM public.provider_legacy_name_reviews r
    WHERE r.coldkey=candidate AND r.applicant_id=applicant AND r.document_set_digest=document_set
      AND NOT EXISTS (SELECT 1 FROM public.provider_legacy_namesake_decisions d
        WHERE (d.application_id,d.coldkey,d.applicant_id,d.document_set_digest)=(r.application_id,r.coldkey,r.applicant_id,r.document_set_digest)));
END $$;
CREATE OR REPLACE FUNCTION public.kitani_new_legacy_clearance(candidate text, applicant text, since timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.provider_legacy_name_reviews r
    JOIN public.provider_legacy_namesake_decisions d USING(application_id,coldkey,applicant_id,document_set_digest)
    WHERE r.coldkey=candidate AND r.applicant_id=applicant AND d.reviewed_at>since)
$$;

-- NULL hashes ask whether an original-file comparison is necessary. Both
-- queries include unknown historical owners, and both skip the applicant's own
-- securely bound applications. Never consult a selfie or return any file hash.
CREATE OR REPLACE FUNCTION public.kitani_legacy_document_match(candidate text, hashes jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT 1 FROM public.provider_legacy_identity_refs l
    JOIN public.provider_documents d ON d.application_id=l.application_id
    WHERE l.coldkey IS DISTINCT FROM candidate AND d.kind IN ('id_front','id_back')
      AND d.sha256 ~ '^[0-9a-f]{64}$' AND (hashes IS NULL OR hashes ? d.sha256))
$$;
REVOKE ALL ON FUNCTION public.kitani_legacy_name_key(text),public.kitani_legacy_name_review(text,text,jsonb,text),
  public.kitani_legacy_document_match(text,jsonb),public.kitani_new_legacy_clearance(text,text,timestamptz) FROM PUBLIC;
COMMIT;
