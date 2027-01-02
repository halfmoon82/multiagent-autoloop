// Multi-platform native & hub-acp/console-acp usage receipt extraction and read-only diagnostics.
// Strictly preserves provider cache semantics (never double-counts cached tokens into input),
// never fabricates fees or guesses amounts from model names, and never blocks turn completion.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readBillingSnapshot } from './billing-snapshot.mjs';
import { isOptStageAgent, resolveOptStagePlatform } from './opt-chain.mjs';
import {
  extractProviderUsage,
  extractReportedCostUsd,
  normalizeProvider,
  normalizeTokenUsage,
  observePromptUsage,
  promptBillingUsage,
  sanitizeScalarUsage,
} from './provider-usage.mjs';

const isObj = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finiteNonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const NO_MODEL_USES = new Set(['command', 'delivery', 'desktop', 'dsh', 'feishu', 'github', 'gitlab', 'webhook']);

function cleanUsage(usage) {
  if (!isObj(usage)) return null;
  const hasTokens = finiteNonNeg(usage.input) && finiteNonNeg(usage.output);
  const hasCost = finiteNonNeg(usage.cost);
  if (!hasTokens && !hasCost) return null;
  return {
    ...(hasTokens ? { input: usage.input, output: usage.output } : {}),
    ...(hasTokens && finiteNonNeg(usage.cached) ? { cached: usage.cached } : {}),
    ...(hasTokens && finiteNonNeg(usage.cacheWrite) && usage.cacheWrite > 0 ? { cacheWrite: usage.cacheWrite } : {}),
    ...(hasCost ? { cost: usage.cost } : {}),
  };
}

// Sanitized scalar observation passthrough for failed / cancelled / unpriced rounds.
// Only finite numbers, booleans and short status identifiers survive; prompt or reply bodies,
// paths, credentials and environment metadata are never carried across a usage boundary.
function newObservedBag() {
  return { observations: [], seen: new Set() };
}

function collectScalarObservation(bag, source, { dedupe = true, provider = null } = {}) {
  if (!isObj(bag) || !isObj(source)) return null;
  let scalar = null;
  try { scalar = sanitizeScalarUsage(source, { provider }); } catch { return null; }
  if (!scalar) return null;
  // The source observation's accounting state is authoritative: sanitizeScalarUsage may re-derive
  // counts through a lenient normalizer, but that re-derivation must never UPGRADE a partial,
  // unverified, or missing-cache-write-breakdown state into a verified one.
  const SAFE_ACCOUNTING_STRING = /^[A-Za-z0-9][A-Za-z0-9._:\/+-]{0,199}$/;
  if (typeof source.reconcileStatus === 'string' && SAFE_ACCOUNTING_STRING.test(source.reconcileStatus)) {
    scalar.reconcileStatus = source.reconcileStatus;
  }
  if (typeof source.unpricedReason === 'string' && SAFE_ACCOUNTING_STRING.test(source.unpricedReason)) {
    scalar.unpricedReason = source.unpricedReason;
  }
  if (typeof source.cacheWriteBreakdownPresent === 'boolean') {
    scalar.cacheWriteBreakdownPresent = source.cacheWriteBreakdownPresent;
  }
  // Pin the "explicitly unpriced" marker: a scalar projection never carries a price it does not have,
  // and downstream must never read a missing key as a priced round.
  if (scalar.cost == null && scalar.costUsd == null) scalar.costUsd = null;
  if (!dedupe) { bag.observations.push(scalar); return scalar; }
  const key = JSON.stringify(scalar);
  if (!bag.seen.has(key)) { bag.seen.add(key); bag.observations.push(scalar); }
  return scalar;
}

function observationSources(event) {
  try {
    if (!isObj(event)) return [];
    const modelUsage = isObj(event.modelUsage) ? Object.values(event.modelUsage) : [];
    const statsModels = isObj(event.stats?.models) ? Object.values(event.stats.models) : [];
    const billingRows = Array.isArray(event.billingUsage?.rows) ? event.billingUsage.rows : [];
    return [event.usage, event.usageMetadata, event._meta?.usage, event.message?.usage,
      isObj(event.billingUsage?.hubUsage) ? event.billingUsage.hubUsage : null,
      ...billingRows, ...modelUsage, ...statsModels].filter(isObj);
  } catch { return []; }
}

function carriesUsageCarrier(event) {
  try {
    return isObj(event) && (event.usage !== undefined || event.usageMetadata !== undefined
      || event.modelUsage !== undefined || event.billingUsage !== undefined || event._meta?.usage !== undefined);
  } catch { return false; }
}

// True when a round was observed but could not be strictly priced: not verified,
// missing the 5m/1h cache-write split, or missing a rate card.
function needsObservedUsage(observations, priced) {
  if (!observations.length) return false;
  if (!priced) return true;
  return observations.some(item => item.costUsd == null
    || (item.reconcileStatus != null && item.reconcileStatus !== 'verified')
    || item.cacheWriteBreakdownPresent === false);
}

