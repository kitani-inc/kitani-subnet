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


def test_private_owner_snapshot_reports_its_subnet_and_refuses_stale_evidence(monkeypatch):
    import json
    from http.server import ThreadingHTTPServer
    from threading import Thread
    from urllib.error import HTTPError
    from urllib.request import urlopen

    from kitani_validator.registry import handler

    now = [1000]
    monkeypatch.setattr("kitani_validator.registry.time.time", lambda: now[0])
    reg = Registry(Mock(), 132)
    reg.subtensor.subnets.metagraph.return_value = SimpleNamespace(
        hotkeys=["hot"], coldkeys=["cold"], uids=[0], block=10,
    )
    with ThreadingHTTPServer(("127.0.0.1", 0), handler(reg)) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        url = f"http://127.0.0.1:{server.server_port}/v1/"
        try:
            with pytest.raises(HTTPError) as err:
                urlopen(url + "owners")
            assert err.value.code == 503
            reg.sync()
            with urlopen(url + "owners") as res:
                assert json.load(res) == {"owners": {"hot": "cold"}, "uids": {"hot": 0}, "block": 10, "netuid": 132, "synced_at": now[0]}
            now[0] += 600
            reg.sync()  # A stuck chain head must not become fresh solely because the RPC answered.
            for path in ("owners", "registered/hot"):
                with pytest.raises(HTTPError) as err:
                    urlopen(url + path)
                assert err.value.code == 503
        finally:
            server.shutdown()
            worker.join()


def test_sync_watchdog_cancels_on_success_and_error(monkeypatch):
    from kitani_validator import registry
    timer = Mock()
    monkeypatch.setattr(registry.threading, "Timer", timer)
    reg = Mock()
    registry._bounded_sync(reg)
    timer.assert_called_once_with(240, registry._restart_stalled_registry)
    timer.return_value.start.assert_called_once()
    timer.return_value.cancel.assert_called_once()
    reg.sync.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        registry._bounded_sync(reg)
    assert timer.return_value.cancel.call_count == 2


def test_stalled_refresh_exits_for_supervised_restart(monkeypatch):
    from kitani_validator import registry
    exit_process = Mock()
    monkeypatch.setattr(registry.os, "_exit", exit_process)
    registry._restart_stalled_registry()
    exit_process.assert_called_once_with(1)
