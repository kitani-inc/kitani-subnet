-- Apply as owner after gateway/schema/106-verified-capacity.sql.
-- table default privileges may otherwise allow the service login to alter its policy.
REVOKE ALL ON public.subnet_capacity_identity_policy, public.subnet_signed_operator_agreements
  FROM PUBLIC, :"gateway_role", :"provider_role";
GRANT SELECT ON public.subnet_capacity_identity_policy TO :"gateway_role";
GRANT SELECT ON public.subnet_signed_operator_agreements TO :"provider_role";
