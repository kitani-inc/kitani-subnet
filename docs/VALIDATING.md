# Validating on the Kitani subnet

Scoring happens at the gateway, which sees every paid request. A validator's job is to check that a
result really comes from the gateway, that it is fresh and for this subnet, and then to put it on
chain. A validator never trusts anything it cannot verify: any failure means it sets nothing and the
previous weights stay.

## Requirements

- A registered hotkey on the subnet with enough stake for a validator permit.
- A small always-on machine (1 vCPU, 1 GB RAM). No GPU.
- The gateway's epoch public key, from Kitani's announcement and `subnet.kitani.ai`. **Pin it**: do not
  take it from the API response.

## Run

```bash
pip install kitani-validator        # or: docker run kitani-subnet-validator kitani-validator …
kitani-validator --network finney --netuid <NETUID> \
  --wallet validator --hotkey default \
  --gateway https://subnet.kitani.ai \
  --epoch-pubkey <64 hex> \
  --owner-hotkey <subnet owner hotkey> \
  --state ~/.kitani-validator/state.json
```

Every 5 minutes it fetches `/v1/subnet/epochs/latest` and applies each new epoch once. The state file
records the last applied epoch so a restart never re-applies an old result; keep it on persistent
storage.

## What it checks

1. ed25519 signature over the payload with the pinned key.
2. `protocol` and `netuid` match.
3. The epoch is newer than the last applied one, not from the future, and at most 3 epochs old.
4. Weights are finite, non-negative, unique per hotkey and sum to 1.
5. Hotkeys no longer registered: their share goes to the owner's UID, never to other miners.

## Logs

| Line | Meaning |
|---|---|
| `step: applied:N` | Epoch N set on chain |
| `step: up_to_date` | Nothing new yet |
| `step: rejected:bad_signature` | Wrong pinned key, or not the real gateway. Investigate before changing the key |
| `step: rejected:stale` | Gateway has not published recently; previous weights kept |
| `step: set_weights_failed` | Chain rejected it (rate limit, permit); retried next step |

## Key rotation

Kitani announces a new key in advance. Update `--epoch-pubkey` when told; until then your validator
rejects the new signatures and keeps its previous weights, which is the safe behaviour.
