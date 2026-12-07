-- After 107-legacy-identity. Explicitly undo any broad application defACL.
REVOKE ALL ON public.provider_legacy_identity_refs, public.provider_legacy_namesake_decisions, public.provider_legacy_name_reviews
  FROM PUBLIC, :"provider_role";
REVOKE ALL ON FUNCTION public.kitani_legacy_name_key(text) FROM PUBLIC, :"provider_role";
GRANT EXECUTE ON FUNCTION public.kitani_legacy_name_review(text,text,jsonb,text),
  public.kitani_legacy_document_match(text,jsonb), public.kitani_new_legacy_clearance(text,text,timestamptz) TO :"provider_role";
