import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { claudeTokenUsage, extractClaudeTokenObservation, tokenCount } from './provider-cost.mjs';

const isObj = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finiteNonNeg = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validModel = model => typeof model === 'string' && model.length > 0 && model.length <= 200;
const rowsOf = response => response?._meta?.quota?.model_usage;
const validRows = rows => Array.isArray(rows) && rows.length > 0 && rows.length <= 64 && rows.every(row => validModel(row?.model))
  && new Set(rows.map(row => row.model)).size === rows.length;

export function normalizeProvider(hint) {
  const value = String(hint || '').trim().toLowerCase()
    .replace(/^coord-acp-/, '')
    .replace(/-tier-(?:light|standard|heavy)$/, '');
  if (!value) return null;
  if (value === 'openai' || value === 'codex' || /^(?:openai[/:]|codex[-_]|gpt-|o[134](?:-|$))/.test(value)) return 'openai';
  if (value === 'anthropic' || value === 'claude' || /^(?:anthropic[/:]|claude[-_]|(?:opus|sonnet|haiku)-)/.test(value)) return 'anthropic';
  if (value === 'google' || value === 'gemini' || value === 'antigravity' || value === 'agy' || /^(?:google[/:]|gemini[-_]|antigravity[-_]|agy[-_])/.test(value)) return 'google';
  if (value === 'workbuddy' || value === 'codebuddy' || /^(?:workbuddy[-_]|codebuddy[-_])/.test(value)) return 'workbuddy';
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

    // 1) Google Gemini usageMetadata (camelCase or snake_case): promptTokenCount already includes cachedContentTokenCount.
    if ('promptTokenCount' in raw || 'candidatesTokenCount' in raw || 'prompt_token_count' in raw || 'candidates_token_count' in raw) {
      const promptCount = raw.promptTokenCount ?? raw.prompt_token_count;
      const candCount = raw.candidatesTokenCount ?? raw.candidates_token_count;
      if (!tokenCount(promptCount) || !tokenCount(candCount)) return null;
      const cached = raw.cachedContentTokenCount ?? raw.cached_content_token_count;
      const thoughts = raw.thoughtsTokenCount ?? raw.thoughts_token_count;
      const total = raw.totalTokenCount ?? raw.total_token_count;
      if (cached != null && (!tokenCount(cached) || cached > promptCount)) return null;
      if (thoughts != null && !tokenCount(thoughts)) return null;
      if (total != null && !tokenCount(total)) return null;
      let output;
      if (total != null) {
        if (thoughts != null && total === promptCount + candCount + thoughts) {
          output = candCount + thoughts;
        } else if (total === promptCount + candCount && (thoughts == null || thoughts <= candCount)) {
          output = candCount;
        } else return null;
      } else {
        output = candCount + (thoughts || 0);
      }
      return { input: promptCount, output, ...(cached != null ? { cached } : {}) };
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

    // 6) OpenAI Chat Completions / WorkBuddy gateway format ({ prompt_tokens, completion_tokens, ... }).
    if (('prompt_tokens' in raw && 'completion_tokens' in raw) || ('promptTokens' in raw && 'completionTokens' in raw)) {
      const promptTokens = raw.prompt_tokens ?? raw.promptTokens;
      const completionTokens = raw.completion_tokens ?? raw.completionTokens;
      if (!tokenCount(promptTokens) || !tokenCount(completionTokens)) return null;
      const detailsCached = isObj(raw.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens
        : isObj(raw.promptTokensDetails) ? raw.promptTokensDetails.cachedTokens : null;
      const cachedVals = [raw.cached_tokens, raw.cachedTokens, raw.cache_read_input_tokens, raw.cached_input_tokens, detailsCached].filter(v => v != null);
      if (cachedVals.length > 1 && new Set(cachedVals).size > 1) return null;
      const cachedRaw = cachedVals[0] ?? null;
      const cacheWriteRaw = raw.cache_creation_input_tokens ?? raw.cache_write_input_tokens ?? raw.cacheWriteTokens ?? null;
      const total = raw.total_tokens ?? raw.totalTokens ?? null;
      if (cachedRaw != null && !tokenCount(cachedRaw)) return null;
      if (cacheWriteRaw != null && !tokenCount(cacheWriteRaw)) return null;
      if (total != null && !tokenCount(total)) return null;
      const cached = cachedRaw ?? 0;
      const cacheWrite = cacheWriteRaw ?? 0;
      const preferExclusive = cacheIncludedInInput === false
        || (cacheIncludedInInput !== true && (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null || canonical === 'anthropic'));
      let input;
      if (total != null) {
        const matches = [];
        if (cached + cacheWrite <= promptTokens && total === promptTokens + completionTokens) {
          matches.push({ exclusive: false, input: promptTokens });
        }
        if (total === promptTokens + cached + cacheWrite + completionTokens) {
          matches.push({ exclusive: true, input: promptTokens + cached + cacheWrite });
        }
        if (!matches.length) return null;
        input = (matches.find(m => m.exclusive === preferExclusive) || matches[0]).input;
      } else {
        if (!preferExclusive && cached + cacheWrite > promptTokens) return null;
        input = preferExclusive ? promptTokens + cached + cacheWrite : promptTokens;
      }
      return {
        input,
        output: completionTokens,
        ...(cachedRaw != null ? { cached: cachedRaw } : {}),
        ...(cacheWrite > 0 ? { cacheWrite } : {}),
      };
    }

    // Context-only usage_update ({ used, size }) or unrecognized shapes fail closed.
    return null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Lenient observability leg. Strict pricing (claudeTokenUsage / normalizeTokenUsage /
// calculateProviderCost) fails closed on missing cache-write breakdowns, contradictory
// totals, or unverified reconciliation. Observability must NOT fail closed: a failed,
// cancelled, steered, or partially reconciled request still burned tokens, so every raw
// non-negative count is preserved here alongside an explicit accounting state, with
// costUsd left null and unpricedReason explaining why nothing was priced.
// ---------------------------------------------------------------------------

const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'promptTokenCount', 'prompt_token_count', 'prompt', 'input'];
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'candidatesTokenCount', 'candidates_token_count', 'candidates', 'output'];
const CACHED_KEYS = ['cache_read_input_tokens', 'cached_input_tokens', 'cached_tokens', 'cachedTokens', 'cachedReadTokens', 'cachedInputTokens',
  'cacheReadTokens', 'cacheReadInputTokens', 'cachedContentTokenCount', 'cached_content_token_count', 'cached'];
const WRITE_KEYS = ['cache_creation_input_tokens', 'cache_write_input_tokens', 'cachedWriteTokens',
  'cacheWriteInputTokens', 'cacheCreationInputTokens', 'cacheWriteTokens', 'cacheWrite'];

const firstCount = (source, keys) => {
  for (const key of keys) if (tokenCount(source?.[key])) return source[key];
  return null;
};

// A 5m/1h cache-write split counts as present only when there is nothing to break down
// (cacheWrite explicitly 0) or when the split was actually observed. An absent cacheWrite
// total carries no claim about the split either way, so it stays "present" (nothing missing).
const cacheWrite0OrAbsent = cacheWrite => (cacheWrite == null ? true : cacheWrite === 0);

// Why the lenient observation carries no price, using the same vocabulary as calculateProviderCost.
function unpricedReasonOf({ reconcileStatus, cacheWrite, cacheWriteBreakdownPresent }) {
  if (reconcileStatus !== 'verified') return 'reconcile_not_verified';
  if (tokenCount(cacheWrite) && cacheWrite > 0 && !cacheWriteBreakdownPresent) return 'cache_write_breakdown_missing';
  return null;
}

function collectDefinedValues(raw, keys, extras = []) {
  const values = [];
  for (const key of keys) {
    if (raw[key] != null) values.push(raw[key]);
  }
  for (const extra of extras) {
    if (extra != null) values.push(extra);
  }
  return values;
}

function hasConflictingValues(values) {
  return values.length > 1 && new Set(values).size > 1;
}

function anthropicObservation(raw, provider) {
  const anthropicShaped = raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null
    || raw.cache_creation != null || raw.cacheWrite5mTokens != null || raw.cacheWrite1hTokens != null
    || normalizeProvider(provider) === 'anthropic';
  if (!anthropicShaped) return null;
  const observation = extractClaudeTokenObservation(raw);
  if (!observation) return null;
  const detailsInputCached = isObj(raw.input_tokens_details) ? raw.input_tokens_details.cached_tokens : null;
  const detailsPromptCached = isObj(raw.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens
    : isObj(raw.promptTokensDetails) ? raw.promptTokensDetails.cachedTokens : null;
  const cachedVals = collectDefinedValues(raw, CACHED_KEYS, [detailsInputCached, detailsPromptCached]);
  const writeVals = collectDefinedValues(raw, WRITE_KEYS);
  const hasAnthropicCache = raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null;
  const hasOpenAiCache = raw.cached_input_tokens != null || raw.cache_write_input_tokens != null || detailsInputCached != null;
  const reasoningInvalid = raw.reasoningOutputTokens != null
    && (!tokenCount(raw.reasoningOutputTokens) || (tokenCount(observation.outputTokens) && raw.reasoningOutputTokens > observation.outputTokens));
  const total = firstCount(raw, ['total_tokens', 'totalTokens', 'totalTokenCount', 'total_token_count', 'total']);
  const totalContradicts = tokenCount(total) && tokenCount(observation.inputTokens) && tokenCount(observation.outputTokens)
    && total !== observation.inputTokens + observation.outputTokens
    && total !== observation.inputTokens + (observation.cacheReadTokens ?? 0) + (observation.cacheWriteTokens ?? 0) + observation.outputTokens;
  const reconcileStatus = (hasConflictingValues(cachedVals) || hasConflictingValues(writeVals)
    || (hasAnthropicCache && hasOpenAiCache) || reasoningInvalid || totalContradicts)
    ? 'mismatch'
    : observation.reconcileStatus;
  return {
    input: observation.inputTokens ?? null,
    output: observation.outputTokens ?? null,
    cached: observation.cacheReadTokens ?? null,
    cacheWrite: observation.cacheWriteTokens ?? null,
    cacheWrite5mTokens: observation.cacheWrite5mTokens ?? null,
    cacheWrite1hTokens: observation.cacheWrite1hTokens ?? null,
    reconcileStatus,
    cacheWriteBreakdownPresent: Boolean(observation.cacheWriteBreakdownPresent),
  };
}

// Lenient token observation: keeps whatever the upstream reported (even when strict
// normalization rejects the shape as contradictory) and flags the accounting state.
// Returns null only when no recognizable token key exists at all (e.g. context-only
// { used, size } frames), so it never invents counts that were never reported.
export function observeTokenUsage(raw, { provider = null, cacheIncludedInInput = null } = {}) {
  try {
    if (!isObj(raw)) return null;
    const anthropic = anthropicObservation(raw, provider);
    if (anthropic) return { ...anthropic, costUsd: null, unpricedReason: unpricedReasonOf(anthropic) };
    const strict = normalizeTokenUsage(raw, { provider, cacheIncludedInInput });
    if (strict) {
      // This leg never sees a 5m/1h split, so a non-zero cacheWrite total is by definition
      // unbreakdownable here: reporting the split as present would let an unpriced round
      // masquerade as one that carried the TTL evidence strict pricing requires.
      const observation = {
        input: strict.input, output: strict.output,
        cached: strict.cached ?? null, cacheWrite: strict.cacheWrite ?? null,
        cacheWrite5mTokens: null, cacheWrite1hTokens: null,
        reconcileStatus: 'verified', cacheWriteBreakdownPresent: cacheWrite0OrAbsent(strict.cacheWrite),
      };
      return { ...observation, costUsd: null, unpricedReason: unpricedReasonOf(observation) };
    }
    // Strict leg rejected the shape: harvest every raw scalar it does contain.
    // A strict-rejected shape can never be stamped 'verified'; default to 'partial' and
    // escalate to 'mismatch' whenever any contradiction or out-of-bounds invariant is present.
    const canonical = normalizeProvider(provider);
    const detailsInputCached = isObj(raw.input_tokens_details) ? raw.input_tokens_details.cached_tokens : null;
    const detailsPromptCached = isObj(raw.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens
      : isObj(raw.promptTokensDetails) ? raw.promptTokensDetails.cachedTokens : null;
    const input = firstCount(raw, INPUT_KEYS);
    const output = firstCount(raw, OUTPUT_KEYS);
    const cached = firstCount(raw, CACHED_KEYS)
      ?? (tokenCount(detailsInputCached) ? detailsInputCached : null)
      ?? (tokenCount(detailsPromptCached) ? detailsPromptCached : null);
    const cacheWrite = firstCount(raw, WRITE_KEYS);
    if ([input, output, cached, cacheWrite].every(value => value == null)) return null;
    const total = firstCount(raw, ['total_tokens', 'totalTokens', 'totalTokenCount', 'total_token_count', 'total']);
    const thoughts = firstCount(raw, ['thoughtTokens', 'thoughtsTokenCount', 'thoughts_token_count', 'thoughts']) ?? 0;
    const cachedVals = collectDefinedValues(raw, CACHED_KEYS, [detailsInputCached, detailsPromptCached]);
    const writeVals = collectDefinedValues(raw, WRITE_KEYS);
    const hasAnthropicCache = raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null;
    const hasOpenAiCache = raw.cached_input_tokens != null || raw.cache_write_input_tokens != null || detailsInputCached != null;
    const hasInclusiveOnlyKey = raw.cached_input_tokens != null || raw.cachedContentTokenCount != null
      || raw.cached_content_token_count != null || raw.promptTokenCount != null || raw.prompt_token_count != null
      || detailsInputCached != null || detailsPromptCached != null;
    const inclusiveProvider = canonical === 'openai' || canonical === 'google' || canonical === 'workbuddy';
    const totalContradicts = tokenCount(total) && tokenCount(input) && tokenCount(output)
      && total !== input + output
      && total !== input + output + thoughts
      && total !== input + (cached ?? 0) + (cacheWrite ?? 0) + output
      && total !== input + (cached ?? 0) + (cacheWrite ?? 0) + output + thoughts;
    const thoughtsExceedsOutput = tokenCount(total) && tokenCount(input) && tokenCount(output)
      && total === input + output && thoughts > output;
    const inclusiveOverflow = (inclusiveProvider || hasInclusiveOnlyKey)
      && (cached != null || cacheWrite != null) && tokenCount(input)
      && (cached ?? 0) + (cacheWrite ?? 0) > input;
    const reasoningInvalid = raw.reasoningOutputTokens != null
      && (!tokenCount(raw.reasoningOutputTokens) || (tokenCount(output) && raw.reasoningOutputTokens > output));
    const reconcileStatus = (totalContradicts || thoughtsExceedsOutput || inclusiveOverflow
      || hasConflictingValues(cachedVals) || hasConflictingValues(writeVals)
      || (hasAnthropicCache && hasOpenAiCache) || reasoningInvalid)
      ? 'mismatch'
      : 'partial';
    const observation = {
      input, output, cached, cacheWrite, cacheWrite5mTokens: null, cacheWrite1hTokens: null,
      reconcileStatus, cacheWriteBreakdownPresent: cacheWrite == null ? true : cacheWrite === 0,
    };
    return { ...observation, costUsd: null, unpricedReason: unpricedReasonOf(observation) };
  } catch { return null; }
}

// Pure scalar projection of a usage/observation object for failure-branch passthrough:
// numbers, booleans and short identifier-ish strings only. Prompt/reply bodies, paths,
// headers and other free text are never carried, whatever shape the input arrived in.
const SCALAR_USAGE_FIELDS = ['input', 'output', 'cached', 'cacheWrite', 'cacheWrite5mTokens', 'cacheWrite1hTokens',
  'inputTokens', 'outputTokens', 'cachedInputTokens', 'cachedWriteTokens', 'totalTokens',
  'cost', 'costUsd', 'retryCount', 'durationMs', 'waitMs'];
const SAFE_SCALAR_STRING = /^[A-Za-z0-9][A-Za-z0-9._:\/+-]{0,199}$/;

export function sanitizeScalarUsage(usage, { provider = null } = {}) {
  try {
    if (!isObj(usage)) return null;
    // Unwrap wrapper rows shaped like { model, usage: { ... } } (e.g. billingUsage.rows / observedRows).
    const wrapped = isObj(usage.usage) ? usage.usage : null;
    const target = wrapped || usage;
    const resolvedProvider = provider || usage.provider || target.provider || usage.model || target.model || null;
    const observation = observeTokenUsage(target, { provider: resolvedProvider });
    const source = observation || target;
    const scalars = {};
    for (const key of SCALAR_USAGE_FIELDS) {
      const value = source[key];
      if (value == null) continue;
      if (typeof value === 'number' && Number.isFinite(value)) scalars[key] = value;
      else if (typeof value === 'boolean') scalars[key] = value;
    }
    for (const key of ['cacheWrite5mTokens', 'cacheWrite1hTokens']) {
      if (scalars[key] == null && typeof target[key] === 'number' && Number.isFinite(target[key])) scalars[key] = target[key];
    }
    for (const key of ['reconcileStatus', 'unpricedReason']) {
      const value = source[key];
      if (typeof value === 'string' && SAFE_SCALAR_STRING.test(value)) scalars[key] = value;
    }
    if (typeof source.cacheWriteBreakdownPresent === 'boolean') scalars.cacheWriteBreakdownPresent = source.cacheWriteBreakdownPresent;
    // Never let a lenient re-derivation silently upgrade an explicit conservative accounting
    // state (partial / mismatch / cacheWriteBreakdownPresent: false / unpricedReason) from the input,
    // nor invent a spurious unpricedReason when re-sanitizing an already-verified Claude observation
    // where cached + cacheWrite > input.
    let explicitUnpricedReason = false;
    for (const carrier of wrapped ? [target, usage] : [usage]) {
      if (typeof carrier.reconcileStatus === 'string' && SAFE_SCALAR_STRING.test(carrier.reconcileStatus)) {
        scalars.reconcileStatus = carrier.reconcileStatus;
      }
      if (typeof carrier.unpricedReason === 'string' && SAFE_SCALAR_STRING.test(carrier.unpricedReason)) {
        scalars.unpricedReason = carrier.unpricedReason;
        explicitUnpricedReason = true;
      }
      if (typeof carrier.cacheWriteBreakdownPresent === 'boolean') {
        scalars.cacheWriteBreakdownPresent = carrier.cacheWriteBreakdownPresent;
      }
      if (carrier.costUsd === null && scalars.cost == null) scalars.costUsd = null;
    }
    if (!explicitUnpricedReason && scalars.reconcileStatus === 'verified'
      && unpricedReasonOf({
        reconcileStatus: scalars.reconcileStatus,
        cacheWrite: scalars.cacheWrite ?? null,
        cacheWriteBreakdownPresent: scalars.cacheWriteBreakdownPresent === true,
      }) === null) {
      delete scalars.unpricedReason;
    }
    return Object.keys(scalars).length ? scalars : null;
  } catch { return null; }
}

// Lenient sibling of promptBillingUsage for failed / cancelled / steered / partially
// reconciled turns: returns sanitized scalar observations instead of billing evidence,
// and never fabricates a price.
export function observePromptUsage({ use = null, sessionId = null, response = null, claude = null, updates = null } = {}) {
  try {
    const provider = normalizeProvider(use);
    const observations = [];
    const push = observation => { if (observation) observations.push(observation); };
    const collected = typeof claude?.observedRows === 'function' ? claude.observedRows() : [];
    const sdkSumByModel = new Map();
    for (const row of collected) {
      push({ ...(row.usage || {}), model: row.model ?? null, source: 'sdk', ...(row.messageId ? { messageId: row.messageId } : {}) });
      if (row.model && isObj(row.usage)) {
        const acc = sdkSumByModel.get(row.model) || { input: 0, output: 0, cached: 0, cacheWrite: 0 };
        if (Number.isFinite(row.usage.input)) acc.input += row.usage.input;
        if (Number.isFinite(row.usage.output)) acc.output += row.usage.output;
        if (Number.isFinite(row.usage.cached)) acc.cached += row.usage.cached;
        if (Number.isFinite(row.usage.cacheWrite)) acc.cacheWrite += row.usage.cacheWrite;
        sdkSumByModel.set(row.model, acc);
      }
    }
    if (isObj(response)) {
      const directSources = [response.usage, response._meta?.usage, response.message?.usage, response.usageMetadata, response.usage_metadata].filter(isObj);
      for (const source of directSources) {
        const obs = observeTokenUsage(source, { provider });
        if (obs) { push({ ...obs, source: 'response' }); break; }
      }
      const rows = rowsOf(response);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const tc = row?.token_count || row?.usage || row?.usageMetadata || row?.usage_metadata;
          let obs = observeTokenUsage(tc, { provider });
          if (!obs) continue;
          const rowModel = validModel(row?.model) ? row.model : null;
          // Normalize inclusive Claude quota token_count (totalTokens === inputTokens + outputTokens)
          // back to uncached input so it reconciles cleanly against per-message SDK input_tokens.
          if (provider === 'anthropic' && isObj(tc) && tokenCount(tc.totalTokens) && tokenCount(tc.inputTokens) && tokenCount(tc.outputTokens)) {
            const cachedVal = obs.cached ?? 0;
            const writeVal = obs.cacheWrite ?? 0;
            if (cachedVal + writeVal > 0 && cachedVal + writeVal <= tc.inputTokens && tc.totalTokens === tc.inputTokens + tc.outputTokens) {
              obs = { ...obs, input: tc.inputTokens - cachedVal - writeVal };
            }
          }
          // Claude ACP quota.model_usage is a cumulative summary without per-message SDK breakdown;
          // standing alone it cannot be treated as strictly reconciled.
          const reconciled = provider === 'anthropic' && obs.reconcileStatus === 'verified'
            ? { ...obs, reconcileStatus: 'partial', unpricedReason: obs.unpricedReason || 'reconcile_not_verified' }
            : obs;
          // Resumed multi-turn Claude sessions report session-cumulative quota strictly above this turn's SDK sum.
          // Tag as quota_cumulative so downstream reconcilers do not falsely stamp current-turn SDK messages as mismatch.
          const sdkSum = rowModel ? sdkSumByModel.get(rowModel) : null;
          const isCumulativeSuperset = provider === 'anthropic' && response.stopReason !== 'cancelled' && Boolean(sdkSum)
            && ['input', 'output', 'cached', 'cacheWrite'].every(field => !Number.isFinite(reconciled[field]) || reconciled[field] >= sdkSum[field])
            && ['input', 'output', 'cached', 'cacheWrite'].some(field => Number.isFinite(reconciled[field]) && reconciled[field] > sdkSum[field]);
          push({ ...reconciled, model: rowModel, source: isCumulativeSuperset ? 'quota_cumulative' : 'quota' });
        }
      }
      if (!directSources.length && (!Array.isArray(rows) || !rows.length)) {
        const bare = observeTokenUsage(response, { provider });
        if (bare) push({ ...bare, source: 'response' });
      }
    }
    if (Array.isArray(updates)) {
      const keyedUpdates = new Map();
      let latestUpdate = null;
      for (const update of updates) {
        if (!isObj(update)) continue;
        // Take at most one token carrier per frame in priority order (never both total_token_usage and last_token_usage).
        const candidates = [
          update.usage, update.usageMetadata, update.usage_metadata,
          update._meta?.usage, update.token_count,
          update.info?.total_token_usage, update.payload?.info?.total_token_usage,
          update.total_token_usage, update.info?.last_token_usage,
          update.payload?.info?.last_token_usage, update.last_token_usage,
          update,
        ];
        let obs = null;
        for (const candidate of candidates) {
          if (!isObj(candidate)) continue;
          obs = observeTokenUsage(candidate, { provider });
          if (obs) break;
        }
        if (!obs) continue;
        const model = validModel(update.model) ? update.model : null;
        const key = typeof update.id === 'string' && update.id ? update.id
          : typeof update.messageId === 'string' && update.messageId ? update.messageId : null;
        const entry = {
          ...obs,
          ...(model ? { model } : {}),
          ...(key ? { messageId: key } : {}),
          source: 'update',
        };
        if (key) keyedUpdates.set(key, entry);
        else latestUpdate = entry;
      }
      if (!observations.length) {
        if (keyedUpdates.size) {
          for (const entry of keyedUpdates.values()) push(entry);
        } else if (latestUpdate) {
          push(latestUpdate);
        }
      }
    }
    return { sessionId: sessionId ?? null, provider: provider ?? null, observations };
  } catch { return { sessionId: sessionId ?? null, provider: null, observations: [] }; }
}

// ---------------------------------------------------------------------------
// Sanitized side-channel ledger. Counts and accounting state only: no prompt text,
// no reply text, no credentials, no environment, no personal absolute paths.
// ---------------------------------------------------------------------------

export const USAGE_LEDGER_FILENAME = 'usage-requests.jsonl';
export const USAGE_LEDGER_BACKUP_FILENAME = `${USAGE_LEDGER_FILENAME}.1`;
export function usageLedgerPaths(root) {
  if (!root || typeof root !== 'string' || !root.trim()) return [];
  const base = path.resolve(root.trim());
  return [path.join(base, USAGE_LEDGER_BACKUP_FILENAME), path.join(base, USAGE_LEDGER_FILENAME)];
}

const LEDGER_TEXT_FIELDS = new Set(['runId', 'rootRunId', 'nodeId', 'requestId', 'sessionId', 'reworkId',
  'acceptanceId', 'platform', 'provider', 'model', 'channel', 'role', 'outcome', 'reconcileStatus',
  'unpricedReason', 'costSource']);
const LEDGER_COUNT_FIELDS = new Set(['attempt', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens',
  'cacheWrite5mTokens', 'cacheWrite1hTokens', 'outputTokens', 'totalTokens', 'retryCount', 'durationMs', 'waitMs']);
const LEDGER_BOOL_FIELDS = new Set(['cacheWriteBreakdownPresent', 'compacted', 'continued', 'resumed']);
// 直连会话轮次标识与会话类型（#1645）：不走自由文本白名单，只按严格格式/两值枚举放行。
const LEDGER_TURN_ID_RE = /^turn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEDGER_SESSION_KINDS = new Set(['normal', 'design']);
const LEDGER_SAFE_TEXT = /^[A-Za-z0-9][A-Za-z0-9._:@|+/_ -]{0,199}$/;
const LEDGER_SECRET_PATTERNS = [
  /(?:^|[/\\])(?:Users|home|root|var|tmp|private|etc)(?:[/\\]|$)/, // absolute filesystem paths
  /^[A-Za-z]:[/\\]/, // Windows drive paths
  /bearer\s+\S+/i,
  /\b(?:sk|ghp|gho|ghu|ghs|github_pat|sess|ya29|xox[abpsr]|AIza)[-_][A-Za-z0-9_-]{6,}/i,
  /(?:api[_-]?key|secret|password|passwd|token)\s*[=:]/i,
  /(?:^|[^A-Za-z0-9])[A-Za-z0-9+/]{40,}={0,2}(?:[^A-Za-z0-9+/]|$)/, // long opaque blobs / base64
];

const ledgerText = value => {
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, 200);
  if (!text || LEDGER_SECRET_PATTERNS.some(pattern => pattern.test(text))) return null;
  return LEDGER_SAFE_TEXT.test(text) ? text : null;
};

// Strict whitelist: unknown keys are dropped, secret-bearing or free-text values are dropped.
export function sanitizeUsageLedgerRecord(record) {
  try {
    if (!isObj(record)) return null;
    const clean = {};
    const ts = typeof record.ts === 'number' && Number.isFinite(record.ts) ? record.ts : ledgerText(record.ts);
    if (ts != null) clean.ts = ts;
    for (const key of LEDGER_TEXT_FIELDS) {
      const value = ledgerText(record[key]);
      if (value != null) clean[key] = value;
    }
    for (const key of LEDGER_COUNT_FIELDS) {
      if (tokenCount(record[key])) clean[key] = record[key];
    }
    for (const key of LEDGER_BOOL_FIELDS) {
      if (typeof record[key] === 'boolean') clean[key] = record[key];
    }
    if (typeof record.turnId === 'string') {
      const turnId = record.turnId.trim();
      if (LEDGER_TURN_ID_RE.test(turnId)) clean.turnId = turnId;
    }
    if (typeof record.sessionKind === 'string' && LEDGER_SESSION_KINDS.has(record.sessionKind)) clean.sessionKind = record.sessionKind;
    if (record.costUsd === null) clean.costUsd = null;
    else if (Number.isFinite(record.costUsd) && record.costUsd >= 0) clean.costUsd = record.costUsd;
    return Object.keys(clean).length ? clean : null;
  } catch { return null; }
}

const LEDGER_LOCK_SLEEP_BUF = typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function sleepLedgerSync(ms) {
  if (LEDGER_LOCK_SLEEP_BUF) {
    Atomics.wait(LEDGER_LOCK_SLEEP_BUF, 0, 0, ms);
  } else {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* fallback spin */ }
  }
}

