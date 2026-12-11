// Multi-platform native & hub-acp/console-acp usage receipt extraction and read-only diagnostics.
// Strictly preserves provider cache semantics (never double-counts cached tokens into input),
// never fabricates fees or guesses amounts from model names, and never blocks turn completion.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readBillingSnapshot } from './billing-snapshot.mjs';
import {
  extractProviderUsage,
  extractReportedCostUsd,
  normalizeTokenUsage,
  promptBillingUsage,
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
  return ('used' in event || 'size' in event) && !isObj(event.usage) && !('input_tokens' in event) && !('inputTokens' in event);
}

function parseNdjsonInto(stdout, state, { platform = null } = {}) {
  if (typeof stdout !== 'string' || !stdout) return;
  const pendingAssistant = new Map();
  const pendingKeyedUpdates = new Map();
  let pendingCumulativeUpdate = null;
  let latestUpdateUsdCost = null;

  const flushPending = () => {
    let flushed = false;
    if (pendingKeyedUpdates.size) {
      for (const item of pendingKeyedUpdates.values()) { addToAcc(state.acc, item); flushed = true; }
      pendingKeyedUpdates.clear();
      pendingCumulativeUpdate = null;
      pendingAssistant.clear();
      return flushed;
    }
    if (pendingCumulativeUpdate) {
      addToAcc(state.acc, pendingCumulativeUpdate);
      pendingCumulativeUpdate = null;
      pendingAssistant.clear();
      return true;
    }
    if (pendingAssistant.size) {
      for (const item of pendingAssistant.values()) { addToAcc(state.acc, item); flushed = true; }
      pendingAssistant.clear();
      return flushed;
    }
    return false;
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let event;
    try { event = JSON.parse(trimmed); } catch { state.parseErrors += 1; continue; }
    if (!isObj(event)) continue;

    if (event.started === true || event.finished === true || event.type === 'result'
      || event.type === 'turn.completed' || event.type === 'assistant'
      || event.type === 'usage_update' || event.sessionUpdate === 'usage_update') {
      state.sawTurnSignal = true;
    }

    if (isContextOnlyUpdate(event)) {
      const usd = extractReportedCostUsd(event);
      if (usd != null) latestUpdateUsdCost = usd;
      continue;
    }

    if (event.type === 'turn.completed') {
      const extracted = extractProviderUsage({ platform: platform || 'codex', event });
      if (extracted) {
        addToAcc(state.acc, extracted);
        state.turns += 1;
        for (const m of extracted.models || []) state.models.add(m);
      } else if (isObj(event.usage)) {
        state.parseErrors += 1;
      }
      pendingAssistant.clear();
      pendingKeyedUpdates.clear();
      pendingCumulativeUpdate = null;
      continue;
    }

    if (event.type === 'assistant' && isObj(event.message)) {
      const msgId = typeof event.message.id === 'string' && event.message.id ? event.message.id : null;
      if (msgId && isObj(event.message.usage)) {
        const extracted = extractProviderUsage({ platform: platform || 'claude', event });
        if (extracted) {
          pendingAssistant.set(msgId, extracted);
          for (const m of extracted.models || []) state.models.add(m);
        }
      }
      continue;
    }

    if (event.type === 'usage_update' || event.sessionUpdate === 'usage_update') {
      const usd = extractReportedCostUsd(event);
      if (usd != null) latestUpdateUsdCost = usd;
      const extracted = extractProviderUsage({ platform, event });
      if (extracted) {
        const key = typeof event.id === 'string' && event.id ? event.id
          : typeof event.messageId === 'string' && event.messageId ? event.messageId : null;
        if (key) pendingKeyedUpdates.set(key, extracted);
        else pendingCumulativeUpdate = extracted;
        for (const m of extracted.models || []) state.models.add(m);
      }
      continue;
    }

    if (event.type === 'result' || event.finished === true) {
      const extracted = extractProviderUsage({ platform, event });
      const identity = typeof event.session === 'string' && event.session ? `session:${event.session}`
        : typeof event.uuid === 'string' && event.uuid ? `uuid:${event.uuid}` : null;
      if (extracted) {
        const clean = cleanUsage(extracted);
        if (identity) {
          const fingerprint = JSON.stringify(clean);
          if (state.seenIdentities.has(identity)) {
            if (state.seenIdentities.get(identity) !== fingerprint) state.parseErrors += 1;
            pendingAssistant.clear();
            pendingKeyedUpdates.clear();
            pendingCumulativeUpdate = null;
            continue;
          }
          state.seenIdentities.set(identity, fingerprint);
        }
        addToAcc(state.acc, clean);
        state.turns += 1;
        for (const m of extracted.models || []) state.models.add(m);
        pendingAssistant.clear();
        pendingKeyedUpdates.clear();
        pendingCumulativeUpdate = null;
      } else {
        if (flushPending()) state.turns += 1;
      }
    }
  }

  // Mid-turn cancellation or failure without a final result frame: preserve real tokens already spent.
  if (flushPending()) state.turns += 1;
  if (!state.acc.hasCost && latestUpdateUsdCost != null) {
    state.acc.hasCost = true;
    state.acc.cost = latestUpdateUsdCost;
  }
}

