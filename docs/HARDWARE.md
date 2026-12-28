# Hardware verification (SSH)

Today a miner reports its own GPU (`nvidia-smi` in `miner/kitani_miner/main.py`). Nothing stops several
hotkeys, under different coldkeys, from running on one GPU and each claiming it. The hardware check
reads the GPU itself, over SSH, with a program Kitani publishes here:
[`gateway/hwcheck/kitani_hwcheck.py`](../gateway/hwcheck/kitani_hwcheck.py).

**What it is not.** The check runs as a non-root user on a machine the miner controls. Root, a
hypervisor, a patched kernel, driver or Python, or a container boundary can hide processes or forge
answers. Passing raises the cost of cheating; it does not prove a machine is honest. Every command
the gateway runs is in this document and in the public source, so you can read exactly what it does.

## Required on every tier

Both tiers stay: **open** (any GPU) and **private** (TEE: TDX plus NVIDIA confidential computing). The
SSH check below is required for every miner on either tier. TEE attestation does not replace it.

This rollout adds SSH verification only. It does not change the attestation service, TEE image,
or TEE admission. Attested GPU UUID claims are not connected to this rollout. Only a passing SSH
check can satisfy the SSH requirement.

### TEE miners

The private-tier image (`miner/tee-image`) ships with no SSH, and the image is measured. So a TEE miner
can only pass once it runs an image version that includes the checker login:

- an `sshd` that accepts only key login, for one non-root user (`kitani-check`, in group `video`);
- Kitani's checker public key and allowed sources baked into that user's `authorized_keys`, with the
  same `from=` and `no-pty` options as below;
- no other users and no password login.

Because the key and its options are part of the measured filesystem, a miner can't add its own key
without changing the measurement and failing attestation. The login can read what any non-root user
can read; it can't read the inference server's memory.

Until that image is released and on the allowlist, TEE miners can't pass the SSH requirement. Don't set
`KITANI_HARDWARE_REQUIRED_FROM_EPOCH` while private-tier miners are serving without it.

## What is checked over SSH

On every check the gateway:

1. Connects over SSH as the login you registered, with Kitani's checker key. That key is only for this
   check. It is not the subnet owner key or any coldkey, and your `authorized_keys` line restricts it to
   Kitani's published checker source IPs/CIDRs. The gateway's SSH client uses no agent, no forwarding and no pty, and pins your
   host key on first contact. Registering again clears the pin.
2. Uploads the checker into a fresh `mktemp -d` directory, prints its SHA-256 (the gateway refuses a
   mismatch), runs it with an empty environment, and deletes it on exit.
3. Reads the GPUs three independent ways and requires them to agree:
   - the kernel module (`/proc/driver/nvidia/gpus/*/information`): model, UUID and bus;
   - NVML (`libnvidia-ml.so.1` through ctypes): UUID, name, bus, total and used memory, MIG mode and
     the processes on each GPU;
   - the CUDA driver API (`libcuda.so.1` through ctypes): UUID and bus.

   `nvidia-smi` is never used.
4. Refuses MIG (current or pending).
5. On each GPU it proves:
   - it allocates nearly all *free* memory and writes every byte;
   - it fills two 4096×4096 matrices on the GPU from a fresh random nonce, then times a fixed matrix
     multiply (best of 3);
   - only after the multiply does the gateway choose output entries to check. It recomputes them
     itself; they are exact small integers, so any wrong value fails.
6. The gateway then judges:
   - the memory size must match the GPU class (±8%);
   - the speed must be at or above the class floor;
   - no second inference server may share the GPU;
   - you must have at least as many GPUs as you declared.
7. One GPU belongs to one hotkey, across the whole subnet, whatever the coldkey. The first hotkey to
   pass with a GPU UUID claims it. Any other hotkey that shows the same UUID fails with
   `gpu_claimed_by_another_hotkey`. A claim expires after seven days without renewal. A new passing active SSH
   check can reclaim a rental earlier if the claim has been idle for at least 24 hours and the old
   holder passed two active checks at least an hour apart on other GPUs since the last renewal.
   A reviewed isolated rental conflict can be excluded from vesting history after a later hardware
   pass in the same epoch. Signed results and past payouts stay unchanged.

