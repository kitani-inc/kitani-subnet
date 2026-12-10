-- Apply after provider/schema/108-kyc-sessions.sql and 110-kyc-handoffs.sql with the provider DB role.
REVOKE ALL ON provider_kyc_attempts,provider_kyc_challenges,provider_kyc_activity,provider_kyc_handoffs FROM PUBLIC, :"provider_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON provider_kyc_attempts,provider_kyc_handoffs TO :"provider_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON provider_kyc_challenges TO :"provider_role";
GRANT SELECT,INSERT,DELETE ON provider_kyc_activity TO :"provider_role";
