CREATE TABLE IF NOT EXISTS public.kitani_fraud_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 80),
  observed_at timestamptz NOT NULL DEFAULT now(),
  account_id text,
  coldkey text,
  session_id text,
  device_id text,
  correlation_id text,
  client_ip inet,
  country text,
  region text,
  asn text,
  isp text,
  network_risk text,
  user_agent text,
  referrer text,
  risk_labels text[] NOT NULL DEFAULT '{}',
  reviewed_at timestamptz,
  reviewed_by text
);
CREATE INDEX IF NOT EXISTS fraud_coldkey_cursor ON public.kitani_fraud_events (coldkey,id DESC) WHERE coldkey IS NOT NULL;
CREATE INDEX IF NOT EXISTS fraud_account_cursor ON public.kitani_fraud_events (account_id,id DESC) WHERE account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS fraud_session_history ON public.kitani_fraud_events (session_id,id DESC) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS fraud_attempt_history ON public.kitani_fraud_events (correlation_id,id) WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS fraud_event_expiry ON public.kitani_fraud_events (observed_at);
CREATE INDEX IF NOT EXISTS fraud_review_expiry ON public.kitani_fraud_events (reviewed_at) WHERE reviewed_at IS NOT NULL;
-- Optional operator-maintained prefix data enriches both writers without sending
-- customer IPs to an external service. Only the schema owner imports this table.
CREATE TABLE IF NOT EXISTS public.kitani_network_prefixes (
  network cidr PRIMARY KEY, country text, region text, asn bigint CHECK(asn BETWEEN 0 AND 4294967295),
  isp text, network_risk text, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS kitani_network_lookup ON public.kitani_network_prefixes USING gist(network inet_ops);
CREATE OR REPLACE FUNCTION public.kitani_enrich_fraud_network() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE entry public.kitani_network_prefixes%ROWTYPE;
BEGIN
  IF NEW.client_ip IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO entry FROM public.kitani_network_prefixes p
    WHERE p.network >>= NEW.client_ip AND p.expires_at>statement_timestamp() ORDER BY masklen(p.network) DESC LIMIT 1;
  IF FOUND THEN
    NEW.country:=coalesce(NEW.country,entry.country);
    NEW.region:=coalesce(NEW.region,entry.region);
    NEW.asn:=coalesce(NEW.asn,entry.asn::text);
    NEW.isp:=coalesce(NEW.isp,entry.isp);
    NEW.network_risk:=coalesce(NEW.network_risk,entry.network_risk);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.kitani_enrich_fraud_network() FROM PUBLIC;
DROP TRIGGER IF EXISTS kitani_enrich_fraud_network ON public.kitani_fraud_events;
CREATE TRIGGER kitani_enrich_fraud_network BEFORE INSERT ON public.kitani_fraud_events
  FOR EACH ROW EXECUTE FUNCTION public.kitani_enrich_fraud_network();
REVOKE ALL ON public.kitani_fraud_events,public.kitani_network_prefixes FROM PUBLIC;