function withUsageLedgerLock(target, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  const lock = `${target}.lock`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      closeSync(fd);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const st = statSync(lock);
        if (Date.now() - st.mtimeMs > staleMs) unlinkSync(lock);
      } catch { /* lock already released */ }
      if (Date.now() > deadline) {
        throw Object.assign(new Error('ledger lock timeout'), { code: 'LEDGER_LOCK_TIMEOUT' });
      }
      sleepLedgerSync(5);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try { unlinkSync(lock); } catch { /* best-effort */ }
    }
  }
}

// Append one sanitized JSON line to <root>/usage-requests.jsonl (or an explicit filePath),
// forcing 0600 permissions. Filesystem problems are reported, never thrown: an observability
// side channel must not be able to fail the request it is observing.
export function appendUsageRequestLedger({ root = null, filePath = null, record = null, maxBytes = 4 * 1024 * 1024, onError = null } = {}) {
  let result;
  try {
    const target = typeof filePath === 'string' && filePath.trim()
      ? path.resolve(filePath.trim())
      : root ? path.join(path.resolve(root), USAGE_LEDGER_FILENAME) : null;
    if (!target) { result = { ok: false, error: 'ledger_path_unresolved' }; return result; }
    const sanitized = sanitizeUsageLedgerRecord(record);
    if (!sanitized) { result = { ok: false, error: 'ledger_record_unusable' }; return result; }
    const line = `${JSON.stringify(sanitized)}\n`;
    const bytes = Buffer.byteLength(line);
    const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 4 * 1024 * 1024;
    try {
      if (statSync(target).isDirectory()) throw Object.assign(new Error('ledger target is a directory'), { code: 'EISDIR' });
    } catch (statError) {
      if (statError?.code === 'EISDIR') throw statError;
    }
    mkdirSync(path.dirname(target), { recursive: true });
    const backup = `${target}.1`;
    const { rotated, backupWritten } = withUsageLedgerLock(target, () => {
      let existing = 0;
      let isFile = false;
      try {
        const st = statSync(target);
        if (st.isDirectory()) throw Object.assign(new Error('ledger target is a directory'), { code: 'EISDIR' });
        isFile = st.isFile();
        existing = st.size;
      } catch (statError) {
        if (statError?.code === 'EISDIR') throw statError;
        existing = 0;
      }
      const shouldRotate = isFile && existing > 0 && existing + bytes > limit;
      let didBackup = false;
      if (shouldRotate) {
        // 锁内重新检查文件大小，先改名保留 .1 备份再以 O_APPEND 写入新文件，避免并发 TOCTOU 二次覆写 .1 或截断丢行。
        try {
          renameSync(target, backup);
        } catch (renameError) {
          if (renameError?.code === 'EPERM' || renameError?.code === 'EEXIST') {
            unlinkSync(backup);
            renameSync(target, backup);
          } else {
            throw renameError;
          }
        }
        try { chmodSync(backup, 0o600); } catch { /* best-effort */ }
        didBackup = true;
      }
      appendFileSync(target, line, { mode: 0o600 });
      try { chmodSync(target, 0o600); } catch { /* best-effort: mode already requested at write time */ }
      return { rotated: shouldRotate, backupWritten: didBackup };
    });
    result = { ok: true, path: target, bytes, rotated, ...(backupWritten ? { backupPath: backup } : {}) };
  } catch (error) {
    result = { ok: false, error: error?.code || error?.message || 'ledger_write_failed' };
  }
  if (typeof onError === 'function') {
    try { onError(result); } catch { /* a broken sink must never break the caller */ }
  }
  return result;
}

