import * as handoff from '../2026-12-14-design-handoff-baseline/verifiers/handoff-design.verify.mjs';
import * as dag from '../2026-12-13-dag-wake-fanout-baseline/verifiers/dag-design.verify.mjs';

const choose = payload => payload.contract.surfaceIds.every(id => id === 'dag-page-load') ? dag : handoff;
export const smoke = payload => choose(payload).smoke(payload);
export const verify = payload => choose(payload).verify(payload);
