import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readBillingSnapshot } from './billing-snapshot.mjs';
import { calculateProviderCost, extractClaudeTokenObservation, PRICE_DATE, OPENAI_PRICE_SOURCE, SHORT_CONTEXT_MAX_INPUT, tokenCount } from './provider-cost.mjs';
import { observeTokenUsage, sanitizeScalarUsage } from './provider-usage.mjs';
import { ClaudeUsageCollector, extractProviderUsage, nativeClaudeBillingUsage, nativeGoogleBillingUsage } from './provider-usage.mjs';
import { canonicalPlatformFromHint, extractRunUsageFromLogs } from './hub-acp-usage.mjs';
import { codexSessionBases, resolveRunModel } from './run-model.mjs';
import { DEFAULT_UNPRICED_REASON, formatUnpricedReason } from '../mobile/src/core/billing.mjs';

export const OFFICIAL_COST_PRICE_DATE = PRICE_DATE;
export const OFFICIAL_COST_SOURCE = OPENAI_PRICE_SOURCE;
export const calculateCodexOfficialCost = options => calculateProviderCost({ ...options, provider: 'openai' });

// Strict-pricing refusal codes the shared mobile formatter does not know yet. Map them here
// (mobile/src/core/billing.mjs is shared with the APK and must not gain Node-side codes) so
// the ledger never degrades a specific cause into 「原因未知」.
const OFFICIAL_UNPRICED_REASON_TEXT = {
  rate_unavailable: '缺费率表',
  cache_write_breakdown_missing: '缺缓存写 5m/1h 细分',
  reconcile_not_verified: '对账未通过',
  usage_unavailable: '缺用量记录',
  turn_failed: '轮次执行失败',
  turn_cancelled: '轮次已取消',
  turn_steered: '轮次被转向中断',
};

export function formatOfficialUnpricedReason(reason, model = null) {
  if (reason && typeof reason === 'object') {
    return formatOfficialUnpricedReason(reason.reason ?? reason.unpricedReason, reason.model ?? reason.unpricedModel);
  }
  const code = reason == null ? '' : String(reason).trim();
  if (!code) return '';
  if (Object.hasOwn(OFFICIAL_UNPRICED_REASON_TEXT, code)) return OFFICIAL_UNPRICED_REASON_TEXT[code];
  return formatUnpricedReason(code, model);
}

