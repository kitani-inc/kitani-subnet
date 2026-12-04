"""Metagraph registry for the gateway: is this hotkey registered on our netuid? Localhost only."""
from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Registry:
    def __init__(self, subtensor, netuid: int):
        self.subtensor, self.netuid = subtensor, netuid
        self.uids: dict[str, int] = {}
        self.wallet_miners: dict[str, list[dict]] = {}
        self.snapshot = None
        self.synced_at = 0.0

    def sync(self):
        meta = self.subtensor.subnets.metagraph(self.netuid)
        wallets: dict[str, dict[str, int]] = {}
        if hasattr(meta, "uids"):
            miners = zip(meta.hotkeys, meta.coldkeys, meta.uids, strict=True)
        else:
            miners = ((n.hotkey, n.coldkey, n.uid) for n in meta.neurons)
        uids = {}
        for hot, cold, uid in miners:
            uids[hot] = int(uid)
            for address in (hot, cold):
                wallets.setdefault(address, {})[hot] = int(uid)
        self.wallet_miners = {address: [{"hotkey": h, "uid": u} for h, u in miners.items()]
                              for address, miners in wallets.items()}
        self.uids = uids
        self.synced_at = time.time()
        block = getattr(meta, "block", None)
        self.snapshot = {"uids": uids, "block": int(block) if block is not None else None, "synced_at": self.synced_at}

    def current_uids(self) -> dict[str, int]:
        return self.uids if time.time() - self.synced_at < 600 else {}

    def registered(self, hotkey: str) -> bool:
        # Fail closed if the view is more than 10 minutes old.
        return hotkey in self.current_uids()


def handler(registry: Registry):
    class H(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.startswith("/v1/registered/"):
                body = {"registered": registry.registered(self.path.rsplit("/", 1)[1])}
            elif self.path.startswith("/v1/wallet/"):
                if time.time() - registry.synced_at >= 600:
                    self.send_error(503); return
                body = {"miners": registry.wallet_miners.get(self.path.rsplit("/", 1)[1], [])}
            elif self.path == "/v1/registry-snapshot":
                body = registry.snapshot
            elif self.path == "/v1/uids":
                body = registry.current_uids()
            elif self.path == "/health":
                body = {"ok": True, "hotkeys": len(registry.uids), "synced_at": registry.synced_at}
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