function observedSummary(observations, costReported) {
  if (!observations.length) return {};
  // Report the weakest reconciled leg, never the most flattering one.
  const head = observations.find(item => item.reconcileStatus != null && item.reconcileStatus !== 'verified')
    || observations.find(item => item.unpricedReason != null)
    || observations[0];
  let reason = head.unpricedReason ?? null;
  if (reason == null && !costReported
    && (head.reconcileStatus == null || head.reconcileStatus !== 'verified' || head.cacheWriteBreakdownPresent === false)) {
    // A leg that was never strictly reconciled (or never carried the 5m/1h cache-write split)
    // cannot be presented as merely "verified but rate-limited": strict pricing requires both,
    // so the summary reports the reconciliation gap instead of implying the rate card is at fault.
    reason = 'reconcile_not_verified';
  }
  return {
    observedUsage: observations,
    reconcileStatus: head.reconcileStatus ?? null,
    unpricedReason: costReported ? null : reason,
  };
}

function emptyAcc() {
  return { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0, hasCost: false, cost: 0 };
}

function addToAcc(acc, usage) {
  if (!usage) return;
  if (finiteNonNeg(usage.input) && finiteNonNeg(usage.output)) {
    acc.hasTokens = true;
    acc.input += usage.input;
    acc.output += usage.output;
    if (finiteNonNeg(usage.cached)) { acc.hasCached = true; acc.cached += usage.cached; }
    if (finiteNonNeg(usage.cacheWrite) && usage.cacheWrite > 0) { acc.hasCacheWrite = true; acc.cacheWrite += usage.cacheWrite; }
  }
  if (finiteNonNeg(usage.cost)) {
    acc.hasCost = true;
    acc.cost += usage.cost;
  }
}

function usageFromObservedRows(rows, provider = null) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const canonical = normalizeProvider(provider);
  const acc = emptyAcc();
  for (const row of rows) {
    if (!isObj(row) || row.reconcileStatus === 'mismatch') continue;
    const raw = isObj(row.usage) ? row.usage : row;
    const input = raw.input;
    const output = raw.output;
    if (!finiteNonNeg(input) || !finiteNonNeg(output)) continue;
    const cached = finiteNonNeg(raw.cached) ? raw.cached : 0;
    const cacheWrite = finiteNonNeg(raw.cacheWrite) ? raw.cacheWrite : 0;
    // Explicit row.provider or caller's canonical platform takes precedence over row.model:
    // multi-model hosts (e.g. WorkBuddy running claude-sonnet-5-5 over ACP) report inclusive input.
    const rowProvider = normalizeProvider(row.provider) || canonical
      || (row.source === 'sdk' ? 'anthropic' : null);
    // Anthropic SDK observations keep input uncached; Hub usage.input represents total input tokens.
    const alreadyInclusive = finiteNonNeg(raw.totalTokens) && raw.totalTokens === input + output && cached + cacheWrite <= input;
    const hubInput = !alreadyInclusive && (rowProvider === 'anthropic' || cached + cacheWrite > input)
      ? input + cached + cacheWrite
      : input;
    addToAcc(acc, {
      input: hubInput,
      output,
      ...(finiteNonNeg(raw.cached) ? { cached: raw.cached } : {}),
      ...(cacheWrite > 0 ? { cacheWrite } : {}),
    });
  }
  return finalizeAcc(acc);
}

function finalizeAcc(acc) {
  if (!acc.hasTokens && !acc.hasCost) return null;
  return {
    ...(acc.hasTokens ? { input: acc.input, output: acc.output } : {}),
    ...(acc.hasTokens && acc.hasCached ? { cached: acc.cached } : {}),
    ...(acc.hasTokens && acc.hasCacheWrite ? { cacheWrite: acc.cacheWrite } : {}),
    ...(acc.hasCost ? { cost: acc.cost } : {}),
  };
}

function isContextOnlyUpdate(event) {
  if (!isObj(event)) return false;
  if (event.sessionUpdate !== 'usage_update' && event.type !== 'usage_update') return false;
  return ('used' in event || 'size' in event) && !isObj(event.usage)
    && !('input_tokens' in event) && !('inputTokens' in event)
    && !('prompt_tokens' in event) && !('promptTokens' in event);
}

const KNOWN_USAGE_REPORTING_PLATFORMS = new Set(['codex', 'claude']);

function isProtocolUnreported({ reported, conflicted, platform, sawCompletedTurn, sawContextOnlyUpdate }) {
  if (reported || conflicted) return false;
  if (!sawCompletedTurn && !sawContextOnlyUpdate) return false;
  const canonical = platform ? canonicalPlatformFromHint(platform) : null;
  if (canonical && KNOWN_USAGE_REPORTING_PLATFORMS.has(canonical)) return false;
  return true;
}

function parseEventsFromStdout(stdout, state) {
  const events = [];
  let lineParseErrors = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { lineParseErrors += 1; continue; }
    if (isObj(parsed)) events.push(parsed);
  }
  if (!events.length && lineParseErrors > 0) {
    try {
      const whole = JSON.parse(stdout.trim());
      if (isObj(whole)) {
        events.push(whole);
        lineParseErrors = 0;
      }
    } catch { /* keep line parse error count */ }
  }
  state.parseErrors += lineParseErrors;
  return events;
}

