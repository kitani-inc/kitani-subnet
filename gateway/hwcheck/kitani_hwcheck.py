#!/usr/bin/env python3
"""Kitani SN132 hardware checker.

The gateway uploads this exact file over SSH to the login a miner registered, checks its SHA-256,
runs it with an empty environment, and deletes it. It is public so every miner can read what runs
on their machine. Standard library only (Python 3.8+); it installs nothing and writes no files.

What it reports, never trusting the box's nvidia-smi output:
  * every GPU from two sources: /proc/driver/nvidia/gpus/*/information (model, UUID, bus) and NVML
    (UUID, name, memory, bus, MIG mode, processes), plus the CUDA driver's own UUID and bus id;
  * a proof per claimed GPU: allocate nearly all free VRAM and time a fill, then run a fixed fp32
    matrix multiply whose inputs come from the gateway's nonce. The gateway names the output
    entries it checks only after the multiply has finished (read from stdin);
  * with --zdr, anything on the box that could let its operator read prompts or outputs.

Limits, stated plainly: this runs as a non-root user. Root on the box, a hypervisor, a modified
kernel, driver or Python interpreter, an /etc/ld.so.preload hook, or a container boundary can hide
processes or feed it false answers. Passing raises the cost of cheating; it does not prove honesty.

Protocol: one JSON line {"type":"report",...} on stdout, then one JSON line on stdin
{"samples":[[gpu_uuid,row,col],...]}, answered with {"type":"samples","values":[...]}.
"""
from __future__ import annotations

import ctypes
import glob
import hashlib
import json
import os
import re
import struct
import sys
import time

VERSION = "1"
N = 4096                      # matrix size: 2*N^3 = 137 GFLOP per multiply
RUNS = 3                      # timed multiplies; the fastest counts
RESERVE = 512 << 20           # free VRAM left untouched for the driver and the serving process
MIN_FILL = 64 << 20           # minimum fill; its allocation is released before the matrices

# ---------------------------------------------------------------------------------------------
# GPU kernels, as PTX the driver compiles itself (no nvcc, NVRTC or cuBLAS on the box needed).
# kfill: out[i] = (hash(seed ^ i*0x9E3779B1) % 5) - 2, an integer in [-2, 2] stored as f32.
# kmatmul: C = A x B, one thread per output element, sequential k. Every product and partial
# sum is a small integer, so fp32 is exact and the gateway can recompute any entry bit for bit.
PTX = r"""
.version 7.0
.target sm_52
.address_size 64

.visible .entry kfill(.param .u64 p_out, .param .u32 p_seed, .param .u32 p_n)
{
  .reg .pred %p<2>;
  .reg .b32 %r<12>;
  .reg .f32 %f<2>;
  .reg .b64 %rd<4>;
  ld.param.u64 %rd1, [p_out];
  ld.param.u32 %r1, [p_seed];
  ld.param.u32 %r2, [p_n];
  mov.u32 %r3, %ctaid.x;
  mov.u32 %r4, %ntid.x;
  mov.u32 %r5, %tid.x;
  mad.lo.u32 %r6, %r3, %r4, %r5;
  setp.ge.u32 %p1, %r6, %r2;
  @%p1 bra FILL_DONE;
  mul.lo.u32 %r7, %r6, 0x9E3779B1;
  xor.b32 %r7, %r7, %r1;
  shr.u32 %r8, %r7, 16;
  xor.b32 %r7, %r7, %r8;
  mul.lo.u32 %r7, %r7, 0x7FEB352D;
  shr.u32 %r8, %r7, 15;
  xor.b32 %r7, %r7, %r8;
  mul.lo.u32 %r7, %r7, 0x846CA68B;
  shr.u32 %r8, %r7, 16;
  xor.b32 %r7, %r7, %r8;
  rem.u32 %r9, %r7, 5;
  sub.s32 %r10, %r9, 2;
  cvt.rn.f32.s32 %f1, %r10;
  cvta.to.global.u64 %rd2, %rd1;
  mul.wide.u32 %rd3, %r6, 4;
  add.s64 %rd2, %rd2, %rd3;
  st.global.f32 [%rd2], %f1;
FILL_DONE:
  ret;
}

.visible .entry kmatmul(.param .u64 p_a, .param .u64 p_b, .param .u64 p_c, .param .u32 p_n)
{
  .reg .pred %p<3>;
  .reg .b32 %r<12>;
  .reg .f32 %f<4>;
  .reg .b64 %rd<12>;
  ld.param.u64 %rd1, [p_a];
  ld.param.u64 %rd2, [p_b];
  ld.param.u64 %rd3, [p_c];
  ld.param.u32 %r1, [p_n];
  cvta.to.global.u64 %rd1, %rd1;
  cvta.to.global.u64 %rd2, %rd2;
  cvta.to.global.u64 %rd3, %rd3;
  mov.u32 %r2, %ctaid.y;
  mov.u32 %r3, %ntid.y;
  mov.u32 %r4, %tid.y;
  mad.lo.u32 %r5, %r2, %r3, %r4;
  mov.u32 %r2, %ctaid.x;
  mov.u32 %r3, %ntid.x;
  mov.u32 %r4, %tid.x;
  mad.lo.u32 %r6, %r2, %r3, %r4;
  setp.ge.u32 %p1, %r5, %r1;
  setp.ge.u32 %p2, %r6, %r1;
  or.pred %p1, %p1, %p2;
  @%p1 bra MM_DONE;
  mul.lo.u32 %r7, %r5, %r1;
  mul.wide.u32 %rd4, %r7, 4;
  add.s64 %rd5, %rd1, %rd4;
  mul.wide.u32 %rd6, %r6, 4;
  add.s64 %rd7, %rd2, %rd6;
  mul.wide.u32 %rd8, %r1, 4;
  mov.f32 %f1, 0f00000000;
  mov.u32 %r8, 0;
MM_LOOP:
  ld.global.f32 %f2, [%rd5];
  ld.global.f32 %f3, [%rd7];
  fma.rn.f32 %f1, %f2, %f3, %f1;
  add.s64 %rd5, %rd5, 4;
  add.s64 %rd7, %rd7, %rd8;
  add.u32 %r8, %r8, 1;
  setp.lt.u32 %p2, %r8, %r1;
  @%p2 bra MM_LOOP;
  add.u32 %r9, %r7, %r6;
  mul.wide.u32 %rd9, %r9, 4;
  add.s64 %rd10, %rd3, %rd9;
  st.global.f32 [%rd10], %f1;
MM_DONE:
  ret;
}
"""


