import json
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from kitani_validator.epochs import Rejected, check, to_uids
from kitani_validator.main import Validator
from kitani_validator.state import State

KEY = Ed25519PrivateKey.from_private_bytes(bytes([0x22] * 32))
PUB = KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
EVIL = Ed25519PrivateKey.from_private_bytes(bytes([0x33] * 32))


def doc(epoch=10, weights=None, netuid=129, key=KEY, protocol="kitani-subnet/v1/epoch", **extra):
    payload = json.dumps({"protocol": protocol, "netuid": netuid, "epoch": epoch,
                          "weights": weights if weights is not None else [{"hotkey": "A", "weight": 0.75}, {"hotkey": "B", "weight": 0.25}],
                          "stats": {}, **extra})
    return {"payload": payload, "signature": key.sign(payload.encode()).hex(), "public_key": PUB}


def test_valid_epoch():
    e = check(doc(), PUB, 129, last_applied=9, current_epoch=10)
    assert e.epoch == 10 and e.weights == {"A": 0.75, "B": 0.25}


@pytest.mark.parametrize("d,reason", [
    (doc(key=EVIL), "bad_signature"),
    ({**doc(), "public_key": "ignored"} | {"signature": "00" * 64}, "bad_signature"),
    (doc(netuid=1), "wrong_netuid"),
    (doc(protocol="other"), "wrong_protocol"),
    (doc(epoch=9), "replayed_or_old"),
    (doc(epoch=11), "from_the_future"),
    (doc(epoch=5), "stale"),
    (doc(weights=[{"hotkey": "A", "weight": 0.5}]), "weights_not_normalised"),
    (doc(weights=[{"hotkey": "A", "weight": -1.0}, {"hotkey": "B", "weight": 2.0}]), "bad_weight"),
    (doc(weights=[{"hotkey": "A", "weight": 0.5}, {"hotkey": "A", "weight": 0.5}]), "bad_weight"),
    (doc(weights=[]), "weights_not_normalised"),
    ({"payload": 1}, "malformed"),
])
def test_rejections(d, reason):
    with pytest.raises(Rejected, match=reason):
        check(d, PUB, 129, last_applied=0 if reason == "stale" else 9, current_epoch=10)


def test_tampered_payload_rejected():
    d = doc(); d["payload"] = d["payload"].replace("0.75", "0.85").replace("0.25", "0.15")
    with pytest.raises(Rejected, match="bad_signature"):
        check(d, PUB, 129, 9, 10)


def test_deregistered_share_burns_to_owner():
    uids, w = to_uids({"A": 0.6, "GONE": 0.4}, {"OWNER": 0, "A": 3}, "OWNER")
    assert uids == [0, 3] and w == pytest.approx([0.4, 0.6])
    with pytest.raises(Rejected):
        to_uids({"GONE": 1.0}, {"A": 1}, "OWNER")


def test_state_persists(tmp_path):
    s = State(str(tmp_path / "x" / "state.json"))
    assert s.last_applied() == -1
    s.save(42)
    assert State(s.path).last_applied() == 42


class FakeChain:
    def __init__(self, ok=True):
        self.ok, self.calls = ok, []
    def metagraph(self, netuid):
        return SimpleNamespace(hotkeys=["OWNER", "A", "B"])
    def set_weights(self, **kw):
        self.calls.append(kw)
        return SimpleNamespace(success=self.ok, message="x")


class FakeHttp:
    def __init__(self, d): self.d = d
    def get(self, url):
        d = self.d
        class R:
            def raise_for_status(self): return self
            def json(self): return d
        return R()


def test_step_applies_once_and_survives_restart(tmp_path):
    chain, state = FakeChain(), State(str(tmp_path / "s.json"))
    v = Validator(chain, "wallet", 129, "http://gw", PUB, "OWNER", state, http=FakeHttp(doc()), clock_epoch=lambda: 10)
    assert v.step() == "applied:10"
    assert chain.calls[0]["uids"] == [1, 2] and chain.calls[0]["weights"] == pytest.approx([0.75, 0.25])
    assert v.step() == "up_to_date"
    v2 = Validator(chain, "wallet", 129, "http://gw", PUB, "OWNER", State(state.path), http=FakeHttp(doc()), clock_epoch=lambda: 10)
    assert v2.step() == "up_to_date" and len(chain.calls) == 1


def test_step_fails_closed(tmp_path):
    chain = FakeChain()
    v = Validator(chain, "w", 129, "http://gw", PUB, "OWNER", State(str(tmp_path / "s")), http=FakeHttp(doc(key=EVIL)), clock_epoch=lambda: 10)
    assert v.step() == "rejected:bad_signature" and chain.calls == []


def test_failed_set_weights_is_retried(tmp_path):
    chain, state = FakeChain(ok=False), State(str(tmp_path / "s"))
    v = Validator(chain, "w", 129, "http://gw", PUB, "OWNER", state, http=FakeHttp(doc()), clock_epoch=lambda: 10)
    assert v.step() == "set_weights_failed" and state.last_applied() == -1
    chain.ok = True
    assert v.step() == "applied:10"


def test_chain_error_is_reported_not_crashed(tmp_path):
    class Raising(FakeChain):
        def set_weights(self, **kw):
            raise RuntimeError("no weight delegate")
    state = State(str(tmp_path / "s"))
    v = Validator(Raising(), "w", 129, "http://gw", PUB, "OWNER", state, http=FakeHttp(doc()), clock_epoch=lambda: 10)
    assert v.step() == "set_weights_failed" and state.last_applied() == -1
