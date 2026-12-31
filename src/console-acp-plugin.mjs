import path from 'node:path';

export function localConsoleUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('console URL must be http://127.0.0.1:<port>');
  return url.origin;
}

// Failure-branch usage passthrough shared by both plugin templates: a failed / cancelled / crashed
// round still keeps its sanitized scalar token observation (the runtime ledger stays authoritative),
// but no prompt body, reply body, path, credential or environment metadata ever rides along.
const FAILURE_USAGE_READ = `const scalar = value => { if (!value || typeof value !== 'object' || Array.isArray(value)) return null; const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null); const out = {}; const map = [['input', ['input', 'input_tokens', 'inputTokens']], ['output', ['output', 'output_tokens', 'outputTokens']], ['cached', ['cached', 'cache_read_input_tokens', 'cached_input_tokens', 'cacheReadTokens', 'cachedInputTokens']], ['cacheWrite', ['cacheWrite', 'cache_creation_input_tokens', 'cache_write_input_tokens', 'cacheWriteTokens', 'cachedWriteTokens']]]; for (const [to, keys] of map) { for (const k of keys) { const n = num(value[k]); if (n !== null) { out[to] = n; break; } } } for (const key of ['cacheWrite5mTokens', 'cacheWrite1hTokens', 'totalTokens', 'cost', 'retryCount', 'durationMs', 'waitMs']) { const n = num(value[key]); if (n !== null) out[key] = n; } for (const key of ['reconcileStatus', 'unpricedReason']) { const v = value[key]; if (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:+\\/-]{0,199}$/.test(v)) out[key] = v; } if (typeof value.cacheWriteBreakdownPresent === 'boolean') out.cacheWriteBreakdownPresent = value.cacheWriteBreakdownPresent; return Object.keys(out).length ? out : null; };
    const usageSource = scalar(result.usage) || scalar(result.observedUsage) || scalar(Array.isArray(result.observedUsage) ? result.observedUsage[0] : null);`;

export function workerPluginSource({ node, script, consoleUrl }) {
  return `// Console ACP worker: permission policy and owner callbacks stay in the console.\nexport default {\n  command: turn => [${JSON.stringify(node)}, ${JSON.stringify(script)}, ${JSON.stringify(localConsoleUrl(consoleUrl))}, JSON.stringify(turn)],\n  read(stdout, code, stderr) {\n    let result = {};\n    for (const line of stdout.trim().split('\\n')) { try { Object.assign(result, JSON.parse(line)); } catch {} }\n    ${FAILURE_USAGE_READ}\n    if (code !== null && (code !== 0 || !result.finished || result.error)) return { session: result.session, started: result.started, error: result.error || stderr.slice(-300) || 'Console ACP worker failed', ...(usageSource ? { usage: usageSource } : {}) };\n    return result;\n  }\n};\n`;
}

export const consoleAcpPluginPath = root => path.join(root, 'plugins/console-acp/agent.ts');

export function hubWorkerPluginSource({ node, script, root }) {
  if (![node, script, root].every(value => typeof value === 'string' && path.isAbsolute(value))) throw new Error('hub worker paths must be absolute');
  return `// Hub-owned ACP worker; no control-console session is created.\nexport default {\n  command: turn => [${JSON.stringify(node)}, ${JSON.stringify(script)}, ${JSON.stringify(root)}, JSON.stringify(turn)],\n  read(stdout, code, stderr) {\n    let result = {};\n    for (const line of stdout.trim().split('\\n')) { try { Object.assign(result, JSON.parse(line)); } catch {} }\n    ${FAILURE_USAGE_READ}\n    if (code !== null && (code !== 0 || !result.finished || result.error)) return { session: result.session, started: result.started, error: result.error || stderr.slice(-300) || 'Hub ACP worker failed', ...(usageSource ? { usage: usageSource } : {}) };\n    return result;\n  }\n};\n`;
}

export const hubAcpPluginPath = root => path.join(root, 'plugins/hub-acp/agent.ts');