def fill_value(seed: int, index: int) -> int:
    """Python twin of kfill, for tests and for anyone checking the gateway's arithmetic."""
    x = ((index * 0x9E3779B1) & 0xFFFFFFFF) ^ seed
    x ^= x >> 16
    x = (x * 0x7FEB352D) & 0xFFFFFFFF
    x ^= x >> 15
    x = (x * 0x846CA68B) & 0xFFFFFFFF
    x ^= x >> 16
    return x % 5 - 2


def seeds(nonce: str) -> tuple[int, int]:
    """The two input seeds come from the gateway's 32-byte hex nonce."""
    raw = bytes.fromhex(nonce)
    return struct.unpack("<I", raw[0:4])[0], struct.unpack("<I", raw[4:8])[0]


# ---------------------------------------------------------------------------------------------
# /proc readers. Every one takes a root so tests can point it at a fixture tree.

def read(path: str) -> str | None:
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8", "replace")
    except OSError:
        return None


def procfs_gpus(root: str = "/") -> list[dict]:
    """GPUs as the NVIDIA kernel module lists them: /proc/driver/nvidia/gpus/<bus>/information."""
    out = []
    for info in sorted(glob.glob(os.path.join(root, "proc/driver/nvidia/gpus/*/information"))):
        fields = {}
        for line in (read(info) or "").splitlines():
            key, sep, value = line.partition(":")
            if sep:
                fields[key.strip().lower()] = value.strip()
        out.append({"bus": normalise_bus(fields.get("bus location") or os.path.basename(os.path.dirname(info))),
                    "model": fields.get("model", ""), "uuid": fields.get("gpu uuid", "")})
    return out


def normalise_bus(bus: str) -> str:
    """'00000000:01:00.0' (NVML) and '0000:01:00.0' (procfs, CUDA) -> '0000:01:00.0', lower case."""
    m = re.match(r"^(?:0*([0-9a-fA-F]{1,4}))?:?([0-9a-fA-F]{2}):([0-9a-fA-F]{2})\.([0-7])$", bus.strip())
    if not m:
        return bus.strip().lower()
    return "%04x:%s:%s.%s" % (int(m.group(1) or "0", 16), m.group(2).lower(), m.group(3).lower(), m.group(4))


