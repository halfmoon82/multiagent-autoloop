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

// Only select accounting fields. Missing cache categories never imply zero.
export function claudeTokenUsage(usage) {
  if (!object(usage)) return null;
  const keys = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
  if (!keys.every(key => tokenCount(usage[key]))) return null;
  const selected = Object.fromEntries(keys.map(key => [key, usage[key]]));
  const creation = usage.cache_creation;
  if (selected.cache_creation_input_tokens > 0 || creation != null) {
    if (!object(creation) || !tokenCount(creation.ephemeral_5m_input_tokens) || !tokenCount(creation.ephemeral_1h_input_tokens)
      || creation.ephemeral_5m_input_tokens + creation.ephemeral_1h_input_tokens !== selected.cache_creation_input_tokens) return null;
    selected.cache_creation = { ephemeral_5m_input_tokens: creation.ephemeral_5m_input_tokens, ephemeral_1h_input_tokens: creation.ephemeral_1h_input_tokens };
  }
  return selected;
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
    const rates = Object.hasOwn(CLAUDE, model) ? CLAUDE[model] : null;
    const tokens = claudeTokenUsage(usage);
    if (!rates || !tokens) return null;
    amount = (tokens.input_tokens * rates[0] + tokens.cache_read_input_tokens * rates[1] + tokens.output_tokens * rates[2]
      + (tokens.cache_creation?.ephemeral_5m_input_tokens || 0) * rates[3] + (tokens.cache_creation?.ephemeral_1h_input_tokens || 0) * rates[4]) / 1_000_000;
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
  return Number.isFinite(amount) ? { amount, currency: 'USD', source, sourceUrl, priceDate: PRICE_DATE, coverage, model } : null;
}
