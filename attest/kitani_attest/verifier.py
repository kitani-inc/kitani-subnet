"""TEE evidence verification for Kitani subnet miners.

A miner is admitted only if:
  * its Intel TDX quote verifies against Intel's PKI and current TCB collateral (dcap-qvl),
  * the TD is not in debug mode,
  * MRTD and RTMR0-2 match a released Kitani miner image (allowlist),
  * report_data equals what the gateway computed for this challenge and session key,
  * the challenge nonce has not been used before,
  * (when required) NVIDIA GPU evidence verifies with the same nonce and CC mode on.
"""
from __future__ import annotations

import json
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Optional, Protocol

import dcap_qvl

ACCEPTED_TCB = frozenset({"UpToDate", "SWHardeningNeeded"})
MEASUREMENT_KEYS = ("mr_td", "rt_mr0", "rt_mr1", "rt_mr2")


@dataclass(frozen=True)
class Verdict:
    ok: bool
    reason: Optional[str] = None
    measurements: dict = field(default_factory=dict)
    gpus: int = 0

    device: Optional[str] = None

    def to_json(self) -> dict:
        out = {"ok": self.ok, "measurements": self.measurements, "gpus": self.gpus}
        if self.device:
            out["device"] = self.device
        if self.reason:
            out["reason"] = self.reason
        return out


class GpuVerifier(Protocol):
    def verify(self, evidence: object, nonce_hex: str, *, open_pilot: bool = False) -> int | tuple[int, Optional[str]]:
        """Return the number of verified GPUs, or raise ValueError."""


class NonceLedger:
    """Each challenge nonce may be presented once. Entries expire after `ttl` seconds."""

    def __init__(self, ttl: float = 600.0, clock: Callable[[], float] = time.time):
        self._seen: dict[str, float] = {}
        self._ttl, self._clock, self._lock = ttl, clock, threading.Lock()

    def claim(self, nonce: str) -> bool:
        with self._lock:
            now = self._clock()
            self._seen = {n: t for n, t in self._seen.items() if t > now}
            if nonce in self._seen:
                return False
            self._seen[nonce] = now + self._ttl
            return True


class Allowlist:
    """Released miner image measurements: a JSON list of {name, mr_td, rt_mr0, rt_mr1, rt_mr2}."""

    def __init__(self, images: list[dict]):
        self.images = [{k: str(i[k]).lower() for k in MEASUREMENT_KEYS} | {"name": i.get("name", "")} for i in images]

    @classmethod
    def load(cls, path: str) -> "Allowlist":
        with open(path) as f:
            return cls(json.load(f))

    def match(self, measured: dict) -> Optional[str]:
        for image in self.images:
            if all(image[k] == measured[k] for k in MEASUREMENT_KEYS):
                return image["name"] or "unnamed"
        return None


CollateralSource = Callable[[bytes], "dcap_qvl.QuoteCollateralV3"]


def pcs_collateral(pccs_url: Optional[str] = None) -> CollateralSource:
    url = pccs_url or dcap_qvl.PCS_URL

    def fetch(quote: bytes):
        import asyncio
        result = dcap_qvl.get_collateral(url, quote)
        return asyncio.run(result) if asyncio.iscoroutine(result) else result
    return fetch


class Verifier:
    def __init__(self, allowlist: Allowlist, collateral: CollateralSource, gpu: Optional[GpuVerifier],
                 require_gpu: bool = True, clock: Callable[[], float] = time.time, nonces: Optional[NonceLedger] = None):
        if require_gpu and gpu is None:
            raise ValueError("GPU verification is required but no GPU verifier is configured")
        self.allowlist, self.collateral, self.gpu, self.require_gpu = allowlist, collateral, gpu, require_gpu
        self.clock = clock
        self.nonces = nonces or NonceLedger(clock=clock)

    def verify(self, tdx_quote_hex: str, nonce: str, expected_report_data: str, gpu_evidence: object = None) -> Verdict:
        try:
            quote = bytes.fromhex(tdx_quote_hex)
            expected = bytes.fromhex(expected_report_data)
        except (ValueError, TypeError):
            return Verdict(False, "malformed_hex")
        if len(expected) != 64:
            return Verdict(False, "malformed_report_data")
        # Burn the nonce before any expensive work, so a failed attempt cannot be retried either.
        if not self.nonces.claim(nonce):
            return Verdict(False, "nonce_replayed")
        try:
            parsed = dcap_qvl.parse_quote(quote)
        except Exception:
            return Verdict(False, "unparseable_quote")
        if not parsed.is_tdx():
            return Verdict(False, "not_tdx")
        try:
            verified = dcap_qvl.verify(quote, self.collateral(quote), int(self.clock()))
        except Exception as e:  # signature, chain, CRL or TCB failure
            return Verdict(False, "quote_invalid:" + str(e)[:120])
        if verified.status not in ACCEPTED_TCB:
            return Verdict(False, "tcb_" + str(verified.status))
        report = json.loads(verified.to_json())["report"]
        td = report.get("TD10") or report.get("TD15")
        if td is None:
            return Verdict(False, "not_td_report")
        if td.get("TD15"):  # TD15 nests the TD10 body
            td = td["TD15"]
        td = td.get("base", td)
        if int(td["td_attributes"][:2], 16) & 0x01:
            return Verdict(False, "debug_td")
        if td["report_data"].lower() != expected.hex():
            return Verdict(False, "report_data_mismatch")
        measured = {k: td[k].lower() for k in MEASUREMENT_KEYS}
        image = self.allowlist.match(measured)
        if image is None:
            return Verdict(False, "unknown_image", measured)
        device = None
        gpus = 0
        if self.require_gpu:
            # GPU evidence is bound to the same challenge: its nonce is the first 32 bytes of report_data.
            try:
                gpus = self.gpu.verify(gpu_evidence, expected[:32].hex())  # type: ignore[union-attr]
            except Exception as e:
                return Verdict(False, "gpu_invalid:" + str(e)[:120], measured)
            if isinstance(gpus, tuple):
                gpus, device = gpus
            if gpus < 1:
                return Verdict(False, "no_gpus", measured)
        return Verdict(True, None, measured | {"image": image, "tcb": verified.status}, gpus, device)
