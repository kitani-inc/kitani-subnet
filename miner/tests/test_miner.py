import hashlib
import json

from kitani_miner.main import hello_message, split_concurrency
from kitani_miner.tee import report_data


def test_split_concurrency():
    assert split_concurrency({"a": 8, "b": 3}, 2) == [{"a": 4, "b": 2}, {"a": 4, "b": 1}]
    assert split_concurrency({"a": 1}, 3) == [{"a": 1}, {"a": 1}, {"a": 1}]
    assert sum(d["a"] for d in split_concurrency({"a": 10}, 3)) == 10


def test_hello_message_matches_gateway_format():
    models = [{"id": "m/ü", "max_concurrency": 2}]
    digest = hashlib.sha256('[{"id":"m/ü","max_concurrency":2}]'.encode()).hexdigest()   # JSON.stringify output
    assert hello_message("n", "hk", "sk", models, "open") == f"kitani-subnet/v1/hello|n|hk|sk|{digest}|open"
    assert hello_message("n", "hk", "sk", models).endswith("|private")


def test_report_data_layout():
    rd = report_data("nonce", "key")
    assert len(rd) == 64 and rd[32:] == bytes(32)
    assert rd[:32] == hashlib.sha256(b"kitani-subnet/v1/attest|nonce|key").digest()


def test_tdx_quote_via_configfs_tsm(tmp_path, monkeypatch):
    # Simulate the kernel: writing inblob makes outblob available. Real configfs does this itself.
    import os
    from kitani_miner import tee
    real_mkdir = os.mkdir

    def fake_mkdir(path, *a):
        real_mkdir(path, *a)
        open(os.path.join(path, "provider"), "w").write("tdx_guest\n")
    monkeypatch.setattr(tee.os, "mkdir", fake_mkdir)
    real_rmdir = os.rmdir
    def configfs_rmdir(path):                               # configfs removes its generated files itself
        for name in os.listdir(path):
            os.unlink(os.path.join(path, name))
        real_rmdir(path)
    monkeypatch.setattr(tee.os, "rmdir", configfs_rmdir)
    real_open = open

    def fake_open(path, mode="r", *a, **k):
        f = real_open(path, mode, *a, **k)
        if path.endswith("inblob") and "w" in mode:
            orig = f.write
            def write(data):
                real_open(path.replace("inblob", "outblob"), "wb").write(b"QUOTE" + data)
                return orig(data)
            f.write = write
        return f
    monkeypatch.setattr("builtins.open", fake_open)
    data = report_data("n", "k")
    assert tee.tdx_quote(data, str(tmp_path)) == b"QUOTE" + data
    assert os.listdir(tmp_path) == []            # entry removed afterwards


def test_check_reports_missing_tee(tmp_path):
    from kitani_miner.check import checks
    results = {name: ok for name, ok, _ in checks("http://127.0.0.1:1", str(tmp_path / "nope"))}
    assert results["configfs-tsm present"] is False and results["TDX quote"] is False
    assert results["vLLM reachable"] is False


def test_upstream_model_alias_and_frames():
    import asyncio, json, httpx
    from kitani_miner.main import Miner
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, text='data: {"model":"GLM-5.3-Flash-Uncensored-NVFP4","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')

    m = Miner(None, "wss://x", "http://up", {"z-ai/glm-5.3-flash-uncensored": 4}, tee=False, tier="open",
              upstream_models={"z-ai/glm-5.3-flash-uncensored": "GLM-5.3-Flash-Uncensored-NVFP4"})
    frames = []

    async def send(f):
        frames.append(f)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            await m.serve(http, send, "s1", {"model": "z-ai/glm-5.3-flash-uncensored", "messages": []})
            await m.serve(http, send, "s2", {"model": "other/model", "messages": []})
    asyncio.run(go())
    assert seen["body"]["model"] == "other/model"   # unmapped ids pass through unchanged
    assert [f["type"] for f in frames if f["id"] == "s1"] == ["chunk", "done"]
    assert frames[0]["data"]["choices"][0]["delta"]["content"] == "hi"


def test_upstream_alias_is_sent_upstream():
    import asyncio, json, httpx
    from kitani_miner.main import Miner
    seen = []
    m = Miner(None, "wss://x", "http://up", {"qwen/qwen3.8-27b-uncensored": 4}, tee=False, tier="open",
              upstream_models={"qwen/qwen3.8-27b-uncensored": "Qwen3.8-27B-Uncensored-NVFP4"})

    def handler(request):
        seen.append(json.loads(request.content)["model"])
        return httpx.Response(200, text="data: [DONE]\n\n")

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            await m.serve(http, lambda f: asyncio.sleep(0), "s", {"model": "qwen/qwen3.8-27b-uncensored", "messages": []})
    asyncio.run(go())
    assert seen == ["Qwen3.8-27B-Uncensored-NVFP4"]


def test_gpu_class_is_normalised():
    from kitani_miner.main import gpu_class_of
    assert gpu_class_of("NVIDIA GeForce RTX 5090") == "rtx5090"
    assert gpu_class_of("NVIDIA B200") == "b200"
def test_release_version_and_update_notice(caplog):
    import asyncio
    import logging
    import pathlib
    import tomllib
    import websockets
    from kitani_miner.main import Miner, VERSION
    assert tomllib.loads((pathlib.Path(__file__).parents[1] / 'pyproject.toml').read_text())['project']['version'] == VERSION

    class Wallet:
        ss58_address = 'fixture'
        def sign(self, _):
            return bytes(64)

    async def run():
        async def gateway(ws):
            await ws.send(json.dumps(dict(type='challenge', nonce='test', open_tier=True,
                                          recommended_version='9.0.0', features=['drain'])))
            assert json.loads(await ws.recv())['version'] == VERSION
            await ws.send(json.dumps(dict(type='admit', models=['fixture'])))
            assert json.loads(await ws.recv()) == {'type': 'drain'}
            await ws.send(json.dumps(dict(type='draining', active=0)))

        async with websockets.serve(gateway, '127.0.0.1', 0) as server:
            port = server.sockets[0].getsockname()[1]
            miner = Miner(Wallet(), f'ws://127.0.0.1:{port}', 'http://localhost', {'fixture': 1}, tier='open')
            miner.drain_requested.set()
            await asyncio.wait_for(miner.run_once(), 5)
    with caplog.at_level(logging.INFO):
        asyncio.run(run())
    assert 'Miner update available: 9.0.0' in caplog.text
    assert 'draining: 0 active' in caplog.text
