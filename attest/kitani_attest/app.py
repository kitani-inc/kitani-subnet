"""HTTP front for the verifier. Listens on localhost only; the gateway is its sole client."""
from __future__ import annotations

import os

from fastapi import FastAPI
from pydantic import BaseModel, Field

from .gpu import NrasGpuVerifier
from .verifier import Allowlist, Verifier, pcs_collateral


class OpenGpuRequest(BaseModel):
    nonce: str = Field(pattern=r"^[0-9a-f]{64}$")
    evidence: list[dict] = Field(min_length=1, max_length=1)


class VerifyRequest(BaseModel):
    tdx_quote: str = Field(max_length=64_000)
    nonce: str = Field(min_length=32, max_length=128)
    expected_report_data: str = Field(min_length=128, max_length=128)
    gpu_evidence: object = None


def create_app(verifier: Verifier) -> FastAPI:
    app = FastAPI(title="kitani-attest", docs_url=None, redoc_url=None)

    @app.post("/v1/verify")
    def verify(body: VerifyRequest):
        return verifier.verify(body.tdx_quote, body.nonce, body.expected_report_data, body.gpu_evidence).to_json()

    @app.post("/v1/open-gpu")
    def open_gpu(body: OpenGpuRequest):
        # GPU-only evidence never yields a private-tier attestation verdict.
        if verifier.gpu is None:
            return {"device": None}
        try:
            result = verifier.gpu.verify(body.evidence, body.nonce, open_pilot=True)
        except Exception:
            return {"device": None}
        return {"device": result[1] if isinstance(result, tuple) and result[0] == 1 else None}

    @app.get("/health")
    def health():
        return {"ok": True, "images": len(verifier.allowlist.images), "gpu_required": verifier.require_gpu}

    return app


def from_env() -> FastAPI:
    require_gpu = os.environ.get("KITANI_ATTEST_REQUIRE_GPU", "1") != "0"
    verifier = Verifier(
        Allowlist.load(os.environ.get("KITANI_ATTEST_ALLOWLIST", "/etc/kitani/allowlist.json")),
        pcs_collateral(os.environ.get("KITANI_ATTEST_PCCS_URL")),
        NrasGpuVerifier() if require_gpu else None,
        require_gpu=require_gpu,
    )
    return create_app(verifier)