// Same ledger contract as the mobile attachUnpricedReasons (non-enumerable `unpricedReasons`,
// `toJSON` only emits the list when the run is unavailable), but the entries arrive already
// formatted by formatOfficialUnpricedReason — re-running them through the mobile formatter
// would collapse unknown-to-mobile codes back into 「原因未知」.
function attachOfficialUnpricedReasons(billing, reasons) {
  if (!billing || typeof billing !== 'object' || !Array.isArray(reasons) || !reasons.length) return billing;
  const list = [...new Set(reasons.filter(item => typeof item === 'string' && item))];
  if (!list.length) return billing;
  Object.defineProperty(billing, 'unpricedReasons', {
    value: list,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(billing, 'toJSON', {
    value() {
      const out = {};
      for (const state of ['subscription', 'priced', 'unavailable', 'unknown']) {
        if (this[state] > 0) out[state] = this[state];
      }
      if (out.unavailable && Array.isArray(this.unpricedReasons) && this.unpricedReasons.length) {
        out.unpricedReasons = [...this.unpricedReasons];
      }
      return out;
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return billing;
}

// Accounting state of a row that strict pricing refused. Never a price: an attempt whose
// cache-write TTL split is missing or contradicts its own total was not verified, and an
// estimate would be a fabrication. The raw sanitized counts ride along so the round is
// still observable instead of silently vanishing from the ledger.
function unpricedObservation({ provider = null, model = null, usage = null, unpricedReason = 'reconcile_not_verified' } = {}) {
  const observation = provider === 'anthropic' ? extractClaudeTokenObservation(usage) : null;
  const lenient = observation
    ? {
      input: observation.inputTokens ?? null,
      output: observation.outputTokens ?? null,
      cached: observation.cacheReadTokens ?? null,
      cacheWrite: observation.cacheWriteTokens ?? null,
      cacheWrite5mTokens: observation.cacheWrite5mTokens ?? null,
      cacheWrite1hTokens: observation.cacheWrite1hTokens ?? null,
      reconcileStatus: observation.reconcileStatus,
      cacheWriteBreakdownPresent: Boolean(observation.cacheWriteBreakdownPresent),
    }
    : sanitizeScalarUsage(usage) || observeTokenUsage(usage, { provider });
  if (!lenient) return null;
  return {
    provider: provider ?? null,
    model: typeof model === 'string' && model ? model : null,
    ...lenient,
    costUsd: null,
    amount: null,
    unpricedReason,
  };
}

const rulesAgentCache = new Map();
function readRulesAgents(root) {
  if (!root) return {};
  const file = path.join(root, 'rules.json');
  try {
    const st = statSync(file, { bigint: true });
    const stamp = `${st.ino}:${st.size}:${st.mtimeNs}`;
    const hit = rulesAgentCache.get(file);
    if (hit && hit.stamp === stamp) return hit.agents;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const agents = raw?.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents) ? raw.agents : {};
    rulesAgentCache.set(file, { stamp, agents });
    if (rulesAgentCache.size > 32) rulesAgentCache.delete(rulesAgentCache.keys().next().value);
    return agents;
  } catch {
    rulesAgentCache.delete(file);
    return {};
  }
}

function explicitAgentModel(agent, agents = {}, seen = new Set()) {
  if (!agent || typeof agent !== 'object') return null;
  if (Array.isArray(agent.command)) {
    for (let i = 1; i < agent.command.length; i += 1) {
      const arg = agent.command[i];
      if ((arg === '--model' || arg === '-m') && typeof agent.command[i + 1] === 'string' && agent.command[i + 1].trim()) {
        return agent.command[i + 1].trim();
      }
      const eq = /^(?:--model|-m)=(.+)$/.exec(String(arg || ''));
      if (eq?.[1]?.trim()) return eq[1].trim();
      if (agent.use === 'codex') {
        const override = (arg === '-c' || arg === '--config') ? agent.command[++i] : /^(?:--config|-c)=(.*)$/.exec(String(arg || ''))?.[1];
        const match = /^\s*model\s*=\s*(.+?)\s*$/.exec(override || '');
        if (match) {
          try { return JSON.parse(match[1]); }
          catch { return match[1].replace(/^['"]|['"]$/g, ''); }
        }
      }
    }
  }
  if (typeof agent.model === 'string' && agent.model.trim()) return agent.model.trim();
  if (['hub-session', 'console-session'].includes(agent.command?.[0]) && agent.command[1]) {
    const sourceId = agent.command[1];
    if (!seen.has(sourceId)) {
      seen.add(sourceId);
      return explicitAgentModel(agents[sourceId], agents, seen);
    }
  }
  return null;
}

function resolveConfiguredModel(root, agentId, explicitConfigured = null) {
  const direct = typeof explicitConfigured === 'string' && explicitConfigured.trim() && !['未配置', '模型待选择'].includes(explicitConfigured.trim())
    ? explicitConfigured.trim()
    : null;
  if (direct) return direct;
  const id = String(agentId || '').trim();
  if (!root || !id) return null;
  const agents = readRulesAgents(root);
  return explicitAgentModel(agents[id], agents);
}

function providerFromPlatform(platform) {
  const key = String(platform || '').trim().toLowerCase();
  if (key === 'openai' || key === 'codex') return 'openai';
  if (key === 'anthropic' || key === 'claude') return 'anthropic';
  if (key === 'google' || key === 'gemini' || key === 'antigravity') return 'google';
  return null;
}

// Aggregated Hub usage carries no cache-write TTL split, so a reported cacheWrite can never
// be priced here. Return the explicit refusal alongside the sanitized counts rather than a
// bare null, so the caller can tell "unpriced by evidence shape" apart from "no evidence".
function priceHubUsageWithModel(provider, model, hubUsage) {
  if (!provider || typeof model !== 'string' || !model || !hubUsage || typeof hubUsage !== 'object') return null;
  const { input, output, cached = 0, cacheWrite = 0 } = hubUsage;
  if (![input, output, cached, cacheWrite].every(tokenCount) || cached + cacheWrite > input) return null;
  const unpriced = cacheWrite > 0
    ? { unpricedReason: 'cache_write_breakdown_missing', observedUsage: unpricedObservation({ provider, model, usage: hubUsage }) }
    : null;
  if (provider === 'google') {
    if (unpriced) return unpriced;
    return calculateProviderCost({
      provider: 'google',
      model,
      usage: {
        promptTokenCount: input,
        cachedContentTokenCount: cached,
        candidatesTokenCount: output,
        thoughtsTokenCount: 0,
        totalTokenCount: input + output,
      },
    });
  }
  if (provider === 'openai') {
    if (unpriced) return unpriced;
    return calculateProviderCost({
      provider: 'openai',
      model,
      usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        cache_write_input_tokens: 0,
        output_tokens: output,
      },
    });
  }
  if (provider === 'anthropic') {
    if (unpriced) return unpriced;
    return calculateProviderCost({
      provider: 'anthropic',
      model,
      usage: {
        input_tokens: input - cached,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
        output_tokens: output,
      },
    });
  }
  return null;
}

const ZERO_USAGE = {
  openai: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 },
  anthropic: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
  google: { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 0 },
};

// Price-table membership probe. The strict anthropic leg now returns a non-null refusal
// object ({ costUsd: null, unpricedReason: 'rate_unavailable' | ... }) instead of null for
// table-external models, so membership must be judged by "produced a finite amount",
// not by "returned something non-null".
function hasPriceTableEntry(provider, model) {
  if (typeof model !== 'string' || !model) return false;
  const normalized = providerFromPlatform(provider);
  const priced = provider => {
    const result = calculateProviderCost({ provider, model, usage: ZERO_USAGE[provider] });
    return typeof result?.amount === 'number' && Number.isFinite(result.amount);
  };
  if (normalized) return priced(normalized);
  return Object.keys(ZERO_USAGE).some(priced);
}

function isModelInPriceTable(provider, model) {
  return hasPriceTableEntry(provider, model);
}

function completedUsageEvents(file, platform = null) {
  const events = [];
  let threadId = null;
  let claude = new ClaudeUsageCollector();
  let directModel = null;
  const pendingKeyedUsage = new Map();
  let pendingCumulativeUsage = null;
  const clearPendingUsage = () => {
    pendingKeyedUsage.clear();
    pendingCumulativeUsage = null;
  };
  const takePendingUsage = () => {
    let hubUsage = null;
    if (pendingKeyedUsage.size) {
      let input = 0; let output = 0; let hasCached = false; let cached = 0; let hasCacheWrite = false; let cacheWrite = 0;
      for (const item of pendingKeyedUsage.values()) {
        input += item.input;
        output += item.output;
        if (tokenCount(item.cached)) { hasCached = true; cached += item.cached; }
        if (tokenCount(item.cacheWrite) && item.cacheWrite > 0) { hasCacheWrite = true; cacheWrite += item.cacheWrite; }
      }
      hubUsage = { input, output, ...(hasCached ? { cached } : {}), ...(hasCacheWrite ? { cacheWrite } : {}) };
    } else if (pendingCumulativeUsage) {
      hubUsage = {
        input: pendingCumulativeUsage.input,
        output: pendingCumulativeUsage.output,
        ...(tokenCount(pendingCumulativeUsage.cached) ? { cached: pendingCumulativeUsage.cached } : {}),
        ...(tokenCount(pendingCumulativeUsage.cacheWrite) && pendingCumulativeUsage.cacheWrite > 0 ? { cacheWrite: pendingCumulativeUsage.cacheWrite } : {}),
      };
    }
    clearPendingUsage();
    return hubUsage;
  };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return events; }
  for (const line of text.split(/\r?\n/)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (typeof event?.model === 'string' && event.model && !event.model.startsWith(' <') && !event.model.includes('<')) directModel = event.model;
    else if (typeof event?.message?.model === 'string' && event.message.model && !event.message.model.includes('<')) directModel = event.message.model;
    if (event?.type === 'thread.started' && typeof event.thread_id === 'string') threadId = event.thread_id;
    else if (event?.type === 'turn.completed') {
      events.push({ threadId, usage: event.usage });
      clearPendingUsage();
    } else if (event?.type === 'turn.failed' || (event?.finished === true && event.error)) {
      events.push({ providerResult: true, evidence: null });
      clearPendingUsage();
    } else if (event?.type === 'assistant') claude.observe(event);
    else if (event?.type === 'usage_update' || event?.sessionUpdate === 'usage_update') {
      const extracted = extractProviderUsage({ platform, event });
      if (extracted && tokenCount(extracted.input) && tokenCount(extracted.output)) {
        const key = typeof event.id === 'string' && event.id ? event.id
          : typeof event.messageId === 'string' && event.messageId ? event.messageId : null;
        if (key) pendingKeyedUsage.set(key, extracted);
        else pendingCumulativeUsage = extracted;
        for (const m of extracted.models || []) if (m && !m.startsWith(' <') && !m.includes('<')) directModel = m;
      }
    } else if (event?.type === 'result') {
      const pendingStreamUsage = takePendingUsage();
      let evidence = event.billingUsage || nativeClaudeBillingUsage(event, claude) || nativeGoogleBillingUsage(event);
      if (!evidence && pendingStreamUsage) {
        evidence = { version: 1, provider: 'acp', rows: [], hubUsage: pendingStreamUsage };
      }
      events.push({ evidence, identity: event.session || event.uuid || null, providerResult: true, directModel });
      claude = new ClaudeUsageCollector();
    }
  }
  return events;
}

function priceAccumulatedTurn(homeDir, threadId, usage, root = null) {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) return null;
  if (!['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'].every(key => tokenCount(usage?.[key]))) return null;
  const bases = codexSessionBases(homeDir, root);
  if (!bases.length) return null;
  let matchedFile = null;
  for (const base of bases) {
    const files = [];
    try {
      for (const year of readdirSync(base)) for (const month of readdirSync(path.join(base, year))) {
        for (const day of readdirSync(path.join(base, year, month))) {
          const dir = path.join(base, year, month, day);
          for (const name of readdirSync(dir)) if (name.includes(threadId) && name.endsWith('.jsonl')) files.push(path.join(dir, name));
        }
      }
    } catch { continue; }
    if (files.length > 1) return null;
    if (files.length === 1) {
      if (matchedFile && matchedFile !== files[0]) return null;
      matchedFile = files[0];
    }
  }
  if (!matchedFile) return null;
  let lines;
  try { lines = readFileSync(matchedFile, 'utf8').split(/\r?\n/); } catch { return null; }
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

function priceSingleAttempt(attempt, { root, homeDir, resolveActualModel, configuredModel, platformHint, seen }) {
  const { dir, files, platform } = attempt;
  if (!Array.isArray(files) || !files.length) return { priced: null };
  const events = [];
  for (const name of files) {
    const found = completedUsageEvents(path.join(dir, name), platform || platformHint);
    if (!found.length) return { priced: null };
    events.push(...found);
  }
  let amount = 0;
  let completed = 0;
  const models = new Set();
  const sources = new Map();
  let usedConfiguredFallback = false;
  let unpricedReason = null;
  let unpricedModel = null;
  const resolvedProvider = providerFromPlatform(platform || platformHint);
  const attemptDirectModel = events.map(e => e.directModel).filter(Boolean).at(-1) || null;

  for (const event of events) {
    if (event.providerResult) {
      const evidence = event.evidence;
      if (event.identity) {
        const fingerprint = JSON.stringify([attempt.mode, evidence]);
        if (seen.has(event.identity)) {
          if (seen.get(event.identity) === fingerprint) continue;
          return { priced: null };
        }
        seen.set(event.identity, fingerprint);
      }
      if (evidence?.version !== 1 || !Array.isArray(evidence.rows) || evidence.rows.length > 4096) return { priced: null };
      if (!evidence.rows.length) {
        if (!evidence.hubUsage) return { priced: null };
        const candidateActual = event.directModel || attemptDirectModel || (typeof resolveActualModel === 'function' ? resolveActualModel() : null) || null;
        const candidateModel = candidateActual || configuredModel || null;
        if (!candidateModel) return { priced: null, unpricedReason: 'model-missing' };
        const provider = providerFromPlatform(evidence.provider) || resolvedProvider;
        const priced = priceHubUsageWithModel(provider, candidateModel, evidence.hubUsage);
        if (priced?.unpricedReason) {
          // priceHubUsageWithModel may surface a refusal (e.g. cache_write_breakdown_missing or
          // rate_unavailable from the strict anthropic leg) instead of a priced object. If the
          // model itself is not in the price table, the more specific "alias-unpriced" signal
          // takes precedence over the generic refusal code, so the ledger shows the real cause.
          // Counts were reported but nothing is priced: keep the observations, price nothing.
          if (!isModelInPriceTable(provider, candidateModel)) {
            return {
              priced: null,
              unpricedReason: 'alias-unpriced',
              unpricedModel: candidateModel,
              observedUsage: priced.observedUsage || null,
            };
          }
          return { priced: null, unpricedReason: priced.unpricedReason, observedUsage: priced.observedUsage || null };
        }
        if (!priced) {
          return {
            priced: null,
            ...(!isModelInPriceTable(provider, candidateModel)
              ? { unpricedReason: 'alias-unpriced', unpricedModel: candidateModel }
              : {}),
          };
        }
        if (!candidateActual && configuredModel) usedConfiguredFallback = true;
        amount += priced.amount;
        models.add(priced.model);
        if (priced.source) sources.set(priced.source, { source: priced.source, sourceUrl: priced.sourceUrl, priceDate: priced.priceDate, coverage: priced.coverage });
        completed += 1;
        continue;
      }
      for (const row of evidence.rows) {
        const rowModel = typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
        const priced = calculateProviderCost({ provider: evidence.provider, model: row?.model, usage: row?.usage })
          || (evidence.provider === 'openai' && row?.usage?.input_tokens > SHORT_CONTEXT_MAX_INPUT
            ? priceAccumulatedTurn(homeDir, evidence.sessionId, row.usage, root) : null);
        if (!priced || priced.costUsd === null || typeof priced.amount !== 'number' || !Number.isFinite(priced.amount)) {
          // Strict pricing refuses unverified / missing-breakdown / unpriced rows (costUsd: null).
          // Keep raw sanitized observations, never add null into amount or fabricate $0.
          // Alias check first: a table-external alias must surface as "alias-unpriced" even
          // when the strict leg also refuses it with a generic code (rate_unavailable).
          const reason = (rowModel && !isModelInPriceTable(evidence.provider, rowModel))
            ? 'alias-unpriced'
            : (priced?.unpricedReason || null);
          const observedUsage = unpricedObservation({
            provider: evidence.provider,
            model: row?.model,
            usage: row?.usage,
            ...(reason ? { unpricedReason: reason } : {}),
          });
          return {
            priced: null,
            ...(reason === 'alias-unpriced'
              ? { unpricedReason: 'alias-unpriced', unpricedModel: rowModel }
              : (reason ? { unpricedReason: reason } : {})),
            ...(observedUsage ? { observedUsage } : {}),
          };
        }
        if (evidence.provider === 'openai' && priced.model !== row.model) return { priced: null };
        amount += priced.amount;
        models.add(priced.model);
        if (priced.source) sources.set(priced.source, { source: priced.source, sourceUrl: priced.sourceUrl, priceDate: priced.priceDate, coverage: priced.coverage });
      }
      completed += 1;
      continue;
    }
    const unique = events.filter(other => other.threadId === event.threadId &&
      ['input_tokens', 'cached_input_tokens', 'output_tokens', 'cache_write_input_tokens'].every(key => (other.usage?.[key] ?? 0) === (event.usage?.[key] ?? 0))).length === 1;
    const priced = event.threadId && (unique || event.usage?.input_tokens <= SHORT_CONTEXT_MAX_INPUT)
      ? priceAccumulatedTurn(homeDir, event.threadId, event.usage, root) : null;
    if (!priced) return { priced: null };
    amount += priced.amount;
    models.add(priced.model);
    sources.set('openai-standard-api', { source: 'openai-standard-api', sourceUrl: OFFICIAL_COST_SOURCE, priceDate: PRICE_DATE, coverage: 'text-tokens-standard-per-request-or-short-context' });
    completed += 1;
  }

  if (!completed) return { priced: null, ...(unpricedReason ? { unpricedReason, unpricedModel } : {}) };
  return {
    priced: {
      amount,
      models,
      sources,
      completed,
      usedConfiguredFallback,
    },
  };
}

function priceAttempts(attempts, { root, homeDir, actualModel = null, resolveActualModel = null, configuredModel = null, platformHint = null } = {}) {
  let amount = 0;
  const models = new Set();
  let completed = 0;
  let pricedAttempts = 0;
  let unpricedPaygAttempts = 0;
  let usedConfiguredFallback = false;
  let unpricedReason = null;
  let unpricedModel = null;
  const unpricedReasons = new Set();
  let unpricedWithoutReason = false;
  const observedUsage = [];
  const sources = new Map();
  const seen = new Map();
  let lazyActual = actualModel;
  let lazyResolved = Boolean(actualModel);
  const getActual = () => {
    if (!lazyResolved) {
      lazyResolved = true;
      lazyActual = typeof resolveActualModel === 'function' ? resolveActualModel() : null;
    }
    return lazyActual;
  };

  for (const attempt of attempts) {
    if (attempt.mode !== 'pay-as-you-go') continue;
    const outcome = priceSingleAttempt(attempt, { root, homeDir, resolveActualModel: getActual, configuredModel, platformHint, seen });
    if (!outcome.priced) {
      unpricedPaygAttempts += 1;
      // Counts that were actually observed stay observable even though nothing is priced.
      if (outcome.observedUsage) observedUsage.push(outcome.observedUsage);
      if (outcome.unpricedReason) {
        if (!unpricedReason) {
          unpricedReason = outcome.unpricedReason;
          unpricedModel = outcome.unpricedModel || null;
        }
        const reasonText = formatOfficialUnpricedReason(outcome.unpricedReason, outcome.unpricedModel);
        if (reasonText) unpricedReasons.add(reasonText);
      } else {
        unpricedWithoutReason = true;
      }
      continue;
    }
    pricedAttempts += 1;
    amount += outcome.priced.amount;
    completed += outcome.priced.completed;
    if (outcome.priced.usedConfiguredFallback) usedConfiguredFallback = true;
    for (const m of outcome.priced.models) models.add(m);
    for (const [k, v] of outcome.priced.sources) sources.set(k, v);
  }
  if (unpricedReasons.size > 0 && unpricedWithoutReason) {
    unpricedReasons.add(DEFAULT_UNPRICED_REASON);
  }

  const officialCost = completed ? {
    amount,
    currency: 'USD',
    source: sources.size === 1 ? [...sources.keys()][0] : 'official-standard-api',
    sourceUrl: sources.size === 1 ? [...sources.values()][0].sourceUrl : null,
    sources: [...sources.values()],
    priceDate: OFFICIAL_COST_PRICE_DATE,
    coverage: 'text-tokens-standard',
    models: [...models].sort(),
    completedTurns: completed,
    modelBasis: usedConfiguredFallback ? 'configured' : 'actual',
    ...(usedConfiguredFallback ? { configuredModelFallback: true } : {}),
  } : null;

  return {
    officialCost,
    pricedAttempts,
    unpricedPaygAttempts,
    unpricedReason,
    unpricedModel,
    unpricedReasons: [...unpricedReasons],
    observedUsage,
  };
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
function cachedPrice(attempts, context, key, at) {
  const signature = [];
  for (const attempt of attempts) {
    if (attempt.mode !== 'pay-as-you-go') continue;
    try {
      attempt.files = readdirSync(attempt.dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort();
      signature.push([attempt.dir, attempt.files.length]);
      for (const file of attempt.files) {
        const stat = statSync(path.join(attempt.dir, file));
        signature.push([attempt.dir, file, stat.size, stat.ctimeMs]);
      }
    } catch {
      attempt.files = [];
      signature.push([attempt.dir, 'unreadable']);
    }
  }
  const stamp = JSON.stringify([signature, context.actualModel || null, context.configuredModel || null, context.platformHint || null]);
  const cached = priceCache.get(key);
  if (cached?.stamp === stamp && at - cached.at < 15_000) return cached.result;
  const result = priceAttempts(attempts, context);
  priceCache.set(key, { stamp, at, result });
  if (priceCache.size > 1024) priceCache.delete(priceCache.keys().next().value);
  return result;
}

const SESSION_UUID_RE = /^[a-f0-9-]{36}$/i;

export function isSubscriptionOnlyBilling(billing) {
  return Boolean(billing && typeof billing === 'object'
    && billing.subscription > 0
    && !billing.priced
    && !billing.unavailable
    && !billing.unknown);
}

// Resolve immutable billing state for a direct console session (normal/design).
// Subscription sessions are classified strictly as { billing: { subscription: 1 } }
// without official-price conversion; missing/invalid snapshots fail closed to unknown.
export function sessionBilling({ root, sessionId } = {}) {
  if (!root || typeof sessionId !== 'string' || !SESSION_UUID_RE.test(sessionId.trim())) {
    return { billing: { unknown: 1 }, mode: 'unknown', platform: null };
  }
  const dir = path.join(path.resolve(root), 'console-billing', sessionId.trim());
  const snap = readBillingSnapshot(dir);
  const mode = snap?.mode || 'unknown';
  const platform = snap?.platform || null;
  if (mode === 'subscription') return { billing: { subscription: 1 }, mode, platform };
  if (mode === 'pay-as-you-go') return { billing: { unavailable: 1 }, mode, platform };
  return { billing: { unknown: 1 }, mode: 'unknown', platform: null };
}

export function runBilling({
  root,
  homeDir = process.env.HOME,
  runId,
  attempts: expected,
  agent = null,
  actualModel = null,
  configuredModel = null,
  index = attemptIndex(root),
  now = Date.now,
}) {
  const dirs = [...(index.get(Number(runId)) || [])].sort((a, b) => a.number - b.number);
  const attempts = dirs.map(({ dir }) => {
    const snap = readBillingSnapshot(dir);
    return { dir, mode: snap?.mode || 'unknown', platform: snap?.platform || null };
  });
  const billing = {};
  const observed = new Set(dirs.map(d => d.number));
  const last = Math.max(1, Number.isSafeInteger(expected) ? expected : 0, ...observed);
  const missing = last - observed.size;
  if (missing > 0) billing.unknown = missing;
  for (const { mode } of attempts) {
    const state = mode === 'pay-as-you-go' ? 'unavailable' : mode;
    billing[state] = (billing[state] || 0) + 1;
  }
  // d5-3: subscription-only runs are strictly classified under billing.subscription
  // and never enter official-price conversion (pay-as-you-go runs proceed normally below).
  if (isSubscriptionOnlyBilling(billing)) return { billing };
  const resolvedConfigured = billing.unavailable ? resolveConfiguredModel(root, agent, configuredModel) : null;
  const platformHint = billing.unavailable && agent ? canonicalPlatformFromHint(agent) : null;
  const resolveActual = () => actualModel || (root && Number.isInteger(Number(runId)) ? resolveRunModel({ root, homeDir, runId, terminal: false, index, now }) : null);
  const pricedOutcome = billing.unavailable && (homeDir || root)
    ? cachedPrice(
      attempts,
      { root, homeDir, actualModel: actualModel || null, resolveActualModel: resolveActual, configuredModel: resolvedConfigured, platformHint },
      JSON.stringify([root, homeDir, runId, agent || '', actualModel || '', resolvedConfigured || '']),
      now(),
    )
    : null;
  let officialCost = pricedOutcome?.officialCost ? { ...pricedOutcome.officialCost } : null;
  if (officialCost && pricedOutcome.pricedAttempts > 0) {
    billing.priced = pricedOutcome.pricedAttempts;
    const remainingUnavailable = (billing.unavailable || 0) - pricedOutcome.pricedAttempts;
    if (remainingUnavailable > 0) billing.unavailable = remainingUnavailable;
    else delete billing.unavailable;
    const missingAttempts = (billing.unknown || 0) + (billing.unavailable || 0);
    if (missingAttempts > 0) {
      officialCost.partial = true;
      officialCost.missingAttempts = missingAttempts;
    }
  }
  if (billing.unavailable && pricedOutcome?.unpricedReasons?.length) {
    attachOfficialUnpricedReasons(billing, pricedOutcome.unpricedReasons);
  }
  return {
    billing,
    ...(officialCost ? { officialCost } : {}),
    ...(billing.unavailable && pricedOutcome?.unpricedReason ? {
      unpricedReason: pricedOutcome.unpricedReason,
      ...(pricedOutcome.unpricedModel ? { unpricedModel: pricedOutcome.unpricedModel } : {}),
    } : {}),
  };
}

export function probeCodexRun(options = {}) {
  const { billing, officialCost } = runBilling(options);
  if (!officialCost || billing.unknown || billing.unavailable) return null;
  return officialCost;
}

const finiteNonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function hydrateObservedUsage(raw, observed, { suppressLogCost = false } = {}) {
  if (!observed?.usage) return raw;
  const next = { ...raw };
  const hubHasTokens = finiteNonNeg(raw.input) || finiteNonNeg(raw.output);
  if (!hubHasTokens && observed.tokenReported && finiteNonNeg(observed.usage.input) && finiteNonNeg(observed.usage.output)) {
    next.input = observed.usage.input;
    next.output = observed.usage.output;
    if (finiteNonNeg(observed.usage.cached)) next.cached = observed.usage.cached;
    if (finiteNonNeg(observed.usage.cacheWrite)) next.cacheWrite = observed.usage.cacheWrite;
  } else if (hubHasTokens && raw.cached == null && finiteNonNeg(observed.usage.cached)
    && observed.usage.input === raw.input && observed.usage.output === raw.output) {
    next.cached = observed.usage.cached;
  }
  // Never overwrite Hub-reported cost, never copy officialCost estimates into usage.cost,
  // and never hydrate synthetic CLI total_cost_usd on pure subscription runs.
  if (!suppressLogCost && !finiteNonNeg(raw.cost) && observed.costReported && finiteNonNeg(observed.usage.cost)) {
    next.cost = observed.usage.cost;
  }
  return next;
}

function withBilling(run, fields, observed = null) {
  const { officialCost, billing, unpricedReason, unpricedModel, ...raw } = run.usage || {};
  const suppressLogCost = isSubscriptionOnlyBilling(fields?.billing);
  return { ...run, usage: { ...hydrateObservedUsage(raw, observed, { suppressLogCost }), ...fields } };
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
    const fields = runBilling({
      root,
      homeDir,
      runId: run.id,
      attempts: run.attempts,
      agent: run.agent,
      actualModel: run.actualModel,
      index,
    });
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
    const fields = runBilling({
      root,
      homeDir,
      runId,
      attempts: run.hubAttempts,
      agent: run.agent,
      actualModel: run.actualModel,
      configuredModel: run.model,
      index,
    });
    return withBilling(modelRun, fields, safeRunLogUsage(root, runId, index, run.agent));
  });
}

export function projectDagNodeRuns({ config, nodeRuns }) {
  const root = config.root;
  return attachOfficialCostToNodeRuns({ root, nodeRuns }).map(run => {
    const runId = run?.hub?.hubRun;
    if (!Number.isInteger(runId)) return run;
    const actualModel = resolveRunModel({ root, runId, terminal: !['queued', 'claimed', 'running'].includes(String(run.status || '')) });
    return actualModel ? { ...run, actualModel } : run;
  });
}
