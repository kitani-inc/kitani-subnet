"""Tests for gateway/hwcheck/kitani_hwcheck.py (stdlib unittest; also runs under pytest).
NVML and CUDA need a real GPU and are exercised in shadow mode, not here."""
import importlib.util
import os
import struct
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("kitani_hwcheck", os.path.join(HERE, "..", "hwcheck", "kitani_hwcheck.py"))
hw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hw)


def write(root, path, data):
    full = os.path.join(root, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "wb") as f:
        f.write(data.encode() if isinstance(data, str) else data)


def proc(root, pid, name, cmdline, uid=1000, tracer=0, environ=None):
    write(root, f"proc/{pid}/status", f"Name:\t{name}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nPPid:\t1\nTracerPid:\t{tracer}\n")
    write(root, f"proc/{pid}/cmdline", "\x00".join(cmdline.split(" ")) + "\x00")
    if environ is not None:
        write(root, f"proc/{pid}/environ", "\x00".join(environ) + "\x00")


class Fill(unittest.TestCase):
    def test_values_are_small_integers_and_match_reference_vectors(self):
        # The same vectors are asserted in gateway/tests/hardware.test.ts against the TypeScript twin.
        self.assertEqual([hw.fill_value(0x12345678, i) for i in range(8)], VECTORS)
        self.assertTrue(all(-2 <= hw.fill_value(7, i) <= 2 for i in range(1000)))

    def test_seeds_come_from_the_nonce(self):
        self.assertEqual(hw.seeds("01000000" + "02000000" + "0" * 48), (1, 2))


VECTORS = [2, -1, 1, 1, 1, -1, -1, 1]   # fill_value(0x12345678, 0..7)


class Procfs(unittest.TestCase):
    def test_reads_model_uuid_and_bus_from_the_kernel_module(self):
        with tempfile.TemporaryDirectory() as root:
            write(root, "proc/driver/nvidia/gpus/0000:01:00.0/information",
                  "Model: \t\t NVIDIA H100 80GB HBM3\nIRQ:   \t\t 18\nGPU UUID: \t GPU-0a1b2c3d-0000-1111-2222-333344445555\n"
                  "Bus Location: \t 0000:01:00.0\n")
            self.assertEqual(hw.procfs_gpus(root), [{"bus": "0000:01:00.0", "model": "NVIDIA H100 80GB HBM3",
                                                     "uuid": "GPU-0a1b2c3d-0000-1111-2222-333344445555"}])

    def test_bus_ids_from_nvml_procfs_and_cuda_compare_equal(self):
        self.assertEqual(hw.normalise_bus("00000000:01:00.0"), "0000:01:00.0")
        self.assertEqual(hw.normalise_bus("0000:C1:00.0"), "0000:c1:00.0")
        self.assertEqual(hw.normalise_bus("01:00.0"), "0000:01:00.0")

    def test_uuid_format_matches_nvml(self):
        self.assertEqual(hw.format_uuid(bytes(range(16))), "GPU-00010203-0405-0607-0809-0a0b0c0d0e0f")


class FakeCuda(hw.Cuda):
    """A resource-accounting driver; no real GPU or kernel execution."""
    def __init__(self, free_bytes, fail=None):
        self.free_bytes, self.fail = free_bytes, fail
        self.calls, self.live, self.alloc_sizes = [], {}, []
        self.counter, self.destroyed, self.peak = 0, False, 0

    def call(self, name, *args):
        self.calls.append(name)
        if self.fail == (name, self.calls.count(name)):
            raise RuntimeError(name + "=2")
        if name == "cuCtxCreate_v2":
            args[0]._obj.value = 7
        elif name == "cuMemGetInfo_v2":
            args[0]._obj.value = self.free_bytes
            args[1]._obj.value = 96 << 30
        elif name == "cuMemAlloc_v2":
            self.counter += 1
            args[0]._obj.value = self.counter
            size = args[1].value
            self.live[self.counter] = size
            self.alloc_sizes.append(size)
            self.peak = max(self.peak, sum(self.live.values()))
        elif name == "cuMemFree_v2":
            del self.live[args[0].value]
        elif name == "cuCtxDestroy_v2":
            self.destroyed = True
            self.live.clear()


