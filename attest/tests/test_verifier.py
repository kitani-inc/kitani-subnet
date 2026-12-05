import json
import pathlib

import dcap_qvl
import pytest
from fastapi.testclient import TestClient

from kitani_attest.app import create_app
from kitani_attest.verifier import Allowlist, NonceLedger, Verifier

S = pathlib.Path(__file__).parent / "samples"
QUOTE = (S / "tdx_quote").read_bytes()
COLLATERAL = dcap_qvl.QuoteCollateralV3.from_json((S / "tdx_quote_collateral.json").read_text())
VALID_AT = 1750331763  # an hour after the sample collateral's TCB issue date
REPORT = json.loads(dcap_qvl.verify(QUOTE, COLLATERAL, VALID_AT).to_json())["report"]["TD10"]
IMAGE = {"name": "sample", **{k: REPORT[k] for k in ("mr_td", "rt_mr0", "rt_mr1", "rt_mr2")}}
RD = REPORT["report_data"]


class FakeGpu:
    def __init__(self, ok=True): self.ok, self.seen = ok, []
    def verify(self, evidence, nonce_hex):
        self.seen.append(nonce_hex)
        if not self.ok: raise ValueError("bad gpu")
        return len(evidence)


def make(require_gpu=False, gpu=None, at=VALID_AT, images=(IMAGE,)):
    return Verifier(Allowlist(list(images)), lambda q: COLLATERAL, gpu, require_gpu=require_gpu, clock=lambda: at)


n = iter(range(10**6))
nonce = lambda: f"{next(n):064x}"


def test_real_intel_sample_quote_is_accepted():
    v = make().verify(QUOTE.hex(), nonce(), RD)
    assert v.ok, v.reason
    assert v.measurements["image"] == "sample" and v.measurements["tcb"] == "UpToDate"


def test_wrong_report_data_rejected():
    assert make().verify(QUOTE.hex(), nonce(), "00" * 64).reason == "report_data_mismatch"


def test_nonce_cannot_be_reused_even_after_failure():
    v, x = make(), nonce()
    assert v.verify(QUOTE.hex(), x, "00" * 64).reason == "report_data_mismatch"
    assert v.verify(QUOTE.hex(), x, RD).reason == "nonce_replayed"


@pytest.mark.parametrize("offset", [48 + 100, 48 + 520, 700, QUOTE.find(b"-----BEGIN") + 300, QUOTE.find(b"-----BEGIN", QUOTE.find(b"-----BEGIN") + 1) + 300])
def test_tampered_quote_rejected(offset):
    # header, TD report body, signature data, PCK leaf and intermediate certificates.
    # (The root certificate copied into the quote is ignored: dcap-qvl pins Intel's root CA itself.)
    bad = bytearray(QUOTE); bad[offset] ^= 0x01
    v = make().verify(bytes(bad).hex(), nonce(), RD)
    assert not v.ok


def test_tampered_report_data_in_quote_rejected():
    # Rewrite report_data inside the quote to what an attacker wants: the signature no longer matches.
    i = QUOTE.find(bytes.fromhex(RD)); assert i > 0
    bad = QUOTE[:i] + bytes(64) + QUOTE[i + 64:]
    v = make().verify(bad.hex(), nonce(), "00" * 64)
    assert not v.ok and v.reason.startswith("quote_invalid")


def test_unknown_image_rejected():
    other = dict(IMAGE, mr_td="00" * 48)
    v = make(images=[other]).verify(QUOTE.hex(), nonce(), RD)
    assert v.reason == "unknown_image" and v.measurements["mr_td"] == IMAGE["mr_td"]


def test_expired_collateral_rejected():
    v = make(at=VALID_AT + 400 * 86400).verify(QUOTE.hex(), nonce(), RD)
    assert not v.ok and v.reason.startswith("quote_invalid")


def test_sgx_quote_is_not_a_td():
    assert make().verify((S / "sgx_quote").read_bytes().hex(), nonce(), RD).reason == "not_tdx"


