import * as handoff from '../2026-12-14-design-handoff-baseline/verifiers/handoff-design-fallback.mjs';
import * as dag from '../2026-12-13-dag-wake-fanout-baseline/verifiers/dag-design-fallback.mjs';

const choose = payload => payload.contract.surfaceIds.every(id => id === 'dag-page-load') ? dag : handoff;
export const capture = payload => choose(payload).capture(payload);
export const verify = payload => choose(payload).verify(payload);
