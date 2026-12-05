"""Kitani v1 CUDA capacity trial. CUDA is initialized only for a negotiated trial."""
from __future__ import annotations

import asyncio
import base64
import ctypes as ct
from ctypes.util import find_library
import logging
import os
from pathlib import Path
import re
import threading
import time
from urllib.parse import urlsplit

log = logging.getLogger("kitani-miner")
DIMENSION = 2048
BATCH = 48
SUPPORTED_BATCHES = (32, 48, 64)
COMPONENTS_PER_GEMM = 8
LANES_PER_DEVICE = 2
MAX_PRODUCTS = 128
WORK_MS = 3000
COOLDOWN_S = 60
OPENING_TTL_S = 22
PROOF_MEMORY_LIMIT = 1152 * 1024**2
_compile_lock = threading.Lock()
_compiled = {}


def devices_arg(value):
    if not isinstance(value, str) or not re.fullmatch(r"(0|[1-9]\d?)(,(0|[1-9]\d?))*", value):
        raise ValueError("expected comma-separated visible CUDA indices")
    devices = tuple(map(int, value.split(",")))
    if len(set(devices)) != len(devices) or len(devices) > 16:
        raise ValueError("expected one to sixteen distinct visible CUDA indices")
    return devices


def _cuda_mask_disabled(environ):
    return (environ.get("CUDA_VISIBLE_DEVICES", "enabled").strip() in {"", "-1"}
            or environ.get("NVIDIA_VISIBLE_DEVICES", "enabled").strip().lower() in {"", "none", "void"})


def _driver_device_count():
    # The driver enumerates the process's logical devices after applying CUDA_VISIBLE_DEVICES,
    # including UUID and MIG selections. This discovery step has no PyTorch dependency.
    driver = ct.CDLL("libcuda.so.1")
    _ok(driver.cuInit(0), "cuInit")
    count = ct.c_int()
    _ok(driver.cuDeviceGetCount(ct.byref(count)), "cuDeviceGetCount")
    return count.value


def _in_gpu_container():
    if (Path("/.dockerenv").exists() or Path("/run/.containerenv").exists()
            or Path("/var/run/secrets/kubernetes.io/serviceaccount").is_dir()):
        return True
    try:
        return bool(re.search(r"docker|kubepods|containerd|libpod|lxc", Path("/proc/self/cgroup").read_text()))
    except OSError:
        return False


def discover_devices():
    if _cuda_mask_disabled(os.environ):
        return ()
    count = _driver_device_count()
    if count <= 0:
        return ()
    if count > 1 and "CUDA_VISIBLE_DEVICES" not in os.environ and not _in_gpu_container():
        log.info("Multiple unassigned host GPUs visible; set CUDA_VISIBLE_DEVICES or --gpu-work-devices to assign them")
        return ()
    return tuple(range(min(count, 16)))


def release_worker(requested):
    """Available only in a full v0.2.5 installation, including the packaged kernels."""
    return Worker(devices_arg(requested) if requested is not None else None)


def permitted_gateway(url):
    parsed = urlsplit(url)
    return parsed.scheme == "wss" or (parsed.scheme == "ws" and parsed.hostname in {"127.0.0.1", "::1"})


