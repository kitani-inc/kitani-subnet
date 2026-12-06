-- Run once as the database owner in the shared API database. No customer content is read.
BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.deposits, public.jobs IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE public.subnet_funding_lots (
    deposit_id text PRIMARY KEY, user_id text NOT NULL, credit bigint NOT NULL CHECK (credit>0),
    cash bigint NOT NULL CHECK (cash>=0 AND cash<=credit), consumed bigint NOT NULL CHECK(consumed>=0 AND consumed<=credit),
    paid_at timestamptz NOT NULL
);
CREATE INDEX subnet_open_lots ON public.subnet_funding_lots(user_id,paid_at,deposit_id) WHERE consumed<credit;
CREATE TABLE public.subnet_funding_uses (
    job_id text NOT NULL, deposit_id text NOT NULL REFERENCES public.subnet_funding_lots,
    funded_at timestamptz NOT NULL, nominal bigint NOT NULL CHECK(nominal>0), basis bigint NOT NULL CHECK(basis>=0),
    PRIMARY KEY(job_id,deposit_id)
);
CREATE INDEX subnet_funding_deposit_uses ON public.subnet_funding_uses(deposit_id);
CREATE TABLE public.subnet_funding_events (
    id bigserial PRIMARY KEY, job_id text NOT NULL, funded_at timestamptz NOT NULL, delta bigint NOT NULL, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX subnet_funding_events_time ON public.subnet_funding_events(occurred_at);
-- Confirm external receipts. Bonuses, manual credit, pending payments and unrecognized rails cannot fund rewards.
CREATE VIEW public.subnet_collected_deposits AS
SELECT d.id,d.user_id,d.completed_at::timestamptz paid_at,d.amount_cents*10000 AS credit,
       CASE WHEN p.capture_id IS NOT NULL THEN least(d.amount_cents,
                greatest(0,p.charge_cents-coalesce(d.reversed_cents,0)))*10000
            WHEN b.status='paid' AND b.finalized_block IS NOT NULL AND b.tx_hash IS NOT NULL
                THEN least(b.cents,d.amount_cents)*10000 END AS cash
FROM public.deposits d LEFT JOIN public.paypal_orders p ON d.id=p.deposit_id
LEFT JOIN public.bittensor_payments b ON b.id=d.id AND b.user_id=d.user_id
WHERE d.status IN ('paid','partially_refunded','refunded') AND d.completed_at IS NOT NULL AND lower(d.currency)='usd';

-- At cutover spend historical debits against the oldest externally funded lots first.
-- This avoids paying a second time for previously spent deposits.
WITH existing AS (
    SELECT d.*, coalesce(sum(d.credit) OVER(PARTITION BY d.user_id ORDER BY paid_at,d.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) previous
    FROM public.subnet_collected_deposits d WHERE cash IS NOT NULL AND credit>0
)
INSERT INTO public.subnet_funding_lots
SELECT e.id,e.user_id,e.credit,e.cash,least(e.credit,greatest(0,u.spent_microusd-e.previous)),e.paid_at
FROM existing e JOIN public.users u ON u.id=e.user_id;

CREATE FUNCTION public.subnet_track_deposit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE d record; previous_cash bigint; balance bigint;
BEGIN
    SELECT * INTO d FROM public.subnet_collected_deposits WHERE id=NEW.id;
    IF NOT FOUND OR d.cash IS NULL OR d.credit<=0 THEN RETURN NULL; END IF;
    SELECT credit_balance_microusd-spent_microusd INTO balance FROM public.users WHERE id=d.user_id FOR UPDATE;
    SELECT cash INTO previous_cash FROM public.subnet_funding_lots WHERE deposit_id=d.id FOR UPDATE;
    IF NOT FOUND THEN
        INSERT INTO public.subnet_funding_lots VALUES (d.id,d.user_id,d.credit,d.cash,
            d.credit-least(d.credit,greatest(0,balance)),d.paid_at);
    ELSIF d.cash < previous_cash THEN
        UPDATE public.subnet_funding_lots SET cash=d.cash WHERE deposit_id=d.id;
        WITH before AS MATERIALIZED (
            SELECT job_id,basis, floor(nominal::numeric*d.cash/d.credit)::bigint AS new_basis
            FROM public.subnet_funding_uses WHERE deposit_id=d.id
        ), changed AS (
            UPDATE public.subnet_funding_uses u SET basis=b.new_basis FROM before b
            WHERE u.deposit_id=d.id AND u.job_id=b.job_id AND u.basis<>b.new_basis
            RETURNING u.job_id,u.funded_at,b.new_basis-b.basis AS delta
        ) INSERT INTO public.subnet_funding_events(job_id,funded_at,delta) SELECT job_id,funded_at,delta FROM changed;
    END IF;
    RETURN NULL;
END $$;
-- Both payment rails write their proof and the customer balance in the same transaction.
CREATE CONSTRAINT TRIGGER subnet_deposit_receipt AFTER INSERT OR UPDATE ON public.deposits
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status IN ('paid','partially_refunded','refunded'))
EXECUTE FUNCTION public.subnet_track_deposit();

CREATE FUNCTION public.subnet_track_settlement() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE who text; remaining bigint; lot record; used bigint; backed bigint; stamp timestamptz := clock_timestamp();
BEGIN
    SELECT user_id INTO who FROM public.api_keys WHERE id=NEW.api_key_id;
    IF who IS NULL THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.users WHERE id=who FOR UPDATE;
    remaining := round(NEW.charged_cost_usd::numeric*1000000);
    FOR lot IN SELECT * FROM public.subnet_funding_lots WHERE user_id=who AND consumed<credit ORDER BY paid_at,deposit_id FOR UPDATE LOOP
        EXIT WHEN remaining<=0;
        used := least(remaining,lot.credit-lot.consumed);
        backed := floor(used::numeric*lot.cash/lot.credit);
        UPDATE public.subnet_funding_lots SET consumed=consumed+used WHERE deposit_id=lot.deposit_id;
        INSERT INTO public.subnet_funding_uses VALUES(NEW.id,lot.deposit_id,stamp,used,backed);
        IF backed>0 THEN INSERT INTO public.subnet_funding_events(job_id,funded_at,delta,occurred_at) VALUES(NEW.id,stamp,backed,stamp); END IF;
        remaining := remaining-used;
    END LOOP;
    RETURN NULL;
END $$;
CREATE TRIGGER subnet_job_settlement AFTER UPDATE OF status ON public.jobs FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM 'completed' AND NEW.status='completed' AND NEW.charged_cost_usd>0)
EXECUTE FUNCTION public.subnet_track_settlement();
REVOKE ALL ON FUNCTION public.subnet_track_settlement(),public.subnet_track_deposit() FROM PUBLIC;
COMMIT;
