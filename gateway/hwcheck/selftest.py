"""Run kitani_hwcheck.py the way the gateway does and check its answers. For trying the checker on a
GPU machine before rollout (docs/HARDWARE.md). Run it as the non-root checker user:

    python3 -I selftest.py [--zdr] [--samples 16]

It starts the checker with a fresh nonce, prints the report summary, asks for random output entries
only after the multiply, recomputes them here exactly, and exits 0 only if everything agrees.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import secrets
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CHECKER = os.path.join(HERE, "kitani_hwcheck.py")


def load_checker():
    spec = importlib.util.spec_from_file_location("kitani_hwcheck", CHECKER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def expected_entry(hw, nonce: str, row: int, col: int) -> int:
    a, b = hw.seeds(nonce)
    n = hw.N
    return sum(hw.fill_value(a, row * n + k) * hw.fill_value(b, k * n + col) for k in range(n))


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--zdr", action="store_true")
    p.add_argument("--samples", type=int, default=16)
    args = p.parse_args()
    hw = load_checker()
    nonce = secrets.token_hex(32)
    cmd = ["env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", sys.executable, "-I", CHECKER, "--nonce", nonce] + (["--zdr"] if args.zdr else [])
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    report = json.loads(proc.stdout.readline())
    problems = []
    if os.getuid() == 0:
        problems.append("running as root: run as the non-root checker user, as the gateway does")
    print(f"user uid={report.get('user')}  errors={report.get('errors')}")
    for g in report.get("nvml", []):
        print(f"NVML  {g['uuid']}  {g['name']}  bus={g['bus']}  total={g['memory_total'] / 2**30:.1f} GiB"
              f"  used={g['memory_used'] / 2**30:.1f} GiB  mig={g['mig']}  processes={len(g['processes'])}")
    for g in report.get("procfs", []):
        print(f"PROC  {g['uuid']}  {g['model']}  bus={g['bus']}")
    for g in report.get("cuda", []):
        print(f"CUDA  {g['uuid']}  bus={g['bus']}")
    nv = {g["uuid"]: g for g in report.get("nvml", [])}
    pf = {g["uuid"]: g for g in report.get("procfs", [])}
    cu = {g["uuid"]: g for g in report.get("cuda", [])}
    if not nv or not pf or not cu:
        problems.append("a GPU source is empty (nvml/procfs/cuda): see errors above")
    if set(nv) != set(pf) or set(nv) != set(cu):
        problems.append("nvml, procfs and cuda list different GPUs")
    for uuid, g in nv.items():
        if pf.get(uuid, {}).get("bus") != g["bus"] or cu.get(uuid, {}).get("bus") != g["bus"]:
            problems.append(f"{uuid}: bus ids disagree")
        if g["mig"] or g["mig_pending"]:
            problems.append(f"{uuid}: MIG enabled")
    proven = []
    for pr in report.get("proofs", []):
        if pr.get("error"):
            problems.append(f"{pr['uuid']}: proof error {pr['error']}")
            continue
        tflops = 2 * pr["n"] ** 3 / pr["matmul_seconds"] / 1e12
        fill = pr["filled"] / pr["fill_seconds"] / 1e9 if pr.get("fill_seconds") else 0
        print(f"PROOF {pr['uuid']}  matmul {pr['matmul_seconds'] * 1000:.1f} ms = {tflops:.2f} TFLOP/s"
              f"  filled {pr['filled'] / 2**30:.1f} GiB at {fill:.0f} GB/s")
        proven.append(pr["uuid"])
    if args.zdr:
        for f in report.get("zdr", []):
            print(f"ZDR   {f}")
    rng = secrets.SystemRandom()
    samples = [[u, rng.randrange(hw.N), rng.randrange(hw.N)] for u in proven for _ in range(max(1, args.samples // max(1, len(proven))))]
    proc.stdin.write(json.dumps({"samples": samples}) + "\n")
    proc.stdin.flush()
    answer = json.loads(proc.stdout.readline())
    proc.wait(timeout=60)
    values = answer.get("values", [])
    wrong = sum(1 for s, v in zip(samples, values) if v != expected_entry(hw, nonce, s[1], s[2]))
    if len(values) != len(samples):
        problems.append(f"asked {len(samples)} entries, got {len(values)}")
    if wrong:
        problems.append(f"{wrong} of {len(samples)} sampled entries are wrong")
    print(f"SAMPLES checked {len(samples)}, wrong {wrong}")
    print("RESULT", "PASS" if not problems else "FAIL")
    for pr in problems:
        print("  -", pr)
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