function parseNdjsonInto(stdout, state, { platform = null } = {}) {
  if (typeof stdout !== 'string' || !stdout) return;
  const pendingAssistant = new Map();
  const pendingKeyedUpdates = new Map();
  let pendingCumulativeUpdate = null;
  let pendingUpdateFromSessionUpdate = false;
  let turnUpdateUsdCost = null;

  const takePending = () => {
    const acc = emptyAcc();
    if (pendingKeyedUpdates.size) {
      for (const item of pendingKeyedUpdates.values()) addToAcc(acc, item);
    } else if (pendingCumulativeUpdate) {
      addToAcc(acc, pendingCumulativeUpdate);
    } else if (pendingAssistant.size) {
      for (const item of pendingAssistant.values()) addToAcc(acc, item);
    }
    pendingAssistant.clear();
    pendingKeyedUpdates.clear();
    pendingCumulativeUpdate = null;
    pendingUpdateFromSessionUpdate = false;
    return finalizeAcc(acc);
  };

  const clearPending = () => {
    pendingAssistant.clear();
    pendingKeyedUpdates.clear();
    pendingCumulativeUpdate = null;
    pendingUpdateFromSessionUpdate = false;
  };

  const events = parseEventsFromStdout(stdout, state);
  for (const event of events) {
    if (state.observed && carriesUsageCarrier(event)) {
      for (const source of observationSources(event)) collectScalarObservation(state.observed, source);
    }
    if (isContextOnlyUpdate(event)) {
      state.sawContextOnlyUpdate = true;
      const usd = extractReportedCostUsd(event);
      if (usd != null) turnUpdateUsdCost = usd;
      continue;
    }

    if (event.type === 'turn.completed') {
      state.sawCompletedTurn = true;
      const extracted = extractProviderUsage({ platform: platform || 'codex', event });
      if (extracted) {
        const clean = cleanUsage(extracted);
        if (clean && !finiteNonNeg(clean.cost) && turnUpdateUsdCost != null) clean.cost = turnUpdateUsdCost;
        addToAcc(state.acc, clean);
        state.turns += 1;
        for (const m of extracted.models || []) state.models.add(m);
      } else if (isObj(event.usage)) {
        state.parseErrors += 1;
      }
      clearPending();
      turnUpdateUsdCost = null;
      continue;
    }

    if (event.type === 'assistant' && isObj(event.message)) {
      const msgId = typeof event.message.id === 'string' && event.message.id ? event.message.id : null;
      if (isObj(event.message.usage)) {
        const extracted = extractProviderUsage({ platform: platform || 'claude', event });
        if (extracted) {
          if (msgId) pendingAssistant.set(msgId, extracted);
          else pendingCumulativeUpdate = extracted;
          for (const m of extracted.models || []) state.models.add(m);
        }
      }
      continue;
    }

    if (event.type === 'usage_update' || event.sessionUpdate === 'usage_update'
      || event.type === 'token_count' || event.sessionUpdate === 'token_count'
      || (event.type === 'event_msg' && event.payload?.type === 'token_count')) {
      const usd = extractReportedCostUsd(event);
      if (usd != null) turnUpdateUsdCost = usd;
      const extracted = extractProviderUsage({ platform, event });
      if (extracted) {
        const key = typeof event.id === 'string' && event.id ? event.id
          : typeof event.messageId === 'string' && event.messageId ? event.messageId : null;
        if (key) pendingKeyedUpdates.set(key, extracted);
        else pendingCumulativeUpdate = extracted;
        pendingUpdateFromSessionUpdate = event.sessionUpdate === 'usage_update' && event.type !== 'usage_update';
        for (const m of extracted.models || []) state.models.add(m);
      }
      continue;
    }

    const isStandaloneStats = !event.type && !event.finished && (isObj(event.stats?.models) || isObj(event.usageMetadata) || isObj(event.usage_metadata));
    if (event.type === 'result' || event.finished === true || isStandaloneStats) {
      state.sawCompletedTurn = true;
      const extracted = extractProviderUsage({ platform, event });
      let rawClean = cleanUsage(extracted);
      if (!rawClean && event.ok !== false && !event.error && Array.isArray(event.observedUsage) && event.observedUsage.length) {
        rawClean = cleanUsage(usageFromObservedRows(event.observedUsage, platform));
      }
      const identity = typeof event.session === 'string' && event.session ? `session:${event.session}`
        : typeof event.uuid === 'string' && event.uuid ? `uuid:${event.uuid}` : null;
      const hasUsageCarrier = Boolean(rawClean) || event.billingUsage !== undefined || event.usage !== undefined;

      if (identity && hasUsageCarrier) {
        const fingerprint = JSON.stringify(rawClean || null);
        if (state.seenIdentities.has(identity)) {
          if (state.seenIdentities.get(identity) !== fingerprint) {
            state.conflicted = true;
            state.parseErrors += 1;
          }
          clearPending();
          turnUpdateUsdCost = null;
          continue;
        }
        state.seenIdentities.set(identity, fingerprint);
      }

      const pending = takePending();
      let merged = null;
      if (rawClean) {
        const cleanHasTokens = finiteNonNeg(rawClean.input) && finiteNonNeg(rawClean.output);
        if (!cleanHasTokens && pending) {
          merged = {
            ...pending,
            ...(finiteNonNeg(rawClean.cost) ? { cost: rawClean.cost } : {}),
          };
        } else {
          merged = { ...rawClean };
        }
      } else if (pending) {
        merged = { ...pending };
      }

      if (!merged && turnUpdateUsdCost != null) {
        merged = { cost: turnUpdateUsdCost };
      } else if (merged && !finiteNonNeg(merged.cost) && turnUpdateUsdCost != null) {
        merged.cost = turnUpdateUsdCost;
      }

      if (merged) {
        addToAcc(state.acc, merged);
        state.turns += 1;
        for (const m of extracted?.models || []) state.models.add(m);
      }
      turnUpdateUsdCost = null;
    }
  }

  // Mid-turn cancellation or failure without a final result frame: preserve real tokens already spent.
  // Only once the transcript has confirmed at least one round with a terminal frame, though: a run
  // that never reached a result / turn.completed frame has no confirmed round at all, so promoting
  // its streamed usage_update deltas into billing `usage` (and thus `reported`) would claim a price
  // for work the protocol never acknowledged. Those counts stay observable as sanitized scalar
  // observations (observedUsage) instead, which is exactly where a crashed round is accounted for.
  const trailingFromSessionUpdateOnly = pendingUpdateFromSessionUpdate && !pendingAssistant.size;
  const trailing = takePending();
  if (trailing) {
    const skipUnconfirmedAcp = !state.sawCompletedTurn && trailingFromSessionUpdateOnly;
    if (!skipUnconfirmedAcp) {
      if (!finiteNonNeg(trailing.cost) && turnUpdateUsdCost != null) trailing.cost = turnUpdateUsdCost;
      addToAcc(state.acc, trailing);
      state.turns += 1;
    }
    turnUpdateUsdCost = null;
  } else if (turnUpdateUsdCost != null && state.sawCompletedTurn) {
    addToAcc(state.acc, { cost: turnUpdateUsdCost });
    turnUpdateUsdCost = null;
  }
}

