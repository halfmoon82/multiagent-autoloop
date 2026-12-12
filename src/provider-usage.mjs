import { claudeTokenUsage, tokenCount } from './provider-cost.mjs';

const isObj = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finiteNonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validModel = model => typeof model === 'string' && model.length > 0 && model.length <= 200;
const rowsOf = response => response?._meta?.quota?.model_usage;
const validRows = rows => Array.isArray(rows) && rows.length > 0 && rows.length <= 64 && rows.every(row => validModel(row?.model))
  && new Set(rows.map(row => row.model)).size === rows.length;

function normalizeProvider(hint) {
  const value = String(hint || '').trim().toLowerCase();
  if (!value) return null;
  if (value === 'openai' || value === 'codex') return 'openai';
  if (value === 'anthropic' || value === 'claude') return 'anthropic';
  if (value === 'google' || value === 'gemini' || value === 'antigravity') return 'google';
  if (value === 'workbuddy' || value === 'codebuddy') return 'workbuddy';
  return null;
}

function geminiUsageMetadata(raw) {
  if (!isObj(raw)) return null;
  const { promptTokenCount: input, cachedContentTokenCount: cached, candidatesTokenCount: output, thoughtsTokenCount: thinking, totalTokenCount: total } = raw;
  if (![input, cached, output, thinking, total].every(tokenCount) || cached > input || total !== input + output + thinking
    || (raw.toolUsePromptTokenCount != null && raw.toolUsePromptTokenCount !== 0)) return null;
  return {
    promptTokenCount: input,
    cachedContentTokenCount: cached,
    candidatesTokenCount: output,
    thoughtsTokenCount: thinking,
    totalTokenCount: total,
  };
}

function addNormalized(acc, part) {
  if (!part) return;
  acc.hasTokens = true;
  acc.input += part.input;
  acc.output += part.output;
  if (part.cached != null) { acc.hasCached = true; acc.cached += part.cached; }
  if (part.cacheWrite != null && part.cacheWrite > 0) { acc.hasCacheWrite = true; acc.cacheWrite += part.cacheWrite; }
}

function finalizeTokens(acc) {
  if (!acc.hasTokens) return null;
  return {
    input: acc.input,
    output: acc.output,
    ...(acc.hasCached ? { cached: acc.cached } : {}),
    ...(acc.hasCacheWrite ? { cacheWrite: acc.cacheWrite } : {}),
  };
}

// Only accept explicit provider-reported USD cost; never convert credits or guess fees.
export function extractReportedCostUsd(payload, depth = 0) {
  try {
    if (!isObj(payload) || depth > 2) return null;
    for (const key of ['total_cost_usd', 'cost_usd', 'costUSD']) {
      if (finiteNonNeg(payload[key])) return payload[key];
    }
    if (isObj(payload.cost) && typeof payload.cost.currency === 'string'
      && payload.cost.currency.trim().toUpperCase() === 'USD' && finiteNonNeg(payload.cost.amount)) {
      return payload.cost.amount;
    }
    if (depth < 2) {
      if (isObj(payload._meta)) {
        const metaCost = extractReportedCostUsd(payload._meta, depth + 1);
        if (metaCost != null) return metaCost;
      }
      if (isObj(payload.usage)) {
        const usageCost = extractReportedCostUsd(payload.usage, depth + 1);
        if (usageCost != null) return usageCost;
      }
    }
    return null;
  } catch { return null; }
}

