import json
import pathlib

from kitani_attest.measure import main, measurements
from kitani_attest.verifier import Allowlist

from test_verifier import IMAGE, QUOTE, make, RD, nonce

S = pathlib.Path(__file__).parent / "samples"


def test_measurements_match_verified_report():
    assert measurements(QUOTE) == {k: IMAGE[k] for k in ("mr_td", "rt_mr0", "rt_mr1", "rt_mr2")}


def test_cli_entry_feeds_the_allowlist(tmp_path, capsys):
    (tmp_path / "q.hex").write_text(QUOTE.hex())
    assert main([str(tmp_path / "q.hex"), "--name", "release-1"]) == 0
    entry = json.loads(capsys.readouterr().out)
    assert entry["name"] == "release-1"
    # The captured entry admits a quote from that image.
    v = make(images=[entry])
    assert v.verify(QUOTE.hex(), nonce(), RD).measurements["image"] == "release-1"
    assert Allowlist([entry]).match(entry) == "release-1"


def test_rejects_sgx(tmp_path, capsys):
    assert main([str(S / "sgx_quote"), "--name", "x"]) == 1
    assert "not a TDX quote" in capsys.readouterr().err