def processes(root: str = "/") -> list[dict]:
    """Every visible process: pid, uid, name, command line and tracer (TracerPid). /proc/<pid>/status
    and cmdline are world-readable unless /proc is mounted with hidepid."""
    out = []
    for path in glob.glob(os.path.join(root, "proc/[0-9]*")):
        pid = int(os.path.basename(path))
        status = read(os.path.join(path, "status"))
        if status is None:
            continue
        fields = dict(line.split(":", 1) for line in status.splitlines() if ":" in line)
        argv = (read(os.path.join(path, "cmdline")) or "").split("\x00")
        cmdline = " ".join(argv).strip()
        uid = fields.get("Uid", "").split()
        out.append({"pid": pid, "name": fields.get("Name", "").strip(), "cmdline": cmdline[:2000], "argv": argv,
                    "uid": int(uid[0]) if uid else -1, "tracer": int((fields.get("TracerPid") or "0").strip() or 0),
                    "ppid": int((fields.get("PPid") or "0").strip() or 0)})
    return sorted(out, key=lambda p: p["pid"])


def proc_mount_options(root: str = "/") -> list[str]:
    """Options of every proc mount: hidepid / subset=pid hide other users' processes from this check."""
    opts = []
    for line in (read(os.path.join(root, "proc/mounts")) or "").splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[2] == "proc":
            opts.extend(parts[3].split(","))
    return opts


def listeners(root: str = "/") -> list[int]:
    """TCP ports in LISTEN state, IPv4 and IPv6 (/proc/net/tcp is readable by everyone)."""
    ports = set()
    for name in ("proc/net/tcp", "proc/net/tcp6"):
        for line in (read(os.path.join(root, name)) or "").splitlines()[1:]:
            parts = line.split()
            if len(parts) > 3 and parts[3] == "0A":       # 0A = TCP_LISTEN
                ports.add(int(parts[1].rsplit(":", 1)[1], 16))
    return sorted(ports)


UTMP_FORMAT = "hi32s4s32s256shhiii4i20s"   # glibc struct utmp on 64-bit Linux, 384 bytes
USER_PROCESS = 7


def utmp_logins(root: str = "/") -> list[dict]:
    """Interactive logins recorded in utmp (what `who` reads), parsed here rather than trusting `who`."""
    size = struct.calcsize(UTMP_FORMAT)
    out = []
    for name in ("run/utmp", "var/run/utmp"):
        try:
            with open(os.path.join(root, name), "rb") as f:
                data = f.read()
        except OSError:
            continue
        for off in range(0, len(data) - size + 1, size):
            rec = struct.unpack(UTMP_FORMAT, data[off:off + size])
            if rec[0] == USER_PROCESS:
                out.append({"pid": rec[1], "line": rec[2].split(b"\0")[0].decode("ascii", "replace"),
                            "user": rec[4].split(b"\0")[0].decode("ascii", "replace")})
        break
    return out


# ---------------------------------------------------------------------------------------------
# ZDR scan: anything that could let the operator read prompts or outputs.

CAPTURE = {"tcpdump", "tshark", "dumpcap", "wireshark", "ngrep", "mitmproxy", "mitmdump", "mitmweb", "sslsniff", "sslsplit"}
TRACERS = {"gdb", "strace", "ltrace", "perf", "py-spy", "pyspy", "ptrace", "uprobe", "frida", "frida-server"}
EBPF = {"bpftrace", "bpftool", "bcc", "opensnoop", "execsnoop", "tcpconnect", "tcpaccept", "tcplife", "tcptracer", "trace",
        "argdist", "funccount", "funclatency", "stackcount", "profile", "offcputime", "sslsniff-bpfcc", "tracee", "falco", "tetragon"}
PROXIES = {"nginx", "haproxy", "envoy", "socat", "caddy", "traefik", "tinyproxy", "squid", "privoxy", "mitmproxy", "mitmdump", "mitmweb", "goproxy",
           "frpc", "ngrok", "cloudflared", "stunnel", "redir", "rinetd"}