// Normalize token usage across Codex/OpenAI, Claude/Anthropic, Antigravity/Google,
// WorkBuddy, ACP Usage, and already-normalized Hub usage without ever double-counting cache.
export function normalizeTokenUsage(raw, { provider = null, cacheIncludedInInput = null } = {}) {
  try {
    if (!isObj(raw)) return null;
    const canonical = normalizeProvider(provider);

    // 1) Google Gemini usageMetadata: promptTokenCount already includes cachedContentTokenCount.
    if ('promptTokenCount' in raw || 'candidatesTokenCount' in raw) {
      if (!tokenCount(raw.promptTokenCount) || !tokenCount(raw.candidatesTokenCount)) return null;
      const cached = raw.cachedContentTokenCount;
      const thoughts = raw.thoughtsTokenCount;
      const total = raw.totalTokenCount;
      if (cached != null && (!tokenCount(cached) || cached > raw.promptTokenCount)) return null;
      if (thoughts != null && !tokenCount(thoughts)) return null;
      if (total != null && !tokenCount(total)) return null;
      let output;
      if (total != null) {
        if (thoughts != null && total === raw.promptTokenCount + raw.candidatesTokenCount + thoughts) {
          output = raw.candidatesTokenCount + thoughts;
        } else if (total === raw.promptTokenCount + raw.candidatesTokenCount && (thoughts == null || thoughts <= raw.candidatesTokenCount)) {
          output = raw.candidatesTokenCount;
        } else return null;
      } else {
        output = raw.candidatesTokenCount + (thoughts || 0);
      }
      return { input: raw.promptTokenCount, output, ...(cached != null ? { cached } : {}) };
    }

    // 2) Gemini/Antigravity CLI stats.models.<m>.tokens ({ prompt, candidates, cached?, thoughts?, total? }).
    if ('prompt' in raw && 'candidates' in raw) {
      if (!tokenCount(raw.prompt) || !tokenCount(raw.candidates)) return null;
      const cached = raw.cached;
      const thoughts = raw.thoughts;
      const total = raw.total;
      if (cached != null && (!tokenCount(cached) || cached > raw.prompt)) return null;
      if (thoughts != null && !tokenCount(thoughts)) return null;
      if (total != null && !tokenCount(total)) return null;
      let output;
      if (total != null) {
        if (thoughts != null && total === raw.prompt + raw.candidates + thoughts) output = raw.candidates + thoughts;
        else if (total === raw.prompt + raw.candidates && (thoughts == null || thoughts <= raw.candidates)) output = raw.candidates;
        else return null;
      } else output = raw.candidates + (thoughts || 0);
      return { input: raw.prompt, output, ...(cached != null ? { cached } : {}) };
    }

    // 3) Already-normalized Hub usage ({ input, output, cached?, cacheWrite? }): idempotent.
    if ('input' in raw && 'output' in raw && !('input_tokens' in raw) && !('inputTokens' in raw)) {
      if (!tokenCount(raw.input) || !tokenCount(raw.output)) return null;
      const cached = raw.cached;
      const cacheWrite = raw.cacheWrite;
      if (cached != null && !tokenCount(cached)) return null;
      if (cacheWrite != null && !tokenCount(cacheWrite)) return null;
      if ((cached ?? 0) + (cacheWrite ?? 0) > raw.input) return null;
      return {
        input: raw.input,
        output: raw.output,
        ...(cached != null ? { cached } : {}),
        ...(cacheWrite != null && cacheWrite > 0 ? { cacheWrite } : {}),
      };
    }

    // 4) Snake_case usage (OpenAI/Codex native, Anthropic/Claude native, WorkBuddy native).
    if ('input_tokens' in raw && 'output_tokens' in raw) {
      if (!tokenCount(raw.input_tokens) || !tokenCount(raw.output_tokens)) return null;
      const detailsCached = isObj(raw.input_tokens_details) ? raw.input_tokens_details.cached_tokens : null;
      const hasAnthropicCache = raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null;
      const hasOpenAiCache = raw.cached_input_tokens != null || raw.cache_write_input_tokens != null || detailsCached != null;
      if (hasAnthropicCache && hasOpenAiCache) return null;
      if (raw.cached_input_tokens != null && detailsCached != null && raw.cached_input_tokens !== detailsCached) return null;
      const cachedRaw = hasAnthropicCache ? raw.cache_read_input_tokens : (raw.cached_input_tokens ?? detailsCached);
      const cacheWriteRaw = hasAnthropicCache ? raw.cache_creation_input_tokens : raw.cache_write_input_tokens;
      const total = raw.total_tokens ?? null;
      if (cachedRaw != null && !tokenCount(cachedRaw)) return null;
      if (cacheWriteRaw != null && !tokenCount(cacheWriteRaw)) return null;
      if (total != null && !tokenCount(total)) return null;
      const cached = cachedRaw ?? 0;
      const cacheWrite = cacheWriteRaw ?? 0;
      const preferExclusive = cacheIncludedInInput === false
        || (cacheIncludedInInput !== true && (hasAnthropicCache || (!hasOpenAiCache && canonical === 'anthropic')));
      let input;
      if (total != null) {
        const matches = [];
        if (cached + cacheWrite <= raw.input_tokens && total === raw.input_tokens + raw.output_tokens) {
          matches.push({ exclusive: false, input: raw.input_tokens });
        }
        if (total === raw.input_tokens + cached + cacheWrite + raw.output_tokens) {
          matches.push({ exclusive: true, input: raw.input_tokens + cached + cacheWrite });
        }
        if (!matches.length) return null;
        input = (matches.find(m => m.exclusive === preferExclusive) || matches[0]).input;
      } else {
        if (!preferExclusive && cached + cacheWrite > raw.input_tokens) return null;
        input = preferExclusive ? raw.input_tokens + cached + cacheWrite : raw.input_tokens;
      }
      return {
        input,
        output: raw.output_tokens,
        ...(cachedRaw != null ? { cached: cachedRaw } : {}),
        ...(cacheWrite > 0 ? { cacheWrite } : {}),
      };
    }

    // 5) CamelCase ACP Usage / token_count / Claude modelUsage ({ inputTokens, outputTokens, ... }).
    if ('inputTokens' in raw && 'outputTokens' in raw) {
      if (!tokenCount(raw.inputTokens) || !tokenCount(raw.outputTokens)) return null;
      const cachedVals = [raw.cachedReadTokens, raw.cachedInputTokens, raw.cacheReadInputTokens].filter(v => v != null);
      const writeVals = [raw.cachedWriteTokens, raw.cacheWriteInputTokens, raw.cacheCreationInputTokens].filter(v => v != null);
      if (cachedVals.length > 1 && new Set(cachedVals).size > 1) return null;
      if (writeVals.length > 1 && new Set(writeVals).size > 1) return null;
      const cachedRaw = cachedVals[0] ?? null;
      const cacheWriteRaw = writeVals[0] ?? null;
      // reasoningOutputTokens (OpenAI/Codex) is always a subset of outputTokens; thoughtTokens (ACP/Gemini) may be additive.
      const thoughtRaw = raw.thoughtTokens ?? null;
      const reasoningRaw = raw.reasoningOutputTokens ?? null;
      const total = raw.totalTokens ?? null;
      if (cachedRaw != null && !tokenCount(cachedRaw)) return null;
      if (cacheWriteRaw != null && !tokenCount(cacheWriteRaw)) return null;
      if (thoughtRaw != null && !tokenCount(thoughtRaw)) return null;
      if (reasoningRaw != null && (!tokenCount(reasoningRaw) || reasoningRaw > raw.outputTokens)) return null;
      if (total != null && !tokenCount(total)) return null;
      const cached = cachedRaw ?? 0;
      const cacheWrite = cacheWriteRaw ?? 0;
      const thoughts = thoughtRaw ?? 0;
      const preferExclusive = cacheIncludedInInput === false
        || (cacheIncludedInInput !== true && (raw.cacheReadInputTokens != null || raw.cacheCreationInputTokens != null || canonical === 'anthropic'));

      let input;
      let output;
      if (total != null) {
        const inclusiveOk = cached + cacheWrite <= raw.inputTokens;
        const thoughtsInOutputOk = thoughts <= raw.outputTokens;
        const matches = [];
        if (inclusiveOk && thoughtsInOutputOk && total === raw.inputTokens + raw.outputTokens) {
          matches.push({ exclusive: false, input: raw.inputTokens, output: raw.outputTokens });
        }
        if (inclusiveOk && thoughtRaw != null && thoughts > 0 && total === raw.inputTokens + raw.outputTokens + thoughts) {
          matches.push({ exclusive: false, input: raw.inputTokens, output: raw.outputTokens + thoughts });
        }
        if (thoughtsInOutputOk && total === raw.inputTokens + cached + cacheWrite + raw.outputTokens) {
          matches.push({ exclusive: true, input: raw.inputTokens + cached + cacheWrite, output: raw.outputTokens });
        }
        if (thoughtRaw != null && thoughts > 0 && total === raw.inputTokens + cached + cacheWrite + raw.outputTokens + thoughts) {
          matches.push({ exclusive: true, input: raw.inputTokens + cached + cacheWrite, output: raw.outputTokens + thoughts });
        }
        if (!matches.length) return null;
        const chosen = matches.find(m => m.exclusive === preferExclusive) || matches[0];
        input = chosen.input;
        output = chosen.output;
      } else {
        if (!preferExclusive && cached + cacheWrite > raw.inputTokens) return null;
        input = preferExclusive ? raw.inputTokens + cached + cacheWrite : raw.inputTokens;
        output = (thoughtRaw != null && thoughts > 0) ? raw.outputTokens + thoughts : raw.outputTokens;
      }
      return {
        input,
        output,
        ...(cachedRaw != null ? { cached: cachedRaw } : {}),
        ...(cacheWrite > 0 ? { cacheWrite } : {}),
      };
    }

    // Context-only usage_update ({ used, size }) or unrecognized shapes fail closed.
    return null;
  } catch { return null; }
}