def _host_free(proc=Path("/proc")):
    """Bound evidence by host availability and every effective ancestor cgroup limit."""
    try:
        available = next(int(line.split()[1]) * 1024 for line in (proc / "meminfo").read_text().splitlines()
                         if line.startswith("MemAvailable:"))
        memberships = {}
        for line in (proc / "self/cgroup").read_text().splitlines():
            _, controllers, group = line.split(":", 2)
            if not controllers or "memory" in controllers.split(","):
                memberships["cgroup" if controllers else "cgroup2"] = Path(group)
        found = False
        for line in (proc / "self/mountinfo").read_text().splitlines():
            topology, metadata = line.split(" - ", 1)
            family, _, options = metadata.split()[:3]
            if family not in memberships or (family == "cgroup" and "memory" not in options.split(",")):
                continue
            fields = topology.split()
            def unescape(path):
                return Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), path))
            mount_root, mount_point = unescape(fields[3]), unescape(fields[4])
            group = memberships[family]
            if not group.is_absolute() or ".." in group.parts:
                return 0
            relative = group.relative_to(mount_root) if group.is_relative_to(mount_root) else group.relative_to("/")
            current = mount_point / relative
            maximum, usage = (("memory.max", "memory.current") if family == "cgroup2"
                              else ("memory.limit_in_bytes", "memory.usage_in_bytes"))
            while True:
                # The root of a unified hierarchy may have no memory controller files. Children can
                # also inherit a limit from an ancestor without exposing their own memory.max.
                if not current.is_dir():
                    return 0
                limit_path = current / maximum
                if limit_path.is_file():
                    found = True
                    limit = limit_path.read_text().strip()
                    if limit != "max":
                        remaining = int(limit) - int((current / usage).read_text())
                        available = min(available, max(0, remaining))
                if current == mount_point:
                    # memory.max is absent by design at the *global* unified root. A namespaced
                    # rental can also call its delegated subtree "/". Linux UAPI nsfs.h fixes
                    # CGROUP_NS_INIT_INO at 0xEFFFFFFB; require that namespace before using RAM.
                    if (family == "cgroup2" and group == mount_root == Path("/") and not limit_path.exists()
                            and os.readlink(proc / "self/ns/cgroup") == f"cgroup:[{0xEFFFFFFB}]"
                            and "memory" in (mount_point / "cgroup.controllers").read_text().split()):
                        found = True
                    break
                current = current.parent
        return available if found else 0
    except (OSError, ValueError, StopIteration, IndexError):
        return 0


def _ok(status, operation):
    if status:
        raise RuntimeError(f"{operation} failed with CUDA status {status}")


def _compile(torch, arch):
    """Compile trusted, packaged CUDA code with the runtime compiler bundled with CUDA."""
    with _compile_lock:
        if arch in _compiled:
            return _compiled[arch]
        site = Path(torch.__file__).resolve().parent.parent
        candidates = [find_library("nvrtc"), "libnvrtc.so"]
        for folder in (site / "nvidia/cuda_nvrtc/lib", site / "nvidia/cu13/lib",
                       site / "torch/lib", Path("/usr/local/cuda/lib64")):
            candidates.extend(str(p) for p in sorted(folder.glob("libnvrtc.so*")))
        for path in filter(None, candidates):
            try:
                rtc = ct.CDLL(path)
                break
            except OSError:
                continue
        else:
            raise RuntimeError("CUDA NVRTC library unavailable")
        source = Path(__file__).with_suffix(".cu").read_bytes()
        program = ct.c_void_p()
        _ok(rtc.nvrtcCreateProgram(ct.byref(program), source, b"gpu_work.cu", 0, None, None), "nvrtcCreateProgram")
        try:
            flags = (ct.c_char_p * 1)(f"--gpu-architecture=compute_{arch[0]}{arch[1]}".encode())
            _ok(rtc.nvrtcCompileProgram(program, len(flags), flags), "nvrtcCompileProgram")
            size = ct.c_size_t()
            _ok(rtc.nvrtcGetPTXSize(program, ct.byref(size)), "nvrtcGetPTXSize")
            ptx = ct.create_string_buffer(size.value)
            _ok(rtc.nvrtcGetPTX(program, ptx), "nvrtcGetPTX")
            _compiled[arch] = ptx
        finally:
            rtc.nvrtcDestroyProgram(ct.byref(program))
        return ptx


