"""Create a Kitani subnet on a subtensor localnet and register the test neurons. Prints JSON."""
import json
import sys
import tempfile
import time

import bittensor as bt
from bittensor_wallet import Keypair, Wallet

s = bt.Subtensor(sys.argv[1] if len(sys.argv) > 1 else "ws://127.0.0.1:9944")
path = tempfile.mkdtemp()


def wallet(name, cold, hot):
    w = Wallet(name=name, hotkey="h", path=path)
    ck = Keypair.create_from_uri(cold)
    w.set_coldkey(ck, encrypt=False, overwrite=True); w.set_coldkeypub(ck, overwrite=True)
    w.set_hotkey(Keypair.create_from_uri(hot), encrypt=False, overwrite=True)
    return w


def ok(r, what):
    good = getattr(r, "success", r)
    print(f"{what}: {'ok' if good else getattr(r, 'message', r)}", file=sys.stderr)
    return good


owner = wallet("owner", "//Alice", "//Owner")
before = s.get_total_subnets()
ok(s.register_subnet(owner), "register_subnet")
netuid = before
assert s.subnet_exists(netuid), "subnet not created"
ok(s.start_call(owner, netuid), "start_call")
for name, uri in (("bob", "//Bob"), ("charlie", "//Charlie")):
    ok(s.burned_register(wallet(name, "//Alice", uri), netuid), f"register {name}")
ok(s.add_stake(owner, netuid=netuid, hotkey_ss58=owner.hotkey.ss58_address, amount=bt.Balance.from_tao(1000)), "stake owner")
# Commit-reveal hides weights until a later epoch; off here so the test can read them back at once.
call = s.substrate.compose_call("AdminUtils", "sudo_set_commit_reveal_weights_enabled", {"netuid": netuid, "enabled": False})
for _ in range(120):  # refused inside the chain's protected weights window; retry until outside it
    r = s.substrate.submit_extrinsic(s.substrate.create_signed_extrinsic(call=call, keypair=owner.coldkey), wait_for_inclusion=True)
    if r.is_success or (r.error_message or {}).get("name") != "AdminActionProhibitedDuringWeightsWindow":
        break
    time.sleep(1)
ok(r.is_success and not s.commit_reveal_enabled(netuid), "disable commit-reveal")
meta = s.metagraph(netuid)
print(json.dumps({"netuid": netuid, "hotkeys": list(meta.hotkeys), "owner": owner.hotkey.ss58_address,
                  "wallet_path": path, "commit_reveal": bool(s.commit_reveal_enabled(netuid))}))
