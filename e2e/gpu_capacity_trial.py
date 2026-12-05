"""Process isolation and GPU placement for the local work-verification trial.

Run via `bun gateway/tools/capacity-trial.ts` on an idle two-GPU host with the
miner GPU dependencies installed. For a remote host, pass an SSH command and
this script to the Bun driver. Keep the miner package on its Python path.
"""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def emit(message):
    print(json.dumps(message, separators=(',', ':')), flush=True)


def require_idle():
    def query(field):
        return subprocess.check_output(['nvidia-smi', field, '--format=csv,noheader,nounits'], text=True).strip()

    stats = query('--query-gpu=memory.used,utilization.gpu').splitlines()
    if len(stats) != 2 or query('--query-compute-apps=pid') or any(
        int(memory) > 32 or int(util) != 0 for memory, util in (line.split(',') for line in stats)
    ):
        raise RuntimeError('Run this trial on an idle two-GPU test host.')
    return query('--query-gpu=name').splitlines()


async def endpoint():
    import torch
    from kitani_miner.gpu_work import Worker

    torch.set_num_threads(1)
    # Only the operating system assigns devices. No GPU count is sent to the verifier.
    worker = Worker(tuple(range(torch.cuda.device_count())))
    if not await worker.prepare():
        raise RuntimeError('GPU worker failed its CUDA warmup')
    emit({'ready': [str(torch.cuda.get_device_properties(d).uuid) for d in range(torch.cuda.device_count())]})
    # Keep the worker event loop live while CUDA lanes drain between samples.
    while line := await asyncio.to_thread(sys.stdin.readline):
        frame = json.loads(line)
        start = time.monotonic()
        cpu = time.process_time()
        if frame['type'] == 'gpu_work_challenge':
            commit = await worker.commit(frame)
            emit({'frame': commit or {'type': 'gpu_work_unavailable', 'nonce': frame['nonce']}})
        elif frame['type'] == 'gpu_work_open':
            for row in worker.open_rows(frame):
                emit({'frame': row})
        else:
            raise ValueError('Unexpected verifier frame')
        emit({'ack': frame['nonce'], 'phase': frame['type'],
              'wallMs': round(1000 * (time.monotonic() - start)), 'cpuMs': round(1000 * (time.process_time() - cpu))})


async def coordinator():
    names = require_idle()
    # Each case owns independent processes to respect the miner's cooldown.
    placements = json.loads(await asyncio.to_thread(sys.stdin.readline))['placements']
    if not 1 <= len(placements) <= 14 or any(devs not in ([0], [1], [0, 1]) for devs in placements):
        raise ValueError('Unexpected worker placement')
    children = []
    relays = []
    visible = {}

    async def relay(key, child):
        while line := await child.stdout.readline():
            emit({'key': key, **json.loads(line)})
        if await child.wait():
            emit({'error': f'Worker {key} exited with status {child.returncode}'})

    try:
        for key, devices in enumerate(placements):
            child = await asyncio.create_subprocess_exec(
                sys.executable, '-u', str(Path(__file__).resolve()), '--worker',
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                env={**os.environ, 'CUDA_VISIBLE_DEVICES': ','.join(map(str, devices)), 'OMP_NUM_THREADS': '1'},
            )
            children.append(child)
            ready = await asyncio.wait_for(child.stdout.readline(), timeout=240)
            devices_seen = json.loads(ready).get('ready') if ready else None
            if not devices_seen or len(devices_seen) != len(devices):
                raise RuntimeError(f'GPU worker {key} failed to warm up')
            for index, uuid in zip(devices, devices_seen):
                if visible.setdefault(index, uuid) != uuid:
                    raise RuntimeError('Workers disagree about physical GPU placement')
            relays.append(asyncio.create_task(relay(key, child)))
        if len(set(visible.values())) != len(visible):
            raise RuntimeError('Worker processes did not see the intended physical GPUs.')
        emit({'ready': names})
        while line := await asyncio.to_thread(sys.stdin.readline):
            envelope = json.loads(line)
            writer = children[envelope['key']].stdin
            writer.write(json.dumps(envelope['frame']).encode() + b'\n')
            await writer.drain()
    finally:
        for child in children:
            if child.stdin:
                child.stdin.close()
        for child in children:
            try:
                await asyncio.wait_for(child.wait(), 5)
            except asyncio.TimeoutError:
                child.kill()
                await child.wait()
        await asyncio.gather(*relays)


if __name__ == '__main__':
    asyncio.run(endpoint() if sys.argv[1:] == ['--worker'] else coordinator())