// SDK assistant messages can be updated in-place while streaming. Retain only
// their final numeric usage, keyed by provider message ID; never retain content.
export class ClaudeUsageCollector {
  messages = new Map();
  observations = new Map();
  invalid = false;
  observe(event) {
    if (event?.type !== 'assistant') return;
    const message = event.message;
    // Ignore local synthetic assistant messages that carry no real model token usage.
    if (message?.model === '<synthetic>') {
      const obs = observeTokenUsage(message.usage, { provider: 'anthropic' });
      if (!obs || ((obs.input ?? 0) === 0 && (obs.output ?? 0) === 0 && (obs.cached ?? 0) === 0 && (obs.cacheWrite ?? 0) === 0)) return;
    }
    if (typeof message?.id !== 'string' || !message.id || message.id.length > 256 || !validModel(message.model)
      || (!this.messages.has(message.id) && this.messages.size >= 4096)) { this.invalid = true; return; }
    const obs = observeTokenUsage(message.usage, { provider: 'anthropic' });
    // Trailing content/stop chunks for an already-observed message may omit usage; never clobber captured counts.
    if (this.messages.has(message.id) && !obs) return;
    const usage = claudeTokenUsage(message.usage);
    const prev = this.messages.get(message.id);
    if (prev?.usage && usage && prev.usage.input_tokens === usage.input_tokens && prev.usage.output_tokens > usage.output_tokens) return;
    this.messages.set(message.id, { model: message.model, usage: usage || (obs ? null : prev?.usage || null) });
    // Strict rows can still be null below; the sanitized counts stay observable either way.
    this.observations.set(message.id, { messageId: message.id, model: message.model, usage: obs });
  }
  // Lenient view for failed / cancelled / steered turns: sanitized counts per message
  // even when strict pricing rejected the message (missing breakdown, partial, mismatch).
  observedRows() {
    return [...this.observations.values()].filter(row => row.usage);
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
      const tc = row.token_count;
      if (!total || !isObj(tc)) return false;
      const tcInput = tc.inputTokens;
      const tcOutput = tc.outputTokens;
      const tcCached = tc.cachedInputTokens ?? tc.cacheReadInputTokens ?? tc.cachedReadTokens ?? (total.cachedInputTokens === 0 ? 0 : undefined);
      const tcWrite = tc.cachedWriteTokens ?? tc.cacheCreationInputTokens ?? tc.cacheWriteInputTokens ?? (total.cachedWriteTokens === 0 ? 0 : undefined);
      if (![tcInput, tcOutput, tcCached, tcWrite].every(tokenCount)) return false;
      if (tcOutput !== total.outputTokens || tcCached !== total.cachedInputTokens || tcWrite !== total.cachedWriteTokens) return false;
      if (tcInput === total.inputTokens) return true;
      const inclusiveInput = total.inputTokens + total.cachedInputTokens + total.cachedWriteTokens;
      return tokenCount(tc.totalTokens) && tc.totalTokens === tcInput + tcOutput && tcInput === inclusiveInput;
    })) return null;
    return rows;
  }
}

