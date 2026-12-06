CREATE TABLE IF NOT EXISTS subnet_reward_quotes (
    epoch bigint PRIMARY KEY, pool_micro_usd bigint NOT NULL CHECK (pool_micro_usd > 0),
    quoted_at timestamptz NOT NULL, tao_usd numeric NOT NULL CHECK (tao_usd>0),
    daily_miner_tao numeric NOT NULL CHECK (daily_miner_tao>0)
);
CREATE TABLE IF NOT EXISTS subnet_capacity_rounds (
    slot bigint PRIMARY KEY, observed_at timestamptz NOT NULL, eligible integer NOT NULL,
    attempted integer NOT NULL, verified integer NOT NULL, usable boolean NOT NULL,
    rates jsonb NOT NULL CHECK (jsonb_typeof(rates)='object')
);
CREATE TABLE IF NOT EXISTS subnet_reward_accounts (
    epoch bigint NOT NULL, hotkey text NOT NULL, gross_cash bigint NOT NULL CHECK(gross_cash>=0),
    usage_value bigint NOT NULL CHECK(usage_value>=0 AND usage_value<=gross_cash), debt_micro_usd bigint NOT NULL CHECK(debt_micro_usd>=0),
    PRIMARY KEY(hotkey,epoch)
);
