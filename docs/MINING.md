# Mining on the Kitani subnet

You run a model with vLLM and connect it to the Kitani gateway. The gateway sends you paid customer
requests. First [check unfilled primary and reserve positions](https://subnet.kitani.ai/#roster) for your model. Enter a public hotkey to see its qualification and assignments. The inference connection dials out. The separate [hardware check](HARDWARE.md) requires a restricted SSH login on both tiers.

## 1. Choose a tier

| | Private tier | Open tier |
|---|---|---|
| Hardware | Intel TDX host (4th/5th gen Xeon) + H100/H200/B200 in confidential-computing mode | Any GPU that runs the model |
| You run | The released Kitani miner image as a confidential VM | `kitani-miner` + your own vLLM |
| Traffic | All customers | Eligible open traffic, including ZDR only for approved, enabled hotkeys |
| Can you see prompts? | No | Yes; customers are told |

Check a machine with `kitani-miner-check`. Every line must say PASS for the private tier.

## 2. Register

```bash
btcli wallet new_coldkey --wallet.name miner
btcli wallet new_hotkey --wallet.name miner --wallet.hotkey default
btcli subnet register --netuid <NETUID> --wallet.name miner --wallet.hotkey default
```

## 3. Serve a model

Use the checkpoint and revision listed for your model. Follow its runtime instructions below.
Changing the weights, chat template or serving configuration can affect verification.

| Model id (`--served-model-name`) | Hugging Face repo @ revision | Notes |
|---|---|---|
| `z-ai/glm-5.3-flash-uncensored` | `dealignai/GLM-5.3-Flash-UNCENSORED-NVFP4` @ `745aac2ff0f10acf961f396df3f9418598aa7327` | NVFP4 (Blackwell). `--reasoning-parser glm45 --tool-call-parser glm47` |
| `qwen/qwen3.8-27b-uncensored` | `orcarouter/Qwen3.8-27B-Uncensored-NVFP4` @ `8d4383a4105f9a53adae560fd34c3afca9fb84ac` | NVFP4 + FP8. Run with the reference config [`configs/qwen3.8-27b-uncensored.yaml`](https://github.com/kitani-inc/kitani-subnet-miner/blob/main/configs/qwen3.8-27b-uncensored.yaml) and transformers 5.15.0: it sets `enable_thinking: false` and the YaRN `hf-overrides`, without which the model test fails |
| `qwen/qwen4-35b-a3b` | `Qwen/Qwen4-35B-A3B-FP8` @ `7e689cc8aa1658cac9c3186dacd502852f312385` | vLLM's Qwen4 image `vllm/vllm-openai:qwen4@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286` with [`configs/qwen4-35b-a3b.yaml`](https://github.com/kitani-inc/kitani-subnet-miner/blob/main/configs/qwen4-35b-a3b.yaml). Reasoning off by default |
| `qwen/qwen4-35b-a3b-uncensored` | `kitaniai/Qwen4-35B-A3B-Uncensored-NVFP4` @ `1f035c5491ca519bee0a4d1df515883cd082c9bc` | vLLM's Qwen4 image `vllm/vllm-openai:qwen4@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286` with [`configs/qwen4-35b-a3b-uncensored.yaml`](https://github.com/kitani-inc/kitani-subnet-miner/blob/main/configs/qwen4-35b-a3b-uncensored.yaml). Reasoning off by default |
| `openuncensored/deepseek-v4.1-flash-uncensored` | `OpenUncensored/DeepSeek-V4.1-Flash-1214-Uncensored` @ `fd9ada7b1790658c30f1b930e5bcff3ca2d0a409` | Open tier. [Launch terms](PAID-CAPACITY.md#deepseek-launch). 4× or 8× RTX PRO 6000 96 GB, TP4 with host embeddings or TP8, 600 GB free disk. [Setup](https://github.com/kitani-inc/kitani-subnet-miner/blob/main/DEEPSEEK1214.md) |
| `qwen/qwen4-35b-a3b-abliterated` | `slugger2333/Qwen4-35B-A3B-FP8-Abliterated` @ `41c3a9479477acd87ee12abe0c6f113db1c97471` | Abliterated FP8 fine-tune of Qwen4; same vLLM Qwen4 image `vllm/vllm-openai:qwen4@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286` and settings, with [`configs/qwen4-35b-a3b-abliterated.yaml`](https://github.com/kitani-inc/kitani-subnet-miner/blob/main/configs/qwen4-35b-a3b-abliterated.yaml). Reasoning off by default |

### GLM 5.3 Flash Uncensored

The [pinned checkpoint](https://huggingface.co/dealignai/GLM-5.3-Flash-UNCENSORED-NVFP4/blob/745aac2ff0f10acf961f396df3f9418598aa7327/config.json)
uses `Glm5NextForConditionalGeneration`. Stock vLLM 0.27.1 lacks this architecture.
Use a separate environment for GLM. The [0.35.0 registry](https://github.com/vllm-project/vllm/blob/v0.35.0/vllm/model_executor/models/registry.py)
includes the architecture. The following is a four-GPU serving example, based on the
[model author's TP4 and Marlin settings](https://huggingface.co/dealignai/GLM-5.3-Flash-UNCENSORED-NVFP4#usage).
A working deployment still needs to pass admission, load tests and spot checks.
Keep the Qwen3.8 environment on its own pinned versions.

```bash
python -m pip install "vllm==0.35.0"
vllm serve dealignai/GLM-5.3-Flash-UNCENSORED-NVFP4 \
  --revision 745aac2ff0f10acf961f396df3f9418598aa7327 \
  --served-model-name z-ai/glm-5.3-flash-uncensored \
  --host 127.0.0.1 --port 8000 --max-logprobs 20 --enable-prompt-tokens-details \
  --tensor-parallel-size 4 --moe-backend marlin \
  --reasoning-parser glm45 --tool-call-parser glm47 --enable-auto-tool-choice
```

For GLM image requests, keep the vision encoder enabled. An image limit of zero
in `--limit-mm-per-prompt` disables image inputs. If you set limits explicitly,
use `--limit-mm-per-prompt '{"image":4,"video":0}'` and check that the host has
enough memory for the configured concurrency. Test inline images locally before
taking image traffic. Do not enable local file access. Text-only hosts can still
serve text. The gateway checks image support separately after connection.

For Qwen3.8, see the [Qwen3.8 setup](https://github.com/kitani-inc/kitani-subnet-miner#3-serve-a-model-with-vllm) for security updates, reference compatibility and the pinned YAML. For Qwen4 and DeepSeek use the model-specific image and configuration linked above.

Use the model's bundled chat template unchanged. `--max-logprobs` must be at least 5: verification
reads the top-5 log-probabilities. `--enable-prompt-tokens-details` reports prefix-cache hits, so repeat
prompts are billed at the cheaper cached rate; leave prefix caching on (vLLM's default).

### Open tier

```bash
python -m pip install './miner[gpu-work]'    # from the full v0.2.5 source checkout
kitani-miner --tier open --wallet miner --hotkey default \
  --upstream http://127.0.0.1:8000 --model <model id>=<max concurrent requests>
```

If your server already serves the model under another name, or over HTTPS with a private CA, add
`--upstream-model <model id>=<served name>` and `--upstream-ca <ca.pem>` (an upstream API key goes in
`KITANI_MINER_UPSTREAM_KEY`). One hotkey = one connection: use a separate hotkey per miner process.

The Linux open-tier connector discovers the CUDA devices assigned by its container or `CUDA_VISIBLE_DEVICES`, or a single visible device on a bare-metal host. For multiple GPUs on a bare-metal host, set the miner service's visibility mask or supply `--gpu-work-devices 0,1` with the assigned logical ordinals. The gateway can request a short numerical trial after those devices warm successfully. Missing CUDA support or insufficient resources leaves ordinary serving available. The GPU extra supplies PyTorch, NumPy and NVRTC. For Docker, build the default open image from `miner/` and pass the assigned devices using Docker's `--gpus` option. [Miner deployment instructions](https://github.com/kitani-inc/kitani-subnet-miner#4-install-and-run-the-miner)

### Private tier

Boot the released image (see `miner/tee-image/README.md`) as a TDX guest with the GPU in CC mode,
attaching a small disk labelled `KITANICFG` with `miner.conf`:

```
KITANI_GATEWAY=wss://subnet.kitani.ai/v1/subnet/miner
KITANI_MODEL=<model id>
KITANI_MODEL_PATH=/models/<dir>
KITANI_CONCURRENCY=16
KITANI_HOTKEY_SEED=0x<hotkey seed>
```

The image accepts only these keys. Use a dedicated hotkey for each machine.

## 4. What gets you scored, and what gets you zeroed

- Capacity and funded usage have separate budgets (75% and 25%). Each published roster covers 24 hours. In an active roster epoch only assigned miners qualify for capacity rewards. Eligible overflow miners can still earn on funded usage. See the [selection, notice and payout rules](PAID-CAPACITY.md).
- Zero for the epoch: failing attestation, failing a token-spread probe, a spot check confirmed
  against the reference or by two independent verifiers, returning wrong results when acting as a
  verifier, or answering without the logprobs the gateway asked for (vLLM always returns them; do not
  strip them in a proxy). Any of these also stops traffic for that model until you reconnect and pass
  the token-spread test again.
- Usage is counted by the gateway with the model's own tokenizer; what your server reports is ignored.
- Set `max_concurrency` to what your GPU can sustain. Timeouts and errors move traffic to others.
- Hardware: the gateway verifies your GPUs over SSH with a published checker. One GPU
  counts for one hotkey only, and a failed check zeroes the epoch. See [HARDWARE.md](HARDWARE.md).
- Several gateways for redundancy: pass `--gateway` more than once; concurrency is split between them.

## 5. Troubleshooting

| `deny` reason | Meaning |
|---|---|
| `not_registered` | Hotkey not on the subnet (or the registry has not synced yet; retry in a minute) |
| `bad_signature` | Wrong hotkey or a modified client |
| `attestation_failed:unknown_image` | Not running a released image |
| `attestation_failed:tcb_*` | Host firmware/microcode out of date |
| `attestation_failed:gpu_invalid:*` | GPU not in CC mode, or driver/VBIOS not approved |
| `no_verified_models` | The model failed the token-spread test or has no fingerprint |
| `open_tier_disabled` | This gateway does not accept open-tier miners |
| `attestation_expired` | Normal after 6 h; the miner reconnects automatically |

### DeepSeek 1214 admission

Leave KITANI_DEEPSEEK_1214_HOTKEYS empty for automatic admission. Signed single-model open sessions enter the SSH queue. Configure emergency restrictions only in the gateway environment. Use comma-separated `-<hotkey>` entries to deny. Use `allow-only,+<hotkey>` to restrict to specified operators. Bare legacy entries count as allows only in allow-only mode. Deny wins. No override bypasses SSH, registration or bans. Only verified serving sessions can earn traffic emissions. The [DeepSeek launch](PAID-CAPACITY.md#deepseek-launch) requires an independent passing load test before capacity enrollment. The reference is one stream per unit and the decode floor is 12 tokens/s.

From gateway/, use separate trusted same-size 4× or 8× RTX PRO 6000 reference and same-model hosts and a negative control serving a different checkpoint under the test ID. Use isolated endpoints and private prompts as in fingerprints/README.md.

```bash
model=openuncensored/deepseek-v4.1-flash-uncensored
bun src/calibrate.ts --model "$model" --prompts "$PRIVATE_PROMPTS" --reference "$REFERENCE" --same "$INDEPENDENT" --different "$NEGATIVE_CONTROL" --out "$PRIVATE_FINGERPRINT_DIR"
install -m 0644 "$VERIFIED_MODEL_DIR/tokenizer.json" "$TOKENIZER_DIR/openuncensored_deepseek-v4.1-flash-uncensored.json"
```

Mount the private outputs per the deployment guide. A missing fingerprint blocks verified model admission. Use a privately installed operator-approved reference. Automatic first-host seeding and shared reference URLs are disabled. If a single trusted host supplied the reference, repeat calibration with an independent host and a different checkpoint when available. Repeating a response on one host cannot establish cross-host compatibility. Hardware checks require four or eight independently claimed matching cards and a passing latest active result after registration within 24 hours. The eligibility cache refreshes every 10 seconds and expires within 30 seconds. The signed engine limit caps routing. A load-test referee must be a different operator and IP with the same verified hardware. During the active seven-day launch only, a sole calibration host may take a gateway-scored fingerprint load test. An operator must explicitly mount deepseek-launch.pin alongside the frozen fingerprint, containing the launchBinding digest of the approved hotkey, hardware registration and reference. Any binding change or second verified host disables this path. Without either form of evidence, leave capacity unproven. Never use the operator's own response as its witness. Do not publish the API entry until calibration, local smoke and independent verification succeed.

### Serving during a new model launch

The operator can set KITANI_LAUNCH_MODELS to a comma-separated list of exact model IDs. The default is openuncensored/deepseek-v4.1-flash-uncensored. Set an empty string to disable. Mount the model tokenizer first. The public catalog creation time starts a seven-day window. The gateway rechecks once a minute and closes early when two distinct hotkeys have each passed a conclusive output load test with positive concurrency and served at least 100 paid, completed jobs. These are historical counts. A disconnect does not reset them. A missing catalog record, missing tokenizer or unavailable database keeps the route closed.

A registered open miner can offer one launch model before fingerprint calibration. DeepSeek requires a passing SSH check and a signed gpu_work_devices count matching all four or eight cards before launch traffic. With a calibrated fingerprint the gateway automatically runs normal model verification on that connection. Use the normal signed hello. A provisional admission has `provisional: true` and `launch_unverified`. Other launch models do not require SSH, model fingerprints or load-test results for this path. The open miner can see prompts and may serve a different model. Use only non-sensitive test requests. Ordinary verified capacity takes priority.

Paid requests automatically fall back to provisional miners when no verified route is available. ZDR requests require a currently approved provider, verified coldkey and matching live owner on every attempt. A ZDR request fails closed when the approval service or an eligible route is unavailable. The model verification status is separate from ZDR approval. Free and private-only requests cannot use this path. The gateway allows two simultaneous requests per provisional session at most. Normal token prices apply. Provisional work carries no miner emissions, roster credit or verifier privileges. Signed registration, ban enforcement, linked-wallet exclusions, context limits and billing remain in force.

The window alone never promotes a session to verified. Once it closes, no new provisional dispatches start. Complete the normal calibration and admission process and reconnect for verified service.
