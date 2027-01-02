import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { splitTomlStatements } from '../../session-codex-home.mjs';

function stringValue(statement) {
  const value = statement.slice(statement.indexOf('=') + 1).trim();
  const match = value.match(/^("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
  if (!match) throw new Error('Codex 供应商配置格式无法确认');
  return match[1][0] === '"' ? JSON.parse(match[1]) : match[1].slice(1, -1);
}

// Only a fresh console-managed home may be rewritten. Never touch the user's home.
export function buildCodexHomeConfig({ env, proxyOrigin, sessionId, mcpServer = null }) {
  if (!env.CODEX_HOME || !sessionId) throw new Error('Codex 缺少专用配置或会话标识');
  const file = path.join(env.CODEX_HOME, 'config.toml');
  if (lstatSync(env.CODEX_HOME).isSymbolicLink() || lstatSync(file).isSymbolicLink()) throw new Error('Codex 专用配置不能是符号链接');
  const text = readFileSync(file, 'utf8');
  if (!text.startsWith('# 由控制台生成，每次开会话前重写')) throw new Error('Codex 未使用控制台专用配置');
  const overrides = JSON.parse(env.CODEX_CONFIG || '{}');
  if (env.MODEL_PROVIDER || Object.keys(overrides).some(key => /^(model_provider|model_providers|profile)(\.|$)/.test(key))) {
    throw new Error('Codex 存在额外供应商覆盖，无法确认代理接线');
  }
  const statements = splitTomlStatements(text);
  let section = ''; let provider = 'openai'; let topUrl = null;
  const sections = [];
  for (const s of statements) {
    const header = s.trim().match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) section = header[1].replace(/"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'/g, '$1$2');
    sections.push(section);
    if (!section && /^\s*model_provider\s*=/.test(s)) provider = stringValue(s);
    if (!section && /^\s*openai_base_url\s*=/.test(s)) topUrl = stringValue(s);
    if (!section && /^\s*(profile|model_providers)(\.|\s*=)/.test(s)) throw new Error('Codex 供应商配置格式无法确认');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(provider)) throw new Error('Codex 供应商标识格式无法确认');
  if (provider === 'openai') throw new Error('Codex 内置 OpenAI 供应商没有可靠的专用配置通道');
  const table = `model_providers.${provider}`;
  const tableIndex = statements.findIndex((s, i) => sections[i] === table && /^\s*\[/.test(s));
  if (tableIndex < 0 && provider !== 'openai') throw new Error('Codex 自定义供应商配置缺失');
  let upstream = provider === 'openai' ? topUrl || env.OPENAI_BASE_URL || env.OPENAI_API_BASE || 'https://api.openai.com/v1'
    : env.OPENAI_BASE_URL || env.OPENAI_API_BASE || null;
  let baseIndex = -1; let headerIndex = -1; let nestedHeaderIndex = -1; let sameSession = false;
  for (const [i, s] of statements.entries()) {
    if (sections[i] === table && /^\s*base_url\s*=/.test(s)) { upstream = stringValue(s); baseIndex = i; }
    if (sections[i] === table && /^\s*http_headers\s*=/.test(s)) headerIndex = i;
    if (sections[i] === `${table}.http_headers` && /^\s*\[/.test(s)) nestedHeaderIndex = i;
    if ((sections[i] === table || sections[i].startsWith(`${table}.`)) && /["']?x-acp-session["']?\s*=/i.test(s)) {
      const match = s.match(/["']?x-acp-session["']?\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/i);
      if (!match || sections[i].endsWith('.env_http_headers') || /^\s*env_http_headers\s*=/.test(s)
        || stringValue(`value = ${match[1]}`) !== String(sessionId)) throw new Error('Codex 已有会话头，无法确认归属');
      sameSession = true;
    }
  }
  if (!upstream || !['http:', 'https:'].includes(new URL(upstream).protocol)) throw new Error('Codex 供应商地址无法确认');
  const wrapped = upstream.startsWith(`${proxyOrigin}/bili/`) ? upstream : `${proxyOrigin}/bili/${upstream}`;
  if (sameSession) {
    if (upstream !== wrapped) throw new Error('Codex 已有会话头但代理地址不符');
    return { upstream: upstream.slice(`${proxyOrigin}/bili/`.length), wrapped, config: { file, before: text, after: text } };
  }
  const pair = `"x-acp-session" = ${JSON.stringify(String(sessionId))}`;
  if (headerIndex >= 0) {
    const value = statements[headerIndex];
    if (!/^\s*http_headers\s*=\s*\{/.test(value) || !/}\s*(?:#.*)?$/.test(value)) throw new Error('Codex 请求头配置格式无法确认');
    statements[headerIndex] = value.replace(/}\s*(#.*)?$/, (_all, comment) => `${/\{\s*}\s*(?:#.*)?$/.test(value) ? '' : ', '}${pair} }${comment ? ` ${comment}` : ''}`);
  } else if (nestedHeaderIndex >= 0) statements[nestedHeaderIndex] += `\n${pair}`;
  const additions = [];
  if (baseIndex >= 0) statements[baseIndex] = `base_url = ${JSON.stringify(wrapped)}`;
  else additions.push(`base_url = ${JSON.stringify(wrapped)}`);
  if (headerIndex < 0 && nestedHeaderIndex < 0) additions.push(`http_headers = { ${pair} }`);
  if (tableIndex >= 0) statements[tableIndex] += `\n${additions.join('\n')}`;
  else statements.push(`[${table}]`, 'name = "OpenAI"', 'wire_api = "responses"', 'requires_openai_auth = true', ...additions);
  // Codex 的四个上下文管理工具（compress/decompress/search_context/acp_status）只能经 bili 的 MCP 工具面拿到：
  // 代理注入的 Responses tools 对 Codex 不生效（#1600：会话能走代理但模型手里没有 compress，手动折叠必然失败）。
  // 每次开会话重写的专用 config.toml 里补 [mcp_servers.bili]，BILI_MCP_PROXY 指向本次会话的代理。
  if (mcpServer && typeof mcpServer.command === 'string' && Array.isArray(mcpServer.args) && mcpServer.args.length) {
    const hasBiliMcp = sections.some((section, i) => section === 'mcp_servers.bili' && /^\s*\[/.test(statements[i] || ''));
    if (!hasBiliMcp) {
      statements.push('[mcp_servers.bili]', `command = ${JSON.stringify(mcpServer.command)}`,
        `args = [${mcpServer.args.map(arg => JSON.stringify(String(arg))).join(', ')}]`);
      const envPairs = Object.entries(mcpServer.env || {}).filter(([, v]) => typeof v === 'string' && v.length)
        .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`);
      if (envPairs.length) statements.push('[mcp_servers.bili.env]', ...envPairs);
    }
  }
  return { upstream, wrapped, config: { file, before: text, after: statements.join('\n') } };
}

export function applyCodexHomeConfig({ file, before, after }) {
  if (lstatSync(path.dirname(file)).isSymbolicLink() || lstatSync(file).isSymbolicLink()
    || readFileSync(file, 'utf8') !== before) throw new Error('Codex 专用配置在接线期间已变化');
  if (before === after) return;
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, after, { mode: 0o600 });
  renameSync(temp, file);
}
