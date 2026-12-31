export const PRICE_DATE = '2026-12-09';
export const OPENAI_PRICE_SOURCE = 'https://developers.openai.com/api/docs/pricing';
export const SHORT_CONTEXT_MAX_INPUT = 272_000;
export const tokenCount = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const OPENAI = {
  'gpt-6.2-astra': [8, 0.4, 40], 'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6.1-sol': [2, 0.1, 10], 'gpt-6.1-terra': [1, 0.05, 5], 'gpt-6-luna': [0.1, 0.01, 0.5],
};
const CLAUDE = {
  'claude-fable-5-2': [8, 0.2, 40, 10, 16],
  'claude-opus-5-5': [4, 0.2, 20, 5, 8],
  'claude-sonnet-5-5': [2, 0.1, 10, 2.5, 4],
};
const GEMINI = { 'gemini-4-neon': [3, 0.15, 15], 'gemini-4-carbon': [4, 0.2, 20] };

// Pick the first key that resolves to a valid non-negative integer count.
const pickCount = (source, ...keys) => {
  for (const key of keys) if (tokenCount(source?.[key])) return source[key];
  return undefined;
};

// Lenient, non-destructive observability extraction. It never nulls out or zeroes
// an existing count because of a missing breakdown or a reconciliation mismatch;
// instead it keeps every raw non-negative integer it can see and flags the
// accounting state explicitly for a separate, strict pricing pass to consume.
export function extractClaudeTokenObservation(usage) {
  if (!object(usage)) return null;
  const observed = {};
  const knownShape = ['input_tokens', 'inputTokens', 'cache_read_input_tokens', 'cacheReadTokens',
    'cachedInputTokens', 'cachedReadTokens', 'cacheReadInputTokens',
    'cache_creation_input_tokens', 'cacheWriteTokens', 'cachedWriteTokens', 'cacheWriteInputTokens',
    'cacheCreationInputTokens', 'output_tokens', 'outputTokens', 'cache_creation',
    'cacheWrite5mTokens', 'cacheWrite1hTokens'].some(key => key in usage);
  if (!knownShape) return null;
  const inputTokens = pickCount(usage, 'input_tokens', 'inputTokens', 'input');
  const cacheReadTokens = pickCount(usage, 'cache_read_input_tokens', 'cacheReadTokens', 'cachedInputTokens', 'cachedReadTokens', 'cacheReadInputTokens', 'cached');
  const cacheWriteTokens = pickCount(usage, 'cache_creation_input_tokens', 'cacheWriteTokens', 'cachedWriteTokens', 'cacheWriteInputTokens', 'cacheCreationInputTokens', 'cacheWrite');
  const outputTokens = pickCount(usage, 'output_tokens', 'outputTokens', 'output');
  if (inputTokens !== undefined) observed.inputTokens = inputTokens;
  if (cacheReadTokens !== undefined) observed.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) observed.cacheWriteTokens = cacheWriteTokens;
  if (outputTokens !== undefined) observed.outputTokens = outputTokens;

  // Cache-write 5m/1h breakdown: prefer an explicit cache_creation sub-object,
  // then the flat cacheWrite5mTokens/cacheWrite1hTokens aliases.
  const creation = object(usage.cache_creation) ? usage.cache_creation : null;
  let cacheWrite5mTokens = creation ? pickCount(creation, 'ephemeral_5m_input_tokens') : undefined;
  let cacheWrite1hTokens = creation ? pickCount(creation, 'ephemeral_1h_input_tokens') : undefined;
  if (cacheWrite5mTokens === undefined && cacheWrite1hTokens === undefined) {
    cacheWrite5mTokens = pickCount(usage, 'cacheWrite5mTokens');
    cacheWrite1hTokens = pickCount(usage, 'cacheWrite1hTokens');
  }
  const explicit5m = cacheWrite5mTokens !== undefined;
  const explicit1h = cacheWrite1hTokens !== undefined;
  if (explicit5m) observed.cacheWrite5mTokens = cacheWrite5mTokens;
  if (explicit1h) observed.cacheWrite1hTokens = cacheWrite1hTokens;
  const breakdownPresent = explicit5m || explicit1h;

  // Reconcile 5m + 1h against the reported total cache write when both are known.
  let breakdownMismatch = false;
  if (explicit5m && explicit1h && tokenCount(cacheWriteTokens)
    && cacheWrite5mTokens + cacheWrite1hTokens !== cacheWriteTokens) breakdownMismatch = true;

  const anyCount = Object.values(observed).some(value => tokenCount(value));
  const declared = object(usage.reconcileStatus) ? null : usage.reconcileStatus;
  const declaredValid = ['verified', 'partial', 'mismatch'].includes(declared);
  const hasInput = tokenCount(inputTokens);
  const hasOutput = tokenCount(outputTokens);
  const hasCacheWriteTotal = tokenCount(cacheWriteTokens);
  // A usable cache-write breakdown only exists when BOTH 5m and 1h were explicitly observed
  // and are internally consistent with cacheWriteTokens (when cacheWriteTokens is also known).
  const usableBreakdown = explicit5m && explicit1h && !breakdownMismatch;
  const declaredVerified = declaredValid && declared === 'verified';

  // cacheWriteBreakdownPresent contract:
  //  - true  when cacheWriteTokens is explicitly 0 (nothing to break down), or when a
  //    consistent 5m+1h breakdown is present (matching cacheWriteTokens when it is known).
  //  - false when cacheWriteTokens > 0 but no usable (both-present, consistent) 5m/1h
  //    breakdown was observed, or when the breakdown that is present is internally
  //    inconsistent (5m + 1h does not match cacheWriteTokens).
  //  - A breakdown that is only partially present (only 5m, or only 1h) always counts as
  //    absent here, even if it happens to be non-zero, because it cannot be cross-checked
  //    against the other TTL or fully trusted for pricing.
  const cacheWriteBreakdownPresent = hasCacheWriteTotal && cacheWriteTokens === 0 ? true : usableBreakdown;

  let reconcileStatus;
  if (breakdownMismatch) reconcileStatus = 'mismatch';
  else if (declaredValid) reconcileStatus = declared;
  else if (hasCacheWriteTotal && cacheWriteTokens > 0 && !cacheWriteBreakdownPresent) reconcileStatus = 'partial';
  else if (hasCacheWriteTotal && cacheWriteTokens === 0 && !cacheWriteBreakdownPresent) reconcileStatus = 'partial';
  // A 5m/1h breakdown without the reported total cannot be cross-checked against anything,
  // so it is an incomplete accounting state rather than a verified one. Raw counts are kept.
  else if (!hasCacheWriteTotal && (explicit5m || explicit1h)) reconcileStatus = 'partial';
  else if (anyCount && !hasInput) reconcileStatus = 'partial';
  else if (anyCount && !hasOutput) reconcileStatus = 'partial';
  else reconcileStatus = 'verified';

  // Even an explicit upstream 'verified' cannot override a numerically impossible claim
  // (e.g. cacheWriteTokens === 0 asserted verified while a non-zero 5m/1h breakdown is present).
  if (reconcileStatus === 'verified' && declaredVerified && hasCacheWriteTotal && cacheWriteTokens === 0
    && (explicit5m || explicit1h) && (cacheWrite5mTokens || 0) + (cacheWrite1hTokens || 0) !== 0) reconcileStatus = 'mismatch';

  return {
    inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
    cacheWrite5mTokens, cacheWrite1hTokens,
    reconcileStatus, cacheWriteBreakdownPresent,
    observed,
  };
}

