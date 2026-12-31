import json
import os
import subprocess
import tempfile
from types import SimpleNamespace

import pytest

from kitani_attest import gpu


NONCE = 'a1' * 32
EVIDENCE = [{'arch':'BLACKWELL', 'certificate':'fixture', 'evidence':'proof'}]


@pytest.fixture
def result(monkeypatch):
    response = {'result_code': 0, 'detached_eat': ['verified',{}], 'claims': []}
    monkeypatch.setenv('KITANI_DEVICE_HMAC_KEY','20'*32)
    # Non-Linux local tests supply an anonymous descriptor with equivalent lifetime.
    def descriptor(_):
        with tempfile.TemporaryFile() as f:
            return os.dup(f.fileno())
    monkeypatch.setattr(os, 'memfd_create', descriptor, raising=False)
    def submit(command, **kwargs):
        assert command[0] == '/usr/bin/nvattest'
        assert '--verifier=remote' in command and '--nonce='+NONCE in command
        assert kwargs['check'] and kwargs['timeout'] and 'KITANI_DEVICE_HMAC_KEY' not in kwargs['env']
        assert kwargs['stderr'] == subprocess.DEVNULL
        req = json.loads(os.pread(kwargs['pass_fds'][0], 65536, 0))
        assert req == [dict(EVIDENCE[0], nonce=NONCE)]
        return SimpleNamespace(stdout=json.dumps(response))
    monkeypatch.setattr(subprocess, 'run', submit)
    return response


@pytest.mark.parametrize('open_pilot', [True, False])
def test_every_required_claim_and_nonce(result, open_pilot):
    claims = json.loads(gpu.OPEN_DEVICE_POLICY if open_pilot else gpu.POLICY)['authorization-rules']['detached-claims']
    claims.update(eat_nonce=NONCE, ueid='123')
    result['claims'] = [claims]
    def verify():
        return gpu.NrasGpuVerifier().verify(EVIDENCE, NONCE, open_pilot=open_pilot)
    count, digest = verify()
    assert count == 1 and bool(digest) == open_pilot
    # The other policy is independently required and cannot be selected by the evidence.
    with pytest.raises(ValueError):
        gpu.NrasGpuVerifier().verify(EVIDENCE, NONCE, open_pilot=not open_pilot)
    for name in list(claims):
        if name == 'ueid':
            continue
        original = claims[name]
        claims[name] = 1 if original is True else 'wrong'
        with pytest.raises(ValueError):
            verify()
        claims[name] = original
    for k,bad in [('result_code',1), ('result_code',False), ('claims',[]), ('claims',[claims,claims]), ('detached_eat',None)]:
        original = result[k]
        result[k] = bad
        with pytest.raises(ValueError):
            verify()
        result[k] = original


def test_invalid_input_or_timeout_never_accepted(monkeypatch, result):
    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired('attest', 20)
    monkeypatch.setattr(subprocess,'run',timeout)
    verifier = gpu.NrasGpuVerifier()
    for items in [[],[{}],EVIDENCE*2,[dict(EVIDENCE[0],nonce='00'*32)]]:
        with pytest.raises(ValueError):
            verifier.verify(items, NONCE)
    with pytest.raises(subprocess.TimeoutExpired):
        verifier.verify(EVIDENCE, NONCE)
