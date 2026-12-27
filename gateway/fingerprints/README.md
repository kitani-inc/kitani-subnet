# Fingerprints

One JSON file per model, produced from a Kitani-run reference deployment. They contain the hidden
probe prompts, so they are **not** committed: keep them in the deployment's secret store and mount
them at `/app/fingerprints` (see `deploy/compose.yml`).

For GLM-5.3 Flash, follow the dedicated procedure below. For other models:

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

## GLM-5.3 Flash on vLLM 0.35.0

Work on a private operator host outside the gateway. Use two independently managed,
clean GLM deployments and an independently verified wrong-weight control. Verify
machine identity, immutable image, checkpoint and serving configuration directly on
each host. An OpenAI model alias and version response alone cannot verify them.
Never send private probes to a miner or use a miner's output to set the reference.

Use three distinct loopback SSH tunnels. Keep a private JSON inventory with keys
`primary`, `independent` and `control`. Each value contains `machine` (unique host label),
`endpoint` (such as `http://127.0.0.1:18001`), `image` (sha256 digest), `repo` and
`revision` (full commit). Use dealignai/GLM-5.3-Flash-UNCENSORED-NVFP4 at
`745aac2ff0f10acf961f396df3f9418598aa7327` on both positive hosts, with the
same image. Use a different repo and commit on the control. Run all three on
vLLM 0.35.0 with the same served alias `z-ai/glm-5.3-flash-uncensored` and
the matching repo as model root. Supply any endpoint credentials privately in
`GLM_PRIMARY_KEY`, `GLM_INDEPENDENT_KEY` and `GLM_CONTROL_KEY`.

```bash
bun src/calibrate-glm.ts /secure/production.json /secure/inventory.json /secure/glm.candidate
```

The tool checks the existing reference, captures two primary runs and one run
per other host, and checks every positive pair in both directions, in aggregate
and individually for each of the 16 probes. The control must fail each probe
and the full set under the production and seeding limits. Failures leave no
candidate. Investigate any drift or control match before rerunning. Never remove
failing prompts or loosen thresholds to make a run pass.

Only a new private .candidate file is written. Keep it outside the fingerprint
mount. Review holdout results and any existing seeded references before separate
activation. Preserve the previous fingerprint for rollback. The tool neither
deploys changes nor adjudicates historical checks.
