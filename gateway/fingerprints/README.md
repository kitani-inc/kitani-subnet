# Fingerprints

One JSON file per model, produced from a Kitani-run reference deployment. They contain the hidden
probe prompts, so they are **not** committed: keep them in the deployment's secret store and mount
them at `/app/fingerprints` (see `deploy/compose.yml`).

For each model that should be served on the subnet:

1. Write 8–16 private probe prompts that look like ordinary traffic (varied tasks, 1–3 sentences).
   Rotate them every few weeks; a miner that learns them could special-case them, which is what
   spot checks on real traffic are for.
2. Calibrate on two different GPUs running the same weights, plus one wrong/quantised variant:

   ```bash
   bun src/calibrate.ts --model <id> --prompts prompts.json --reference http://ref-a:8000 \
     --same http://ref-b:8000 --different http://quantised:8000 --out /secure/fingerprints
   ```

3. Restart the gateway. Miners offering a model without a fingerprint are refused.

The model must also be priced in kitani-api2 (`catalog/pricing.json` or market rates) and present in
the `models` table, or customers get "Model pricing is not configured".
