import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readBillingSnapshot } from './billing-snapshot.mjs';
import { calculateProviderCost, PRICE_DATE, OPENAI_PRICE_SOURCE, SHORT_CONTEXT_MAX_INPUT, tokenCount } from './provider-cost.mjs';
import { ClaudeUsageCollector, nativeClaudeBillingUsage, nativeGoogleBillingUsage } from './provider-usage.mjs';
import { canonicalPlatformFromHint, extractRunUsageFromLogs } from './hub-acp-usage.mjs';

export const OFFICIAL_COST_PRICE_DATE = PRICE_DATE;
export const OFFICIAL_COST_SOURCE = OPENAI_PRICE_SOURCE;
export const calculateCodexOfficialCost = options => calculateProviderCost({ ...options, provider: 'openai' });

function completedUsageEvents(file) {
  const events = [];
  let threadId = null;
  let claude = new ClaudeUsageCollector();
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return events; }
  for (const line of text.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'thread.started' && typeof event.thread_id === 'string') threadId = event.thread_id;
    else if (event?.type === 'turn.completed') events.push({ threadId, usage: event.usage });
    else if (event?.type === 'turn.failed' || (event?.finished === true && event.error)) events.push({ providerResult: true, evidence: null });
    else if (event?.type === 'assistant') claude.observe(event);
    else if (event?.type === 'result') {
      events.push({ evidence: event.billingUsage || nativeClaudeBillingUsage(event, claude) || nativeGoogleBillingUsage(event), identity: event.session || event.uuid || null, providerResult: true });
      claude = new ClaudeUsageCollector();
    }
  }
  return events;
}

function priceAccumulatedTurn(homeDir, threadId, usage) {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return null;
  if (!['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'].every(key => tokenCount(usage?.[key]))) return null;
  const files = [];
  const base = path.join(homeDir, '.codex', 'sessions');
  try {
    for (const year of readdirSync(base)) for (const month of readdirSync(path.join(base, year))) {
      for (const day of readdirSync(path.join(base, year, month))) {
        const dir = path.join(base, year, month, day);
        for (const name of readdirSync(dir)) if (name.includes(threadId) && name.endsWith('.jsonl')) files.push(path.join(dir, name));
      }
    }
  } catch { return null; }
  if (files.length !== 1) return null;
  let lines;
  try { lines = readFileSync(files[0], 'utf8').split(/\r?\n/); } catch { return null; }
  const keys = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'cache_write_input_tokens'];
  let previous = Object.fromEntries(keys.map(key => [key, 0]));
  let turn = null;
  const matches = [];
  const knownModels = new Set();
  let sawTurn = false;
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const payload = event?.payload;
    if (event.type === 'session_meta' && (payload?.model || event.model)) knownModels.add(payload?.model || event.model);
    if (event.type === 'turn_context' && payload?.model) knownModels.add(payload.model);
    if (event.type === 'event_msg' && payload?.type === 'task_started') {
      sawTurn = true;
      turn = { id: payload.turn_id, model: null, totals: Object.fromEntries(keys.map(key => [key, 0])), amount: 0, valid: true, requests: 0 };
    } else if (event.type === 'turn_context' && turn && payload?.turn_id === turn.id) {
      if (turn.model && turn.model !== payload.model) turn.valid = false;
      turn.model = payload.model;
    } else if (event.type === 'event_msg' && payload?.type === 'token_count' && payload.info?.total_token_usage) {
      const total = payload.info.total_token_usage;
      const last = payload.info.last_token_usage;
      const delta = Object.fromEntries(keys.map(key => [key, (total[key] ?? 0) - previous[key]]));
      const valid = keys.every(key => tokenCount(total[key]) && tokenCount(delta[key]));
      if (!valid) { if (turn) turn.valid = false; continue; }
      previous = Object.fromEntries(keys.map(key => [key, total[key] ?? 0]));
      if (!turn || keys.every(key => delta[key] === 0)) continue;
      if (!last || !keys.every(key => tokenCount(last[key]) && delta[key] === last[key])) turn.valid = false;
      const price = calculateCodexOfficialCost({ model: turn.model, usage: delta, perRequest: true });
      if (!price) turn.valid = false;
      else turn.amount += price.amount;
      for (const key of keys) turn.totals[key] += delta[key];
      turn.requests += 1;
    } else if (event.type === 'event_msg' && payload?.type === 'task_complete' && turn && payload.turn_id === turn.id) {
      if (turn.valid && turn.requests && keys.every(key => turn.totals[key] === (usage[key] ?? 0))) matches.push(turn);
      turn = null;
    }
  }
  if (matches.length === 1) return { amount: matches[0].amount, model: matches[0].model,
    source: 'openai-standard-api', sourceUrl: OPENAI_PRICE_SOURCE, priceDate: PRICE_DATE, coverage: 'text-tokens-standard-per-request' };
  // Legacy single-model rollouts without turn accounting can still prove a
  // short-context upper bound. A thread's latest model cannot price old turns.
  return !sawTurn && knownModels.size === 1 ? calculateCodexOfficialCost({ model: [...knownModels][0], usage }) : null;
}