// SDK assistant messages can be updated in-place while streaming. Retain only
// their final numeric usage, keyed by provider message ID; never retain content.
export class ClaudeUsageCollector {
  messages = new Map();
  invalid = false;
  observe(event) {
    if (event?.type !== 'assistant') return;
    const message = event.message;
    if (typeof message?.id !== 'string' || !message.id || message.id.length > 256 || !validModel(message.model) || this.messages.size >= 4096) { this.invalid = true; return; }
    const usage = claudeTokenUsage(message.usage);
    this.messages.set(message.id, { model: message.model, usage });
  }
  finish(expected) {
    if (this.invalid || !this.messages.size || !validRows(expected)) return null;
    const rows = [...this.messages.values()];
    if (rows.some(row => !row.usage)) return null;
    const totals = new Map();
    for (const { model, usage } of rows) {
      const acc = totals.get(model) || { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0 };
      acc.inputTokens += usage.input_tokens; acc.outputTokens += usage.output_tokens;
      acc.cachedInputTokens += usage.cache_read_input_tokens; acc.cachedWriteTokens += usage.cache_creation_input_tokens;
      totals.set(model, acc);
    }
    if (totals.size !== expected.length || !expected.every(row => {
      const total = totals.get(row.model);
      return total && Object.keys(total).every(key => tokenCount(row.token_count?.[key]) && total[key] === row.token_count[key]);
    })) return null;
    return rows;
  }
}

