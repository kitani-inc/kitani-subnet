-- Production portal/gateway login. Run as the database owner after both schemas.
GRANT SELECT,INSERT,UPDATE ON subnet_zdr_coldkeys TO kitani_app;
GRANT SELECT,INSERT,DELETE ON provider_operator_sessions,provider_operator_challenges TO kitani_app;
GRANT SELECT,INSERT ON provider_operator_agreements TO kitani_app;
-- After provider/schema/105-sumsub.sql. Claims and confirmed bans are append-only.
GRANT SELECT, INSERT, UPDATE ON provider_sumsub_enrollments TO kitani_app;
GRANT SELECT, INSERT ON provider_sumsub_identity_claims, provider_identity_bans TO kitani_app;
GRANT EXECUTE ON FUNCTION public.kitani_coldkey_blocked(text) TO kitani_app;
