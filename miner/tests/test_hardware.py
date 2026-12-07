import pytest

from kitani_miner.hardware import registration, registration_message

UUID = "GPU-0a1b2c3d-0000-1111-2222-333344445555"
# The same literal is asserted against the gateway's registrationMessage in gateway/tests/hardware.test.ts.
EXPECTED = f"kitani-subnet/v1/hardware|5Hk|203.0.113.7|2222|kitani|8000|{UUID}|1765000000000"


class FakeKeypair:
    ss58_address = "5Hk"

    def __init__(self):
        self.signed = []

    def sign(self, data: bytes) -> bytes:
        self.signed.append(data)
        return bytes(range(64))


def test_message_matches_gateway_format():
    assert registration_message("5Hk", "203.0.113.7", 2222, "kitani", 8000, [UUID], 1765000000000) == EXPECTED
    assert registration_message("5Hk", "h", 22, "u", None, [], 1) == "kitani-subnet/v1/hardware|5Hk|h|22|u|||1"


def test_registration_signs_every_field_with_the_hotkey():
    kp = FakeKeypair()
    body = registration(kp, "203.0.113.7", 2222, "kitani", 8000, [UUID], now_ms=1765000000000)
    assert kp.signed == [EXPECTED.encode()]
    assert body["signature"] == "0x" + bytes(range(64)).hex()
    assert body["hotkey"] == "5Hk" and body["issued_at"] == 1765000000000


def test_root_and_bad_uuids_are_refused():
    with pytest.raises(ValueError):
        registration(FakeKeypair(), "h", 22, "root", None, [])
    with pytest.raises(ValueError):
        registration(FakeKeypair(), "h", 22, "u", None, ["GPU-1"])