export function billingUsageToHubUsage(billingUsage) {
  try {
    if (!isObj(billingUsage) || billingUsage.version !== 1) return null;
    const reportedCost = extractReportedCostUsd(billingUsage);
    if (isObj(billingUsage.hubUsage)) {
      const tokens = normalizeTokenUsage(billingUsage.hubUsage);
      const hubCost = finiteNonNeg(billingUsage.hubUsage.cost) ? billingUsage.hubUsage.cost : reportedCost;
      if (!tokens && hubCost == null) return null;
      return { ...(tokens || {}), ...(hubCost != null ? { cost: hubCost } : {}) };
    }
    if (!Array.isArray(billingUsage.rows) || !billingUsage.rows.length || billingUsage.rows.length > 4096) return null;
    const acc = { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0 };
    for (const row of billingUsage.rows) {
      const part = normalizeTokenUsage(row?.usage, { provider: billingUsage.provider });
      if (!part) return null;
      addNormalized(acc, part);
    }
    const tokens = finalizeTokens(acc);
    if (!tokens && reportedCost == null) return null;
    return { ...(tokens || {}), ...(reportedCost != null ? { cost: reportedCost } : {}) };
  } catch { return null; }
}

function googlePromptRows(response) {
  const expected = rowsOf(response);
  if (validRows(expected)) {
    const rows = [];
    for (const row of expected) {
      const usage = geminiUsageMetadata(row.usageMetadata || row.token_count || row.usage);
      if (!usage) return null;
      rows.push({ model: row.model, usage });
    }
    return rows;
  }
  const meta = response?.usageMetadata || response?._meta?.usageMetadata;
  const model = response?.model || response?._meta?.model;
  if (validModel(model)) {
    const usage = geminiUsageMetadata(meta);
    if (usage) return [{ model, usage }];
  }
  return null;
}