export function readHubAcpReceipt(stdout, { platform = null, channel = 'unknown' } = {}) {
  const state = {
    acc: emptyAcc(),
    seenIdentities: new Map(),
    models: new Set(),
    turns: 0,
    parseErrors: 0,
    conflicted: false,
    sawCompletedTurn: false,
    sawContextOnlyUpdate: false,
    observed: newObservedBag(),
  };
  try {
    parseNdjsonInto(stdout, state, { platform });
  } catch {
    state.parseErrors += 1;
  }
  const usage = state.conflicted ? null : finalizeAcc(state.acc);
  const tokenReported = Boolean(usage && finiteNonNeg(usage.input) && finiteNonNeg(usage.output));
  const costReported = Boolean(usage && finiteNonNeg(usage.cost));
  const reported = tokenReported || costReported;
  return {
    usage,
    reported,
    tokenReported,
    costReported,
    conflicted: state.conflicted,
    protocolUnreported: isProtocolUnreported({
      reported,
      conflicted: state.conflicted,
      platform,
      sawCompletedTurn: state.sawCompletedTurn,
      sawContextOnlyUpdate: state.sawContextOnlyUpdate,
    }),
    platform: platform || null,
    channel: channel || 'unknown',
    models: [...state.models].sort(),
    turns: state.turns,
    parseErrors: state.parseErrors,
    ...observedSummary(state.conflicted ? [] : state.observed?.observations || [], costReported),
  };
}

