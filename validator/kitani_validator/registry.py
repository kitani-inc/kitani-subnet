"""Metagraph registry for the gateway: is this hotkey registered on our netuid? Localhost only."""
from __future__ import annotations

import argparse
import json
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


@dataclass(frozen=True)
class RegistryView:
    uids: dict[str, int] = field(default_factory=dict)
    owners: dict[str, str] = field(default_factory=dict)
    wallet_miners: dict[str, list[dict]] = field(default_factory=dict)
    block: int | None = None
    synced_at: float = 0.0

    def fresh(self):
        return self.synced_at > 0 and time.time() - self.synced_at < 600

    def registration(self, hotkey: str):
        if self.fresh() and hotkey in self.owners:
            return {"registered": True, "owner": self.owners[hotkey]}
        return {"registered": False}


class Registry:
    def __init__(self, subtensor, netuid: int):
        self.subtensor, self.netuid = subtensor, netuid
        self.view = RegistryView()

    def sync(self):
        meta = self.subtensor.subnets.metagraph(self.netuid)
        wallets: dict[str, dict[str, int]] = {}
        if hasattr(meta, "uids"):
            miners = zip(meta.hotkeys, meta.coldkeys, meta.uids, strict=True)
        else:
            miners = ((n.hotkey, n.coldkey, n.uid) for n in meta.neurons)
        uids, owners = {}, {}
        for hot, cold, uid in miners:
            if not isinstance(cold, str) or not cold:
                raise ValueError("missing chain coldkey")
            owners[hot] = cold
            uids[hot] = int(uid)
            for address in (hot, cold):
                wallets.setdefault(address, {})[hot] = int(uid)
        wallet_miners = {address: [{"hotkey": h, "uid": u} for h, u in miners.items()]
                         for address, miners in wallets.items()}
        block = getattr(meta, "block", None)
        # Publish only after all fields have been built from the same metagraph.
        self.view = RegistryView(uids, owners, wallet_miners, int(block) if block is not None else None, time.time())


def handler(registry: Registry):
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            view = registry.view
            if self.path.startswith("/v1/registered/"):
                body = view.registration(self.path.rsplit("/", 1)[1])
            elif self.path.startswith("/v1/wallet/"):
                if not view.fresh():
                    self.send_error(503); return
                body = {"miners": view.wallet_miners.get(self.path.rsplit("/", 1)[1], [])}
            elif self.path == "/v1/registry-snapshot":
                body = {"uids": view.uids, "block": view.block, "synced_at": view.synced_at} if view.synced_at else None
            elif self.path == "/v1/uids":
                body = view.uids if view.fresh() else {}
            elif self.path == "/health":
                body = {"ok": True, "hotkeys": len(view.uids), "synced_at": view.synced_at}
            else:
                self.send_response(404); self.end_headers(); return
            data = json.dumps(body).encode()
            self.send_response(200); self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data))); self.end_headers(); self.wfile.write(data)

        def log_message(self, *a):
            pass
    return H


def main():
    import bittensor as bt
    a = argparse.ArgumentParser()
    a.add_argument("--network", default="finney")
    a.add_argument("--netuid", type=int, default=132)
    a.add_argument("--port", type=int, default=8092)
    a.add_argument("--host", default="127.0.0.1", help="0.0.0.0 only inside a private container network")
    args = a.parse_args()
    reg = Registry(bt.Subtensor(args.network), args.netuid)
    reg.sync()

    def loop():
        while True:
            time.sleep(60)
            try:
                reg.sync()
            except Exception as e:
                print("sync failed:", e, flush=True)
    threading.Thread(target=loop, daemon=True).start()
    ThreadingHTTPServer((args.host, args.port), handler(reg)).serve_forever()


if __name__ == "__main__":
    main()
