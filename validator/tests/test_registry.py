from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from kitani_validator.registry import Registry


def test_uid_snapshot_handles_zero_reassignment_and_staleness(monkeypatch):
    now = [1000]
    monkeypatch.setattr("kitani_validator.registry.time.time", lambda: now[0])
    chain = Mock()
    chain.subnets.metagraph.side_effect = [
        SimpleNamespace(hotkeys=["first", "other"], coldkeys=["owner", "owner"], uids=[7, 0]),
        SimpleNamespace(neurons=[SimpleNamespace(hotkey="replacement", coldkey="owner", uid=7),
                                 SimpleNamespace(hotkey="other", coldkey="owner", uid=0)]),
    ]
    registry = Registry(chain, 132)
    registry.sync()
    assert registry.view.uids == {"first": 7, "other": 0}
    registry.sync()
    assert registry.view.uids == {"replacement": 7, "other": 0}
    assert registry.view.wallet_miners["owner"] == [{"hotkey": "replacement", "uid": 7}, {"hotkey": "other", "uid": 0}]
    assert registry.view.registration("first") == {"registered": False}
    assert registry.view.registration("other") == {"registered": True, "owner": "owner"}
    now[0] += 600
    assert not registry.view.fresh()
    assert registry.view.registration("other") == {"registered": False}


def test_registration_and_ownership_publish_together_from_chain():
    chain = Mock()
    chain.subnets.metagraph.side_effect = [
        SimpleNamespace(hotkeys=["a", "b"], coldkeys=["c1", "c1"], uids=[0, 1], block=10),
        SimpleNamespace(hotkeys=["a", "b"], coldkeys=["c2", None], uids=[0, 1], block=11),
        SimpleNamespace(hotkeys=["a"], coldkeys=["c2"], uids=[0], block=12),
    ]
    reg = Registry(chain, 132)
    assert reg.view.registration("a") == {"registered": False}
    reg.sync()
    first = reg.view
    assert first.registration("a") == first.registration("b") == {"registered": True, "owner": "c1"}
    with pytest.raises(ValueError):
        reg.sync()
    assert reg.view is first
    reg.sync()
    assert reg.view.registration("a") == {"registered": True, "owner": "c2"}
    assert reg.view.registration("b") == {"registered": False}
    assert first.registration("a") == {"registered": True, "owner": "c1"}