function priceAttempts(attempts, homeDir) {
  let amount = 0;
  const models = new Set();
  let completed = 0;
  const sources = new Map();
  const seen = new Map();
  const events = [];
  for (const { dir, mode, files } of attempts) {
    if (mode === 'subscription') continue;
    if (mode !== 'pay-as-you-go') { events.push({ mode }); continue; }
    for (const name of files) {
      const found = completedUsageEvents(path.join(dir, name));
      events.push(...(found.length ? found.map(event => ({ ...event, mode })) : [{ mode: 'unknown' }]));
    }
    if (!files.length) events.push({ mode: 'unknown' });
  }
  for (const event of events) {
    if (event.mode === 'subscription') continue;
    if (event.mode !== 'pay-as-you-go') {
      return null;
    }
    if (event.providerResult) {
      const evidence = event.evidence;
      if (event.identity) {
        const fingerprint = JSON.stringify([event.mode, evidence]);
        if (seen.has(event.identity)) {
          if (seen.get(event.identity) === fingerprint) continue;
          return null;
        }
        seen.set(event.identity, fingerprint);
      }
      if (evidence?.version !== 1 || !Array.isArray(evidence.rows) || !evidence.rows.length || evidence.rows.length > 4096) return null;
      for (const row of evidence.rows) {
        const priced = calculateProviderCost({ provider: evidence.provider, model: row?.model, usage: row?.usage })
          || (evidence.provider === 'openai' && row?.usage?.input_tokens > SHORT_CONTEXT_MAX_INPUT
            ? priceAccumulatedTurn(homeDir, evidence.sessionId, row.usage) : null);
        if (!priced) return null;
        if (evidence.provider === 'openai' && priced.model !== row.model) return null;
        amount += priced.amount; models.add(priced.model);
        if (priced.source) sources.set(priced.source, { source: priced.source, sourceUrl: priced.sourceUrl, priceDate: priced.priceDate, coverage: priced.coverage });
      }
      completed++;
      continue;
    }
    const unique = events.filter(other => other.threadId === event.threadId &&
      ['input_tokens', 'cached_input_tokens', 'output_tokens', 'cache_write_input_tokens'].every(key => (other.usage?.[key] ?? 0) === (event.usage?.[key] ?? 0))).length === 1;
    const priced = event.threadId && (unique || event.usage?.input_tokens <= SHORT_CONTEXT_MAX_INPUT)
      ? priceAccumulatedTurn(homeDir, event.threadId, event.usage) : null;
    if (!priced) {
      return null;
    }
    amount += priced.amount;
    models.add(priced.model);
    sources.set('openai-standard-api', { source: 'openai-standard-api', sourceUrl: OFFICIAL_COST_SOURCE, priceDate: PRICE_DATE, coverage: 'text-tokens-standard-per-request-or-short-context' });
    completed += 1;
  }
  const result = completed ? {
    amount,
    currency: 'USD',
    source: sources.size === 1 ? [...sources.keys()][0] : 'official-standard-api',
    sourceUrl: sources.size === 1 ? [...sources.values()][0].sourceUrl : null,
    sources: [...sources.values()],
    priceDate: OFFICIAL_COST_PRICE_DATE,
    coverage: 'text-tokens-standard',
    models: [...models].sort(),
    completedTurns: completed,
  } : null;
  return result;
}

// Build the directory index once per Hub page, not once per historical run.
export function attemptIndex(root) {
  const index = new Map();
  if (!root) return index;
  const base = path.join(root, 'worker', 'runs');
  let names;
  try { names = readdirSync(base); } catch { return index; }
  for (const name of names) {
    const match = /^(\d+)-(\d+)$/.exec(name);
    if (!match) continue;
    const id = Number(match[1]);
    if (!index.has(id)) index.set(id, []);
    index.get(id).push({ number: Number(match[2]), dir: path.join(base, name) });
  }
  return index;
}