// `observation: true` additionally carries the sanitized scalar counts of every row
// (including rows strict pricing would reject), for callers that need observability
// rather than billing evidence. Default output shape is unchanged.
export function billingUsageToHubUsage(billingUsage, { observation = false } = {}) {
  try {
    if (!isObj(billingUsage) || billingUsage.version !== 1) return null;
    const reportedCost = extractReportedCostUsd(billingUsage);
    if (isObj(billingUsage.hubUsage)) {
      const tokens = normalizeTokenUsage(billingUsage.hubUsage);
      const hubCost = finiteNonNeg(billingUsage.hubUsage.cost) ? billingUsage.hubUsage.cost : reportedCost;
      if (!tokens && hubCost == null) return null;
      const observedUsage = observation ? sanitizeScalarUsage(billingUsage.hubUsage) : null;
      return { ...(tokens || {}), ...(hubCost != null ? { cost: hubCost } : {}),
        ...(observedUsage ? { observedUsage } : {}) };
    }
    if (!Array.isArray(billingUsage.rows) || !billingUsage.rows.length || billingUsage.rows.length > 4096) return null;
    const acc = { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0 };
    const observations = [];
    for (const row of billingUsage.rows) {
      const part = normalizeTokenUsage(row?.usage, { provider: billingUsage.provider });
      if (!part) return null;
      addNormalized(acc, part);
      const observedUsage = observation ? sanitizeScalarUsage(row?.usage) : null;
      if (observedUsage) observations.push(observedUsage);
    }
    const tokens = finalizeTokens(acc);
    if (!tokens && reportedCost == null) return null;
    return { ...(tokens || {}), ...(reportedCost != null ? { cost: reportedCost } : {}),
      ...(observations.length ? { observedUsage: observations } : {}) };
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
    const canonical = normalizeProvider(use);
    if (canonical === 'anthropic') {
      const expected = rowsOf(response);
      if (expected == null) return hubUsageFallback(use, sessionId, response);
      if (!validRows(expected)) return null;
      const rows = claude?.finish(expected);
      // Billing evidence stays fail-closed, but the sanitized counts of every observed
      // assistant message ride along so a partially reconciled turn is still observable.
      const observedUsage = typeof claude?.observedRows === 'function' ? claude.observedRows() : [];
      return rows ? { version: 1, provider: 'anthropic', sessionId, rows,
        ...(observedUsage.length ? { observedUsage } : {}),
        ...(reportedCost != null ? { total_cost_usd: reportedCost } : {}) } : null;
    }
    if (canonical === 'openai') {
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
    if (use === 'acp' || canonical === 'google' || canonical === 'workbuddy') {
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
  const observedUsage = typeof collector?.observedRows === 'function' ? collector.observedRows() : [];
  return rows ? { version: 1, provider: 'anthropic', rows, ...(observedUsage.length ? { observedUsage } : {}) } : null;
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
      : isObj(update.usage_metadata) ? update.usage_metadata
      : isObj(update._meta?.usage) ? update._meta.usage
      : isObj(update.token_count) ? update.token_count
      : isObj(update.info?.total_token_usage) ? update.info.total_token_usage
      : isObj(update.total_token_usage) ? update.total_token_usage
      : isObj(update.last_token_usage) ? update.last_token_usage
      : isObj(update.payload?.info?.total_token_usage) ? update.payload.info.total_token_usage
      : update;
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

// `observation: true` keeps the lenient leg alive: raw sanitized counts survive even when
// strict normalization rejects the shape, and the last-resort branch below reports them
// unpriced (costUsd null + unpricedReason) instead of dropping the observation entirely.
export function extractProviderUsage({ platform = null, use = null, event = null, response = null, billingUsage = null, updates = null, observation = false } = {}) {
  try {
    const provider = normalizeProvider(platform || use || billingUsage?.provider);
    let updateUsdCost = null;
    if (Array.isArray(updates)) {
      for (const update of updates) {
        const c = extractReportedCostUsd(update);
        if (c != null) updateUsdCost = c;
      }
    }

    const fromBilling = billingUsageToHubUsage(billingUsage || event?.billingUsage, { observation });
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

    // 2) Gemini usageMetadata (camelCase or snake_case)
    const geminiMeta = source.usageMetadata || source._meta?.usageMetadata || source.usage_metadata || source._meta?.usage_metadata;
    if (isObj(geminiMeta)) {
      const tokens = normalizeTokenUsage(geminiMeta, { provider: 'google' });
      if (tokens) return { ...tokens, ...(reportedCost != null ? { cost: reportedCost } : {}), provider: 'google', models };
    }

    // 3) Direct usage object (native Codex turn.completed/token_count, native Claude result.usage, WorkBuddy usage_update, ACP PromptResponse.usage, flat token frames)
    const rawUsage = isObj(source.usage) ? source.usage
      : isObj(source._meta?.usage) ? source._meta.usage
      : isObj(source.message?.usage) ? source.message.usage
      : isObj(source.token_count) ? source.token_count
      : isObj(source.info?.total_token_usage) ? source.info.total_token_usage
      : isObj(source.payload?.info?.total_token_usage) ? source.payload.info.total_token_usage
      : isObj(source.total_token_usage) ? source.total_token_usage
      : isObj(source.last_token_usage) ? source.last_token_usage
      : source;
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

    // 7) Last resort for the lenient leg: the upstream reported real counts but strict
    //    normalization rejected the shape (partial / mismatch / missing breakdown). Keep
    //    them, explicitly unpriced, rather than losing the observation.
    if (observation) {
      const lenient = observeTokenUsage(rawUsage, { provider });
      if (lenient) return { ...lenient, provider, models };
    }
    return null;
  } catch { return null; }
}