function hubUsageFallback(use, sessionId, response) {
  const extracted = extractProviderUsage({ use, response });
  if (!extracted) return null;
  const hubUsage = {
    ...(extracted.input != null ? { input: extracted.input, output: extracted.output } : {}),
    ...(extracted.cached != null ? { cached: extracted.cached } : {}),
    ...(extracted.cacheWrite != null && extracted.cacheWrite > 0 ? { cacheWrite: extracted.cacheWrite } : {}),
    ...(extracted.cost != null ? { cost: extracted.cost } : {}),
  };
  return Object.keys(hubUsage).length ? { version: 1, provider: 'acp', sessionId, rows: [], hubUsage } : null;
}

export function promptBillingUsage({ use, sessionId = null, response, claude } = {}) {
  try {
    if (!isObj(response)) return null;
    const reportedCost = extractReportedCostUsd(response);
    if (use === 'claude') {
      const expected = rowsOf(response);
      if (expected == null) return hubUsageFallback(use, sessionId, response);
      if (!validRows(expected)) return null;
      const rows = claude?.finish(expected);
      return rows ? { version: 1, provider: 'anthropic', sessionId, rows, ...(reportedCost != null ? { total_cost_usd: reportedCost } : {}) } : null;
    }
    if (use === 'codex') {
      const expected = rowsOf(response);
      if (expected == null) return hubUsageFallback(use, sessionId, response);
      if (!validRows(expected)) return null;
      const rows = [];
      for (const row of expected) {
        const count = row.token_count;
        const keys = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'];
        if (!keys.every(key => tokenCount(count?.[key])) || count.reasoningOutputTokens > count.outputTokens) return null;
        const exclusiveTotal = count.inputTokens + count.cachedInputTokens + count.cacheWriteInputTokens + count.outputTokens;
        const inclusiveTotal = count.inputTokens + count.outputTokens;
        let inputTokens;
        if (count.totalTokens === exclusiveTotal) {
          inputTokens = count.inputTokens + count.cachedInputTokens + count.cacheWriteInputTokens;
        } else if (count.totalTokens === inclusiveTotal && count.cachedInputTokens + count.cacheWriteInputTokens <= count.inputTokens) {
          inputTokens = count.inputTokens;
        } else return null;
        rows.push({
          model: row.model,
          usage: {
            input_tokens: inputTokens,
            cached_input_tokens: count.cachedInputTokens,
            cache_write_input_tokens: count.cacheWriteInputTokens,
            output_tokens: count.outputTokens,
          },
        });
      }
      return { version: 1, provider: 'openai', sessionId, rows, ...(reportedCost != null ? { total_cost_usd: reportedCost } : {}) };
    }
    if (use === 'acp' || use === 'antigravity' || use === 'workbuddy' || use === 'google') {
      const googleRows = googlePromptRows(response);
      if (googleRows) return { version: 1, provider: 'google', sessionId, rows: googleRows, ...(reportedCost != null ? { total_cost_usd: reportedCost } : {}) };
      // Non-priceable ACP responses (e.g. Antigravity display aliases or WorkBuddy ACP carrying
      // standard ACP Usage) still forward normalized Hub tokens without fabricating pricing rows.
      return hubUsageFallback(use, sessionId, response);
    }
    return null;
  } catch { return null; }
}