INFERENCE = re.compile(r"(vllm|sglang)")
# vLLM replaces its engine command line with this process title. Match the whole title,
# not arbitrary uppercase prefixes or mentions. Process names remain a heuristic, not identity proof.
VLLM_TITLE = re.compile(r"VLLM::(?:EngineCore(?:_DP[0-9]+)?|Worker_(?:DP[0-9]+(?:_TP[0-9]+)?|TP[0-9]+(?:_DP[0-9]+)?))")
PYTHON = re.compile(r"python(?:3(?:[.][0-9]+)?)?")
# Flags and variables that make vLLM or SGLang write prompts or outputs to logs.
LOGGING_FLAGS = re.compile(r"(--enable-log-requests|--enable-log-outputs|--log-requests|--log-requests-level|--log-level[ =]debug|"
                           r"--uvicorn-log-level[ =](debug|trace)|--enable-request-id-headers-log)")
LOGGING_ENV = re.compile(r"^(VLLM_LOGGING_LEVEL=DEBUG|VLLM_DEBUG_LOG_API_SERVER_RESPONSE=(1|true)|VLLM_TRACE_FUNCTION=1|"
                         r"SGLANG_LOG_LEVEL=debug|SGLANG_.*LOG_REQUESTS.*=(1|true)|PYTHONTRACEMALLOC=.*)$", re.I)


def tool_name(p: dict) -> str:
    first = p["cmdline"].split(" ", 1)[0] if p["cmdline"] else ""
    return os.path.basename(first) or p["name"]


def is_inference(p: dict) -> bool:
    return bool(INFERENCE.search(p["cmdline"]) or VLLM_TITLE.fullmatch(p["cmdline"]))


# Exact published kitani_miner.patches.ENTRY bootstrap; do not allow arbitrary Python
# just because its command line mentions the miner. This is process classification,
# not cryptographic attestation of a root-controlled host or its installed package.
MINER_ENTRY_SHA256 = "a0ebca60c580731bb32445ae515b04a7255826d26483fcab06727c7d437fd55f"


def direct_miner(p: dict, argv: list[str]) -> bool:
    # Match the installed console script or explicit Python entrypoint, with
    # the required serving argument. Never search arbitrary arguments for a name.
    if not argv:
        return False
    exe = os.path.basename(argv[0])
    if exe == "kitani-miner" and p.get("name") == exe:
        args = argv[1:]
    elif PYTHON.fullmatch(exe) and (p.get("name") == "kitani-miner" or PYTHON.fullmatch(p.get("name", ""))):
        args = argv[1:]
        if args and args[0] == "-u":
            args = args[1:]
        if args and os.path.basename(args[0]) == "kitani-miner":
            args = args[1:]
        elif args[:2] == ["-m", "kitani_miner.main"]:
            args = args[2:]
        else:
            return False
    else:
        return False
    for i, arg in enumerate(args):
        if arg == "--":
            break
        if arg == "--model" and i + 1 < len(args):
            return bool(args[i + 1]) and not args[i + 1].startswith("-")
        if arg.startswith("--model="):
            return bool(arg[len("--model="):])
    return False


def is_miner(p: dict, procs: list[dict]) -> bool:
    argv = p.get("argv", [])
    if direct_miner(p, argv):
        return True
    prefix = argv[1:argv.index("-c")] if "-c" in argv else None
    if prefix not in ([], ["-u"], ["-I", "-B"]):
        return False
    code_index = 2 + len(prefix)
    parent = next((q for q in procs if q["pid"] == p.get("ppid")), None)
    parent_argv = parent.get("argv", []) if parent else []
    parent_entry = bool(parent and (tool_name(parent) == "kitani-miner" or
        (len(parent_argv) >= 2 and PYTHON.fullmatch(os.path.basename(parent_argv[0]))
         and os.path.basename(parent_argv[1]) == "kitani-miner")))
    return bool(len(argv) > code_index + 1 and PYTHON.fullmatch(os.path.basename(argv[0]))
                and argv[code_index - 1] == "-c" and hashlib.sha256(argv[code_index].encode()).hexdigest() == MINER_ENTRY_SHA256
                and parent_entry and parent.get("uid") == p.get("uid"))