export function readHubAcpReceipt(stdout, { platform = null, channel = 'unknown' } = {}) {
  const state = {
    acc: emptyAcc(),
    seenIdentities: new Map(),
    models: new Set(),
    turns: 0,
    parseErrors: 0,
    sawTurnSignal: false,
  };
  try {
    parseNdjsonInto(stdout, state, { platform });
  } catch {
    state.parseErrors += 1;
  }
  const usage = finalizeAcc(state.acc);
  const tokenReported = Boolean(usage && finiteNonNeg(usage.input) && finiteNonNeg(usage.output));
  const costReported = Boolean(usage && finiteNonNeg(usage.cost));
  const reported = tokenReported || costReported;
  return {
    usage,
    reported,
    tokenReported,
    costReported,
    protocolUnreported: !reported && state.sawTurnSignal,
    platform: platform || null,
    channel: channel || 'unknown',
    models: [...state.models].sort(),
    turns: state.turns,
    parseErrors: state.parseErrors,
  };
}

// Safely attach normalized Hub `usage` (and `billingUsage` when available) to a hub-acp/console-acp
// result payload. Receipt parsing exceptions never block business turn completion.
export function buildHubAcpResultEvent(baseResult, { platform = null, use = null, sessionId = null, response = null, billingUsage = null, claude = null, updates = null } = {}) {
  const base = isObj(baseResult) ? { ...baseResult } : {};
  try {
    const resolvedBilling = billingUsage || (response ? promptBillingUsage({ use: use || platform, sessionId, response, claude }) : null);
    const extracted = extractProviderUsage({ platform, use, response, billingUsage: resolvedBilling, updates });
    const usage = cleanUsage(extracted);
    return {
      ...base,
      ...(usage ? { usage } : {}),
      ...(resolvedBilling ? { billingUsage: resolvedBilling } : {}),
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
      try { Object.assign(result, JSON.parse(line)); } catch { /* ignore non-JSON lines */ }
    }
  }
  const receipt = readHubAcpReceipt(typeof stdout === 'string' ? stdout : '', { platform, channel });
  const existing = cleanUsage(normalizeTokenUsage(result.usage) ? { ...normalizeTokenUsage(result.usage), ...(finiteNonNeg(result.usage?.cost) ? { cost: result.usage.cost } : {}) } : result.usage);
  const usage = existing || receipt.usage;
  if (code !== null && (code !== 0 || !result.finished || result.error)) {
    return {
      session: result.session,
      started: result.started,
      error: result.error || String(stderr || '').slice(-300) || 'Hub ACP worker failed',
      ...(usage ? { usage } : {}),
    };
  }
  return usage ? { ...result, usage } : result;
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
      signature.push([full, stat.size, stat.ctimeMs, snapshot?.platform || null]);
      entries.push({ full, platform: platform || snapshot?.platform || null });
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
    sawTurnSignal: false,
  };
  let resolvedPlatform = platform || null;
  for (const entry of entries) {
    if (!resolvedPlatform && entry.platform) resolvedPlatform = entry.platform;
    let text;
    try { text = readFileSync(entry.full, 'utf8'); } catch { continue; }
    parseNdjsonInto(text, state, { platform: entry.platform });
  }
  const usage = finalizeAcc(state.acc);
  const tokenReported = Boolean(usage && finiteNonNeg(usage.input) && finiteNonNeg(usage.output));
  const costReported = Boolean(usage && finiteNonNeg(usage.cost));
  const reported = tokenReported || costReported;
  const result = {
    usage,
    reported,
    tokenReported,
    costReported,
    protocolUnreported: !reported && state.sawTurnSignal,
    platform: resolvedPlatform,
    channel: channel || 'unknown',
    models: [...state.models].sort(),
    turns: state.turns,
    attempts: dirs.length,
    parseErrors: state.parseErrors,
  };
  logUsageCache.set(cacheKey, { stamp, at, result });
  if (logUsageCache.size > 1024) logUsageCache.delete(logUsageCache.keys().next().value);
  return result;
}

function canonicalPlatformFromHint(id, agent, agents = {}, seen = new Set()) {
  if (id) {
    if (seen.has(id)) return 'unknown';
    seen.add(id);
  }
  if (isObj(agent) && ['hub-session', 'console-session'].includes(agent.command?.[0]) && agent.command[1]) {
    const sourceId = agent.command[1];
    return canonicalPlatformFromHint(sourceId, agents[sourceId], agents, seen);
  }
  const use = String(agent?.use || '').trim().toLowerCase();
  if (use === 'codex' || use === 'claude') return use;
  const executable = path.basename(String(agent?.command?.[0] || agent?.program || '')).toLowerCase();
  if (executable === 'agy' || executable === 'antigravity') return 'antigravity';
  if (executable === 'codebuddy' || executable === 'workbuddy') return 'workbuddy';
  if (executable === 'codex') return 'codex';
  if (executable === 'claude') return 'claude';
  const stripped = String(id || '').trim().toLowerCase()
    .replace(/^coord-acp-/, '')
    .replace(/-tier-(?:light|standard|heavy)$/, '');
  if (stripped.includes('antigravity') || stripped.includes('gemini') || stripped === 'agy') return 'antigravity';
  if (stripped.includes('workbuddy') || stripped.includes('codebuddy')) return 'workbuddy';
  if (stripped.includes('claude')) return 'claude';
  if (stripped.includes('codex')) return 'codex';
  return stripped || 'unknown';
}

function classifyRunChannel(agent) {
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
    const channel = classifyRunChannel(agent);
    if (run.usageNoModel || noModelSet.has(agentId) || channel === 'no-model') {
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
        if (snap?.platform) { snapshotPlatform = snap.platform; break; }
      }
      if (!hasTokens && !protocolUnreported) {
        const logReceipt = extractRunUsageFromLogs({ root, runId: run.id, index, platform: snapshotPlatform, channel });
        if (logReceipt.protocolUnreported) protocolUnreported = true;
      }
    }

    const platform = snapshotPlatform || canonicalPlatformFromHint(agentId, agent, agents);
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