export function nativeClaudeBillingUsage(result, collector) {
  const models = result?.modelUsage;
  if (!models || typeof models !== 'object' || Array.isArray(models)) return null;
  const expected = Object.entries(models).map(([model, usage]) => ({ model, token_count: {
    inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens,
    cachedInputTokens: usage?.cacheReadInputTokens, cachedWriteTokens: usage?.cacheCreationInputTokens,
  } }));
  let rows = collector?.finish(expected);
  if (!rows && expected.length === 1) {
    const usage = claudeTokenUsage(result.usage);
    if (usage) {
      const single = new ClaudeUsageCollector();
      single.observe({ type: 'assistant', message: { id: 'result', model: expected[0].model, usage } });
      rows = single.finish(expected);
    }
  }
  return rows ? { version: 1, provider: 'anthropic', rows } : null;
}

export function nativeGoogleBillingUsage(result) {
  try {
    if (!isObj(result)) return null;
    const meta = result.usageMetadata || result._meta?.usageMetadata;
    const model = result.model || result._meta?.model;
    if (validModel(model)) {
      const usage = geminiUsageMetadata(meta);
      if (usage) return { version: 1, provider: 'google', rows: [{ model, usage }] };
    }
    return null;
  } catch { return null; }
}

function extractModelUsageMap(map, provider) {
  if (!isObj(map)) return null;
  const entries = Object.entries(map);
  if (!entries.length || entries.length > 64) return null;
  const acc = { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0 };
  const models = [];
  let costSum = 0;
  let allHaveCost = true;
  for (const [model, raw] of entries) {
    if (!validModel(model) || !isObj(raw)) return null;
    const part = normalizeTokenUsage(raw.tokens || raw.usageMetadata || raw.usage || raw, { provider });
    if (!part) return null;
    addNormalized(acc, part);
    models.push(model);
    const entryCost = extractReportedCostUsd(raw);
    if (entryCost != null) costSum += entryCost;
    else allHaveCost = false;
  }
  const tokens = finalizeTokens(acc);
  return tokens ? { ...tokens, ...(allHaveCost ? { cost: costSum } : {}), models } : null;
}

function extractQuotaRows(rows, provider) {
  if (!validRows(rows)) return null;
  const acc = { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0 };
  const models = [];
  for (const row of rows) {
    const part = normalizeTokenUsage(row.usageMetadata || row.token_count || row.usage, { provider });
    if (!part) return null;
    addNormalized(acc, part);
    models.push(row.model);
  }
  const tokens = finalizeTokens(acc);
  return tokens ? { ...tokens, models } : null;
}

function extractTokensFromUpdates(updates, provider) {
  if (!Array.isArray(updates) || !updates.length) return null;
  const keyed = new Map();
  let latest = null;
  const models = new Set();
  for (const update of updates) {
    if (!isObj(update)) continue;
    const rawUsage = isObj(update.usage) ? update.usage
      : isObj(update.usageMetadata) ? update.usageMetadata
      : isObj(update._meta?.usage) ? update._meta.usage : null;
    if (!rawUsage) continue;
    const tokens = normalizeTokenUsage(rawUsage, { provider });
    if (!tokens) continue;
    if (validModel(update.model)) models.add(update.model);
    const key = typeof update.id === 'string' && update.id ? update.id
      : typeof update.messageId === 'string' && update.messageId ? update.messageId : null;
    if (key) keyed.set(key, tokens);
    else latest = tokens;
  }
  if (keyed.size) {
    const acc = { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0 };
    for (const part of keyed.values()) addNormalized(acc, part);
    const tokens = finalizeTokens(acc);
    return tokens ? { ...tokens, models: [...models] } : null;
  }
  return latest ? { ...latest, models: [...models] } : null;
}

