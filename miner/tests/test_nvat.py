import json
import subprocess
from types import SimpleNamespace

import pytest

from kitani_miner.tee import gpu_evidence


def test_nvat_collector_checks_every_nonce(monkeypatch):
    nonce = 'ad'*32
    item = dict(arch='HOPPER', certificate='test', evidence='test')
    report = dict(result_code=0, evidences=[dict(item,nonce=nonce)])
    def run(command, **kwargs):
        assert '--gpu-evidence-source=nvml' in command
        assert f'--nonce={nonce}' in command and kwargs['check']
        return SimpleNamespace(stdout=json.dumps(report))
    monkeypatch.setattr(subprocess, 'run', run)
    assert gpu_evidence(nonce) == [item]
    report['evidences'].append(dict(item,nonce='00'*32))
    with pytest.raises(ValueError):
        gpu_evidence(nonce)
    report['result_code'] = 1
    with pytest.raises(RuntimeError):
        gpu_evidence(nonce)