// Safely attach normalized Hub `usage` (and `billingUsage` when available) to a hub-acp/console-acp
// result payload. Receipt parsing exceptions never block business turn completion.
export function buildHubAcpResultEvent(baseResult, {
  platform = null, use = null, sessionId = null, response = null, billingUsage = null, observedUsage = null, claude = null, updates = null,
  failureMode = false, includeScalarUsageOnly = false,
} = {}) {
  const base = isObj(baseResult) ? { ...baseResult } : {};
  const failed = failureMode === true || includeScalarUsageOnly === true || base.ok === false || base.error != null;
  const observedRowsOf = value => (Array.isArray(value) ? value : Array.isArray(value?.observations) ? value.observations : []);
  const resolvedProvider = normalizeProvider(platform || use || billingUsage?.provider || observedUsage?.provider);
  try {
    if (failed) {
      // Failure / cancel / reconciliation-exception branch: only sanitized scalar observations may
      // cross this boundary. No prompt or reply body, no billing rows, no credentials or environment.
      const bag = newObservedBag();
      const explicitObserved = observedRowsOf(observedUsage);
      if (explicitObserved.length) {
        // Already deduplicated per-message list from the session: preserve distinct messages even
        // when two messages happen to share identical numeric counts.
        for (const row of explicitObserved) collectScalarObservation(bag, row, { dedupe: false, provider: resolvedProvider });
      }
      if (!bag.observations.length && Array.isArray(billingUsage?.rows) && billingUsage.rows.length) {
        for (const row of billingUsage.rows) collectScalarObservation(bag, row, { dedupe: false, provider: resolvedProvider });
      }
      if (!bag.observations.length) {
        for (const row of observedRowsOf(billingUsage?.observedUsage)) collectScalarObservation(bag, row, { provider: resolvedProvider });
        if (isObj(billingUsage?.hubUsage)) collectScalarObservation(bag, billingUsage.hubUsage, { provider: resolvedProvider });
        if (isObj(base.usage)) collectScalarObservation(bag, base.usage, { provider: resolvedProvider });
      }
      let observed = bag.observations;
      if (!observed.length) {
        try {
          for (const item of observePromptUsage({ use: use || platform || resolvedProvider, sessionId, response, claude, updates }).observations || []) {
            collectScalarObservation(bag, item, { provider: resolvedProvider });
          }
        } catch { /* never block a failed turn on usage extraction */ }
        observed = bag.observations;
      }
      if (!observed.length) return base;
      const priced = finiteNonNeg(base.usage?.cost) || finiteNonNeg(billingUsage?.rows?.[0]?.cost);
      return { ...base, ...observedSummary(observed, priced) };
    }
    const resolvedBilling = billingUsage || (response ? promptBillingUsage({ use: use || platform || resolvedProvider, sessionId, response, claude }) : null);
    const extracted = extractProviderUsage({ platform: platform || resolvedProvider, use: use || resolvedProvider, response, billingUsage: resolvedBilling, updates });
    const observations = [];
    const bag = newObservedBag();
    const explicitObserved = observedRowsOf(observedUsage);
    const billingRows = Array.isArray(resolvedBilling?.rows) ? resolvedBilling.rows : [];
    const billingObserved = observedRowsOf(resolvedBilling?.observedUsage);
    const coveredModels = new Set();
    const noteModel = row => { if (typeof row?.model === 'string' && row.model) coveredModels.add(row.model); };
    let hasPerMessageSdkRows = false;
    if (billingRows.length) {
      hasPerMessageSdkRows = true;
      for (const row of billingRows) { noteModel(row); collectScalarObservation(bag, row, { dedupe: false, provider: resolvedProvider }); }
    } else if (explicitObserved.length) {
      hasPerMessageSdkRows = true;
      for (const row of explicitObserved) { noteModel(row); collectScalarObservation(bag, row, { dedupe: false, provider: resolvedProvider }); }
    } else if (billingObserved.length) {
      hasPerMessageSdkRows = true;
      for (const row of billingObserved) { noteModel(row); collectScalarObservation(bag, row, { dedupe: false, provider: resolvedProvider }); }
    }
    if (isObj(resolvedBilling?.hubUsage) && !bag.observations.length) {
      collectScalarObservation(bag, resolvedBilling.hubUsage, { provider: resolvedProvider });
    }
    const promptObs = observePromptUsage({ use: use || platform || resolvedProvider, sessionId, response, claude, updates }).observations || [];
    const sdkFromPrompt = promptObs.filter(item => item?.source === 'sdk');
    if (sdkFromPrompt.length) {
      hasPerMessageSdkRows = true;
      for (const item of sdkFromPrompt) noteModel(item);
      if (!bag.observations.length) {
        for (const item of sdkFromPrompt) collectScalarObservation(bag, item, { dedupe: false, provider: resolvedProvider });
      }
    }
    for (const item of promptObs) {
      if (item?.source === 'sdk') continue;
      // Do not append cumulative quota rows already covered by per-message SDK rows; doing so would
      // duplicate counts and falsely downgrade a verified multi-message Claude turn to partial.
      if ((item?.source === 'quota' || item?.source === 'quota_cumulative') && hasPerMessageSdkRows
        && (!item.model || coveredModels.size === 0 || coveredModels.has(item.model))) continue;
      collectScalarObservation(bag, item, { provider: resolvedProvider });
    }
    if (Array.isArray(extracted?.observedUsage)) {
      for (const item of extracted.observedUsage) collectScalarObservation(bag, item, { provider: resolvedProvider });
    }
    observations.push(...bag.observations);
    const hasCumulativeQuota = resolvedProvider === 'anthropic' && !resolvedBilling
      && sdkFromPrompt.length > 0 && promptObs.some(item => item?.source === 'quota_cumulative');
    const usage = hasCumulativeQuota
      ? cleanUsage(usageFromObservedRows(sdkFromPrompt, 'anthropic'))
      : (cleanUsage(extracted) || cleanUsage(usageFromObservedRows(
        explicitObserved.length ? explicitObserved : observations,
        resolvedProvider,
      )));
    const priced = finiteNonNeg(usage?.cost);
    return {
      ...base,
      ...(usage ? { usage } : {}),
      ...(resolvedBilling ? { billingUsage: resolvedBilling } : {}),
      ...(needsObservedUsage(observations, priced) ? observedSummary(observations, priced) : {}),
    };
  } catch {
    return base;
  }
}

