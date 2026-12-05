"""Offline two-card control experiment. Run on two idle test GPUs with PyTorch.
python3 e2e/gpu_contention.py
Reports throughput ratios for known placements. Never emits an identity verdict.
"""
import json
import multiprocessing as mp
import random
import statistics
import time


def worker(channel, device):
    import torch
    torch.set_num_threads(1)
    torch.cuda.set_device(device)
    with torch.inference_mode():
        a, b, c = [torch.randn(4096, 4096, device="cuda", dtype=torch.float16)
                   for _ in range(3)]
        for _ in range(8):
            torch.mm(a, b, out=c)
        torch.cuda.synchronize()
        channel.send("ready")
        while True:
            count = channel.recv()
            if count is None:
                return
            for _ in range(count):
                torch.mm(a, b, out=c)
            torch.cuda.synchronize()
            channel.send((count, time.perf_counter()))


def receive(channel):
    if not channel.poll(60):
        raise TimeoutError("GPU worker failed to respond")
    return channel.recv()


def run():
    ctx = mp.get_context("spawn")
    processes, channels = [], []
    rng = random.Random(132)
    try:
        for device in [0, 0, 1, 1]:
            parent, child = ctx.Pipe()
            process = ctx.Process(target=worker, args=(child, device))
            process.start()
            child.close()
            processes.append(process)
            channels.append(parent)
            if receive(parent) != "ready":
                raise RuntimeError("GPU worker startup failed")

        def rate(indices, count, background):
            start = time.perf_counter()
            for i in background:
                channels[i].send(count)
            for i in indices:
                channels[i].send(count)
            per_worker = {}
            for i in indices:
                completed, finished = receive(channels[i])
                per_worker[i] = count / (finished - start)
                if completed != count:
                    raise RuntimeError("Incomplete GPU workload")
            elapsed = time.perf_counter() - start
            for i in background:
                if receive(channels[i])[0] != count:
                    raise RuntimeError("Incomplete background load")
            return count * len(indices) / elapsed, per_worker

        for count in [8, 128]:
            placements = [("shared", 1, ()), ("separate", 2, ()),
                          ("separate_one_busy", 2, (1,)), ("separate_both_busy", 2, (1, 3))]
            samples = {name: [] for name, _, _ in placements}
            for _ in range(12):
                cases = placements.copy()
                rng.shuffle(cases)
                for name, other, background in cases:
                    phases = [(0,), (other,), (0, other)]
                    rng.shuffle(phases)
                    rates = {p: rate(p, count, background if len(p) == 2 else ())
                             for p in phases}
                    combined, per_worker = rates[0, other]
                    ratio = combined / (rates[0,][0] + rates[other,][0])
                    retained = [per_worker[i] / rates[i,][1][i] for i in (0, other)]
                    samples[name].append((ratio, max(retained)))
            for name, values in samples.items():
                print(json.dumps(dict(placement=name, operations_per_worker=count,
                                      ratios=[x for x, _ in values],
                                      median=statistics.median(x for x, _ in values),
                                      below_070=sum(x < .70 for x, _ in values),
                                      bilateral=sum(x < .70 and y < .8 for x, y in values))), flush=True)
    finally:
        for channel in channels:
            try:
                channel.send(None)
            except (BrokenPipeError, OSError):
                pass
            channel.close()
        for process in processes:
            process.join(5)
            if process.is_alive():
                process.terminate()
                process.join()


if __name__ == "__main__":
    run()
