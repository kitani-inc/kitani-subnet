"""Checking a gateway epoch result. Pure functions, no chain access, so every rule is unit-tested."""
from __future__ import annotations

import json
import math
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

PROTOCOL = "kitani-subnet/v1/epoch"


class Rejected(Exception):
    """The epoch must not be applied. The validator keeps its previous weights (fails closed)."""


@dataclass(frozen=True)
class Epoch:
    epoch: int
    weights: dict[str, float]


def check(doc: dict, pinned_pubkey_hex: str, netuid: int, last_applied: int, current_epoch: int, max_age: int = 3) -> Epoch:
    if not isinstance(doc, dict) or not isinstance(doc.get("payload"), str) or not isinstance(doc.get("signature"), str):
        raise Rejected("malformed")
    # The pinned key is the trust anchor. A public key served alongside the payload is ignored.
    try:
        Ed25519PublicKey.from_public_bytes(bytes.fromhex(pinned_pubkey_hex)).verify(
            bytes.fromhex(doc["signature"]), doc["payload"].encode())
    except (InvalidSignature, ValueError):
        raise Rejected("bad_signature")
    p = json.loads(doc["payload"])
    if p.get("protocol") != PROTOCOL:
        raise Rejected("wrong_protocol")
    if p.get("netuid") != netuid:
        raise Rejected("wrong_netuid")
    epoch = p.get("epoch")
    if not isinstance(epoch, int) or epoch <= last_applied:
        raise Rejected("replayed_or_old")
    if epoch > current_epoch:
        raise Rejected("from_the_future")
    if current_epoch - epoch > max_age:
        raise Rejected("stale")
    weights: dict[str, float] = {}
    for w in p.get("weights") or []:
        h, v = w.get("hotkey"), w.get("weight")
        if not isinstance(h, str) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0 or h in weights:
            raise Rejected("bad_weight")
        weights[h] = float(v)
    if not weights or abs(sum(weights.values()) - 1) > 1e-6:
        raise Rejected("weights_not_normalised")
    return Epoch(epoch, weights)


def to_uids(weights: dict[str, float], hotkey_to_uid: dict[str, int], owner_hotkey: str) -> tuple[list[int], list[float]]:
    """Map hotkeys to UIDs. Deregistered hotkeys' share is burned to the owner, never redistributed."""
    out: dict[int, float] = {}
    burned = 0.0
    for hotkey, w in weights.items():
        uid = hotkey_to_uid.get(hotkey)
        if uid is None:
            burned += w
        else:
            out[uid] = out.get(uid, 0.0) + w
    if burned:
        owner = hotkey_to_uid.get(owner_hotkey)
        if owner is None:
            raise Rejected("owner_not_registered")
        out[owner] = out.get(owner, 0.0) + burned
    uids = sorted(out)
    return uids, [out[u] for u in uids]