class ProofMemory(unittest.TestCase):
    def test_fixed_proof_needs_704_mib_not_960(self):
        self.assertEqual(hw.N, 4096)
        for free in [0, 512 << 20, (704 << 20) - 1]:
            self.assertIsNone(hw.proof_memory_plan(free))
        self.assertEqual(hw.proof_memory_plan(704 << 20), (64 << 20, 192 << 20))
        self.assertEqual(hw.proof_memory_plan(768 << 20), (64 << 20, 256 << 20))
        self.assertEqual(hw.proof_memory_plan((960 << 20) + 3), (64 << 20, 448 << 20))

    def test_fill_releases_before_matrices_and_headroom_is_preserved(self):
        driver = FakeCuda(704 << 20)
        proof = driver.prove(0, 1, 2)
        self.assertNotIn("error", proof)
        self.assertEqual(proof["n"], 4096)
        self.assertEqual(proof["filled"], 192 << 20)
        self.assertEqual(driver.alloc_sizes, [192 << 20, 64 << 20, 64 << 20, 64 << 20])
        self.assertEqual(driver.peak, 192 << 20)
        self.assertGreaterEqual(driver.free_bytes - driver.peak, 512 << 20)
        self.assertEqual(driver.calls.count("cuLaunchKernel"), 2 + hw.RUNS)
        self.assertLess(driver.calls.index("cuMemFree_v2"),
                        driver.calls.index("cuMemAlloc_v2", driver.calls.index("cuMemAlloc_v2") + 1))
        proof["entry"](1, 2)
        self.assertEqual(driver.calls[-2:], ["cuCtxSetCurrent", "cuMemcpyDtoH_v2"])
        proof["close"]()
        proof["close"]()  # idempotent; do not free buffers/destroy context twice
        self.assertFalse(driver.live)
        self.assertTrue(driver.destroyed)
        self.assertEqual(driver.calls.count("cuCtxDestroy_v2"), 1)

    def test_insufficient_memory_cannot_pass_and_allocates_nothing(self):
        driver = FakeCuda((704 << 20) - 1)
        proof = driver.prove(0, 1, 2)
        self.assertEqual(proof["error"], "insufficient_free_vram")
        self.assertEqual(proof["required_free"], 704 << 20)
        self.assertNotIn("entry", proof)
        self.assertEqual(driver.alloc_sizes, [])
        self.assertTrue(driver.destroyed)

    def test_cuda_errors_release_partial_allocations_and_context(self):
        for failure in [("cuModuleLoadData", 1), ("cuMemGetInfo_v2", 1),
                        ("cuMemAlloc_v2", 1), ("cuMemsetD32_v2", 1), ("cuMemFree_v2", 1),
                        ("cuMemAlloc_v2", 3), ("cuLaunchKernel", 1), ("cuLaunchKernel", 4)]:
            with self.subTest(failure=failure):
                driver = FakeCuda(1 << 30, failure)
                with self.assertRaisesRegex(RuntimeError, failure[0]):
                    driver.prove(0, 1, 2)
                self.assertFalse(driver.live)
                self.assertTrue(driver.destroyed)

    def test_cleanup_attempts_context_destroy_even_if_free_fails(self):
        driver = FakeCuda(1 << 30, ("cuMemFree_v2", 2))
        proof = driver.prove(0, 1, 2)
        with self.assertRaisesRegex(RuntimeError, "cuMemFree_v2"):
            proof["close"]()
        self.assertTrue(driver.destroyed)
        self.assertFalse(driver.live)
        self.assertEqual(driver.calls.count("cuMemFree_v2"), 4)