The gateway checks again at random times (mean 6 hours, at least 1.5 hours apart). It also checks at
once when your registration (address, port, login, GPUs) or your advertised capacity (models,
`max_concurrency`, declared devices, tier) changes. During a check the gateway stops sending you new
requests and waits up to 60 s for in-flight ones to finish, so the timing runs on an idle GPU. If the
GPU never goes idle, a slow time is only a warning (`busy_timing`).

The gateway checks the entire report in a separate worker. It rejects oversized reports before
requesting samples, and never accepts a truncated list of GPUs. The SSH transcript must fit in
1 MiB. Each GPU inventory and the proof list can include up to 64 entries to accommodate shared
hosts. The signed registration limit remains 16 GPUs.

You can register and immediately correct your settings. Additional registrations for the same
hotkey are limited to one per minute. A rate-limited request returns HTTP 429 with a
`Retry-After` header and leaves your current registration intact. After an oversized report,
the gateway waits up to one minute before retrying a changed configuration.

### Extra checks for ZDR miners

A miner that serves zero-data-retention traffic also gets a scan of what its login can see. From
the enforcement epoch, failures below fail the check and remove ZDR routing
(`subnet_zdr_providers.enabled = false`, `operator_blocked = true`) pending operator review.
Rows explicitly marked **Review warning** do not fail the check:

| Code | What was seen |
| --- | --- |
| `packet_capture` | tcpdump, tshark, dumpcap, wireshark, ngrep, mitmproxy, sslsniff, sslsplit |
| `proxy_process` | **Review warning:** a proxy/tunnel process such as nginx, caddy or cloudflared; presence alone does not prove capture. Explicit interception tools also produce `packet_capture`. |
| `tracer_process` | gdb, strace, ltrace, perf, py-spy, frida |
| `inference_traced` | the inference server has a non-zero `TracerPid` |
| `ebpf_tracing` | bpftrace, bpftool, bcc tools (`*-bpfcc`, `/usr/share/bcc/`) |
| `request_logging_flag` | vLLM/SGLang flags that log requests or outputs (`--enable-log-requests`, `--enable-log-outputs`, `--log-requests`, debug log levels) |
| `request_logging_env` | environment variables that do the same (`VLLM_LOGGING_LEVEL=DEBUG`, `VLLM_DEBUG_LOG_API_SERVER_RESPONSE`, ...) |
| `foreign_gpu_process` | a GPU process that is neither the inference server nor the exact official miner bootstrap under its same-user supervisor |
| `unaccounted_vram` | GPU memory in use that no visible process accounts for (another container or VM) |
| `extra_listener` | **Review warning:** a listening TCP port other than SSH and the inference port; it may be a serving or management endpoint. |
| `proc_hidepid` | `/proc` mounted with `hidepid` or `subset=pid`, which hides other processes from the scan |
| `interactive_login`, `interactive_ssh_session` | someone else logged in on a terminal |

Proxy and listener warnings stay visible in the status endpoint and logs but do not fail a check or
revoke ZDR. Passing a check never grants or restores ZDR approval. Capture, inference tracing, request
logging, hidden processes and foreign GPU work retain their failure classification. The gateway
classifies findings by code and does not accept a report's severity field as permission to downgrade
a failure.

The scan only sees what a non-root user in the login's namespaces can see. Run the inference server
under a user the checker can inspect: the same login, or with a readable `/proc/<pid>/environ`. If the
environment can't be read, that is only noted (`inference_env_unreadable`), not failed.

## Set up (miner)

