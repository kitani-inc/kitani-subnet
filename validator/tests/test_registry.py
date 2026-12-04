from types import SimpleNamespace
from unittest.mock import Mock

from kitani_validator.registry import Registry


def test_uid_snapshot_handles_zero_reassignment_and_staleness():
    chain = Mock()
    chain.subnets.metagraph.side_effect = [
        SimpleNamespace(hotkeys=["first", "other"], coldkeys=["owner", "owner"], uids=[7, 0]),
        SimpleNamespace(neurons=[SimpleNamespace(hotkey="replacement", coldkey="owner", uid=7),
                                 SimpleNamespace(hotkey="other", coldkey="owner", uid=0)]),
    ]
    registry = Registry(chain, 132)
    registry.sync()
    assert registry.current_uids() == {"first": 7, "other": 0}
    registry.sync()
    assert registry.current_uids() == {"replacement": 7, "other": 0}
    assert registry.wallet_miners["owner"] == [{"hotkey": "replacement", "uid": 7}, {"hotkey": "other", "uid": 0}]
    assert not registry.registered("first")
    registry.synced_at -= 601
    assert registry.current_uids() == {}
    assert not registry.registered("other")
