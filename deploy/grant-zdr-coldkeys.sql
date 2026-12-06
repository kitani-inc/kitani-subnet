-- Production portal/gateway login. Run as the database owner after both schemas.
GRANT SELECT,INSERT,UPDATE ON subnet_zdr_coldkeys TO kitani_app;
GRANT SELECT,INSERT,DELETE ON provider_operator_sessions,provider_operator_challenges TO kitani_app;
GRANT SELECT,INSERT ON provider_operator_agreements TO kitani_app;
