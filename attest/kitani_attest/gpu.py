"""NVIDIA GPU confidential-computing evidence, verified remotely by NVIDIA NRAS via nv-attestation-sdk."""
from __future__ import annotations

import json
import base64
import hmac
import os
import threading
from uuid import UUID

_SDK_LOCK = threading.Lock()

NRAS_GPU_URL = "https://nras.attestation.nvidia.com/v3/attest/gpu"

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


class NrasGpuVerifier:
    def __init__(self, url: str = NRAS_GPU_URL):
        self.url = url

    def verify(self, evidence: object, nonce_hex: str, *, open_pilot=False):
        # The pinned NVIDIA SDK keeps nonce, verifier and token as class attributes.
        with _SDK_LOCK:
            return self._verify(evidence, nonce_hex, open_pilot)

    def _verify(self, evidence: object, nonce_hex: str, open_pilot: bool):
        from nv_attestation_sdk import attestation
        if not isinstance(evidence, list) or not evidence:
            raise ValueError("missing GPU evidence")
        for item in evidence:
            if not isinstance(item, dict) or not {"evidence", "certificate"} <= item.keys():
                raise ValueError("malformed GPU evidence")
        client = attestation.Attestation()
        client.reset()
        client.set_name("kitani-subnet")
        client.set_nonce(nonce_hex)
        client.set_claims_version("3.0")
        client.add_verifier(attestation.Devices.GPU, attestation.Environment.REMOTE, self.url, "")
        if not client.attest(evidence):
            raise ValueError("NRAS rejected the evidence")
        token = client.get_token()
        if not client.validate_token(OPEN_DEVICE_POLICY if open_pilot else POLICY, token):
            raise ValueError("GPU evidence does not satisfy policy")
        key = os.environ.get("KITANI_DEVICE_HMAC_KEY", "")
        if not key:
            return len(evidence)
        if len(bytes.fromhex(key)) < 32:
            raise ValueError("device fingerprint key too short")
        return len(evidence), verified_device(token, nonce_hex, bytes.fromhex(key), len(evidence), open_pilot=open_pilot)


def verified_device(validated_token: str, nonce: str, key: bytes, count: int, *, open_pilot=False):
    """Only for the exact NRAS token successfully appraised above. Multi-device
    hosts need a model-to-device binding before an exclusive claim is possible."""
    if count != 1:
        return None
    bundle = json.loads(validated_token)[1]["REMOTE_GPU_CLAIMS"]
    detached = bundle[1]
    if len(detached) != 1:
        return None
    payload = next(iter(detached.values())).split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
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
