import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveCodexThreadModel } from './run-model.mjs';
import { readBillingSnapshot } from './billing-snapshot.mjs';

export const OFFICIAL_COST_PRICE_DATE = '2026-12-04';
export const OFFICIAL_COST_SOURCE = 'https://developers.openai.com/api/docs/pricing';

const PRICES = Object.freeze({
  'gpt-6.1-sol': Object.freeze({ input: 2, cachedInput: 0.1, output: 10 }),
  'gpt-6.1-terra': Object.freeze({ input: 1, cachedInput: 0.05, output: 5 }),
  'gpt-6-luna': Object.freeze({ input: 0.1, cachedInput: 0.01, output: 0.5 }),
});
const TOKENS_PER_MILLION = 1_000_000;
const SHORT_CONTEXT_MAX_INPUT = 272_000;
const RESULT_TTL_MS = 15_000;
const terminalCache = new Map();
const runningCache = new Map();

const tokenCount = value => Number.isSafeInteger(value) && value >= 0;

export function calculateCodexOfficialCost({ model, usage } = {}) {
  const rates = PRICES[String(model || '').trim()];
  if (!rates || !usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: cacheWrite = 0, output_tokens: output } = usage;
  if (![input, cached, cacheWrite, output].every(tokenCount) || cached > input || input > SHORT_CONTEXT_MAX_INPUT || cacheWrite > 0) return null;
  const uncached = input - cached;
  const amount = (uncached * rates.input + cached * rates.cachedInput + output * rates.output) / TOKENS_PER_MILLION;
  return {
    amount,
    currency: 'USD',
    source: 'openai-standard-api',
    sourceUrl: OFFICIAL_COST_SOURCE,
    priceDate: OFFICIAL_COST_PRICE_DATE,
    coverage: 'text-tokens-standard-short-context',
    model: String(model),
  };
}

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
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return events; }
  for (const line of text.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'thread.started' && typeof event.thread_id === 'string') threadId = event.thread_id;
    else if (event?.type === 'turn.completed') events.push({ threadId, usage: event.usage });
  }
  return events;
}

function priceAccumulatedTurn(homeDir, threadId, usage) {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return null;
  if (!['input_tokens', 'cached_input_tokens', 'output_tokens'].every(key => tokenCount(usage?.[key]))) return null;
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
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const payload = event?.payload;
    if (event.type === 'event_msg' && payload?.type === 'task_started') {
      turn = { id: payload.turn_id, model: null, totals: Object.fromEntries(keys.map(key => [key, 0])), amount: 0, valid: true, requests: 0 };
    } else if (event.type === 'turn_context' && turn && payload?.turn_id === turn.id) {
      if (turn.model && turn.model !== payload.model) turn.valid = false;
      turn.model = payload.model;
    } else if (event.type === 'event_msg' && payload?.type === 'token_count' && payload.info?.total_token_usage) {
      const total = payload.info.total_token_usage;
      const last = payload.info.last_token_usage;
      const delta = Object.fromEntries(keys.map(key => [key, (total[key] ?? 0) - previous[key]]));
      const valid = keys.slice(0, 3).every(key => tokenCount(total[key])) && keys.every(key => tokenCount(total[key] ?? 0) && tokenCount(delta[key]));
      if (!valid) { if (turn) turn.valid = false; continue; }
      previous = Object.fromEntries(keys.map(key => [key, total[key] ?? 0]));
      if (!turn || keys.every(key => delta[key] === 0)) continue;
      if (!last || !keys.slice(0, 3).every(key => tokenCount(last[key])) || !keys.every(key => delta[key] === (last[key] ?? 0))) turn.valid = false;
      const price = calculateCodexOfficialCost({ model: turn.model, usage: delta });
      if (!price) turn.valid = false;
      else turn.amount += price.amount;
      for (const key of keys) turn.totals[key] += delta[key];
      turn.requests += 1;
    } else if (event.type === 'event_msg' && payload?.type === 'task_complete' && turn && payload.turn_id === turn.id) {
      if (turn.valid && turn.requests && keys.every(key => turn.totals[key] === (usage[key] ?? 0))) matches.push(turn);
      turn = null;
    }
  }
  return matches.length === 1 ? { amount: matches[0].amount, model: matches[0].model } : null;
}

export function probeCodexRun({ root, homeDir = process.env.HOME, runId, terminal = true, now = () => Date.now() } = {}) {
  const id = Number(runId);
  if (!root || !Number.isSafeInteger(id) || id < 1 || !homeDir) return null;
  const key = `${path.resolve(root)}:${id}`;
  const terminalHit = terminalCache.get(key);
  if (terminalHit) {
    if (terminalHit.result) return terminalHit.result;
    if (now() - terminalHit.at < RESULT_TTL_MS) return null;
    terminalCache.delete(key);
  }
  const cached = runningCache.get(key);
  if (!terminal && cached && now() - cached.at < RESULT_TTL_MS) return cached.result;

  let amount = 0;
  const models = new Set();
  let completed = 0;
  const events = [];
  for (const dir of runDirectories(root, id)) {
    let files = [];
    try { files = readdirSync(dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort(); } catch { continue; }
    for (const name of files) {
      const mode = readBillingSnapshot(dir)?.mode || 'unknown';
      events.push(...completedUsageEvents(path.join(dir, name)).map(event => ({ ...event, mode })));
    }
  }
  for (const event of events) {
    if (event.mode === 'subscription') continue;
    if (event.mode !== 'pay-as-you-go') {
      if (terminal) terminalCache.set(key, { at: now(), result: null });
      else runningCache.set(key, { at: now(), result: null });
      return null;
    }
    const model = event.threadId ? resolveCodexThreadModel(homeDir, event.threadId, { now }) : null;
    const unique = events.filter(other => other.threadId === event.threadId &&
      ['input_tokens', 'cached_input_tokens', 'output_tokens', 'cache_write_input_tokens'].every(key => (other.usage?.[key] ?? 0) === (event.usage?.[key] ?? 0))).length === 1;
    const priced = calculateCodexOfficialCost({ model, usage: event.usage }) ||
      (unique && event.usage?.input_tokens > SHORT_CONTEXT_MAX_INPUT && event.threadId ? priceAccumulatedTurn(homeDir, event.threadId, event.usage) : null);
    if (!priced) {
      if (terminal) terminalCache.set(key, { at: now(), result: null });
      else runningCache.set(key, { at: now(), result: null });
      return null;
    }
    amount += priced.amount;
    models.add(priced.model || model);
    completed += 1;
  }
  const result = completed ? {
    amount,
    currency: 'USD',
    source: 'openai-standard-api',
    sourceUrl: OFFICIAL_COST_SOURCE,
    priceDate: OFFICIAL_COST_PRICE_DATE,
    coverage: 'text-tokens-standard-short-context',
    models: [...models].sort(),
    completedTurns: completed,
  } : null;
  if (terminal) terminalCache.set(key, { at: now(), result });
  else runningCache.set(key, { at: now(), result });
  return result;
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