// Hub plugin output parser matching plugins/hub-acp & plugins/console-acp read() contract,
// additionally backfilling normalized `usage` from billingUsage/native frames when absent.
export function parseHubAcpPluginOutput(stdout, code, stderr, { platform = null, channel = 'hub-acp' } = {}) {
  const result = {};
  if (typeof stdout === 'string') {
    for (const line of stdout.trim().split('\n')) {
      try {
        const parsed = JSON.parse(line);
        if (isObj(parsed)) Object.assign(result, parsed);
      } catch { /* ignore non-JSON lines */ }
    }
  }
  const receipt = readHubAcpReceipt(typeof stdout === 'string' ? stdout : '', { platform, channel });
  let fallback = null;
  if (!receipt.reported && !receipt.conflicted && isObj(result.usage)) {
    const normalized = normalizeTokenUsage(result.usage, { provider: platform });
    const cost = extractReportedCostUsd(result) ?? (
      'input' in result.usage && 'output' in result.usage && !('input_tokens' in result.usage) && !('inputTokens' in result.usage)
      && (result.usage.currency == null || (typeof result.usage.currency === 'string' && result.usage.currency.trim().toUpperCase() === 'USD'))
      && finiteNonNeg(result.usage.cost) ? result.usage.cost : null
    );
    fallback = cleanUsage({ ...(normalized || {}), ...(cost != null ? { cost } : {}) });
  }
  const usage = receipt.conflicted ? null : (receipt.usage || fallback);
  const { usage: _rawUsage, ...rest } = result;
  // Failed / cancelled rounds still carry sanitized scalar observations; they are never priced here.
  const observedBag = receipt.conflicted ? null : newObservedBag();
  for (const item of [...(receipt.observedUsage || []), ...(Array.isArray(result.observedUsage) ? result.observedUsage : isObj(result.observedUsage) ? [result.observedUsage] : [])]) {
    if (observedBag) collectScalarObservation(observedBag, item);
  }
  if (observedBag && isObj(result.usage)) collectScalarObservation(observedBag, result.usage);
  const observed = observedBag?.observations || [];
  const observedFields = observed.length ? observedSummary(observed, finiteNonNeg(usage?.cost)) : {};
  if (code !== null && (code !== 0 || !result.finished || result.error)) {
    return {
      session: result.session,
      started: result.started,
      error: result.error || String(stderr || '').slice(-300) || 'Hub ACP worker failed',
      ...(usage ? { usage } : {}),
      ...observedFields,
    };
  }
  return usage || observed.length ? { ...rest, ...(usage ? { usage } : {}), ...observedFields } : rest;
}

function localAttemptDirs(root, runId, index) {
  if (index instanceof Map) return index.get(Number(runId)) || [];
  if (!root || !Number.isSafeInteger(Number(runId))) return [];
  const base = path.join(root, 'worker', 'runs');
  const prefix = `${Number(runId)}-`;
  let names;
  try { names = readdirSync(base); } catch { return []; }
  const dirs = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)-(\d+)$/.exec(name);
    if (!match || Number(match[1]) !== Number(runId)) continue;
    dirs.push({ number: Number(match[2]), dir: path.join(base, name) });
  }
  return dirs.sort((a, b) => a.number - b.number);
}

const logUsageCache = new Map();

