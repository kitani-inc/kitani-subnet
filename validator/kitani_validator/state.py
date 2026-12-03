import json
import os
import tempfile


class State:
    """Last applied epoch, persisted atomically so a restart can never re-apply an old result."""

    def __init__(self, path: str):
        self.path = path

    def last_applied(self) -> int:
        try:
            with open(self.path) as f:
                return int(json.load(f)["last_applied"])
        except FileNotFoundError:
            return -1

    def save(self, epoch: int) -> None:
        d = os.path.dirname(os.path.abspath(self.path))
        os.makedirs(d, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=d)
        with os.fdopen(fd, "w") as f:
            json.dump({"last_applied": epoch}, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)
