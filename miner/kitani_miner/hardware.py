"""Register an SSH login for Kitani's hardware check (docs/HARDWARE.md).

    kitani-miner-hardware info
    kitani-miner-hardware register --host 203.0.113.7 --port 22 --user kitani-check --gpu GPU-... --inference-port 8000

`info` prints the checker's hash and the exact authorized_keys line to install. `register` signs the
login details with the miner's hotkey and sends them to the gateway. Nothing here reads or sends a
private key; the hotkey only signs the registration message.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import time
from pathlib import Path

DEFAULT_GATEWAY = "https://subnet.kitani.ai"
GPU_UUID = re.compile(r"^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def registration_message(hotkey: str, host: str, port: int, user: str, inference_port: int | None, gpus: list[str], issued_at: int) -> str:
    """Must match registrationMessage in gateway/src/hardware.ts byte for byte."""
    return (f"kitani-subnet/v1/hardware|{hotkey}|{host}|{port}|{user}|"
            f"{'' if inference_port is None else inference_port}|{','.join(gpus)}|{issued_at}")


def registration(keypair, host: str, port: int, user: str, inference_port: int | None, gpus: list[str], now_ms: int | None = None) -> dict:
    if user == "root":
        raise ValueError("use a dedicated non-root login for the checker")
    for g in gpus:
        if not GPU_UUID.match(g):
            raise ValueError(f"not a GPU UUID: {g} (see `nvidia-smi -L`)")
    issued_at = int(time.time() * 1000) if now_ms is None else now_ms
    hotkey = keypair.ss58_address
    message = registration_message(hotkey, host, port, user, inference_port, gpus, issued_at)
    signature = keypair.sign(message.encode())
    return {"hotkey": hotkey, "host": host, "port": port, "user": user, "inference_port": inference_port,
            "gpus": gpus, "issued_at": issued_at, "signature": "0x" + bytes(signature).hex()}


def main(argv: list[str] | None = None) -> int:
    a = argparse.ArgumentParser(prog="kitani-miner-hardware", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("--gateway-url", default=DEFAULT_GATEWAY)
    sub = a.add_subparsers(dest="command", required=True)
    info = sub.add_parser("info", help="print the checker key line and hash to install")
    info.add_argument("--checker", type=Path, help="local copy of gateway/hwcheck/kitani_hwcheck.py to compare hashes with")
    reg = sub.add_parser("register", help="sign and send the SSH login the checker uses")
    reg.add_argument("--wallet", default="default")
    reg.add_argument("--hotkey", default="default")
    reg.add_argument("--host", required=True, help="public IP or DNS name of the GPU machine")
    reg.add_argument("--port", type=int, default=22)
    reg.add_argument("--user", required=True, help="the dedicated non-root login (not root)")
    reg.add_argument("--inference-port", type=int, help="local port of the inference server (ZDR miners)")
    reg.add_argument("--gpu", action="append", default=[], help="GPU UUID this hotkey serves with; repeat. Default: every GPU the login sees")
    reg.add_argument("--dry-run", action="store_true", help="print the signed registration instead of sending it")
    args = a.parse_args(argv)
    import httpx

    if args.command == "info":
        r = httpx.get(args.gateway_url.rstrip("/") + "/v1/subnet/hardware/checker", timeout=15)
        r.raise_for_status()
        d = r.json()
        print(f"mode:            {d['mode']}")
        print(f"checker sha256:  {d['sha256']}")
        print(f"checker source:  {d['source']}")
        print("checks come from " + ", ".join(d["checker_sources"]))
        print("add this line to ~/.ssh/authorized_keys of the checker login:")
        print(d["authorized_keys"])
        if args.checker:
            local = hashlib.sha256(args.checker.read_bytes()).hexdigest()
            print(f"local checker:   {local} ({'matches' if local == d['sha256'] else 'DIFFERS'})")
        return 0

    from bittensor_wallet import Wallet
    keypair = Wallet(name=args.wallet, hotkey=args.hotkey).hotkey
    body = registration(keypair, args.host, args.port, args.user, args.inference_port, args.gpu)
    if args.dry_run:
        print(json.dumps(body, indent=2))
        return 0
    r = httpx.post(args.gateway_url.rstrip("/") + "/v1/subnet/hardware/register", json=body, timeout=30)
    print(r.text)
    return 0 if r.status_code == 200 else 1


if __name__ == "__main__":
    sys.exit(main())
