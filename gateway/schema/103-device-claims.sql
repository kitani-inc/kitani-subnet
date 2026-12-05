CREATE TABLE IF NOT EXISTS subnet_device_claims (
  device text NOT NULL CHECK (device ~ '^[a-f0-9]{64}$'),
  model text NOT NULL, hotkey text NOT NULL, expires timestamptz NOT NULL,
  PRIMARY KEY (device,model)
);
