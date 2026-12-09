import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readBillingSnapshot } from './billing-snapshot.mjs';
import { calculateProviderCost, PRICE_DATE, OPENAI_PRICE_SOURCE, SHORT_CONTEXT_MAX_INPUT, tokenCount } from './provider-cost.mjs';
import { ClaudeUsageCollector, nativeClaudeBillingUsage } from './provider-usage.mjs';

export const OFFICIAL_COST_PRICE_DATE = PRICE_DATE;
export const OFFICIAL_COST_SOURCE = OPENAI_PRICE_SOURCE;
const RESULT_TTL_MS = 15_000;
const terminalCache = new Map();
const runningCache = new Map();

export const calculateCodexOfficialCost = options => calculateProviderCost({ ...options, provider: 'openai' });

function runDirectories(root, runId) {
  const runsRoot = path.join(root, 'worker', 'runs');
  try {
    return readdirSync(runsRoot)
      .filter(name => new RegExp(`^${Number(runId)}-[0-9]+$`).test(name))
      .sort((a, b) => Number(a.slice(a.lastIndexOf('-') + 1)) - Number(b.slice(b.lastIndexOf('-') + 1)))
      .map(name => path.join(runsRoot, name));
  } catch { return []; }
}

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
      events.push({ evidence: event.billingUsage || nativeClaudeBillingUsage(event, claude), identity: event.session || event.uuid || null, providerResult: true });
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

export function probeCodexRun({ root, homeDir = process.env.HOME, runId, terminal = true, now = () => Date.now() } = {}) {
  const id = Number(runId);
  if (!root || !Number.isSafeInteger(id) || id < 1 || !homeDir) return null;
  const key = `${path.resolve(root)}:${id}`;
  const remember = result => {
    (terminal ? terminalCache : runningCache).set(key, { at: now(), result });
    return result;
  };
  const terminalHit = terminalCache.get(key);
  if (terminalHit) {
    if (now() - terminalHit.at < RESULT_TTL_MS) return terminalHit.result;
    terminalCache.delete(key);
  }
  const cached = runningCache.get(key);
  if (!terminal && cached && now() - cached.at < RESULT_TTL_MS) return cached.result;

  let amount = 0;
  const models = new Set();
  let completed = 0;
  const sources = new Map();
  const seen = new Map();
  const events = [];
  for (const dir of runDirectories(root, id)) {
    const mode = readBillingSnapshot(dir)?.mode || 'unknown';
    if (mode === 'subscription') continue;
    if (mode !== 'pay-as-you-go') { events.push({ mode }); continue; }
    let files = [];
    try { files = readdirSync(dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort(); }
    catch { events.push({ mode: 'unknown' }); continue; }
    for (const name of files) {
      const found = completedUsageEvents(path.join(dir, name));
      events.push(...(found.length ? found.map(event => ({ ...event, mode })) : [{ mode: 'unknown' }]));
    }
    if (!files.length) events.push({ mode: 'unknown' });
  }
  for (const event of events) {
    if (event.mode === 'subscription') continue;
    if (event.mode !== 'pay-as-you-go') {
      return remember(null);
    }
    if (event.providerResult) {
      const evidence = event.evidence;
      if (event.identity) {
        const fingerprint = JSON.stringify([event.mode, evidence]);
        if (seen.has(event.identity)) {
          if (seen.get(event.identity) === fingerprint) continue;
          return remember(null);
        }
        seen.set(event.identity, fingerprint);
      }
      if (evidence?.version !== 1 || !Array.isArray(evidence.rows) || !evidence.rows.length || evidence.rows.length > 4096) return remember(null);
      for (const row of evidence.rows) {
        const priced = calculateProviderCost({ provider: evidence.provider, model: row?.model, usage: row?.usage })
          || (evidence.provider === 'openai' && row?.usage?.input_tokens > SHORT_CONTEXT_MAX_INPUT
            ? priceAccumulatedTurn(homeDir, evidence.sessionId, row.usage) : null);
        if (!priced) return remember(null);
        if (evidence.provider === 'openai' && priced.model !== row.model) return remember(null);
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
      return remember(null);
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
  return remember(result);
}

export function attachOfficialCostToRuns({ root, homeDir, runs = [] } = {}) {
  return (runs || []).map(run => {
    const usage = run?.usage && typeof run.usage === 'object' && !Array.isArray(run.usage) ? run.usage : {};
    if (!run?.finishedAt && !['done', 'nothing'].includes(String(run?.state || ''))) return run;
    const estimate = probeCodexRun({ root, homeDir, runId: run?.id });
    return estimate ? { ...run, usage: { ...usage, officialCost: estimate } } : run;
  });
}

export function attachOfficialCostToNodeRuns({ root, homeDir, nodeRuns = [] } = {}) {
  return (nodeRuns || []).map(run => {
    const usage = run?.usage && typeof run.usage === 'object' && !Array.isArray(run.usage) ? run.usage : {};
    const hubRun = run?.hub?.hubRun;
    if (!Number.isSafeInteger(hubRun) || ['queued', 'claimed', 'running'].includes(String(run?.status || ''))) return run;
    const estimate = probeCodexRun({ root, homeDir, runId: hubRun });
    return estimate ? { ...run, usage: { ...usage, officialCost: estimate } } : run;
  });
}
