"""`kitani-miner-check`: is this machine able to mine on the private (TEE) tier?

Checks, in order: TDX guest kernel and configfs-tsm, a real quote over a test nonce, NVIDIA driver,
GPU confidential-computing mode, GPU evidence, and the local vLLM endpoint. Exit code 0 only if all pass.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import urllib.request

from .tee import TSM, report_data, tdx_quote


def run(cmd: list[str]) -> tuple[int, str]:
    if not shutil.which(cmd[0]):
        return 127, f"{cmd[0]} not found"
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    return p.returncode, (p.stdout + p.stderr).strip()


def checks(upstream: str, tsm_root: str = TSM):
    yield "configfs-tsm present", os.path.isdir(tsm_root), \
        tsm_root if os.path.isdir(tsm_root) else "not a TDX guest (or kernel < 6.7, or configfs not mounted)"
    try:
        q = tdx_quote(report_data("selftest", "0" * 64), tsm_root)
        yield "TDX quote", len(q) > 1000, f"{len(q)} bytes"
    except Exception as e:
        yield "TDX quote", False, str(e)
    code, out = run(["nvidia-smi", "--query-gpu=name,driver_version", "--format=csv,noheader"])
    yield "NVIDIA driver", code == 0, out.splitlines()[0] if code == 0 and out else out[:200]
    code, out = run(["nvidia-smi", "conf-compute", "-f"])
    yield "GPU CC mode ON", code == 0 and "ON" in out.upper(), out[:200]
    try:
        from .tee import gpu_evidence
        ev = gpu_evidence("00" * 32)
        yield "GPU evidence", bool(ev), f"{len(ev)} GPU(s)"
    except Exception as e:
        yield "GPU evidence", False, str(e)[:200]
    try:
        with urllib.request.urlopen(upstream.rstrip("/") + "/v1/models", timeout=5) as r:
            models = [m["id"] for m in json.load(r).get("data", [])]
        yield "vLLM reachable", True, ", ".join(models) or "no models"
    except Exception as e:
        yield "vLLM reachable", False, str(e)[:200]


def main(argv=None):
    a = argparse.ArgumentParser(description=__doc__)
    a.add_argument("--upstream", default="http://127.0.0.1:8000")
    args = a.parse_args(argv)
    ok = True
    for name, passed, detail in checks(args.upstream):
        ok &= bool(passed)
        print(f"{'PASS' if passed else 'FAIL'}  {name:22} {detail}")
    print("ready for the private tier" if ok else "not ready for the private tier (the open tier needs only vLLM)")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
