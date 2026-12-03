"""Run one validator step against the gateway on the localnet and print the on-chain weights."""
import json
import sys
import time

import bittensor as bt
from bittensor_wallet import Wallet

sys.path.insert(0, sys.argv[1])
from kitani_validator.main import Validator  # noqa: E402
from kitani_validator.state import State  # noqa: E402

cfg = json.loads(sys.argv[2]); gateway, pubkey, epoch_blocks = sys.argv[3], sys.argv[4], int(sys.argv[5])
s = bt.Subtensor("ws://127.0.0.1:9944")
w = Wallet(name="owner", hotkey="h", path=cfg["wallet_path"])
v = Validator(s, w, cfg["netuid"], gateway, pubkey, cfg["owner"], State(cfg["wallet_path"] + "/state.json"), epoch_blocks=epoch_blocks)
for _ in range(6):
    r = v.step(); print("step:", r, flush=True)
    if r.startswith("applied"):
        break
    time.sleep(15)
time.sleep(5)
uids = {h: i for i, h in enumerate(s.metagraph(cfg["netuid"]).hotkeys)}
w = s.weights(cfg["netuid"])
print("chain weights:", json.dumps(w), "uids:", json.dumps(uids))
bob, owner = uids[cfg["hotkeys"][1]], uids[cfg["owner"]]
row = dict(w).get(owner, [])
assert row and [u for u, _ in row] == [bob], "expected the validator's weights to go entirely to the honest miner"
print("PASS  validator set weights on chain from the signed epoch: all weight to the honest miner (uid %d)" % bob)
r = v.step(); assert r == "up_to_date", r
print("PASS  same epoch is not re-applied")
