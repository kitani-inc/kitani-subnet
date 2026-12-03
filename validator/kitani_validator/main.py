"""Validator loop: fetch the signed epoch from the gateway, check it, set weights."""
from __future__ import annotations

import argparse
import sys
import logging
import time

import httpx

from .epochs import Rejected, check, to_uids
from .state import State

log = logging.getLogger("kitani-validator")


def epoch_now(block: int, epoch_blocks: int) -> int:
    return block // epoch_blocks


class Validator:
    def __init__(self, subtensor, wallet, netuid: int, gateway: str, pubkey: str, owner_hotkey: str, state: State,
                 epoch_blocks: int = 360, http=None, clock_epoch=None):
        self.subtensor, self.wallet, self.netuid = subtensor, wallet, netuid
        self.gateway, self.pubkey, self.owner = gateway.rstrip("/"), pubkey, owner_hotkey
        self.state, self.epoch_blocks = state, epoch_blocks
        self.http = http or httpx.Client(timeout=20)
        # Gateway epochs are wall-clock (12s blocks); the validator uses the same clock.
        self.clock_epoch = clock_epoch or (lambda: int(time.time() // (epoch_blocks * 12)))

    def step(self) -> str:
        try:
            doc = self.http.get(self.gateway + "/v1/subnet/epochs/latest").raise_for_status().json()
            ep = check(doc, self.pubkey, self.netuid, self.state.last_applied(), self.clock_epoch())
            meta = self.subtensor.metagraph(self.netuid)
            uids, weights = to_uids(ep.weights, {h: i for i, h in enumerate(meta.hotkeys)}, self.owner)
        except Rejected as e:
            if str(e) == "replayed_or_old":
                return "up_to_date"
            log.warning("epoch rejected: %s", e)
            return f"rejected:{e}"
        except httpx.HTTPError as e:
            log.warning("gateway unreachable: %s", e)
            return "gateway_unreachable"
        try:
            result = self.subtensor.set_weights(wallet=self.wallet, netuid=self.netuid, uids=uids, weights=weights,
                                                wait_for_inclusion=True, wait_for_finalization=False)
        except Exception as e:  # the SDK raises for chain errors (no permit, no delegate, no fee balance)
            log.warning("set_weights failed for epoch %s: %s", ep.epoch, e)
            return "set_weights_failed"
        if not getattr(result, "success", bool(result)):
            log.warning("set_weights failed for epoch %s: %s", ep.epoch, getattr(result, "message", None) or getattr(result, "error", None) or repr(result))
            return "set_weights_failed"
        self.state.save(ep.epoch)
        log.info("epoch %s applied: %s", ep.epoch, dict(zip(uids, weights)))
        return f"applied:{ep.epoch}"


class Chain:
    """Bittensor SDK 11 behind the two calls the validator needs. With ``for_hotkey`` the weights are
    submitted for that validator hotkey (it must have authorised our hotkey as its weight delegate)."""

    def __init__(self, network: str, for_hotkey: str | None = None):
        import bittensor as bt
        self.bt, self.sub, self.for_hotkey = bt, bt.Subtensor(network), for_hotkey

    def metagraph(self, netuid: int):
        return self.sub.subnets.metagraph(netuid)

    def set_weights(self, wallet, netuid: int, uids: list[int], weights: list[float], **_):
        return self.sub.execute(self.bt.SetWeights(netuid=netuid, uids=uids, weights=weights,
                                                   for_hotkey=self.for_hotkey), wallet)


def main():
    import bittensor as bt
    a = argparse.ArgumentParser()
    a.add_argument("--network", default="finney")
    a.add_argument("--netuid", type=int, default=132)
    a.add_argument("--wallet", default="default")
    a.add_argument("--hotkey", default="default")
    a.add_argument("--gateway", default="https://subnet.kitani.ai")
    a.add_argument("--epoch-pubkey", required=True, help="pinned ed25519 public key (hex) of the gateway")
    a.add_argument("--owner-hotkey", required=True)
    a.add_argument("--for-hotkey", help="submit weights for this validator hotkey, which has made --hotkey its weight delegate")
    a.add_argument("--state", default="~/.kitani-validator/state.json")
    a.add_argument("--interval", type=int, default=300)
    args = a.parse_args()
    # Our own handler, so SDK or library logging setup can't hide these lines.
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    log.handlers[:] = [handler]; log.setLevel(logging.INFO); log.propagate = False
    import os
    v = Validator(Chain(args.network, args.for_hotkey), bt.Wallet(name=args.wallet, hotkey=args.hotkey), args.netuid,
                  args.gateway, args.epoch_pubkey, args.owner_hotkey, State(os.path.expanduser(args.state)))
    while True:
        try:
            log.info("step: %s", v.step())
        except Exception:
            log.exception("step crashed")
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
