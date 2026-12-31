"""NVIDIA GPU confidential-computing evidence, verified remotely by NVIDIA NRAS via NVAT."""
from __future__ import annotations

import json
import re
import subprocess
import hmac
import os
import threading
from uuid import UUID

_SDK_LOCK = threading.Lock()

NRAS = "https://nras.attestation.nvidia.com"

# Appraisal policy: every GPU must report CC on, a valid, unrevoked driver and VBIOS, and our nonce.
POLICY = json.dumps({
    "version": "3.0",
    "authorization-rules": {
        "type": "JWT", "overall-claims": {"x-nvidia-overall-att-result": True}, "detached-claims": {
            "measres": "success", "x-nvidia-gpu-arch-check": True,
            "x-nvidia-gpu-attestation-report-signature-verified": True,
            "x-nvidia-gpu-attestation-report-nonce-match": True,
            "x-nvidia-gpu-driver-rim-signature-verified": True,
            "x-nvidia-gpu-driver-rim-measurements-available": True,
            "x-nvidia-gpu-vbios-rim-signature-verified": True,
            "x-nvidia-gpu-vbios-rim-measurements-available": True,
            "secboot": True, "dbgstat": "disabled",
        },
    },
})


# GPU access only. This policy can never authorize private-tier admission.
OPEN_DEVICE_POLICY = json.dumps({
    "version": "3.0",
    "authorization-rules": {
        "type": "JWT",
        "overall-claims": {"x-nvidia-overall-att-result": True},
        "detached-claims": {
            "x-nvidia-gpu-attestation-report-signature-verified": True,
            "x-nvidia-gpu-attestation-report-nonce-match": True,
            "x-nvidia-gpu-attestation-report-cert-chain-fwid-match": True,
            "x-nvidia-gpu-attestation-report-cert-chain": {
                "x-nvidia-cert-status": "valid",
                "x-nvidia-cert-ocsp-status": "good",
                "x-nvidia-cert-ocsp-response-valid": True,
            },
        },
    },
})


def satisfies(actual, expected):
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            k in actual and satisfies(actual[k], v) for k, v in expected.items()
        )
    return type(actual) is type(expected) and actual == expected


def appraise(evidence, nonce_hex):
    # Only send the supported wire fields. The gateway owns the nonce and NRAS URL.
    if not re.fullmatch(r"[0-9a-f]{64}", nonce_hex) or not isinstance(evidence, list) or not 1 <= len(evidence) <= 32:
        raise ValueError("invalid GPU evidence")
    items = []
    for item in evidence:
        if not isinstance(item, dict) or item.get("nonce", nonce_hex) != nonce_hex:
            raise ValueError("invalid GPU challenge")
        fields = {k: item.get(k) for k in ("arch", "certificate", "evidence")}
        if not all(isinstance(v, str) and 0 < len(v) <= 131072 for v in fields.values()):
            raise ValueError("malformed GPU evidence")
        items.append(dict(fields, nonce=nonce_hex))
    if len({i["evidence"] for i in items}) != len(items):
        raise ValueError("duplicate GPU evidence")
    # Use a memory-only descriptor. No file paths, secrets, evidence or subprocess output in logs.
    with os.fdopen(os.memfd_create("nvat"), "wb") as request:
        request.write(json.dumps(items).encode())
        request.seek(0)
        fd = request.fileno()
        # No custom NVAT policy override. Require NVIDIA signature, nonce, expiry and
        # overall success first, then apply Kitani's stricter per-device policy below.
        proc = subprocess.run(
            ["/usr/bin/nvattest", "attest", "--device=gpu", "--verifier=remote",
             "--gpu-evidence-source=file", f"--gpu-evidence-file=/proc/self/fd/{fd}",
             f"--nonce={nonce_hex}", f"--nras-url={NRAS}", "--format=json"],
            pass_fds=(fd,), env={"PATH": "/usr/bin:/bin"}, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=20,
        )
    response = json.loads(proc.stdout)
    claims = response.get("claims")
    if (type(response.get("result_code")) is not int or response["result_code"] != 0
            or not response.get("detached_eat") or not isinstance(claims, list)
            or len(claims) != len(items)):
        raise ValueError("NRAS rejected the evidence")
    return claims


class NrasGpuVerifier:
    def verify(self, evidence: object, nonce_hex: str, *, open_pilot=False):
        with _SDK_LOCK:
            claims = appraise(evidence, nonce_hex)
        policy = json.loads(OPEN_DEVICE_POLICY if open_pilot else POLICY)
        required = policy["authorization-rules"]["detached-claims"]
        for device in claims:
            if not satisfies(device, dict(required, eat_nonce=nonce_hex)):
                raise ValueError("GPU evidence does not satisfy policy")
        key = os.environ.get("KITANI_DEVICE_HMAC_KEY", "")
        if not key:
            return len(claims)
        if len(bytes.fromhex(key)) < 32:
            raise ValueError("device fingerprint key too short")
        return len(claims), verified_device(claims[0], nonce_hex, bytes.fromhex(key), len(claims), open_pilot=open_pilot)


def verified_device(claims: dict, nonce: str, key: bytes, count: int, *, open_pilot=False):
    """Only for NVAT-authenticated device claims. Never give a multi-GPU host an exclusive claim."""
    if count != 1:
        return None
    if claims.get("eat_nonce") != nonce:
        return None
    try:
        uid = UUID(str(claims["x-nvidia-gpu-uuid"]).removeprefix("GPU-"))
    except (KeyError, ValueError):
        # NRAS also issues a decimal UEID in device claims. Keep identifier
        # namespaces disjoint and preserve existing UUID-based fingerprints.
        if not open_pilot:
            return None
        ueid = claims.get("ueid")
        if not isinstance(ueid, str) or not (1 <= len(ueid) <= 78 and ueid.isascii() and ueid.isdecimal() and int(ueid) > 0):
            return None
        return hmac.digest(key, b"nras-ueid:" + str(int(ueid)).encode("ascii"), "sha256").hex()
    return hmac.digest(key, uid.bytes, "sha256").hex()
