-- Run as schema owner with -v provider_role=... after provider/schema/113-manual-zdr.sql
BEGIN;
REVOKE ALL ON public.provider_zdr_exceptions,public.provider_pending_zdr FROM :"provider_role";
GRANT SELECT ON public.provider_pending_zdr TO :"provider_role";
COMMIT;