// Backwards-compatible strict gate: only an unambiguous, fully reconciled,
// non-partial observation counts as "usable" here. Callers that only need the
// raw observed counts (never to be dropped) should use extractClaudeTokenObservation
// directly instead of this strict wrapper.
export function claudeTokenUsage(usage) {
  const observation = extractClaudeTokenObservation(usage);
  if (!observation) return null;
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, cacheWrite5mTokens, cacheWrite1hTokens,
    reconcileStatus, observed } = observation;
  if (!tokenCount(inputTokens) || !tokenCount(cacheReadTokens) || !tokenCount(cacheWriteTokens) || !tokenCount(outputTokens)) return null;
  if (reconcileStatus !== 'verified') return null;
  // No cache write (or no breakdown at all) means nothing to split across TTLs; a breakdown
  // that is only half present, or that does not add up to the reported total, is rejected.
  const hasBreakdown = observed.cacheWrite5mTokens !== undefined || observed.cacheWrite1hTokens !== undefined;
  if (hasBreakdown && cacheWrite5mTokens + cacheWrite1hTokens !== cacheWriteTokens) return null;
  const selected = {
    input_tokens: inputTokens, cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: cacheWriteTokens, output_tokens: outputTokens,
    ...(hasBreakdown
      ? { cache_creation: { ephemeral_5m_input_tokens: cacheWrite5mTokens, ephemeral_1h_input_tokens: cacheWrite1hTokens } }
      : {}),
  };
  return selected;
}