class Zdr(unittest.TestCase):
    def scan(self, root, **kw):
        args = dict(gpu_pids=set(), inference_port=8000, ssh_port=22, self_pids={999})
        args.update(kw)
        return hw.zdr_findings(hw.processes(root), hw.listeners(root), hw.proc_mount_options(root), hw.utmp_logins(root),
                               read_environ=hw.environ_reader(root), **args)

    def codes(self, findings):
        return sorted({f["code"] for f in findings if f.get("severity") not in {"info", "warning"}})

    def test_exact_official_miner_bootstrap_is_allowed_but_still_scanned(self):
        entry = 'import kitani_miner,runpy,sys\nslot=sys.argv.pop(1)\nif slot: kitani_miner.__path__.insert(0,slot)\nrunpy.run_module("kitani_miner.main",run_name="__main__")\n'
        parent = {"pid": 10, "uid": 1000, "cmdline": "/opt/bin/kitani-miner --wallet example"}
        child = {"pid": 11, "ppid": 10, "uid": 1000, "name": "python", "cmdline": "python -c " + entry,
                 "argv": ["python", "-c", entry, ""], "tracer": 0}
        self.assertTrue(hw.is_miner(child, [parent, child]))
        python_parent = dict(parent, cmdline="/usr/bin/python /opt/bin/kitani-miner --wallet example",
                             argv=["/usr/bin/python", "/opt/bin/kitani-miner", "--wallet", "example"])
        self.assertTrue(hw.is_miner(child, [python_parent, child]))
        unbuffered = dict(child, argv=["python", "-u", "-c", entry, ""])
        self.assertTrue(hw.is_miner(unbuffered, [python_parent, unbuffered]))
        isolated = dict(child, argv=["python", "-I", "-B", "-c", entry, ""])
        self.assertTrue(hw.is_miner(isolated, [python_parent, isolated]))
        self.assertFalse(hw.is_miner(child, [dict(python_parent, argv=["python", "other.py", "kitani-miner"]), child]))
        for changed in [dict(child, argv=["python", "-c", entry + "print(1)", ""]),
                        dict(child, uid=2000), dict(child, ppid=99),
                        dict(child, argv=["python", "-c", "import kitani_miner", ""])]:
            self.assertFalse(hw.is_miner(changed, [parent, changed]))
        parent = dict(parent, name="kitani-miner", tracer=0)
        findings = hw.zdr_findings([parent, child], [], [], [], {11}, 8000, 22, {999}, lambda pid: [])
        self.assertNotIn("foreign_gpu_process", self.codes(findings))
        findings = hw.zdr_findings([parent, dict(child, tracer=42)], [], [], [], {11}, 8000, 22, {999},
                                  lambda pid: ["VLLM_LOGGING_LEVEL=DEBUG"])
        self.assertIn("inference_traced", self.codes(findings))
        self.assertIn("request_logging_env", self.codes(findings))

    def test_multi_gpu_workers_and_direct_miner(self):
        with tempfile.TemporaryDirectory() as root:
            for rank in range(4):
                proc(root, 100 + rank, "VLLM::Worker_TP", f"VLLM::Worker_TP{rank}")
                proc(root, 104 + rank, "VLLM::Worker_DP", f"VLLM::Worker_DP1_TP{rank}")
            gpu_pids = set(range(100, 109))
            for name, entry in [("kitani-miner", "/bin/kitani-miner"), ("kitani-miner", "/bin/python3 /bin/kitani-miner"),
                                ("python3", "python3 -m kitani_miner.main")]:
                proc(root, 108, name, entry + " --model z-ai/glm=32")
                self.assertEqual(self.codes(self.scan(root, gpu_pids=gpu_pids)), [])
            proc(root, 108, "python3", "python3 /bin/kitani-miner --model=glm", tracer=20)
            proc(root, 100, "VLLM::Worker_TP", "VLLM::Worker_TP0", environ=["VLLM_LOGGING_LEVEL=DEBUG"])
            self.assertEqual(self.codes(self.scan(root, gpu_pids=gpu_pids)), ["inference_traced", "request_logging_env"])
            for cmd in ["python -c kitani-miner --model glm", "python other.py kitani-miner --model glm",
                        "kitani-miner --wallet x", "kitani-miner --model", "VLLM::Worker_TP", "VLLM::Worker_TP1 extra",
                        "VLLM::Worker_TP1x", "VLLM::Worker_DP1_TP-1"]:
                proc(root, 109, cmd.split()[0], cmd)
                self.assertIn("foreign_gpu_process", self.codes(self.scan(root, gpu_pids={109})), cmd)

    def test_clean_box_has_no_failures(self):
        with tempfile.TemporaryDirectory() as root:
            proc(root, 100, "python3", "python3 -m vllm.entrypoints.openai.api_server --model x --port 8000", environ=["PATH=/usr/bin"])
            proc(root, 999, "python3", "python3 /tmp/k/k.py --nonce x")
            write(root, "proc/net/tcp", "  sl  local_address rem_address   st\n"
                  "   0: 00000000:0016 00000000:0000 0A\n   1: 0100007F:1F40 00000000:0000 0A\n   2: 0100007F:1F40 0200007F:9C40 01\n")
            write(root, "proc/mounts", "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n")
            self.assertEqual(self.codes(self.scan(root, gpu_pids={100})), [])

    def test_vllm_engine_process_titles_are_inference_and_still_scanned(self):
        with tempfile.TemporaryDirectory() as root:
            # vLLM's GPU-owning child uses a process title instead of the Python launch command.
            proc(root, 376722, "VLLM::EngineCor", "VLLM::EngineCore", environ=["PATH=/usr/bin"])
            self.assertEqual(self.codes(self.scan(root, gpu_pids={376722})), [])
            self.assertTrue(hw.is_inference(hw.processes(root)[0]))
            for title in ["VLLM::EngineCore_DP0", "VLLM::EngineCore_DP12"]:
                self.assertTrue(hw.is_inference({"cmdline": title}))
            for title in ["VLLM::EngineCoreOther", "VLLM::EngineCore_DP", "fake VLLM::EngineCore", "VLLM::EngineCore --other"]:
                self.assertFalse(hw.is_inference({"cmdline": title}))
            proc(root, 376722, "VLLM::EngineCor", "VLLM::EngineCore", tracer=300,
                 environ=["VLLM_LOGGING_LEVEL=DEBUG"])
            self.assertEqual(self.codes(self.scan(root, gpu_pids={376722})),
                             ["inference_traced", "request_logging_env"])

    def test_each_kind_of_snooping_is_reported(self):
        with tempfile.TemporaryDirectory() as root:
            proc(root, 100, "python3", "python3 -m vllm.entrypoints.openai.api_server --enable-log-requests", tracer=300,
                 environ=["VLLM_LOGGING_LEVEL=DEBUG"])
            proc(root, 200, "tcpdump", "/usr/sbin/tcpdump -i lo port 8000")
            proc(root, 300, "py-spy", "/usr/local/bin/py-spy dump --pid 100")
            proc(root, 400, "bpftrace", "bpftrace -e uprobe:...")
            proc(root, 401, "opensnoop-bpfc", "/usr/sbin/opensnoop-bpfcc")
            proc(root, 500, "mitmdump", "/usr/bin/mitmdump --mode reverse:http://127.0.0.1:8000")
            proc(root, 600, "python3", "python3 other_job.py")
            proc(root, 700, "sshd", "sshd: alice@pts/0")
            write(root, "proc/net/tcp", "  sl  local_address rem_address   st\n   0: 00000000:1F90 00000000:0000 0A\n")
            write(root, "proc/mounts", "proc /proc proc rw,relatime,hidepid=2 0 0\n")
            # One utmp USER_PROCESS record for "alice" on pts/0.
            rec = struct.pack(hw.UTMP_FORMAT, hw.USER_PROCESS, 700, b"pts/0", b"ts/0", b"alice", b"203.0.113.9", 0, 0, 0, 0, 0, 0, 0, 0, 0, b"")
            write(root, "run/utmp", rec)
            codes = self.codes(self.scan(root, gpu_pids={100, 600}))
            self.assertEqual(codes, sorted(["packet_capture", "tracer_process", "ebpf_tracing", "inference_traced",
                                            "request_logging_flag", "request_logging_env", "foreign_gpu_process",
                                            "proc_hidepid", "interactive_login", "interactive_ssh_session"]))

    def test_proxy_and_listener_presence_are_review_warnings_but_capture_still_fails(self):
        with tempfile.TemporaryDirectory() as root:
            proc(root, 100, "VLLM::EngineCor", "VLLM::EngineCore", environ=["PATH=/usr/bin"])
            proc(root, 200, "cloudflared", "/usr/bin/cloudflared tunnel run")
            write(root, "proc/net/tcp", "  sl  local_address rem_address   st\n   0: 00000000:1F90 00000000:0000 0A\n")
            findings = self.scan(root, gpu_pids={100})
            self.assertEqual(self.codes(findings), [])
            self.assertEqual({f["code"] for f in findings if f.get("severity") == "warning"},
                             {"proxy_process", "extra_listener"})
            # A dual-use routing process is different from an explicit interception tool.
            proc(root, 201, "mitmdump", "/usr/bin/mitmdump --mode reverse:http://127.0.0.1:8000")
            self.assertEqual(self.codes(self.scan(root, gpu_pids={100})), ["packet_capture"])

    def test_unreadable_environment_is_reported_as_info_only(self):
        with tempfile.TemporaryDirectory() as root:
            proc(root, 100, "python3", "python3 -m sglang.launch_server --port 8000")
            findings = self.scan(root, gpu_pids={100})
            self.assertEqual(self.codes(findings), [])
            self.assertIn("inference_env_unreadable", {f["code"] for f in findings})


if __name__ == "__main__":
    unittest.main()
