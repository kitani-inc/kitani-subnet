-- Run as the table owner. Some installations give the app DML via default privileges.
REVOKE ALL ON public.subnet_funding_lots, public.subnet_funding_uses, public.subnet_funding_events,
    public.subnet_collected_deposits, public.subnet_reward_quotes, public.subnet_capacity_rounds,
    public.subnet_reward_accounts FROM PUBLIC, :"gateway_role";
REVOKE ALL ON SEQUENCE public.subnet_funding_events_id_seq FROM PUBLIC, :"gateway_role";
GRANT SELECT ON public.subnet_funding_events TO :"gateway_role";
GRANT SELECT, INSERT ON public.subnet_reward_quotes, public.subnet_capacity_rounds,
    public.subnet_reward_accounts TO :"gateway_role";