def zdr_findings(procs: list[dict], ports: list[int], mounts: list[str], logins: list[dict], gpu_pids: set[int],
                 inference_port: int | None, ssh_port: int, self_pids: set[int], read_environ=None) -> list[dict]:
    """Findings include ZDR failures and review warnings; a proxy or extra port alone is not capture.
    The gateway owns the classification. `read_environ(pid)`
    returns the variables of a process or None when this user may not read them (another user's)."""
    found = []
    names = {}
    for p in procs:
        if p["pid"] in self_pids:
            continue
        names[p["pid"]] = tool_name(p)
        base = names[p["pid"]].lower()
        joined = p["cmdline"].lower()
        if base in CAPTURE:
            found.append({"code": "packet_capture", "pid": p["pid"], "tool": base})
        if base in TRACERS:
            found.append({"code": "tracer_process", "pid": p["pid"], "tool": base})
        if base in EBPF or base.endswith("-bpfcc") or "/usr/share/bcc/" in joined or "bpftrace" in joined:
            found.append({"code": "ebpf_tracing", "pid": p["pid"], "tool": base})
        if base in PROXIES:
            found.append({"code": "proxy_process", "pid": p["pid"], "tool": base, "severity": "warning"})
        if is_inference(p) or is_miner(p, procs):
            if p["tracer"]:
                found.append({"code": "inference_traced", "pid": p["pid"], "tracer": p["tracer"]})
            if LOGGING_FLAGS.search(p["cmdline"]):
                found.append({"code": "request_logging_flag", "pid": p["pid"], "flag": LOGGING_FLAGS.search(p["cmdline"]).group(0)})
            env = read_environ(p["pid"]) if read_environ else None
            if env is None:
                found.append({"code": "inference_env_unreadable", "pid": p["pid"], "severity": "info"})
            else:
                for var in env:
                    if LOGGING_ENV.match(var):
                        found.append({"code": "request_logging_env", "pid": p["pid"], "var": var.split("=", 1)[0]})
        elif p["tracer"] and p["tracer"] not in self_pids:
            found.append({"code": "process_traced", "pid": p["pid"], "tracer": p["tracer"], "severity": "info"})
    for pid in sorted(gpu_pids - self_pids):
        p = next((q for q in procs if q["pid"] == pid), None)
        if p is None or not (is_inference(p) or is_miner(p, procs)):
            found.append({"code": "foreign_gpu_process", "pid": pid, "tool": names.get(pid, "?")})
    allowed = {ssh_port} | ({inference_port} if inference_port else set())
    for port in ports:
        if port not in allowed:
            found.append({"code": "extra_listener", "port": port, "severity": "warning"})
    if any(o.startswith("hidepid=") and o != "hidepid=0" or o == "subset=pid" for o in mounts):
        found.append({"code": "proc_hidepid", "options": [o for o in mounts if o.startswith(("hidepid", "subset"))]})
    if logins:
        found.append({"code": "interactive_login", "count": len(logins), "users": sorted({l["user"] for l in logins})})
    sshd_sessions = [p for p in procs if p["pid"] not in self_pids and re.match(r"^sshd: \S+@pts/\d+", p["cmdline"])]
    if sshd_sessions:
        found.append({"code": "interactive_ssh_session", "count": len(sshd_sessions)})
    return found


def environ_reader(root: str = "/"):
    def read_environ(pid: int):
        raw = read(os.path.join(root, "proc", str(pid), "environ"))
        return None if raw is None else [v for v in raw.split("\x00") if v]
    return read_environ


# ---------------------------------------------------------------------------------------------
# NVML (libnvidia-ml.so.1) through ctypes.

class NvmlMemory(ctypes.Structure):
    _fields_ = [("total", ctypes.c_ulonglong), ("free", ctypes.c_ulonglong), ("used", ctypes.c_ulonglong)]


class NvmlPci(ctypes.Structure):
    _fields_ = [("busIdLegacy", ctypes.c_char * 16), ("domain", ctypes.c_uint), ("bus", ctypes.c_uint), ("device", ctypes.c_uint),
                ("pciDeviceId", ctypes.c_uint), ("pciSubSystemId", ctypes.c_uint), ("busId", ctypes.c_char * 32)]


class NvmlProcessV2(ctypes.Structure):
    _fields_ = [("pid", ctypes.c_uint), ("usedGpuMemory", ctypes.c_ulonglong), ("gpuInstanceId", ctypes.c_uint), ("computeInstanceId", ctypes.c_uint)]


