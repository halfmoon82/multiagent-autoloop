import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { projectChainBilling, projectUsageRuns } from './usage-settlement.mjs';
import { projectDagNodeRuns } from './official-cost.mjs';

const PROJECT_TIMEOUT_MS = 60_000;

function billingForTransport(row) {
  const billing = row?.billing;
  return typeof billing?.toJSON === 'function' ? { ...row, billing: billing.toJSON() } : row;
}

function runForTransport(run) {
  const usage = billingForTransport(run?.usage);
  return usage === run?.usage ? run : { ...run, usage };
}

if (!isMainThread && workerData?.usageProjection) {
  parentPort.on('message', ({ id, input, chain, dag }) => {
    try {
      const project = dag ? projectDagNodeRuns : chain ? projectChainBilling : projectUsageRuns;
      const projection = project({ ...input, config: workerData });
      // Structured clone omits the non-enumerable unpriced reasons on billing records.
      const result = Array.isArray(projection)
        ? projection.map(chain && input.reconcile ? billingForTransport : runForTransport)
        : {
            frontRuns: projection.frontRuns.map(runForTransport),
            todayRuns: projection.todayRuns.map(runForTransport),
          };
      parentPort.postMessage({ id, result });
    } catch (error) {
      parentPort.postMessage({ id, error: { message: error.message } });
    }
  });
}

export function createUsageProjector(root) {
  const pending = new Map();
  let worker;
  let nextId = 0;

  function finish(id, error, result) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(result);
  }

  function stop(current, error) {
    if (worker !== current) return;
    worker = undefined;
    for (const id of pending.keys()) finish(id, error);
    void current?.terminate();
  }

  function start() {
    const current = new Worker(new URL(import.meta.url), {
      workerData: { root, usageProjection: true },
      execArgv: [],
      env: { HOME: process.env.HOME || '' },
    });
    current.on('message', ({ id, result, error }) => {
      if (current !== worker) return;
      finish(id, error && new Error(error.message), result);
      if (!pending.size) current.unref();
    });
    current.on('error', error => stop(current, error));
    current.on('exit', code => stop(current, new Error(`Usage projection worker exited (${code})`)));
    return current;
  }

  return {
    async project(input, { chain = false, dag = false } = {}) {
      const current = worker ??= start();
      current.ref();
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => stop(current, new Error('Usage projection timed out')), PROJECT_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        try { current.postMessage({ id, input, chain, dag }); }
        catch (error) {
          finish(id, error);
          if (!pending.size) current.unref();
        }
      });
    },
    dispose() { stop(worker, new Error('Console closed')); },
  };
}