class _CudaDevice:
    def __init__(self, torch, device):
        self.torch, self.device = torch, device
        with torch.cuda.device(device):
            self.stream = torch.cuda.Stream(device=device, priority=0)
            self.driver = ct.CDLL("libcuda.so.1")
            self.module = ct.c_void_p()
            ptx = _compile(torch, torch.cuda.get_device_capability(device))
            _ok(self.driver.cuModuleLoadData(ct.byref(self.module), ptx), "cuModuleLoadData")
            self.functions = {}
            try:
                for name in ["operands", "hashes"]:
                    fn = ct.c_void_p()
                    _ok(self.driver.cuModuleGetFunction(ct.byref(fn), self.module, name.encode()), "cuModuleGetFunction")
                    self.functions[name] = fn
            except Exception:
                self.driver.cuModuleUnload(self.module)
                raise

    def close(self):
        with self.torch.cuda.device(self.device):
            try:
                self.stream.synchronize()
            finally:
                _ok(self.driver.cuModuleUnload(self.module), "cuModuleUnload")

    def launch(self, name, count, *params):
        argv = (ct.c_void_p * len(params))(*(ct.addressof(p) for p in params))
        _ok(self.driver.cuLaunchKernel(self.functions[name], (count+63)//64, 1, 1, 64, 1, 1, 0,
                                      ct.c_void_p(self.stream.cuda_stream), argv, None), name)

    def product(self, nonce, index, dim=DIMENSION, *, batch=BATCH, stop=None):
        t = self.torch
        with t.cuda.device(self.device), t.cuda.stream(self.stream), t.inference_mode():
            dev = f"cuda:{self.device}"
            # The model server may allocate concurrently. OOM aborts this diagnostic.
            if t.cuda.mem_get_info(self.device)[0] < 256 * 1024**2:
                raise RuntimeError("insufficient free GPU memory")
            seed = t.tensor(list(nonce), device=dev, dtype=t.uint8)
            group = COMPONENTS_PER_GEMM
            a = t.empty((dim, group*dim), device=dev, dtype=t.int8)
            b = t.empty((group*dim, dim), device=dev, dtype=t.int8)
            total = t.zeros((dim, dim), device=dev, dtype=t.int32)
            ptr = ct.c_void_p
            for j in range(0, batch, group):
                if stop is not None and stop.is_set():
                    return None
                self.launch("operands", 2*group*dim, ptr(seed.data_ptr()), ct.c_uint(index*batch+j),
                            ct.c_int(dim), ct.c_int(group), ptr(a.data_ptr()), ptr(b.data_ptr()))
                total.add_(t._int_mm(a, b))
                # Queue at most one eight-component GEMM per lane so traffic can interrupt work.
                self.stream.synchronize()
            if stop is not None and stop.is_set():
                return None
            # Hash the low 16 bits, in little-endian row order, after exact int32 accumulation.
            c = total.to(t.int16)
            tree = t.empty((2*dim, 32), device=dev, dtype=t.uint8)
            self.launch("hashes", dim, ptr(c.data_ptr()), ct.c_int(2*dim),
                        ptr(tree.data_ptr()+32*dim), ct.c_int(dim))
            nodes = dim
            while nodes > 1:
                parents = nodes // 2
                self.launch("hashes", parents, ptr(tree.data_ptr()+32*nodes), ct.c_int(64),
                            ptr(tree.data_ptr()+32*parents), ct.c_int(parents))
                nodes = parents
            # Device-to-host copies finish inside the measured window. CUDA tensors never escape.
            rows = c.cpu().numpy().astype("<i2", copy=False).tobytes()
            nodes = tree.cpu().numpy().tobytes()
            return rows, nodes


def _valid_challenge(frame):
    return (isinstance(frame, dict) and frame.get("type") == "gpu_work_challenge"
            and type(frame.get("v")) is int and frame["v"] == 1
            and isinstance(frame.get("nonce"), str) and re.fullmatch("[0-9a-f]{64}", frame["nonce"])
            and type(frame.get("batch")) is int and frame["batch"] in SUPPORTED_BATCHES
            and all(type(frame.get(key)) is int and frame[key] == value for key, value in
                    [("dimension", DIMENSION), ("work_ms", WORK_MS), ("max_products", MAX_PRODUCTS)]))