function emptyProviderCostResult({ provider, model, unpricedReason }) {
  return { provider, model, costUsd: null, totalCostUsd: null, amount: null, unpricedReason };
}

export function calculateProviderCost({ provider, model, usage, perRequest = false } = {}) {
  if (!object(usage) || typeof model !== 'string') return null;
  let amount; let source; let sourceUrl; let coverage = 'text-tokens-standard';
  if (provider === 'openai') {
    const rates = Object.hasOwn(OPENAI, model) ? OPENAI[model] : null;
    const { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write, output_tokens: output } = usage;
    if (!rates || ![input, cached, write, output].every(tokenCount) || cached > input || write > 0 || (input > SHORT_CONTEXT_MAX_INPUT && !perRequest)) return null;
    const long = input > SHORT_CONTEXT_MAX_INPUT;
    amount = ((input - cached) * rates[0] * (long ? 2 : 1) + cached * rates[1] * (long ? 2 : 1) + output * rates[2] * (long ? 1.5 : 1)) / 1_000_000;
    source = 'openai-standard-api'; sourceUrl = OPENAI_PRICE_SOURCE;
    coverage = long ? 'text-tokens-standard-long-context-per-request' : 'text-tokens-standard-short-context';
  } else if (provider === 'anthropic') {
    const observation = extractClaudeTokenObservation(usage);
    // Structurally unusable usage (not object-shaped, or no recognized Claude token key at all):
    // there is nothing to observe, reconcile or price -- preserve the pre-existing `null` contract
    // rather than fabricating an "unpriced but observed" record with no counts in it.
    if (!observation) return null;
    const rates = Object.hasOwn(CLAUDE, model) ? CLAUDE[model] : null;
    if (observation.reconcileStatus === 'mismatch') return emptyProviderCostResult({ provider, model, unpricedReason: 'reconcile_not_verified' });
    if (observation.reconcileStatus !== 'verified') return emptyProviderCostResult({ provider, model, unpricedReason: 'reconcile_not_verified' });
    if (tokenCount(observation.cacheWriteTokens) && observation.cacheWriteTokens > 0 && !observation.cacheWriteBreakdownPresent) {
      return emptyProviderCostResult({ provider, model, unpricedReason: 'cache_write_breakdown_missing' });
    }
    if (!rates) return emptyProviderCostResult({ provider, model, unpricedReason: 'rate_unavailable' });
    if (!tokenCount(observation.inputTokens) || !tokenCount(observation.outputTokens) || !tokenCount(observation.cacheReadTokens)
      || !tokenCount(observation.cacheWriteTokens) || Object.keys(observation.observed).length === 0) {
      return emptyProviderCostResult({ provider, model, unpricedReason: 'usage_unavailable' });
    }
    amount = (observation.inputTokens * rates[0] + observation.cacheReadTokens * rates[1] + observation.outputTokens * rates[2]
      + (observation.cacheWrite5mTokens || 0) * rates[3] + (observation.cacheWrite1hTokens || 0) * rates[4]) / 1_000_000;
    source = 'anthropic-standard-api'; sourceUrl = 'https://platform.claude.com/docs/en/about-claude/pricing';
  } else if (provider === 'google') {
    const baseModel = /^(gemini-4-neon)-(?:low|medium|high|xhigh)$/.exec(model)?.[1]
      || /^(gemini-4-carbon)-(?:low|medium|high)$/.exec(model)?.[1] || model;
    const rates = Object.hasOwn(GEMINI, baseModel) ? GEMINI[baseModel] : null;
    const { promptTokenCount: input, cachedContentTokenCount: cached, candidatesTokenCount: output, thoughtsTokenCount: thinking, totalTokenCount: total } = usage;
    if (!rates || ![input, cached, output, thinking, total].every(tokenCount) || cached > input || total !== input + output + thinking
      || (usage.toolUsePromptTokenCount != null && usage.toolUsePromptTokenCount !== 0)) return null;
    amount = ((input - cached) * rates[0] + cached * rates[1] + (output + thinking) * rates[2]) / 1_000_000;
    source = 'google-standard-api'; sourceUrl = 'https://ai.google.dev/gemini-api/docs/pricing';
  } else return null;
  if (!Number.isFinite(amount)) return null;
  return { amount, costUsd: amount, totalCostUsd: amount, currency: 'USD', source, sourceUrl, priceDate: PRICE_DATE, coverage, model };
}