// Polls may repeatedly project the same run into several views. File metadata and
// immutable modes invalidate immediately; the TTL also refreshes external rollout evidence.
const priceCache = new Map();
function cachedPrice(attempts, homeDir, key, at) {
  const signature = [];
  for (const attempt of attempts) {
    if (attempt.mode !== 'pay-as-you-go') continue;
    try {
      attempt.files = readdirSync(attempt.dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort();
      if (!attempt.files.length) return null;
      for (const file of attempt.files) {
        const stat = statSync(path.join(attempt.dir, file));
        signature.push([attempt.dir, file, stat.size, stat.ctimeMs]);
      }
    } catch { return null; }
  }
  const stamp = JSON.stringify(signature);
  const cached = priceCache.get(key);
  if (cached?.stamp === stamp && at - cached.at < 15_000) return cached.result;
  const result = priceAttempts(attempts, homeDir);
  priceCache.set(key, { stamp, at, result });
  if (priceCache.size > 1024) priceCache.delete(priceCache.keys().next().value);
  return result;
}

export function runBilling({ root, homeDir = process.env.HOME, runId, attempts: expected, index = attemptIndex(root), now = Date.now }) {
  const dirs = index.get(Number(runId)) || [];
  const attempts = dirs.map(({ dir }) => ({ dir, mode: readBillingSnapshot(dir)?.mode || 'unknown' }));
  const billing = {};
  const observed = new Set(dirs.map(d => d.number));
  const last = Math.max(1, Number.isSafeInteger(expected) ? expected : 0, ...observed);
  const missing = last - observed.size;
  if (missing > 0) billing.unknown = missing;
  for (const { mode } of attempts) {
    const state = mode === 'pay-as-you-go' ? 'unavailable' : mode;
    billing[state] = (billing[state] || 0) + 1;
  }
  // Unknown attempts or incomplete paid evidence invalidate the whole estimate.
  const officialCost = !billing.unknown && billing.unavailable && homeDir ? cachedPrice(attempts, homeDir, JSON.stringify([root, homeDir, runId]), now()) : null;
  if (officialCost) {
    billing.priced = billing.unavailable;
    delete billing.unavailable;
  }
  return { billing, ...(officialCost ? { officialCost } : {}) };
}

export function probeCodexRun(options = {}) {
  return runBilling(options).officialCost || null;
}

const finiteNonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function hydrateObservedUsage(raw, observed) {
  if (!observed?.usage) return raw;
  const next = { ...raw };
  const hubHasTokens = finiteNonNeg(raw.input) || finiteNonNeg(raw.output);
  if (!hubHasTokens && observed.tokenReported && finiteNonNeg(observed.usage.input) && finiteNonNeg(observed.usage.output)) {
    next.input = observed.usage.input;
    next.output = observed.usage.output;
    if (finiteNonNeg(observed.usage.cached)) next.cached = observed.usage.cached;
  } else if (hubHasTokens && raw.cached == null && finiteNonNeg(observed.usage.cached)
    && observed.usage.input === raw.input && observed.usage.output === raw.output) {
    next.cached = observed.usage.cached;
  }
  // Never overwrite Hub-reported cost and never copy officialCost estimates into usage.cost.
  if (!finiteNonNeg(raw.cost) && observed.costReported && finiteNonNeg(observed.usage.cost)) {
    next.cost = observed.usage.cost;
  }
  return next;
}

function withBilling(run, fields, observed = null) {
  const { officialCost, billing, ...raw } = run.usage || {};
  return { ...run, usage: { ...hydrateObservedUsage(raw, observed), ...fields } };
}

function safeRunLogUsage(root, runId, index, agent = null) {
  if (!root || !Number.isSafeInteger(Number(runId))) return null;
  const fallbackPlatform = agent ? canonicalPlatformFromHint(agent) : null;
  const platform = fallbackPlatform && fallbackPlatform !== 'unknown' ? fallbackPlatform : null;
  try { return extractRunUsageFromLogs({ root, runId, index, platform }); } catch { return null; }
}

export function hasBillingSnapshot(index, id) {
  return (index.get(Number(id)) || []).some(({ dir }) => readBillingSnapshot(dir) !== null);
}

export function attachOfficialCostToRuns({ root, homeDir, runs = [], noModelAgents = new Set(), index = attemptIndex(root) } = {}) {
  return (runs || []).map(run => {
    if (!run?.finishedAt && !['done', 'nothing'].includes(run?.state)) return run;
    if (!run.usage && !run.claimedAt && !['done', 'nothing'].includes(run.state)) return run;
    if (run.usageNoModel || (noModelAgents.has(run.agent) && !hasBillingSnapshot(index, run.id))) return { ...run, usageNoModel: true };
    const fields = runBilling({ root, homeDir, runId: run.id, attempts: run.attempts, index });
    return withBilling(run, fields, safeRunLogUsage(root, run.id, index, run.agent));
  });
}

export function attachOfficialCostToNodeRuns({ root, homeDir, nodeRuns = [] } = {}) {
  const index = attemptIndex(root);
  return (nodeRuns || []).map(run => {
    const runId = run?.hub?.hubRun;
    if (!Number.isSafeInteger(runId) || ['queued', 'claimed', 'running'].includes(run.status)) return run;
    if (run.usageNoModel && !hasBillingSnapshot(index, runId)) return run;
    const { usageNoModel, ...modelRun } = run;
    const fields = runBilling({ root, homeDir, runId, attempts: run.hubAttempts, index });
    return withBilling(modelRun, fields, safeRunLogUsage(root, runId, index, run.agent));
  });
}
