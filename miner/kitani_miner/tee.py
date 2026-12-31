"""Evidence collection inside the confidential VM."""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import os
import uuid

TSM = "/sys/kernel/config/tsm/report"


def report_data(nonce: str, session_key: str) -> bytes:
    """Must match the gateway: sha256("kitani-subnet/v1/attest|nonce|session_key") + 32 zero bytes."""
    return hashlib.sha256(f"kitani-subnet/v1/attest|{nonce}|{session_key}".encode()).digest() + bytes(32)


def tdx_quote(data: bytes, tsm_root: str = TSM) -> bytes:
    """Get a TDX quote over `data` through the kernel's configfs-tsm interface (Linux 6.7+)."""
    if len(data) != 64:
        raise ValueError("report_data must be 64 bytes")
    entry = os.path.join(tsm_root, "kitani-" + uuid.uuid4().hex)
    os.mkdir(entry)
    try:
        with open(os.path.join(entry, "inblob"), "wb") as f:
            f.write(data)
        with open(os.path.join(entry, "outblob"), "rb") as f:
            quote = f.read()
        provider = open(os.path.join(entry, "provider")).read().strip() if os.path.exists(os.path.join(entry, "provider")) else "tdx_guest"
        if provider != "tdx_guest":
            raise RuntimeError(f"TSM provider is {provider}, not tdx_guest")
        return quote
    finally:
        os.rmdir(entry)


def gpu_evidence(nonce_hex: str) -> list:
    """Collect NVIDIA CC evidence for every GPU, bound to `nonce_hex` (first 32 bytes of report_data)."""
    if not re.fullmatch(r"[0-9a-f]{64}", nonce_hex):
        raise ValueError("invalid GPU challenge")
    response = subprocess.run(
        ["nvattest", "collect-evidence", "--device=gpu", "--gpu-evidence-source=nvml",
         "--format=json", f"--nonce={nonce_hex}"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=20, check=True,
    )
    report = json.loads(response.stdout)
    devices = report.get("evidences")
    if report.get("result_code") != 0 or not isinstance(devices, list) or not devices:
        raise RuntimeError("NVIDIA NVAT could not collect GPU evidence")
    output = []
    for device in devices:
        if device.get("nonce", "").lower() != nonce_hex:
            raise ValueError("unexpected GPU challenge")
        output.append({k: device[k] for k in ("arch", "certificate", "evidence")})
    return output


def attestation_frame(nonce: str, session_key: str, with_gpu: bool = True) -> dict:
    data = report_data(nonce, session_key)
    frame = {"type": "attestation", "tdx_quote": tdx_quote(data).hex()}
    if with_gpu:
        frame["gpu_evidence"] = gpu_evidence(data[:32].hex())
    return frame