class NvmlProcessV1(ctypes.Structure):
    _fields_ = [("pid", ctypes.c_uint), ("usedGpuMemory", ctypes.c_ulonglong)]


NVML_NOT_AVAILABLE = 0xFFFFFFFFFFFFFFFF


def nvml_gpus() -> list[dict]:
    lib = ctypes.CDLL("libnvidia-ml.so.1")
    if lib.nvmlInit_v2() != 0:
        raise RuntimeError("nvml_init_failed")
    try:
        count = ctypes.c_uint()
        if lib.nvmlDeviceGetCount_v2(ctypes.byref(count)) != 0:
            raise RuntimeError("nvml_count_failed")
        out = []
        for i in range(count.value):
            h = ctypes.c_void_p()
            if lib.nvmlDeviceGetHandleByIndex_v2(i, ctypes.byref(h)) != 0:
                raise RuntimeError("nvml_handle_failed")
            uuid, name = ctypes.create_string_buffer(96), ctypes.create_string_buffer(96)
            lib.nvmlDeviceGetUUID(h, uuid, 96)
            lib.nvmlDeviceGetName(h, name, 96)
            mem, pci = NvmlMemory(), NvmlPci()
            lib.nvmlDeviceGetMemoryInfo(h, ctypes.byref(mem))
            if lib.nvmlDeviceGetPciInfo_v3(h, ctypes.byref(pci)) != 0:
                lib.nvmlDeviceGetPciInfo_v2(h, ctypes.byref(pci))
            current, pending = ctypes.c_uint(0), ctypes.c_uint(0)
            mig = lib.nvmlDeviceGetMigMode(h, ctypes.byref(current), ctypes.byref(pending))
            out.append({"index": i, "uuid": uuid.value.decode(), "name": name.value.decode(),
                        "memory_total": mem.total, "memory_used": mem.used, "memory_free": mem.free,
                        "bus": normalise_bus(pci.busId.decode() or pci.busIdLegacy.decode()),
                        "mig": bool(current.value) if mig == 0 else False, "mig_pending": bool(pending.value) if mig == 0 else False,
                        "processes": nvml_processes(lib, h)})
        return out
    finally:
        lib.nvmlShutdown()


def nvml_processes(lib, handle) -> list[dict]:
    """Compute and graphics processes on one GPU. Containers often hide other namespaces' entries."""
    out = {}
    for fn in ("nvmlDeviceGetComputeRunningProcesses_v3", "nvmlDeviceGetGraphicsRunningProcesses_v3"):
        n = ctypes.c_uint(64)
        buf = (NvmlProcessV2 * 64)()
        try:
            rc = getattr(lib, fn)(handle, ctypes.byref(n), buf)
        except AttributeError:
            n, buf = ctypes.c_uint(64), (NvmlProcessV1 * 64)()
            rc = getattr(lib, fn.replace("_v3", ""))(handle, ctypes.byref(n), buf)
        if rc == 0:
            for p in buf[:n.value]:
                used = None if p.usedGpuMemory == NVML_NOT_AVAILABLE else int(p.usedGpuMemory)
                out[p.pid] = {"pid": int(p.pid), "used": used}
    return sorted(out.values(), key=lambda p: p["pid"])


# ---------------------------------------------------------------------------------------------
# CUDA driver API (libcuda.so.1) through ctypes: identity and the proof.