def test_garbage_rejected():
    assert make().verify("zz", nonce(), RD).reason == "malformed_hex"
    assert make().verify("00" * 100, nonce(), RD).reason == "unparseable_quote"
    assert make().verify(QUOTE.hex(), nonce(), "00" * 10).reason == "malformed_report_data"


def test_gpu_required_and_bound_to_same_nonce():
    gpu = FakeGpu()
    v = make(require_gpu=True, gpu=gpu).verify(QUOTE.hex(), nonce(), RD, [{"evidence": "e", "certificate": "c"}])
    assert v.ok and v.gpus == 1 and gpu.seen == [RD[:64]]
    assert make(require_gpu=True, gpu=FakeGpu(False)).verify(QUOTE.hex(), nonce(), RD, [{}]).reason.startswith("gpu_invalid")
    with pytest.raises(ValueError):
        Verifier(Allowlist([IMAGE]), lambda q: COLLATERAL, None, require_gpu=True)


def test_nonce_ledger_expiry():
    t = [0.0]; led = NonceLedger(ttl=10, clock=lambda: t[0])
    assert led.claim("a") and not led.claim("a")
    t[0] = 11; assert led.claim("a")


def test_http_endpoint():
    c = TestClient(create_app(make()))
    r = c.post("/v1/verify", json={"tdx_quote": QUOTE.hex(), "nonce": nonce(), "expected_report_data": RD})
    assert r.status_code == 200 and r.json()["ok"] is True
    r = c.post("/v1/verify", json={"tdx_quote": QUOTE.hex(), "nonce": "x", "expected_report_data": RD})
    assert r.status_code == 422
    assert c.get("/health").json()["images"] == 1


def test_authenticated_device_requires_matching_nonce_single_gpu_and_uuid():
    from kitani_attest.gpu import verified_device
    import base64
    import json
    claims = {"eat_nonce": "abc", "x-nvidia-gpu-uuid": "00112233-4455-6677-8899-aabbccddeeff"}
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode()
    token = json.dumps([{}, {"REMOTE_GPU_CLAIMS": [[], {"gpu": "header." + payload + ".sig"}]}])
    assert len(verified_device(token, "abc", b"one", 1)) == 64
    assert verified_device(token, "abc", b"one", 1) != verified_device(token, "abc", b"two", 1)
    assert verified_device(token, "other", b"one", 1) is None
    assert verified_device(token, "abc", b"one", 2) is None

    def device(ueid, **kwargs):
        claims.pop("x-nvidia-gpu-uuid", None)
        claims["ueid"] = ueid
        encoded = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode()
        evidence = json.dumps([{}, {"REMOTE_GPU_CLAIMS": [[], {"gpu": "header."+encoded+".sig"}]}])
        return verified_device(evidence, "abc", b"one", 1, **kwargs)
    assert device("123") is None
    assert device("123", open_pilot=True) != device("456", open_pilot=True)
    assert device("123", open_pilot=True) == device("0123", open_pilot=True)
    assert device("", open_pilot=True) is None


def test_open_pilot_only_returns_gpu_identity():
    challenge = nonce()
    evidence = [{"evidence":"test", "certificate":"test"}]
    class Verified:
        def verify(self, items, nonce_hex, *, open_pilot):
            assert open_pilot
            assert items == evidence and nonce_hex == challenge
            return 1, "a"*64
    c = TestClient(create_app(make(gpu=Verified())))
    assert c.post("/v1/open-gpu", json=dict(nonce=challenge, evidence=evidence)).json() == {"device":"a"*64}
    assert c.post("/v1/open-gpu", json=dict(nonce=challenge, evidence=evidence*2)).status_code == 422
    c = TestClient(create_app(make(gpu=FakeGpu(ok=False))))
    assert c.post("/v1/open-gpu", json=dict(nonce=challenge, evidence=evidence)).json() == {"device":None}
