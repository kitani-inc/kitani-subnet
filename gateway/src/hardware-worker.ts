import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { evaluate, failed, MAX_SAMPLES, reportError, type Verdict } from './hardware-report';

type Context = Omit<Parameters<typeof evaluate>[1], 'values'>;
type Job = { phase: 'challenge'; report: string; nonce: string }
  | { phase: 'verify'; report: string; context: Context; answer: string };
type Result = { devices: string[] } | Verdict;

// No untrusted object graphs are cloned into the gateway. Only bounded strings
// go in, and a bounded list of challenge IDs or the final verdict comes out.
function processReport(job: Job): Result {
  try {
    const report = JSON.parse(job.report);
    if (job.phase === 'challenge') {
      const error = reportError(report, job.nonce);
      if (error) return failed(error);
      const devices: string[] = [];
      for (const p of report.proofs ?? []) if (!p.error) devices.push(p.uuid);
      return { devices };
    }
    const answer = JSON.parse(job.answer);
    if (answer?.type !== 'samples' || !Array.isArray(answer.values)) return failed('bad_report');
    if (answer.values.length > MAX_SAMPLES) return failed('report_too_large');
    return evaluate(report, { ...job.context, values: answer.values });
  } catch {
    return failed('bad_report');
  }
}

if (!isMainThread && workerData?.hardwareReport) parentPort!.on('message', (job: Job) => parentPort!.postMessage(processReport(job)));

export class WorkerUnavailable extends Error {}

// Serialize short CPU jobs only. An SSH session waiting for a remote reply
// never owns the worker. The verifier's in-flight limit bounds queued jobs.
let worker: Worker | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let tail = Promise.resolve();

function run(job: Job): Promise<Result> {
  return new Promise((resolve, reject) => {
    clearTimeout(idle);
    const current = worker ??= new Worker(new URL(import.meta.url), { workerData: { hardwareReport: true } });
    const timer = setTimeout(fault, 5_000);
    function cleanup() {
      clearTimeout(timer);
      current.off('message', complete);
      current.off('error', fault);
      current.off('exit', fault);
    }
    function fault() {
      cleanup();
      worker = undefined;
      void current.terminate();
      reject(new WorkerUnavailable('hardware_worker_unavailable'));
    }
    function complete(result: Result) {
      cleanup();
      idle = setTimeout(() => {
        worker = undefined;
        void current.terminate();
      }, 5_000);
      idle.unref();
      resolve(result);
    }
    current.once('message', complete);
    current.once('error', fault);
    current.once('exit', fault);
    try { current.postMessage(job); } catch { fault(); }
  });
}

export function checkReport(job: Job): Promise<Result> {
  const next = tail.then(() => run(job));
  tail = next.then(() => {}, () => {});
  return next.catch(() => { throw new WorkerUnavailable('hardware_worker_unavailable'); });
}