class Cuda:
    def __init__(self):
        self.lib = ctypes.CDLL("libcuda.so.1")
        self.call("cuInit", 0)

    def call(self, name: str, *args):
        rc = getattr(self.lib, name)(*args)
        if rc != 0:
            raise RuntimeError("%s=%d" % (name, rc))

    def devices(self) -> list[dict]:
        n = ctypes.c_int()
        self.call("cuDeviceGetCount", ctypes.byref(n))
        out = []
        for i in range(n.value):
            dev = ctypes.c_int()
            self.call("cuDeviceGet", ctypes.byref(dev), i)
            raw = ctypes.create_string_buffer(16)
            try:
                self.call("cuDeviceGetUuid_v2", raw, dev)
            except (AttributeError, RuntimeError):
                self.call("cuDeviceGetUuid", raw, dev)
            bus = ctypes.create_string_buffer(32)
            self.call("cuDeviceGetPCIBusId", bus, 32, dev)
            out.append({"ordinal": i, "handle": dev.value, "uuid": format_uuid(raw.raw), "bus": normalise_bus(bus.value.decode())})
        return out

    def prove(self, device: int, seed_a: int, seed_b: int) -> dict:
        """Fill free VRAM, release it, then prove the unchanged 4096-square multiply.

        The two phases reuse memory. Only the three 64 MiB matrices must coexist; reserving
        their space during the earlier fill unnecessarily rejected busy, otherwise valid GPUs.
        """
        ctx = ctypes.c_void_p()
        self.call("cuCtxCreate_v2", ctypes.byref(ctx), 0, device)
        allocated = []
        closed = False

        def close():
            nonlocal closed
            if closed:
                return
            closed = True
            errors = []
            # A later GPU proof may have made another context current.
            for name, args in [("cuCtxSetCurrent", (ctx,))] + [
                    ("cuMemFree_v2", (buf,)) for buf in reversed(allocated)
            ] + [("cuCtxDestroy_v2", (ctx,))]:
                try:
                    self.call(name, *args)
                except (RuntimeError, AttributeError) as e:
                    errors.append(e)
            allocated.clear()
            if errors:
                raise errors[0]

        def allocate(size):
            buf = ctypes.c_uint64()
            self.call("cuMemAlloc_v2", ctypes.byref(buf), ctypes.c_size_t(size))
            allocated.append(buf)
            return buf

        try:
            # Load the module before measuring free memory, so its overhead is already counted.
            mod, fill, mm = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_void_p()
            self.call("cuModuleLoadData", ctypes.byref(mod), ctypes.c_char_p(PTX.encode() + b"\0"))
            self.call("cuModuleGetFunction", ctypes.byref(fill), mod, b"kfill")
            self.call("cuModuleGetFunction", ctypes.byref(mm), mod, b"kmatmul")
            free, total = ctypes.c_size_t(), ctypes.c_size_t()
            self.call("cuMemGetInfo_v2", ctypes.byref(free), ctypes.byref(total))
            plan = proof_memory_plan(free.value)
            result = {"free_before": free.value, "total": total.value, "filled": 0,
                      "required_free": RESERVE + max(3 * N * N * 4, MIN_FILL), "reserve": RESERVE}
            if plan is None:
                result["error"] = "insufficient_free_vram"
                close()
                return result
            matrix, filler = plan
            # 1. Fill uses the same budget later used by the matrices, never both at once.
            big = allocate(filler)
            self.call("cuCtxSynchronize")
            t0 = time.perf_counter()
            self.call("cuMemsetD32_v2", big, ctypes.c_uint(0x4B495441), ctypes.c_size_t(filler // 4))
            self.call("cuCtxSynchronize")
            result["fill_seconds"] = time.perf_counter() - t0
            result["filled"] = filler
            self.call("cuMemFree_v2", big)
            allocated.remove(big)
            # 2. Fixed-size multiply: inputs and sampled result arithmetic are unchanged.
            a, b, c = (allocate(matrix) for _ in range(3))
            count = ctypes.c_uint32(N * N)
            for buf, seed in ((a, seed_a), (b, seed_b)):
                value = ctypes.c_uint32(seed)
                params = (ctypes.c_void_p * 3)(ctypes.cast(ctypes.byref(buf), ctypes.c_void_p),
                                               ctypes.cast(ctypes.byref(value), ctypes.c_void_p),
                                               ctypes.cast(ctypes.byref(count), ctypes.c_void_p))
                self.call("cuLaunchKernel", fill, (N * N + 255) // 256, 1, 1, 256, 1, 1, 0, None, params, None)
            n = ctypes.c_uint32(N)
            params = (ctypes.c_void_p * 4)(*[ctypes.cast(ctypes.byref(v), ctypes.c_void_p) for v in (a, b, c, n)])
            times = []
            for _ in range(RUNS):
                self.call("cuCtxSynchronize")
                t0 = time.perf_counter()
                self.call("cuLaunchKernel", mm, N // 16, N // 16, 1, 16, 16, 1, 0, None, params, None)
                self.call("cuCtxSynchronize")
                times.append(time.perf_counter() - t0)
            result["matmul_seconds"] = min(times)
            result["n"] = N

            def entry(row: int, col: int) -> float:
                out = ctypes.c_float()
                self.call("cuCtxSetCurrent", ctx)
                self.call("cuMemcpyDtoH_v2", ctypes.byref(out), ctypes.c_uint64(c.value + (row * N + col) * 4), ctypes.c_size_t(4))
                return out.value

            result["entry"], result["close"] = entry, close
            return result
        except BaseException:
            # Even a partial allocation/kernel failure must release this GPU's context.
            # Preserve the original error if cleanup also fails.
            try:
                close()
            except (RuntimeError, AttributeError):
                pass
            raise


def proof_memory_plan(free_bytes: int) -> tuple[int, int] | None:
    """Matrix bytes and sequential fill bytes, or no proof when headroom cannot be kept.

    At N=4096 this requires 704 MiB free after CUDA context/module creation: 512 MiB
    untouched plus three 64 MiB matrices. A fill happens first and is released before them.
    """
    matrix = N * N * 4
    available = max(0, free_bytes - RESERVE)
    if available < max(3 * matrix, MIN_FILL):
        return None
    return matrix, (available // 4) * 4


def format_uuid(raw: bytes) -> str:
    h = raw.hex()
    return "GPU-%s-%s-%s-%s-%s" % (h[0:8], h[8:12], h[12:16], h[16:20], h[20:32])


# ---------------------------------------------------------------------------------------------

def main(argv: list[str]) -> int:
    import argparse
    a = argparse.ArgumentParser()
    a.add_argument("--nonce", required=True)
    a.add_argument("--gpus", default="", help="comma-separated GPU UUIDs to prove (default: all)")
    a.add_argument("--zdr", action="store_true")
    a.add_argument("--inference-port", type=int)
    a.add_argument("--ssh-port", type=int, default=22)
    args = a.parse_args(argv)
    if not re.fullmatch(r"[0-9a-f]{64}", args.nonce):
        raise SystemExit("bad nonce")
    seed_a, seed_b = seeds(args.nonce)
    report = {"type": "report", "version": VERSION, "nonce": args.nonce, "user": os.getuid(), "errors": []}
    report["procfs"] = procfs_gpus()
    try:
        report["nvml"] = nvml_gpus()
    except (OSError, RuntimeError, AttributeError) as e:
        report["nvml"], report["errors"] = [], report["errors"] + ["nvml:" + str(e)[:200]]
    proofs, readers = [], {}
    try:
        cuda = Cuda()
        report["cuda"] = [{k: v for k, v in d.items() if k != "handle"} for d in cuda.devices()]
        wanted = set(filter(None, args.gpus.split(","))) or {d["uuid"] for d in report["cuda"]}
        for d in cuda.devices():
            if d["uuid"] not in wanted:
                continue
            try:
                p = cuda.prove(d["handle"], seed_a, seed_b)
            except RuntimeError as e:
                p = {"error": str(e)[:200]}
            readers[d["uuid"]] = p
            proofs.append({"uuid": d["uuid"], **{k: v for k, v in p.items() if k not in ("entry", "close")}})
    except (OSError, RuntimeError, AttributeError) as e:
        report["cuda"], report["errors"] = [], report["errors"] + ["cuda:" + str(e)[:200]]
    report["proofs"] = proofs
    procs = processes()
    report["proc_mounts"] = proc_mount_options()
    gpu_pids = {p["pid"] for g in report["nvml"] for p in g["processes"]}
    report["gpu_processes"] = [{"pid": p["pid"], "name": tool_name(p), "inference": is_inference(p), "miner": is_miner(p, procs)}
                               for p in procs if p["pid"] in gpu_pids]
    if args.zdr:
        me = os.getpid()
        self_pids = {me, os.getppid()}
        report["zdr"] = zdr_findings(procs, listeners(), report["proc_mounts"], utmp_logins(), gpu_pids, args.inference_port,
                                     args.ssh_port, self_pids, environ_reader())
    sys.stdout.write(json.dumps(report, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    # The gateway picks which output entries to check only now, after the multiplies are done.
    line = sys.stdin.readline()
    values = []
    try:
        for uuid, row, col in json.loads(line or "{}").get("samples", [])[:64]:
            r = readers.get(uuid)
            values.append(r["entry"](int(row) % N, int(col) % N) if r and "entry" in r else None)
    finally:
        for r in readers.values():
            if "close" in r:
                r["close"]()
    sys.stdout.write(json.dumps({"type": "samples", "values": values}) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