First [check the live roster](https://subnet.kitani.ai/#roster). For a new miner environment, install the full operator CLI (Python 3.12+):

```bash
python -m pip install "kitani-miner @ git+https://github.com/kitani-inc/kitani-subnet-miner.git@558344fdb795e79a45c423cbb154136063177302"
kitani-miner-roster
kitani-miner-hardware info
```

For an existing miner, use a separate virtual environment for these commands to leave the serving process untouched.

1. Create a dedicated, non-root login on the GPU machine. It needs GPU access (usually group `video`)
   and nothing else:

   ```sh
   sudo useradd --create-home --shell /bin/sh --groups video kitani-check
   sudo install -d -m 700 -o kitani-check -g kitani-check /home/kitani-check/.ssh
   ```

2. Get Kitani's key line and the current checker hash:

   ```sh
   kitani-miner-hardware info --checker gateway/hwcheck/kitani_hwcheck.py
   ```

   The line looks like this; the key and sources come from the gateway:

   ```
   from="<checker source1>,<checker source2>,...",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty,no-user-rc ssh-ed25519 AAAA... kitani-hwcheck
   ```

   Put it in `/home/kitani-check/.ssh/authorized_keys` (mode 600, owned by `kitani-check`).
   Make sure `sshd` allows that login from the listed IPs/CIDRs. Don't put this key on root or on any other user.

3. Register the login, signed by your hotkey. `--gpu` lists the GPU UUIDs this hotkey serves with
   (`nvidia-smi -L`). Leave it out only if the login sees exactly this hotkey's GPUs.

   ```sh
   kitani-miner-hardware register --wallet <wallet> --hotkey <hotkey> \
     --host <public ip or dns name> --port 22 --user kitani-check \
     --gpu GPU-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx --inference-port 8000
   ```

   The host must resolve only to public addresses. The registration is valid for 10 minutes after
   signing, and a newer one replaces an older one.

4. Check your latest result: `GET https://subnet.kitani.ai/v1/subnet/hardware/<hotkey>`. GPU UUIDs are
   left out of the public answer.

One hotkey per GPU. If you run several hotkeys on one machine, give each its own GPUs and list them
with `--gpu`. The same GPU under two hotkeys fails the second one.

## Exactly what runs on your machine

The gateway runs one command over SSH (`ssh -T -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o
IdentityAgent=none -o ForwardAgent=no -o ClearAllForwardings=yes -o StrictHostKeyChecking=accept-new
...`):

```sh
set -eu; umask 077; d=$(mktemp -d); trap 'rm -rf "$d"' EXIT;
printf %s '<base64 of kitani_hwcheck.py>' | base64 -d > "$d/k.py";
sha256sum "$d/k.py" | cut -c1-64;
env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -I "$d/k.py" --nonce <64 hex> [--gpus <uuids>] [--zdr --ssh-port <port> [--inference-port <port>]]
```

The checker needs only Python 3 and the NVIDIA driver, with no packages. Container-visible claimed GPUs must agree across NVML, procfs and CUDA; extra unclaimed host devices in procfs do not fail the check. The proof needs at least 704 MiB free after CUDA context/module creation, keeping 512 MiB reserved and reusing the fill allocation for its three matrices. It prints one JSON report.
It then reads one line naming the output entries to return, answers it, frees GPU memory and exits.
Source: [`gateway/hwcheck/kitani_hwcheck.py`](../gateway/hwcheck/kitani_hwcheck.py), built by
`gateway/src/hardware.ts` (`remoteCommand`). The current hash is printed by `kitani-miner-hardware info`
and `GET /v1/subnet/hardware/checker`. At this commit it is
`c2c775a4732e3dd4c77aa0043f7b845a9590f2929b306e4fb35ed05f326f58b4`.

## Effect on rewards

- **`shadow`**: checks run and are recorded (`subnet_hardware_results`), and nothing is gated. This is
  for calibration.
- **`active`**, before the required epoch (or with no required epoch set): failures remain visible in
  results, logs and the status endpoint, but do not gate rewards or revoke ZDR. Passing SSH checks count.
- **`active`**, from the required epoch: a failed check records a failed `hardware` check for the
  epoch. That zeroes uptime, usage and capacity weight through normal scoring. A ZDR failure also
  removes ZDR routing.
- **Required** (`KITANI_HARDWARE_REQUIRED_FROM_EPOCH`, active only): from that epoch, a miner without a
  passing active SSH check during the epoch or the 24 hours before it is gated too. A miner that never
  registers can't avoid the check.

The boundary is the start of the configured epoch, not a minute within it. For example, epoch
415898 begins December 7, 2026 at **4:36 p.m. Eastern**, not 4:45 p.m. Announce the actual start.
Unset the required epoch or switch to shadow to disable enforcement.

Validators still apply the gateway's signed weights unchanged.

## Operate (Kitani)

| Variable | Meaning |
| --- | --- |
| `KITANI_HARDWARE_MODE` | `off` (default), `shadow`, `active` |
| `KITANI_HARDWARE_SSH_KEY_FILE` | private checker key, default `/run/secrets/kitani_hardware_ssh_key`. A new key used only for this, installed by the operator. Never the owner key or a coldkey. |
| `KITANI_HARDWARE_SSH_PUBLIC_KEY` | its public half (`ssh-ed25519 AAAA...`) |
| `KITANI_HARDWARE_CHECKER_SOURCES` | comma-separated source IPs/CIDRs: gateway outbound addresses plus ShuttleAI allocations `23.165.236.0/24,2602:f2bb::/40`; bare IPs become /32 or /128 |
| `KITANI_HARDWARE_CONCURRENCY` | maximum checks in flight (default 16); the scheduler runs every 15 seconds |
| `KITANI_HARDWARE_REQUIRED_FROM_EPOCH` | gate miners without a recent pass from this epoch (active only) |
| `KITANI_HARDWARE_MEAN_HOURS` | mean time between random checks (default 6) |
| `KITANI_HARDWARE_FLOORS` | JSON of class to minimum TFLOP/s of the checker's kernel, e.g. `{"h100":20,"rtx4090":8,"*":1}` |
| `KITANI_HARDWARE_STATE_DIR` | pinned miner host keys (default `/var/lib/kitani-hardware`) |

Schema: `gateway/schema/106-hardware.sql` (applied at startup when the login may, otherwise by the
owner) plus the `hardware` kind in `subnet_checks` (`100-subnet.sql`). The gateway login needs SELECT,
INSERT and UPDATE on the three new tables, USAGE on `subnet_hardware_results_id_seq`, and UPDATE on
`subnet_zdr_providers`.

Endpoints: `GET /v1/subnet/hardware/checker`, `POST /v1/subnet/hardware/register`,
`GET /v1/subnet/hardware/<hotkey>`.

TEE integration is deferred. Do not enable enforcement for private-tier miners until the measured
image and SSH access have been separately validated.

## Measured rollout status (December 7, 2026)

SSH enforcement began at epoch 415899 (December 7, 2026 at 5:48 p.m. Eastern). The daily capacity roster has a separate activation gate. The initial hardware calibration preceded enforcement. Check `/v1/subnet/hardware/checker` for the current mode and required epoch. During shadow mode or active grace, failures do not revoke ZDR or gate rewards.
Hardware probe success is not a ZDR approval: process and listener findings must be reviewed separately.

The published checker ran as a non-root user on rented real GPUs. Every run returned all 128 sampled
matrix entries correctly, and NVML, procfs and CUDA agreed on GPU identity. These are this checker's
kernel measurements, not vendor peak throughput or inference speed:

| GPU | Idle TFLOP/s (three runs) | Busy TFLOP/s | Memory |
| --- | --- | --- | --- |
| RTX 5090 | 7.23, 7.22, 7.20 | 3.04 | 31.8 GiB |
| RTX PRO 6000 Blackwell Workstation | 8.00, 8.00, 7.97 | 3.37 | 95.6 GiB |

A separate RTX PRO 6000 Server probe measured 6.566 TFLOP/s. Initial shadow floors are therefore
`{"rtx5090":2.88,"rtxpro6000":2.62,"*":0.2}`. Other classes need their own calibration.
Both rented Docker environments reported an extra listening port; the busy runs also reported the
intentional GPU load process. Those findings were left unchanged and are not evidence of data misuse.

Historical pre-enforcement checklist:

1. Verify signed registration and automatic checking against an actual serving miner.
2. Review shadow false positives and calibrate with inference servers loaded and idle.
3. Publish a future required epoch with enough notice for miners to register. Enabling `active`
   and setting that epoch is a separate rollout decision.

The live GH200 Qwen miner completed signed registration and its automatic SSH check on December 7.
Identity and matrix verification passed (2.1816 TFLOP/s, 95.6 GiB). The initial checker mislabeled
`VLLM::EngineCore` as foreign; exact vLLM engine process titles are now recognized. The host's
Cloudflared proxy and additional listening services remain visible review warnings. They do not prove capture and no longer fail the hardware check; explicit capture and request logging remain failures. Passing hardware verification does not grant or restore ZDR approval.

The checker recognizes vLLM tensor and data parallel worker titles and direct
Kitani miner launches with a model argument. These processes still undergo
tracing and request logging checks. Process titles alone cannot prove identity.
For a foreign GPU process finding, the gateway includes up to eight distinct
sanitized process names in the operator-only `hardware_check` log under
`foreign_gpu_processes`. Missing or unsafe names appear as `unknown`.
The public hardware result contains only the finding code for this warning.
