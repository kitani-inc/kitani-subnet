"""Golden measurements: turn a quote from a reference boot of a released miner image into an
allowlist entry.

    kitani-attest-measure --name kitani-miner-2026.12 quote.bin >> allowlist entries

The quote must come from booting the exact released image on real TDX hardware. MRTD covers the
virtual firmware, RTMR0 its configuration, RTMR1 the kernel and bootloader, RTMR2 the kernel command
line and initrd (which carry the dm-verity root hash, so it pins the whole root filesystem).
"""
from __future__ import annotations

import argparse
import json
import sys

import dcap_qvl

from .verifier import MEASUREMENT_KEYS


def measurements(quote: bytes) -> dict:
    parsed = dcap_qvl.parse_quote(quote)
    if not parsed.is_tdx():
        raise ValueError("not a TDX quote")
    report = parsed.report
    body = getattr(report, "base", report)
    out = {k: getattr(body, k).hex() for k in MEASUREMENT_KEYS}
    if int.from_bytes(getattr(body, "td_attributes")[:1], "little") & 1:
        raise ValueError("quote is from a debug TD; never allowlist debug measurements")
    return out


def main(argv=None):
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("quote", help="quote file (raw bytes or hex)")
    a.add_argument("--name", required=True, help="release name recorded in the allowlist")
    args = a.parse_args(argv)
    raw = open(args.quote, "rb").read()
    try:
        raw = bytes.fromhex(raw.decode().strip())
    except (UnicodeDecodeError, ValueError):
        pass
    try:
        entry = {"name": args.name, **measurements(raw)}
    except Exception as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(json.dumps(entry, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
