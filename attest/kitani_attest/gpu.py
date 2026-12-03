"""NVIDIA GPU confidential-computing evidence, verified remotely by NVIDIA NRAS via nv-attestation-sdk."""
from __future__ import annotations

import json

NRAS_GPU_URL = "https://nras.attestation.nvidia.com/v3/attest/gpu"

# Appraisal policy: every GPU must report CC on, a valid, unrevoked driver and VBIOS, and our nonce.
POLICY = json.dumps({
    "version": "3.0",
    "authorization-rules": {
        "type": "JWT", "overall-claim": "x-nvidia-overall-att-result", "detached-claims": {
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


class NrasGpuVerifier:
    def __init__(self, url: str = NRAS_GPU_URL):
        self.url = url

    def verify(self, evidence: object, nonce_hex: str) -> int:
        from nv_attestation_sdk import attestation
        if not isinstance(evidence, list) or not evidence:
            raise ValueError("missing GPU evidence")
        for item in evidence:
            if not isinstance(item, dict) or not {"evidence", "certificate"} <= item.keys():
                raise ValueError("malformed GPU evidence")
        client = attestation.Attestation()
        client.set_name("kitani-subnet")
        client.set_nonce(nonce_hex)
        client.set_claims_version("3.0")
        client.add_verifier(attestation.Devices.GPU, attestation.Environment.REMOTE, self.url, "")
        if not client.attest(evidence):
            raise ValueError("NRAS rejected the evidence")
        if not client.validate_token(POLICY):
            raise ValueError("GPU evidence does not satisfy policy")
        return len(evidence)
