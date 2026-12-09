import { claudeTokenUsage, tokenCount } from './provider-cost.mjs';

const validModel = model => typeof model === 'string' && model.length > 0 && model.length <= 200;
const rowsOf = response => response?._meta?.quota?.model_usage;
const validRows = rows => Array.isArray(rows) && rows.length > 0 && rows.length <= 64 && rows.every(row => validModel(row?.model))
  && new Set(rows.map(row => row.model)).size === rows.length;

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

export function promptBillingUsage({ use, sessionId = null, response, claude } = {}) {
  const expected = rowsOf(response);
  if (!validRows(expected)) return null;
  if (use === 'claude') {
    const rows = claude?.finish(expected);
    return rows ? { version: 1, provider: 'anthropic', sessionId, rows } : null;
  }
  if (use !== 'codex') return null;
  const rows = [];
  for (const row of expected) {
    const count = row.token_count;
    const keys = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens'];
    if (!keys.every(key => tokenCount(count?.[key])) || count.reasoningOutputTokens > count.outputTokens
      || count.totalTokens !== count.inputTokens + count.cachedInputTokens + count.cacheWriteInputTokens + count.outputTokens) return null;
    rows.push({ model: row.model, usage: {
      input_tokens: count.inputTokens + count.cachedInputTokens + count.cacheWriteInputTokens,
      cached_input_tokens: count.cachedInputTokens, cache_write_input_tokens: count.cacheWriteInputTokens, output_tokens: count.outputTokens,
    } });
  }
  return { version: 1, provider: 'openai', sessionId, rows };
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
