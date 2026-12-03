# Private-tier miner image

A confidential VM that runs only vLLM and `kitani-miner`. It is the reason a TDX quote means
something: the gateway admits a private-tier miner only if its MRTD and RTMR0-2 match a released
build of this image, and this image has no way for the operator to read prompts.

- Immutable root filesystem (dm-verity). The root hash is on the kernel command line inside the
  unified kernel image, measured into RTMR1/RTMR2, so any change to any file changes the measurement.
- No SSH, no getty, no package manager use at runtime. Kernel lockdown=confidentiality.
- vLLM listens on loopback only; the miner dials out to the gateway.
- The GPU must be in CC mode (`kitani-gpu-cc.service` refuses to continue otherwise) and is set
  ready-state only after that check. NVIDIA evidence is collected per connection, bound to the nonce.
- The only operator input is `miner.conf` on a disk labelled `KITANICFG`, parsed as data for a fixed
  set of keys (`kitani-config`). Model weights come from `KITANI_MODEL_PATH` on that disk or a second
  read-only disk; whatever is loaded must still pass the token-spread test.

## Build (any Linux box, no TDX needed)

```bash
cd miner/tee-image
mkosi --image-version 2026.12.0 build      # pinned packages; outputs kitani-miner_2026.12.0.raw (+ .efi)
```

## Release: golden measurements (needs one real TDX + H100/H200/B200 boot)

1. Boot the built image as a TDX guest with the GPU in CC mode and a test `KITANICFG` disk.
2. From a separate admin build of the same version with a debug console (never released), or via the
   miner's first `attestation` frame logged by a dev gateway, save the quote.
3. `kitani-attest-measure --name kitani-miner-2026.12.0 quote.bin` and append the entry to the
   gateway's `allowlist.json`.
4. Confirm `kitani-miner-check` passes inside the VM and that the dev gateway admits it on the
   private tier. Remove old entries from the allowlist to retire releases.

## Status

The recipe and the measurement tooling are written and the tooling is tested. Building and booting
the image on real TDX + NVIDIA CC hardware has not been done yet.