export function extractRunUsageFromLogs({ root, runId, index = null, platform = null, channel = null, now = Date.now } = {}) {
  const empty = {
    usage: null,
    reported: false,
    tokenReported: false,
    costReported: false,
    conflicted: false,
    protocolUnreported: false,
    platform: platform || null,
    channel: channel || 'unknown',
    models: [],
    turns: 0,
    attempts: 0,
    parseErrors: 0,
  };
  if (!root || !Number.isSafeInteger(Number(runId))) return empty;
  const dirs = [...localAttemptDirs(root, runId, index)].sort((a, b) => a.number - b.number);
  if (!dirs.length) return empty;

  const entries = [];
  const signature = [];
  for (const { dir } of dirs) {
    const snapshot = readBillingSnapshot(dir);
    let files;
    try { files = readdirSync(dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort(); } catch { continue; }
    for (const file of files) {
      const full = path.join(dir, file);
      let stat;
      try { stat = statSync(full); } catch { continue; }
      const entryPlatform = snapshot?.platform || platform || null;
      signature.push([full, stat.size, stat.ctimeMs, stat.mtimeMs, entryPlatform]);
      entries.push({ full, platform: entryPlatform });
    }
  }
  if (!entries.length) return { ...empty, attempts: dirs.length };

  const cacheKey = JSON.stringify([root, Number(runId), platform || null, channel || null]);
  const stamp = JSON.stringify(signature);
  const at = typeof now === 'function' ? now() : Date.now();
  const cached = logUsageCache.get(cacheKey);
  if (cached?.stamp === stamp && at - cached.at < 15_000) return cached.result;

  const state = {
    acc: emptyAcc(),
    seenIdentities: new Map(),
    models: new Set(),
    turns: 0,
    parseErrors: 0,
    conflicted: false,
    sawCompletedTurn: false,
    sawContextOnlyUpdate: false,
    observed: newObservedBag(),
  };
  let resolvedPlatform = null;
  for (const entry of entries) {
    if (!resolvedPlatform && entry.platform) resolvedPlatform = entry.platform;
    let text;
    try { text = readFileSync(entry.full, 'utf8'); } catch { continue; }
    parseNdjsonInto(text, state, { platform: entry.platform });
  }
  resolvedPlatform = resolvedPlatform || platform || null;
  const usage = state.conflicted ? null : finalizeAcc(state.acc);
  const tokenReported = Boolean(usage && finiteNonNeg(usage.input) && finiteNonNeg(usage.output));
  const costReported = Boolean(usage && finiteNonNeg(usage.cost));
  const reported = tokenReported || costReported;
  const result = {
    usage,
    reported,
    tokenReported,
    costReported,
    conflicted: state.conflicted,
    protocolUnreported: isProtocolUnreported({
      reported,
      conflicted: state.conflicted,
      platform: resolvedPlatform,
      sawCompletedTurn: state.sawCompletedTurn,
      sawContextOnlyUpdate: state.sawContextOnlyUpdate,
    }),
    platform: resolvedPlatform,
    channel: channel || 'unknown',
    models: [...state.models].sort(),
    turns: state.turns,
    attempts: dirs.length,
    parseErrors: state.parseErrors,
    ...observedSummary(state.conflicted ? [] : state.observed?.observations || [], costReported),
  };
  logUsageCache.set(cacheKey, { stamp, at, result });
  if (logUsageCache.size > 1024) logUsageCache.delete(logUsageCache.keys().next().value);
  return result;
}

export function canonicalPlatformFromHint(id, agent, agents = {}, seen = new Set()) {
  if (id) {
    if (seen.has(id)) return 'unknown';
    seen.add(id);
  }
  if (isOptStageAgent(id, agent)) {
    const stagePlatform = resolveOptStagePlatform(id, agent, agents);
    if (stagePlatform) return canonicalPlatformFromHint(stagePlatform, agents[stagePlatform], agents, seen);
  }
  if (isObj(agent) && ['hub-session', 'console-session'].includes(agent.command?.[0]) && agent.command[1]) {
    const sourceId = agent.command[1];
    return canonicalPlatformFromHint(sourceId, agents[sourceId], agents, seen);
  }
  const use = String(agent?.use || '').trim().toLowerCase();
  if (use === 'codex' || use === 'claude') return use;
  const rawCmd = String(agent?.command?.[0] || agent?.program || '');
  const executable = rawCmd.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  if (executable === 'agy' || executable === 'antigravity') return 'antigravity';
  if (executable === 'codebuddy' || executable === 'workbuddy') return 'workbuddy';
  if (executable === 'easycode' || executable === 'easycode-acp') return 'easycode';
  if (executable === 'codex') return 'codex';
  if (executable === 'claude') return 'claude';
  const stripped = String(id || '').trim().toLowerCase()
    .replace(/^coord-acp-/, '')
    .replace(/-tier-(?:light|standard|heavy)$/, '');
  if (stripped === 'openai' || stripped.includes('codex')) return 'codex';
  if (stripped === 'anthropic' || stripped.includes('claude')) return 'claude';
  if (stripped === 'google' || stripped.includes('antigravity') || stripped.includes('gemini') || stripped === 'agy') return 'antigravity';
  if (stripped.includes('workbuddy') || stripped.includes('codebuddy')) return 'workbuddy';
  if (stripped.includes('easycode') || stripped.includes('easy-code') || stripped.includes('easy code')) return 'easycode';
  return stripped || 'unknown';
}

function classifyRunChannel(agent, agentId = '') {
  if (isOptStageAgent(agentId, agent)) return 'opt-chain';
  const use = String(agent?.use || '').trim().toLowerCase();
  if (!use) return 'unknown';
  if (NO_MODEL_USES.has(use)) return 'no-model';
  if (use === 'hub-acp' || use === 'console-acp' || use === 'acp') return use;
  if (use === 'codex' || use === 'claude' || use === 'antigravity' || use === 'workbuddy') return 'native';
  return use;
}

function hasDeterminedBillingState(usage) {
  if (!isObj(usage)) return false;
  if (finiteNonNeg(usage.cost) || finiteNonNeg(usage.officialCost?.amount)) return true;
  if (!isObj(usage.billing)) return false;
  const { subscription = 0, priced = 0, unavailable = 0, unknown = 0 } = usage.billing;
  return (subscription + priced + unavailable) > 0 && unknown === 0;
}

function emptyBucket(extra = {}) {
  return {
    ...extra,
    totalRounds: 0,
    tokenRounds: 0,
    missingTokenRounds: 0,
    tokenMissingRate: 0,
    reportedCostRounds: 0,
    officialCostRounds: 0,
    billingStateRounds: 0,
    missingBillingRounds: 0,
    billingMissingRate: 0,
    protocolUnreportedRounds: 0,
    unexpectedMissingTokenRounds: 0,
  };
}

function recordBucket(bucket, { hasTokens, hasReportedCost, hasOfficialCost, hasBillingState, protocolUnreported }) {
  bucket.totalRounds += 1;
  if (hasTokens) bucket.tokenRounds += 1;
  else bucket.missingTokenRounds += 1;
  if (hasReportedCost) bucket.reportedCostRounds += 1;
  if (hasOfficialCost) bucket.officialCostRounds += 1;
  if (hasBillingState) bucket.billingStateRounds += 1;
  else bucket.missingBillingRounds += 1;
  if (!hasTokens && protocolUnreported) bucket.protocolUnreportedRounds += 1;
  if (!hasTokens && !protocolUnreported) bucket.unexpectedMissingTokenRounds += 1;
}

function finalizeBucket(bucket) {
  const total = bucket.totalRounds;
  return {
    ...bucket,
    tokenMissingRate: total ? bucket.missingTokenRounds / total : 0,
    billingMissingRate: total ? bucket.missingBillingRounds / total : 0,
  };
}

// Read-only diagnostic aggregation by platform and channel; never mutates runs or fabricates fees.
export function diagnoseUsageReceipts({ runs = [], agents = {}, root = null, index = null, noModelAgents = null } = {}) {
  const totals = emptyBucket();
  const byPlatform = new Map();
  const byChannel = new Map();
  const byPlatformChannel = new Map();
  const noModelSet = noModelAgents instanceof Set ? noModelAgents : new Set();
  let excludedNoModel = 0;
  let excludedIncomplete = 0;

  const ensure = (map, key, extra = {}) => {
    let bucket = map.get(key);
    if (!bucket) { bucket = emptyBucket(extra); map.set(key, bucket); }
    return bucket;
  };

  for (const run of Array.isArray(runs) ? runs : []) {
    if (!isObj(run)) continue;
    const agentId = String(run.agent || '').trim();
    const agent = agentId && isObj(agents) ? agents[agentId] : null;
    const channel = classifyRunChannel(agent, agentId);
    const isOptStage = isOptStageAgent(agentId, agent);
    if (!isOptStage && (run.usageNoModel || noModelSet.has(agentId) || channel === 'no-model')) {
      excludedNoModel += 1;
      continue;
    }
    const terminal = Boolean(run.finishedAt) || ['done', 'nothing'].includes(run.state);
    const started = Boolean(run.claimedAt || run.usage) || ['done', 'nothing'].includes(run.state);
    if (!terminal || !started) {
      excludedIncomplete += 1;
      continue;
    }

    const usage = isObj(run.usage) ? run.usage : null;
    const hasTokens = Boolean(usage && (finiteNonNeg(usage.input) || finiteNonNeg(usage.output)));
    const hasReportedCost = Boolean(usage && finiteNonNeg(usage.cost));
    const hasOfficialCost = Boolean(usage && finiteNonNeg(usage.officialCost?.amount));
    const hasBillingState = hasDeterminedBillingState(usage);

    let snapshotPlatform = null;
    let protocolUnreported = Boolean(run.usageUnreportable || usage?.protocolUnreported);
    if (root && Number.isSafeInteger(Number(run.id))) {
      const dirs = localAttemptDirs(root, run.id, index);
      for (const { dir } of dirs) {
        const snap = readBillingSnapshot(dir);
        if (snap?.platform) { snapshotPlatform = canonicalPlatformFromHint(snap.platform); break; }
      }
    }
    const platform = snapshotPlatform || canonicalPlatformFromHint(agentId, agent, agents);
    if (root && Number.isSafeInteger(Number(run.id)) && !hasTokens && !protocolUnreported) {
      const logReceipt = extractRunUsageFromLogs({ root, runId: run.id, index, platform, channel });
      if (logReceipt.protocolUnreported) protocolUnreported = true;
    }
    const observation = { hasTokens, hasReportedCost, hasOfficialCost, hasBillingState, protocolUnreported };
    recordBucket(totals, observation);
    recordBucket(ensure(byPlatform, platform), observation);
    recordBucket(ensure(byChannel, channel), observation);
    recordBucket(ensure(byPlatformChannel, `${platform}:${channel}`, { platform, channel }), observation);
  }

  return {
    totals: finalizeBucket(totals),
    byPlatform: Object.fromEntries([...byPlatform.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, finalizeBucket(v)])),
    byChannel: Object.fromEntries([...byChannel.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, finalizeBucket(v)])),
    byPlatformChannel: Object.fromEntries([...byPlatformChannel.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, finalizeBucket(v)])),
    excludedNoModel,
    excludedIncomplete,
  };
}