export function extractProviderUsage({ platform = null, use = null, event = null, response = null, billingUsage = null, updates = null } = {}) {
  try {
    const provider = normalizeProvider(platform || use || billingUsage?.provider);
    let updateUsdCost = null;
    if (Array.isArray(updates)) {
      for (const update of updates) {
        const c = extractReportedCostUsd(update);
        if (c != null) updateUsdCost = c;
      }
    }

    const fromBilling = billingUsageToHubUsage(billingUsage || event?.billingUsage);
    if (fromBilling) {
      const eventCost = extractReportedCostUsd(event) ?? extractReportedCostUsd(response) ?? updateUsdCost;
      const cost = fromBilling.cost ?? eventCost;
      const models = Array.isArray((billingUsage || event?.billingUsage)?.rows)
        ? [...new Set((billingUsage || event?.billingUsage).rows.map(r => r?.model).filter(validModel))]
        : [];
      return { ...fromBilling, ...(cost != null ? { cost } : {}), provider: normalizeProvider((billingUsage || event?.billingUsage)?.provider) || provider, models };
    }

    const source = isObj(response) ? response : isObj(event) ? event : null;
    if (!source) {
      const fromUpdates = extractTokensFromUpdates(updates, provider);
      if (fromUpdates) return { ...fromUpdates, ...(updateUsdCost != null ? { cost: updateUsdCost } : {}), provider };
      return updateUsdCost != null ? { cost: updateUsdCost, provider, models: [] } : null;
    }

    const reportedCost = extractReportedCostUsd(source) ?? updateUsdCost;
    const models = validModel(source.model) ? [source.model] : validModel(source.message?.model) ? [source.message.model] : [];

    // 1) ACP _meta.quota.model_usage
    const quota = extractQuotaRows(rowsOf(source), provider);
    if (quota) {
      return { ...quota, ...(reportedCost != null ? { cost: reportedCost } : {}), provider };
    }

    // 2) Gemini usageMetadata
    const geminiMeta = source.usageMetadata || source._meta?.usageMetadata;
    if (isObj(geminiMeta)) {
      const tokens = normalizeTokenUsage(geminiMeta, { provider: 'google' });
      if (tokens) return { ...tokens, ...(reportedCost != null ? { cost: reportedCost } : {}), provider: 'google', models };
    }

    // 3) Direct usage object (native Codex turn.completed, native Claude result.usage, WorkBuddy usage_update, ACP PromptResponse.usage)
    const rawUsage = isObj(source.usage) ? source.usage
      : isObj(source._meta?.usage) ? source._meta.usage
      : isObj(source.message?.usage) ? source.message.usage
      : null;
    if (rawUsage) {
      const tokens = normalizeTokenUsage(rawUsage, { provider });
      if (tokens) {
        // Only accept bare numeric `usage.cost` on already-normalized Hub usage (absent or USD currency).
        const isNormalizedHub = 'input' in rawUsage && 'output' in rawUsage && !('input_tokens' in rawUsage) && !('inputTokens' in rawUsage);
        const currencyOk = rawUsage.currency == null || (typeof rawUsage.currency === 'string' && rawUsage.currency.trim().toUpperCase() === 'USD');
        const cost = reportedCost ?? (isNormalizedHub && currencyOk && finiteNonNeg(rawUsage.cost) ? rawUsage.cost : null);
        return { ...tokens, ...(cost != null ? { cost } : {}), provider, models };
      }
    }

    // 4) Claude native modelUsage map (fallback when result.usage is absent)
    if (isObj(source.modelUsage)) {
      const mapped = extractModelUsageMap(source.modelUsage, 'anthropic');
      if (mapped) {
        const cost = reportedCost ?? mapped.cost ?? null;
        return { ...mapped, ...(cost != null ? { cost } : {}), provider: 'anthropic' };
      }
    }

    // 5) Gemini/Antigravity CLI stats.models map
    if (isObj(source.stats?.models)) {
      const mapped = extractModelUsageMap(source.stats.models, 'google');
      if (mapped) {
        const cost = reportedCost ?? mapped.cost ?? null;
        return { ...mapped, ...(cost != null ? { cost } : {}), provider: 'google' };
      }
    }

    // 6) Token-bearing updates fallback (never accepts context-only { used, size }).
    const fromUpdates = extractTokensFromUpdates(updates, provider);
    if (fromUpdates) {
      return { ...fromUpdates, ...(reportedCost != null ? { cost: reportedCost } : {}), provider };
    }

    if (reportedCost != null) return { cost: reportedCost, provider, models };
    return null;
  } catch { return null; }
}
