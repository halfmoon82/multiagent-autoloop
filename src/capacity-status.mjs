function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function buildCapacityStatus(state, { workerCapacity = null, dagRuns = [] } = {}) {
  const configuredCapacity = positiveInteger(workerCapacity);
  if (!Array.isArray(state?.runs)) {
    return {
      running: null,
      queued: null,
      configuredCapacity,
      dispatchable: null,
      waitingReason: 'unknown',
    };
  }

  const running = state.runs.filter(run => run?.state === 'claimed').length;
  const queued = state.runs.filter(run => run?.state === 'queued').length;
  let waitingReason = queued === 0
    ? 'none'
    : configuredCapacity !== null && running >= configuredCapacity
      ? 'configured-capacity-reached'
      : 'unverified';

  const dags = dagRuns.filter(run => !['done', 'cancelled', 'abandoned', 'blocked_unknown'].includes(run.status))
    .map(run => ({ runId: run.runId, planId: run.planId, dispatchStatus: run.dispatchStatus || run.publish?.dispatchStatus || null }));
  const statuses = dags.map(dag => dag.dispatchStatus);
  if (dags.length && queued === 0) {
    if (statuses.some(status => !status || status.counts?.unknown > 0)) waitingReason = 'unverified';
    else {
      const status = statuses.find(item => item.counts?.runnableUndispatched > 0)
        || statuses.find(item => item.counts?.blocked > 0 || item.counts?.gated > 0 || item.counts?.upstreamBlocked > 0)
        || statuses.find(item => !['active', 'terminal', 'no_runnable_work'].includes(item.waitingReason));
      if (status) {
        waitingReason = status.waitingReason === 'dependency_waiting'
          ? (status.counts?.upstreamBlocked > 0 ? 'failure-blocked' : 'dependency-wait')
          : status.waitingReason === 'paused_or_gated' && status.counts?.blocked > 0 ? 'failure-blocked' : status.waitingReason;
      }
    }
  }

  return {
    running,
    queued,
    configuredCapacity,
    // Hub state has no authoritative cross-rule runnable set or effective-limit view.
    // Do not infer available slots from a static configured capacity.
    dispatchable: null,
    waitingReason,
    ...(dags.length ? { dags } : {}),
  };
}
