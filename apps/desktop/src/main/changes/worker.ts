// Worker thread for scan.ts, so reading a large folder never holds up the window.
import { parentPort, workerData } from 'node:worker_threads';
import { begin, finish, type ScanJob } from './scan';

const job = workerData as ScanJob & { op: 'begin' | 'finish'; final: boolean };
try {
  parentPort?.postMessage({ result: job.op === 'begin' ? begin(job) : finish(job) });
} catch (e) {
  parentPort?.postMessage({ error: e instanceof Error ? e.message : String(e) });
}
