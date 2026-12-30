function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function buildCapacityStatus(state, { workerCapacity = null } = {}) {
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
  const waitingReason = queued === 0
    ? 'none'
    : configuredCapacity !== null && running >= configuredCapacity
      ? 'configured-capacity-reached'
      : 'unverified';

  return {
    running,
    queued,
    configuredCapacity,
    // Hub state has no authoritative cross-rule runnable set or effective-limit view.
    // Do not infer available slots from a static configured capacity.
    dispatchable: null,
    waitingReason,
  };
}
