-- Run as schema owner after provider/schema/111-fraud-events.sql.
BEGIN;
GRANT INSERT (event_type,account_id,coldkey,session_id,device_id,correlation_id,client_ip,country,region,asn,isp,network_risk,user_agent,referrer,risk_labels)
  ON public.kitani_fraud_events TO :"api_role", :"provider_role";
GRANT SELECT,DELETE ON public.kitani_fraud_events TO :"provider_role";
GRANT UPDATE (reviewed_at, reviewed_by) ON public.kitani_fraud_events TO :"provider_role";
GRANT USAGE ON SEQUENCE public.kitani_fraud_events_id_seq TO :"provider_role", :"api_role";
COMMIT;