class Worker:
    """One worker per miner process, shared across its configured gateway connections."""
    def __init__(self, devices=None):
        if devices is not None and (not devices or len(devices) > 16 or len(set(devices)) != len(devices)
                                    or any(type(i) is not int or not 0 <= i <= 99 for i in devices)):
            raise ValueError("expected distinct visible CUDA device indices")
        self.requested_devices = None if devices is None else tuple(devices)
        self.devices = self.requested_devices or ()
        self.warmup = None
        self.retry_after = 0.
        self.backends = []
        self.ready = False
        self.busy = False
        self.stop = None
        self.drained = None
        self.wakeup = None
        self.nonce = None
        self.products = []
        self.next_start = 0.
        self.expiry = None
        self.idle = lambda: True

    async def ensure_ready(self, timeout=8.):
        if self.ready:
            return True
        if not self.idle():
            return False
        if self.warmup is None or (self.warmup.done() and time.monotonic() >= self.retry_after):
            self.retry_after = time.monotonic() + COOLDOWN_S
            self.warmup = asyncio.create_task(self.prepare())
        # Driver startup can be slow. Normal admission proceeds even if warming continues.
        await asyncio.wait((self.warmup,), timeout=timeout)
        return self.ready

    async def prepare(self):
        def close_lanes(lanes):
            for backend in reversed(lanes):
                try:
                    backend.close()
                except Exception:
                    log.warning("GPU work warmup cleanup failed")

        def warm():
            if _host_free() < 192 * 1024**2 or _cuda_mask_disabled(os.environ):
                return []
            indices = self.requested_devices if self.requested_devices is not None else discover_devices()
            if not indices:
                return []
            import torch
            if not torch.cuda.is_available():
                return []
            backends = []
            for i in indices:
                lanes = []
                try:
                    if not self.idle():
                        close_lanes(backends)
                        return []
                    free, _ = torch.cuda.mem_get_info(i)
                    if free < 256 * 1024**2:
                        raise RuntimeError("insufficient free GPU memory")
                    count = LANES_PER_DEVICE if free >= 512*1024**2 else 1
                    lanes.extend(_CudaDevice(torch, i) for _ in range(count))
                    for backend in lanes:
                        backend.product(bytes(32), 0, dim=64)
                    backends.extend(lanes)
                except Exception as exc:
                    close_lanes(lanes)
                    if self.requested_devices is not None:
                        close_lanes(backends)
                        raise
                    log.info("Skipping CUDA device %d for GPU work: %s", i, type(exc).__name__)
            return backends

        try:
            self.backends = await asyncio.to_thread(warm)
            self.devices = tuple(dict.fromkeys(b.device for b in self.backends))
            self.ready = bool(self.backends)
            if self.ready:
                log.info("GPU work ready on %d assigned CUDA device(s)", len(self.devices))
        except Exception as exc:
            log.warning("GPU work trial unavailable: %s", exc)
        return self.ready

    def interrupt(self, nonce=None):
        if nonce is not None and self.nonce != nonce:
            return
        if self.stop:
            self.stop.set()
        if self.wakeup is not None and not self.wakeup.done():
            self.wakeup.set_result(None)
        self.products = []
        self.nonce = None
        if self.expiry:
            self.expiry.cancel()
            self.expiry = None

    async def commit(self, frame):
        started = time.monotonic()
        if (not _valid_challenge(frame) or not self.ready or self.busy or started < self.next_start
                or not self.idle()):
            return None
        self.interrupt()
        self.busy = True
        self.nonce = frame["nonce"]
        self.next_start = started + COOLDOWN_S
        stop = self.stop = threading.Event()
        nonce = bytes.fromhex(self.nonce)
        deadline = started + WORK_MS / 1000
        lock = threading.Lock()
        next_index = 0
        completed = {}
        proof_budget = min(PROOF_MEMORY_LIMIT, _host_free() // 4)
        max_count = min(MAX_PRODUCTS, proof_budget // (2*DIMENSION**2 + 64*DIMENSION))

        def run(backend):
            nonlocal next_index
            try:
                while not stop.is_set() and time.monotonic() < deadline:
                    with lock:
                        if next_index >= max_count:
                            break
                        index = next_index
                        next_index += 1
                    if _host_free() < 192 * 1024**2:
                        break
                    result = backend.product(nonce, index, batch=frame["batch"], stop=stop)
                    with lock:
                        if result is not None and not stop.is_set() and time.monotonic() <= deadline:
                            completed[index] = result
            except Exception:
                stop.set()
                raise

        loop = asyncio.get_running_loop()
        wakeup = self.wakeup = loop.create_future()
        drained = asyncio.gather(*(asyncio.to_thread(run, b) for b in self.backends), return_exceptions=True)

        async def release_scratch():
            try:
                await drained
                if self.backends and isinstance(self.backends[0], _CudaDevice):
                    # vLLM is a separate process and cannot reuse this allocator's cached scratch.
                    await asyncio.to_thread(self.backends[0].torch.cuda.empty_cache)
            except Exception as exc:
                log.warning("GPU work cleanup unavailable: %s", type(exc).__name__)
            finally:
                self.busy = False

        self.drained = asyncio.create_task(release_scratch())
        try:
            # Publish on the gateway's clock even if the last submitted GPU operation is still in flight.
            await asyncio.wait((drained, wakeup), timeout=max(0., deadline-time.monotonic()),
                               return_when=asyncio.FIRST_COMPLETED)
            if self.nonce != frame["nonce"] or stop.is_set() or not self.idle():
                return None
            with lock:
                stop.set()
                products = []
                while len(products) in completed:
                    products.append(completed.pop(len(products)))
                completed.clear()
            if not products:
                return None
            self.products = products
            self.expiry = loop.call_later(OPENING_TTL_S, self.interrupt, self.nonce)
            return {"type":"gpu_work_commit", "nonce":self.nonce, "roots":[t[32:64].hex() for _, t in products]}
        finally:
            stop.set()
            self.wakeup = None
            if not self.products:
                self.interrupt()

    async def close(self):
        if self.warmup is not None:
            await asyncio.shield(self.warmup)
        self.ready = False
        self.interrupt()
        if self.drained is not None:
            await asyncio.shield(self.drained)
        def release():
            for backend in self.backends:
                backend.close()
            if self.backends:
                self.backends[0].torch.cuda.empty_cache()
        await asyncio.to_thread(release)
        self.backends = []

    def open_rows(self, frame):
        if not self.products or frame.get("type") != "gpu_work_open" or frame.get("nonce") != self.nonce:
            return
        requests = frame.get("rows")
        if (not isinstance(requests, list) or len(requests) != len(self.products) or
                any(not isinstance(pair, list) or len(pair) != 2 or pair[0] == pair[1]
                    or any(type(r) is not int or not 0 <= r < DIMENSION for r in pair) for pair in requests)):
            return
        nonce = self.nonce
        try:
            for index, pair in enumerate(requests):
                if self.nonce != nonce:
                    return
                data, tree = self.products[index]
                for row in pair:
                    if self.nonce != nonce:
                        return
                    node = DIMENSION + row
                    path = []
                    while node > 1:
                        offset = (node ^ 1)*32
                        path.append(tree[offset:offset+32].hex())
                        node //= 2
                    start = 2*DIMENSION*row
                    yield {"type":"gpu_work_row", "nonce":nonce, "product":index, "row":row,
                           "data":base64.b64encode(data[start:start+2*DIMENSION]).decode("ascii"), "path":path}
        finally:
            self.interrupt(nonce)


class Session:
    """Only the websocket that received a commitment can request its openings."""
    def __init__(self, worker, send):
        self.worker = worker
        self.send = send
        self.nonce = None
        self.task = None
        self.enabled = False

    async def _commit(self, frame):
        nonce = frame["nonce"]
        if self.nonce != nonce:
            return
        response = await self.worker.commit(frame)
        if self.nonce == nonce:
            await self.send(response or {"type":"gpu_work_unavailable", "nonce":nonce})

    async def _open(self, frame):
        sent = False
        for row in self.worker.open_rows(frame):
            if self.nonce != frame["nonce"]:
                return
            sent = True
            await self.send(row)
        if not sent and self.nonce == frame["nonce"]:
            await self.send({"type":"gpu_work_unavailable", "nonce":self.nonce})

    def _start(self, coroutine):
        self.task = asyncio.create_task(coroutine)
        # A websocket can close while a background task is sending a result.
        self.task.add_done_callback(lambda t: None if t.cancelled() else t.exception())

    async def handle(self, frame):
        if not self.enabled:
            return
        kind, nonce = frame.get("type"), frame.get("nonce")
        if kind == "gpu_work_cancel":
            if nonce is not None and nonce == self.nonce:
                self.worker.interrupt(nonce)
                self.nonce = None
            return
        if kind == "gpu_work_challenge" and _valid_challenge(frame):
            if (self.task is not None and not self.task.done()) or self.worker.busy or self.worker.nonce is not None or not self.worker.idle():
                await self.send({"type":"gpu_work_unavailable", "nonce":nonce})
                return
            self.nonce = nonce
            self._start(self._commit(frame))
        elif kind == "gpu_work_open" and nonce is not None and nonce == self.nonce:
            if self.task is None or self.task.done():
                self._start(self._open(frame))

    async def close(self):
        if self.nonce is not None:
            self.worker.interrupt(self.nonce)
            self.nonce = None
        if self.task is not None:
            await asyncio.gather(self.task, return_exceptions=True)
