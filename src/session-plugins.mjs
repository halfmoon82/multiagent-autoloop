// 会话标准插件（MCP / MCP Apps）控制面服务：
// - 原子持久化 AGENT_AUTOLOOP_HOME/plugins.json（0600 权限，共用状态锁）
// - 只读扫描本机 Codex / Claude Code / Antigravity 标准 MCP 配置并一键导入（绝不改写原宿主配置）
// - 真实标准 MCP（stdio / Streamable HTTP）发现、工具调用代理与 MCP Apps ui:// 面板资源读取
// - 凭据隔离：明文密钥绝不入库或回显前端，仅按显式环境变量引用（envRefs / headerRefs）管理；
//   ownerKey 绝不注入插件子进程环境或面板内容。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withStateLockAsync } from './detour.mjs';
import { redactSecrets } from '../mobile/src/features/notifications/contract.mjs';
import {
  createProxyManager,
  installBillionContext,
  isSessionWired,
  loadConfig,
  PROXY_HOST,
  readStatusSnapshot,
  resolvePluginDir,
  saveConfig,
  SUPPORTED_HOSTS as BILLION_CONTEXT_SUPPORTED_HOSTS,
  uninstallBillionContext,
} from './plugins/billion-context/manager.mjs';
import { buildDirectEnv, buildSessionWiring, prepareSessionWiring } from './plugins/billion-context/wiring.mjs';

export const PLUGINS_FILE_NAME = 'plugins.json';
export const BUILTIN_PLUGIN_IDS = ['notebooklm'];
export const BILLION_CONTEXT_PLUGIN_ID = 'billion-context';
// 官方插件市场目录（Spec §2.2：首批 2 项，静态声明 + 运行时状态合并）
export const MARKETPLACE_PLUGIN_IDS = Object.freeze([...BUILTIN_PLUGIN_IDS, BILLION_CONTEXT_PLUGIN_ID]);
const PLUGINS_SCHEMA = 1;
const MCP_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_PANEL_HTML_BYTES = 1024 * 1024;
const MAX_RPC_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_TICKETS = 50;
const FRAME_TICKET_TTL_MS = 60 * 1000;

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const UI_URI_RE = /^ui:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/;
const RESERVED_IDS = new Set(['autoloop-hub']);
const FORBIDDEN_ENV_REFS = new Set([
  'AGENT_AUTOLOOP_OWNER_KEY',
  'AUTOLOOP_OWNER_KEY',
  'OWNER_KEY',
  'AGENT_AUTOLOOP_SOURCE_KEY',
  'AUTOLOOP_SOURCE_KEY',
  'AGENT_AUTOLOOP_DEVICE_TOKEN',
  'AUTOLOOP_DEVICE_TOKEN',
  'AGENT_AUTOLOOP_HOME',
]);
const FORBIDDEN_ENV_RE = /^(?:AGENT_)?AUTOLOOP_(?:.*(?:KEY|TOKEN|SECRET|AUTH|CRED)|HOME)$/i;
const SAFE_CHILD_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM',
  'TMPDIR', 'TEMP', 'TMP', 'SHELL', 'NODE_ENV', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
];
// 长词按子串匹配；key/pat/pass/auth 等短词只按完整单词匹配，避免 PATH、PYTHONPATH、--path、KEYBOARD 被误判为凭据。
const SECRET_KEY_RE = /(?:token|secret|passw(?:or)?d|credential|cookie|bearer|authorization|apikey|privatekey|accesskey|session[-_]?id)/i;
const SECRET_KEY_WORDS = new Set(['key', 'pat', 'pass', 'pwd', 'auth', 'cred', 'creds', 'private']);
const SECRET_VALUE_RE = /^(?:sk-|pk_|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|npm_|figd_|xox[baprs]-|AIza|(?:Bearer|Basic|Token)\s+\S+)/i;
const NOTEBOOKLM_RUNTIME_ENV_KEYS = ['NOTEBOOKLM_ATTACH_URL', 'NOTEBOOKLM_CHROME_PATH', 'NOTEBOOKLM_HEADFUL'];
const FORBIDDEN_HTTP_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'content-type', 'mcp-session-id']);

function isForbiddenEnvRef(name) {
  const upper = String(name || '').trim().toUpperCase();
  return FORBIDDEN_ENV_REFS.has(upper) || FORBIDDEN_ENV_RE.test(upper);
}

function normalizeSecretValues(secretValues) {
  return [...new Set((Array.isArray(secretValues) ? secretValues : [])
    .map(item => String(item ?? '').trim())
    .filter(item => item.length >= 6))];
}

function scrubText(text, secretValues = []) {
  let out = redactSecrets(String(text ?? ''));
  for (const secret of secretValues) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function scrubKnownSecretsOnly(text, secretValues = []) {
  let out = String(text ?? '');
  for (const secret of secretValues) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function scrubKnownSecretsDeep(value, secretValues = []) {
  if (!secretValues.length || value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubKnownSecretsOnly(value, secretValues);
  if (Array.isArray(value)) return value.map(item => scrubKnownSecretsDeep(item, secretValues));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubKnownSecretsDeep(v, secretValues);
    return out;
  }
  return value;
}

export class SessionPluginError extends Error {
  constructor(message, { status = 400, code = 'PLUGIN_ERROR' } = {}) {
    super(message);
    this.name = 'SessionPluginError';
    this.status = status;
    this.code = code;
  }
}

export function isSecretKey(name) {
  const text = String(name || '');
  if (SECRET_KEY_RE.test(text)) return true;
  return text.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).some(word => SECRET_KEY_WORDS.has(word));
}

export function looksLikeSecretValue(value, secretValues = []) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  if (secretValues.some(secret => text.includes(secret))) return true;
  return SECRET_VALUE_RE.test(text) || redactSecrets(text) !== text;
}

function normalizePluginId(raw, { allowAutoFallback = false } = {}) {
  const value = String(raw || '').trim().toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!value && allowAutoFallback) {
    return `plugin-${randomBytes(4).toString('hex')}`;
  }
  if (!value || !PLUGIN_ID_RE.test(value)) {
    throw new SessionPluginError('插件 ID 不合法（仅支持小写字母、数字、点、下划线、中划线，最长 64 字符）');
  }
  if (RESERVED_IDS.has(value)) {
    throw new SessionPluginError(`插件 ID「${value}」为控制台保留名称，不能覆盖`);
  }
  return value;
}

function validateEnvRefName(name) {
  const key = String(name || '').trim();
  if (!ENV_NAME_RE.test(key)) throw new SessionPluginError(`环境变量引用名不合法：${key || '(空)'}`);
  if (isForbiddenEnvRef(key)) {
    throw new SessionPluginError(`禁止插件引用控制台敏感密钥环境变量：${key}`);
  }
  return key;
}

function extractEnvRef(value) {
  const text = String(value ?? '').trim();
  const brace = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text);
  if (brace) return brace[1];
  const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(text);
  if (bare) return bare[1];
  return null;
}

function extractHeaderEnvRef(value) {
  const text = String(value ?? '').trim();
  const direct = extractEnvRef(text);
  if (direct) return { ref: direct, prefix: '' };
  const prefixed = /^((?:Bearer|Token|Basic)\s+)(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*))$/i.exec(text);
  if (prefixed) return { ref: prefixed[2] || prefixed[3], prefix: prefixed[1] };
  return null;
}

function sanitizeEnvInputs({ env = {}, envRefs = [], envRefMap = {} } = {}, secretValues = []) {
  const refSet = new Set();
  const cleanMap = {};
  const plainEnv = {};
  for (const item of Array.isArray(envRefs) ? envRefs : []) {
    refSet.add(validateEnvRefName(item));
  }
  if (envRefMap && typeof envRefMap === 'object' && !Array.isArray(envRefMap)) {
    for (const [rawTarget, rawSource] of Object.entries(envRefMap)) {
      const target = validateEnvRefName(rawTarget);
      const source = validateEnvRefName(rawSource);
      cleanMap[target] = source;
      refSet.add(source);
    }
  }
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    for (const [rawKey, rawVal] of Object.entries(env)) {
      const key = String(rawKey || '').trim();
      if (!ENV_NAME_RE.test(key)) throw new SessionPluginError(`环境变量名不合法：${key || '(空)'}`);
      if (isForbiddenEnvRef(key)) {
        throw new SessionPluginError(`禁止插件配置控制台敏感密钥环境变量：${key}`);
      }
      const val = String(rawVal ?? '');
      if (/\0/.test(val)) throw new SessionPluginError(`环境变量「${key}」不能包含空字节`);
      const ref = extractEnvRef(val);
      if (ref) {
        const validRef = validateEnvRefName(ref);
        refSet.add(validRef);
        if (validRef !== key) cleanMap[key] = validRef;
      } else if (isSecretKey(key) || looksLikeSecretValue(val, secretValues)) {
        // 凭据类环境变量绝不落盘或回显明文，转为按同名环境变量显式引用
        refSet.add(key);
      } else {
        plainEnv[key] = val;
      }
    }
  }
  return { plainEnv, envRefs: [...refSet].sort(), envRefMap: cleanMap };
}

function sanitizeHeaderInputs({ headers = {}, headerRefs = {}, headerPrefixes = {} } = {}, secretValues = []) {
  const cleanRefs = {};
  const cleanPrefixes = {};
  const plainHeaders = {};
  if (headerRefs && typeof headerRefs === 'object' && !Array.isArray(headerRefs)) {
    for (const [rawName, rawEnv] of Object.entries(headerRefs)) {
      const name = String(rawName || '').trim();
      if (!HEADER_NAME_RE.test(name)) throw new SessionPluginError(`HTTP 请求头名称不合法：${name || '(空)'}`);
      if (FORBIDDEN_HTTP_HEADERS.has(name.toLowerCase())) throw new SessionPluginError(`禁止插件覆盖受控 HTTP 请求头：${name}`);
      cleanRefs[name] = validateEnvRefName(rawEnv);
    }
  }
  if (headerPrefixes && typeof headerPrefixes === 'object' && !Array.isArray(headerPrefixes)) {
    for (const [rawName, rawPrefix] of Object.entries(headerPrefixes)) {
      const name = String(rawName || '').trim();
      if (!HEADER_NAME_RE.test(name) || !cleanRefs[name]) continue;
      const prefix = String(rawPrefix ?? '');
      if (/^(?:Bearer|Token|Basic)\s+$/i.test(prefix)) cleanPrefixes[name] = prefix;
    }
  }
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    for (const [rawName, rawVal] of Object.entries(headers)) {
      const name = String(rawName || '').trim();
      if (!HEADER_NAME_RE.test(name)) throw new SessionPluginError(`HTTP 请求头名称不合法：${name || '(空)'}`);
      if (FORBIDDEN_HTTP_HEADERS.has(name.toLowerCase())) throw new SessionPluginError(`禁止插件覆盖受控 HTTP 请求头：${name}`);
      const val = String(rawVal ?? '');
      if (/[\r\n\0]/.test(val)) throw new SessionPluginError(`HTTP 请求头「${name}」不能包含换行或空字节`);
      const refInfo = extractHeaderEnvRef(val);
      if (refInfo) {
        cleanRefs[name] = validateEnvRefName(refInfo.ref);
        if (refInfo.prefix) cleanPrefixes[name] = refInfo.prefix;
      } else if (isSecretKey(name) || looksLikeSecretValue(val, secretValues)) {
        // 敏感 HTTP 请求头不保存明文；若未指定引用则由用户在运行环境配置对应引用
        const envGuess = `MCP_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
        if (!cleanRefs[name] && !isForbiddenEnvRef(envGuess)) cleanRefs[name] = envGuess;
      } else {
        plainHeaders[name] = val;
      }
    }
  }
  return { plainHeaders, headerRefs: cleanRefs, headerPrefixes: cleanPrefixes };
}

function validateHttpUrl(raw, secretValues = []) {
  const text = String(raw || '').trim();
  if (!text) throw new SessionPluginError('HTTP 插件必须提供合法的 http/https 地址');
  let parsed;
  try { parsed = new URL(text); } catch {
    throw new SessionPluginError(`HTTP 插件地址格式不合法：${scrubText(text, secretValues)}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new SessionPluginError(`HTTP 插件仅允许 http/https 协议，拒绝：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SessionPluginError('HTTP 插件地址不能内嵌明文用户名或密码，请改用请求头环境变量引用');
  }
  for (const [paramKey, paramVal] of parsed.searchParams.entries()) {
    if ((isSecretKey(paramKey) && paramVal && !extractEnvRef(paramVal)) || looksLikeSecretValue(paramVal, secretValues)) {
      throw new SessionPluginError(`HTTP 插件地址查询参数「${paramKey}」包含明文凭据，请改用请求头环境变量引用`);
    }
  }
  return parsed.toString();
}

function validateStdioArgs(rawArgs, secretValues = []) {
  if (!Array.isArray(rawArgs) || rawArgs.length > 64) {
    throw new SessionPluginError('stdio 插件参数（args）必须是长度不超过 64 的字符串数组');
  }
  const args = rawArgs.map(arg => {
    if (typeof arg !== 'string') {
      throw new SessionPluginError('stdio 插件参数（args）的每一项必须是字符串');
    }
    const value = arg;
    if (/[\0]/.test(value)) throw new SessionPluginError('插件启动参数不能包含空字节');
    if (looksLikeSecretValue(value, secretValues)) {
      throw new SessionPluginError('stdio 插件启动参数包含疑似明文凭据，请改用环境变量引用（envRefs）');
    }
    const flagEq = /^--?([A-Za-z0-9._-]+)=(.+)$/.exec(value);
    if (flagEq && isSecretKey(flagEq[1]) && !extractEnvRef(flagEq[2])) {
      throw new SessionPluginError(`stdio 插件启动参数「${flagEq[1]}」包含明文凭据，请改用环境变量引用（envRefs）`);
    }
    return value;
  });
  for (let i = 0; i < args.length - 1; i++) {
    const flag = /^--?([A-Za-z0-9._-]+)$/.exec(args[i]);
    if (flag && isSecretKey(flag[1])) {
      const next = args[i + 1];
      if (next && !next.startsWith('-') && !extractEnvRef(next)) {
        throw new SessionPluginError(`stdio 插件启动参数「${flag[1]}」后附明文凭据，请改用环境变量引用（envRefs）`);
      }
    }
  }
  return args;
}

function validatePanelUri(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  if (!UI_URI_RE.test(text)) {
    throw new SessionPluginError(`面板资源 URI 必须使用标准 MCP Apps ui:// 协议：${text}`);
  }
  return text;
}

function normalizePluginInput(input, { existing = null, now = new Date().toISOString(), secretValues = [], preserveUpdatedAt = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new SessionPluginError('插件配置必须是 JSON 对象');
  }
  const hasExplicitId = input.id !== undefined && input.id !== null && String(input.id).trim() !== '';
  const id = existing
    ? existing.id
    : normalizePluginId(hasExplicitId ? input.id : input.name, { allowAutoFallback: !hasExplicitId && Boolean(String(input.name || '').trim()) });
  const name = String(input.name ?? existing?.name ?? id).trim();
  if (!name || name.length > 100) throw new SessionPluginError('插件名称不能为空且不超过 100 字');
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 300);
  const transport = String(input.transport ?? existing?.transport ?? '').trim().toLowerCase();
  if (!['stdio', 'http'].includes(transport)) {
    throw new SessionPluginError('插件传输方式仅支持 stdio 或 http');
  }

  let command = null;
  let args = [];
  let url = null;
  let plainEnv = existing?.plainEnv ? { ...existing.plainEnv } : {};
  let envRefs = existing?.envRefs ? [...existing.envRefs] : [];
  let envRefMap = existing?.envRefMap ? { ...existing.envRefMap } : {};
  let plainHeaders = existing?.plainHeaders ? { ...existing.plainHeaders } : {};
  let headerRefs = existing?.headerRefs ? { ...existing.headerRefs } : {};
  let headerPrefixes = existing?.headerPrefixes ? { ...existing.headerPrefixes } : {};

  if (transport === 'stdio') {
    command = String(input.command ?? existing?.command ?? '').trim();
    if (!command || /[\0\r\n]/.test(command)) {
      throw new SessionPluginError('stdio 插件必须提供合法的启动命令（command）');
    }
    const rawArgs = input.args !== undefined ? input.args : (existing?.args || []);
    args = validateStdioArgs(rawArgs, secretValues);
    if (input.env !== undefined || input.plainEnv !== undefined || input.envRefs !== undefined || input.envRefMap !== undefined || !existing) {
      const inheritEnvMap = input.envRefMap === undefined && input.envRefs === undefined && input.env === undefined && input.plainEnv === undefined;
      const sanitized = sanitizeEnvInputs({
        env: input.env ?? input.plainEnv ?? (existing ? existing.plainEnv : {}),
        envRefs: input.envRefs ?? (existing ? existing.envRefs : []),
        envRefMap: input.envRefMap ?? (inheritEnvMap && existing ? existing.envRefMap : {}),
      }, secretValues);
      plainEnv = sanitized.plainEnv;
      envRefs = sanitized.envRefs;
      envRefMap = sanitized.envRefMap;
    }
    plainHeaders = {};
    headerRefs = {};
    headerPrefixes = {};
  } else {
    url = validateHttpUrl(input.url ?? existing?.url ?? '', secretValues);
    if (input.headers !== undefined || input.plainHeaders !== undefined || input.headerRefs !== undefined || input.headerPrefixes !== undefined || !existing) {
      const inheritPrefixes = input.headerPrefixes === undefined && input.headerRefs === undefined && input.headers === undefined && input.plainHeaders === undefined;
      const sanitized = sanitizeHeaderInputs({
        headers: input.headers ?? input.plainHeaders ?? (existing ? existing.plainHeaders : {}),
        headerRefs: input.headerRefs ?? (existing ? existing.headerRefs : {}),
        headerPrefixes: input.headerPrefixes ?? (inheritPrefixes && existing ? existing.headerPrefixes : {}),
      }, secretValues);
      plainHeaders = sanitized.plainHeaders;
      headerRefs = sanitized.headerRefs;
      headerPrefixes = sanitized.headerPrefixes;
    }
    plainEnv = {};
    envRefs = [];
    envRefMap = {};
  }

  const panelUri = input.panelUri !== undefined ? validatePanelUri(input.panelUri) : (existing?.panelUri || null);
  const hasPanel = input.hasPanel !== undefined ? Boolean(input.hasPanel) : (panelUri ? true : Boolean(existing?.hasPanel));
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : true);
  const source = input.source && typeof input.source === 'object'
    ? {
        kind: input.source.kind === 'imported' ? 'imported' : 'manual',
        host: ['codex', 'claude', 'antigravity'].includes(input.source.host) ? input.source.host : null,
      }
    : (existing?.source || { kind: 'manual', host: null });

  return {
    id,
    name,
    description,
    transport,
    ...(transport === 'stdio'
      ? { command, args, plainEnv, envRefs, ...(Object.keys(envRefMap).length ? { envRefMap } : {}) }
      : { url, plainHeaders, headerRefs, ...(Object.keys(headerPrefixes).length ? { headerPrefixes } : {}) }),
    enabled,
    hasPanel: Boolean(hasPanel || panelUri),
    panelUri,
    source,
    toolsCount: Number.isInteger(input.toolsCount) ? input.toolsCount : (existing?.toolsCount ?? null),
    lastDiscoveredAt: input.lastDiscoveredAt ?? existing?.lastDiscoveredAt ?? null,
    createdAt: existing?.createdAt || input.createdAt || now,
    updatedAt: preserveUpdatedAt ? (input.updatedAt || input.createdAt || now) : now,
  };
}

function toPublicPlugin(plugin) {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description || '',
    transport: plugin.transport,
    ...(plugin.transport === 'stdio'
      ? {
          command: plugin.command,
          args: [...(plugin.args || [])],
          plainEnv: { ...(plugin.plainEnv || {}) },
          envRefs: [...(plugin.envRefs || [])],
          ...(plugin.envRefMap && Object.keys(plugin.envRefMap).length ? { envRefMap: { ...plugin.envRefMap } } : {}),
        }
      : {
          url: plugin.url,
          plainHeaders: { ...(plugin.plainHeaders || {}) },
          headerRefs: { ...(plugin.headerRefs || {}) },
          ...(plugin.headerPrefixes && Object.keys(plugin.headerPrefixes).length ? { headerPrefixes: { ...plugin.headerPrefixes } } : {}),
        }),
    enabled: Boolean(plugin.enabled),
    hasPanel: Boolean(plugin.hasPanel),
    panelUri: plugin.panelUri || null,
    source: plugin.source || { kind: 'manual', host: null },
    toolsCount: plugin.toolsCount ?? null,
    lastDiscoveredAt: plugin.lastDiscoveredAt || null,
    createdAt: plugin.createdAt,
    updatedAt: plugin.updatedAt,
  };
}

function transportSignature(plugin) {
  if (plugin.transport === 'stdio') {
    return `stdio:${plugin.command}\0${(plugin.args || []).join('\0')}`;
  }
  return `http:${plugin.url}`;
}

// ---------- 只读 TOML 解析（仅针对 Codex config.toml 的 [mcp_servers.*] 段） ----------
function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function splitTomlTopLevel(inner) {
  const parts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
    } else if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur);
      cur = '';
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function tomlBracketDelta(text) {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '[' || ch === '{') delta++;
    else if (ch === ']' || ch === '}') delta--;
  }
  return delta;
}

function parseTomlValue(raw) {
  const text = raw.trim();
  if (!text) return '';
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    if (text.startsWith("'")) return text.slice(1, -1);
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitTomlTopLevel(inner).map(item => parseTomlValue(item));
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTomlTopLevel(inner)) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const k = pair.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      const v = parseTomlValue(pair.slice(eq + 1));
      if (k) obj[k] = v;
    }
    return obj;
  }
  return text;
}

function splitSectionPath(header) {
  const parts = [];
  let cur = '';
  let inQuote = null;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '.') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export function parseCodexMcpToml(text) {
  const servers = {};
  let section = null;
  let pendingKey = null;
  let pendingValue = '';
  let pendingDepth = 0;

  const commit = (key, rawVal) => {
    const value = parseTomlValue(rawVal);
    if (section.sub) {
      servers[section.id][section.sub] ||= {};
      servers[section.id][section.sub][key] = value;
    } else {
      servers[section.id][key] = value;
    }
  };

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (pendingKey && section) {
      pendingValue += ` ${line}`;
      pendingDepth += tomlBracketDelta(line);
      if (pendingDepth <= 0) {
        commit(pendingKey, pendingValue);
        pendingKey = null;
        pendingValue = '';
        pendingDepth = 0;
      }
      continue;
    }
    if (/^\[\[.*\]\]$/.test(line)) {
      section = null;
      continue;
    }
    const head = /^\[([^\[\]]+)\]$/.exec(line);
    if (head) {
      const parts = splitSectionPath(head[1].trim());
      if (parts[0] === 'mcp_servers' && parts[1]) {
        const id = parts[1];
        const sub = parts[2] || null;
        servers[id] ||= {};
        section = { id, sub };
      } else {
        section = null;
      }
      continue;
    }
    if (!section) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    if (!key) continue;
    const rhs = line.slice(eq + 1).trim();
    const delta = tomlBracketDelta(rhs);
    if (delta > 0) {
      pendingKey = key;
      pendingValue = rhs;
      pendingDepth = delta;
    } else {
      commit(key, rhs);
    }
  }
  return servers;
}

const HOST_LABELS = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
});

function parseHostEntry(host, originFile, rawKey, rawEntry, existingList, secretValues = []) {
  const candidateKey = `${host}:${rawKey}`;
  const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : null;
  const fallbackId = String(rawKey || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
  if (!entry) {
    return {
      candidateKey,
      id: fallbackId,
      name: String(rawKey || ''),
      host,
      hostLabel: HOST_LABELS[host],
      originFile: path.basename(originFile),
      transport: 'unknown',
      hasPanel: false,
      panelUri: null,
      envRefs: [],
      headerRefs: {},
      duplicate: false,
      duplicateOf: null,
      invalid: true,
      invalidReason: '配置项不是合法对象',
    };
  }
  const hasUrl = Boolean(entry.url || entry.serverUrl || entry.httpUrl);
  const transport = hasUrl && !entry.command ? 'http' : 'stdio';
  const rawPanelUri = entry.panelUri || entry._meta?.ui?.resourceUri || entry._meta?.['ui/resourceUri'] || null;
  const importedHeaderRefs = {};
  const importedHeaderPrefixes = {};
  let malformedReason = null;
  if (entry.env_http_headers !== undefined) {
    if (!entry.env_http_headers || typeof entry.env_http_headers !== 'object' || Array.isArray(entry.env_http_headers)) {
      malformedReason = 'env_http_headers 必须是对象';
    } else {
      for (const [hdr, envVar] of Object.entries(entry.env_http_headers)) {
        importedHeaderRefs[hdr] = String(envVar || '').trim();
      }
    }
  }
  if (transport === 'stdio' && entry.env !== undefined && (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env))) {
    malformedReason = 'stdio 插件 env 必须是对象';
  }
  if (transport === 'stdio' && entry.env_vars !== undefined && !Array.isArray(entry.env_vars)) {
    malformedReason = 'stdio 插件 env_vars 必须是数组';
  }
  const rawHeaders = entry.headers !== undefined ? entry.headers : entry.http_headers;
  if (transport === 'http' && rawHeaders !== undefined && (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders))) {
    malformedReason = 'HTTP 插件 headers 必须是对象';
  }
  if (malformedReason) {
    return {
      candidateKey,
      id: fallbackId,
      name: String(entry.name || rawKey),
      host,
      hostLabel: HOST_LABELS[host],
      originFile: path.basename(originFile),
      transport,
      hasPanel: false,
      panelUri: null,
      envRefs: [],
      headerRefs: {},
      duplicate: false,
      duplicateOf: null,
      invalid: true,
      invalidReason: malformedReason,
    };
  }
  if (typeof entry.bearer_token_env_var === 'string' && entry.bearer_token_env_var.trim()) {
    importedHeaderRefs.Authorization = entry.bearer_token_env_var.trim();
    importedHeaderPrefixes.Authorization = 'Bearer ';
  }
  const importedEnabled = entry.disabled === true || entry.enabled === false ? false : true;
  const payload = {
    id: rawKey,
    name: String(entry.name || rawKey),
    description: String(entry.description || ''),
    transport,
    enabled: importedEnabled,
    ...(transport === 'stdio'
      ? {
          command: entry.command,
          args: entry.args !== undefined ? entry.args : [],
          env: entry.env || {},
          envRefs: entry.env_vars || [],
        }
      : {
          url: entry.url || entry.serverUrl || entry.httpUrl,
          headers: rawHeaders || {},
          headerRefs: importedHeaderRefs,
          headerPrefixes: importedHeaderPrefixes,
        }),
    ...(rawPanelUri ? { panelUri: rawPanelUri, hasPanel: true } : { hasPanel: Boolean(entry.hasPanel) }),
    source: { kind: 'imported', host },
  };

  try {
    const normalized = normalizePluginInput(payload, { secretValues });
    const sig = transportSignature(normalized);
    const dup = existingList.find(item => item.id === normalized.id || transportSignature(item) === sig) || null;
    return {
      candidateKey,
      id: normalized.id,
      name: normalized.name,
      description: normalized.description,
      host,
      hostLabel: HOST_LABELS[host],
      originFile: path.basename(originFile),
      transport: normalized.transport,
      hasPanel: normalized.hasPanel,
      panelUri: normalized.panelUri,
      envRefs: normalized.envRefs || [],
      headerRefs: normalized.headerRefs || {},
      duplicate: Boolean(dup),
      duplicateOf: dup ? dup.id : null,
      invalid: false,
      invalidReason: null,
      _normalized: normalized,
    };
  } catch (error) {
    return {
      candidateKey,
      id: fallbackId,
      name: String(entry.name || rawKey),
      host,
      hostLabel: HOST_LABELS[host],
      originFile: path.basename(originFile),
      transport,
      hasPanel: false,
      panelUri: null,
      envRefs: [],
      headerRefs: {},
      duplicate: false,
      duplicateOf: null,
      invalid: true,
      invalidReason: scrubText(error.message, secretValues),
    };
  }
}

function readJsonQuiet(file) {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function readTextQuiet(file) {
  if (!existsSync(file)) return null;
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

export function scanLocalMcpConfigs({ home = homedir(), codexHome = null, env = process.env, existingPlugins = [], secretValues = [] } = {}) {
  const candidates = [];
  const seenKeys = new Set();
  const push = item => {
    if (seenKeys.has(item.candidateKey)) return;
    seenKeys.add(item.candidateKey);
    candidates.push(item);
  };

  // 1. Codex（只读 config.toml）
  const resolvedCodexHome = codexHome || env.CODEX_HOME || path.join(home, '.codex');
  const codexToml = path.join(resolvedCodexHome, 'config.toml');
  const tomlText = readTextQuiet(codexToml);
  if (tomlText) {
    const parsed = parseCodexMcpToml(tomlText);
    for (const [key, entry] of Object.entries(parsed)) {
      push(parseHostEntry('codex', codexToml, key, entry, existingPlugins, secretValues));
    }
  }

  // 2. Claude Code（只读 ~/.claude.json、~/.claude/settings.json、~/.claude/mcp.json）
  for (const file of [
    path.join(home, '.claude.json'),
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'mcp.json'),
  ]) {
    const data = readJsonQuiet(file);
    const map = data?.mcpServers;
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [key, entry] of Object.entries(map)) {
        push(parseHostEntry('claude', file, key, entry, existingPlugins, secretValues));
      }
    }
  }

  // 3. Antigravity（只读 ~/.gemini/antigravity/mcp_config.json、~/.gemini/antigravity-cli/mcp_config.json、~/.gemini/settings.json）
  for (const file of [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    path.join(home, '.gemini', 'settings.json'),
  ]) {
    const data = readJsonQuiet(file);
    const map = data?.mcpServers;
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [key, entry] of Object.entries(map)) {
        push(parseHostEntry('antigravity', file, key, entry, existingPlugins, secretValues));
      }
    }
  }

  return candidates;
}

function publicCandidate(item) {
  const { _normalized, ...pub } = item;
  return pub;
}

// ---------- 运行时凭据与环境解析（绝不泄露控制台 ownerKey） ----------
function resolveChildEnv(plugin, hostEnv) {
  const childEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    if (hostEnv[key] !== undefined && !isForbiddenEnvRef(key)) {
      childEnv[key] = String(hostEnv[key]);
    }
  }
  for (const [key, value] of Object.entries(plugin.plainEnv || {})) {
    if (!isForbiddenEnvRef(key)) childEnv[key] = String(value);
  }
  if (plugin.id === 'notebooklm') {
    for (const key of NOTEBOOKLM_RUNTIME_ENV_KEYS) {
      if (plugin.plainEnv?.[key] === undefined && hostEnv[key] !== undefined) childEnv[key] = String(hostEnv[key]);
    }
  }
  const mappedSources = new Set();
  for (const [targetKey, sourceRef] of Object.entries(plugin.envRefMap || {})) {
    if (!isForbiddenEnvRef(targetKey) && !isForbiddenEnvRef(sourceRef) && hostEnv[sourceRef] !== undefined) {
      childEnv[targetKey] = String(hostEnv[sourceRef]);
      mappedSources.add(sourceRef);
    }
  }
  for (const ref of plugin.envRefs || []) {
    if (mappedSources.has(ref)) continue;
    if (!isForbiddenEnvRef(ref) && hostEnv[ref] !== undefined) {
      childEnv[ref] = String(hostEnv[ref]);
    }
  }
  return childEnv;
}

function resolveAcpEnvArray(plugin, hostEnv) {
  const map = new Map();
  for (const [key, value] of Object.entries(plugin.plainEnv || {})) {
    if (!isForbiddenEnvRef(key)) map.set(key, String(value));
  }
  if (plugin.id === 'notebooklm') {
    for (const key of NOTEBOOKLM_RUNTIME_ENV_KEYS) {
      if (!map.has(key) && hostEnv[key] !== undefined) map.set(key, String(hostEnv[key]));
    }
  }
  const mappedSources = new Set();
  for (const [targetKey, sourceRef] of Object.entries(plugin.envRefMap || {})) {
    if (!isForbiddenEnvRef(targetKey) && !isForbiddenEnvRef(sourceRef) && hostEnv[sourceRef] !== undefined) {
      map.set(targetKey, String(hostEnv[sourceRef]));
      mappedSources.add(sourceRef);
    }
  }
  for (const ref of plugin.envRefs || []) {
    if (mappedSources.has(ref)) continue;
    if (!isForbiddenEnvRef(ref) && hostEnv[ref] !== undefined) {
      map.set(ref, String(hostEnv[ref]));
    }
  }
  return [...map.entries()].map(([name, value]) => ({ name, value }));
}

function resolveHttpHeadersMap(plugin, hostEnv) {
  const headers = {};
  for (const [name, value] of Object.entries(plugin.plainHeaders || {})) {
    headers[name] = String(value);
  }
  const prefixes = plugin.headerPrefixes || {};
  for (const [name, envName] of Object.entries(plugin.headerRefs || {})) {
    if (!isForbiddenEnvRef(envName) && hostEnv[envName] !== undefined) {
      const prefix = typeof prefixes[name] === 'string' ? prefixes[name] : '';
      headers[name] = `${prefix}${String(hostEnv[envName])}`;
    }
  }
  return headers;
}

function toAcpMcpServers(plugins, { env = process.env, capabilities = null } = {}) {
  // ACP v1 规范：mcpCapabilities.http 默认为 false，只有宿主显式声明 true 时才注入 HTTP MCP 服务。
  const httpSupported = capabilities?.mcpCapabilities?.http === true;
  const out = [];
  for (const plugin of plugins) {
    if (!plugin?.enabled || RESERVED_IDS.has(plugin.id)) continue;
    if (plugin.transport === 'stdio') {
      out.push({
        name: plugin.id,
        command: plugin.command,
        args: [...(plugin.args || [])],
        env: resolveAcpEnvArray(plugin, env),
      });
    } else if (plugin.transport === 'http' && httpSupported) {
      const headersMap = resolveHttpHeadersMap(plugin, env);
      out.push({
        type: 'http',
        name: plugin.id,
        url: plugin.url,
        headers: Object.entries(headersMap).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return out;
}

async function readResponseTextBounded(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new SessionPluginError('HTTP 插件响应超过安全体积上限', { status: 502, code: 'PLUGIN_PAYLOAD_TOO_LARGE' });
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new SessionPluginError('HTTP 插件响应超过安全体积上限', { status: 502, code: 'PLUGIN_PAYLOAD_TOO_LARGE' });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

// ---------- 标准 MCP 运行时客户端（stdio + Streamable HTTP） ----------
class StdioMcpClient {
  constructor(plugin, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, secretValues = [], onClose = () => {} } = {}) {
    this.plugin = plugin;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.secretValues = secretValues;
    this.onClose = onClose;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderrTail = '';
    this.initialized = false;
    this.closed = false;
    this.connectPromise = null;
    this.serverCapabilities = null;
  }

  async ensureConnected() {
    if (this.initialized && this.proc && !this.closed && this.proc.exitCode === null) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.#connectInternal().finally(() => { this.connectPromise = null; });
    return this.connectPromise;
  }

  async #connectInternal() {
    this.close({ notify: false });
    this.closed = false;
    this.stderrTail = '';
    this.buffer = '';
    this.serverCapabilities = null;
    const childEnv = resolveChildEnv(this.plugin, this.env);
    let proc;
    try {
      proc = spawn(this.plugin.command, this.plugin.args || [], {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new SessionPluginError(`插件进程启动失败：${scrubText(error.message, this.secretValues)}`, { status: 502, code: 'PLUGIN_SPAWN_FAILED' });
    }
    this.proc = proc;
    const failAll = (reason, code = 'PLUGIN_CRASHED') => {
      if (this.proc !== proc) return;
      this.closed = true;
      this.initialized = false;
      const err = new SessionPluginError(reason, { status: 502, code });
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      this.pending.clear();
      this.onClose();
    };
    // 子进程意外退出时 stdin 可能异步抛 EPIPE，必须吞掉或转入 failAll，绝不能让未处理 error 击落控制台进程；
    // 所有事件回调均校验 this.proc === proc，避免旧进程延迟 exit 误杀新重连进程。
    proc.stdin?.on('error', () => {
      if (this.proc === proc && !this.closed) failAll('插件进程写入管道断开');
    });
    proc.stdout?.on('error', () => {
      if (this.proc === proc && !this.closed) failAll('插件进程输出管道异常');
    });
    proc.stderr?.on('error', () => {});
    proc.stderr?.on('data', chunk => {
      if (this.proc !== proc) return;
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2048);
    });
    proc.stdout?.on('data', chunk => {
      if (this.proc !== proc) return;
      this.buffer += chunk.toString('utf8');
      if (Buffer.byteLength(this.buffer, 'utf8') > MAX_RPC_PAYLOAD_BYTES) {
        this.buffer = '';
        failAll('插件响应超过 2MB 安全上限，已断开连接', 'PLUGIN_PAYLOAD_TOO_LARGE');
        this.close({ notify: false });
        return;
      }
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === undefined || msg.id === null) continue;
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          const err = new SessionPluginError(`插件返回错误：${scrubText(msg.error.message || '未知错误', this.secretValues)}`, {
            status: 502,
            code: `MCP_${msg.error.code ?? 'ERROR'}`,
          });
          err.rpcCode = msg.error.code;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result);
        }
      }
    });
    proc.on('error', error => {
      if (this.proc !== proc) return;
      failAll(`插件进程启动或通信异常：${scrubText(error.message, this.secretValues)}`);
    });
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc || this.closed) return;
      const suffix = signal ? `信号 ${signal}` : `退出码 ${code ?? '未知'}`;
      failAll(`插件进程意外退出（${suffix}）`);
    });

    let initResult;
    try {
      initResult = await this.requestRaw('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nomoto-console', version: '2.0.0' },
      });
    } catch (error) {
      if (this.proc === proc) this.close();
      throw error;
    }
    if (this.closed || this.proc !== proc) {
      throw new SessionPluginError('插件连接已关闭', { status: 502, code: 'PLUGIN_CLOSED' });
    }
    this.serverCapabilities = initResult?.capabilities || null;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      }
    } catch { /* ignore */ }
    this.initialized = true;
  }

  requestRaw(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.proc || this.closed || this.proc.exitCode !== null) {
        reject(new SessionPluginError('插件进程未连接或已退出', { status: 502, code: 'PLUGIN_CRASHED' }));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.close();
        reject(new SessionPluginError(`插件响应超时（>${this.timeoutMs}ms）`, { status: 504, code: 'PLUGIN_TIMEOUT' }));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new SessionPluginError(`写入插件进程失败：${scrubText(error.message, this.secretValues)}`, { status: 502, code: 'PLUGIN_WRITE_FAILED' }));
      }
    });
  }

  async request(method, params) {
    await this.ensureConnected();
    return this.requestRaw(method, params);
  }

  close({ notify = true } = {}) {
    this.closed = true;
    this.initialized = false;
    this.buffer = '';
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new SessionPluginError('插件连接已关闭', { status: 502, code: 'PLUGIN_CLOSED' }));
    }
    this.pending.clear();
    if (this.proc) {
      const child = this.proc;
      this.proc = null;
      try { child.stdin?.end(); } catch { /* ignore */ }
      try {
        if (child.exitCode === null) {
          child.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
          }, 500);
          killTimer.unref?.();
        }
      } catch { /* ignore */ }
    }
    if (notify) this.onClose();
  }
}

class HttpMcpClient {
  constructor(plugin, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, secretValues = [], fetchImpl = globalThis.fetch } = {}) {
    this.plugin = plugin;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.secretValues = secretValues;
    this.fetchImpl = fetchImpl;
    this.nextId = 1;
    this.sessionId = null;
    this.initialized = false;
    this.connectPromise = null;
    this.serverCapabilities = null;
    this.inFlight = new Set();
  }

  async postRpc(payload) {
    const headers = {
      ...resolveHttpHeadersMap(this.plugin, this.env),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
    const controller = new AbortController();
    this.inFlight.add(controller);
    let response;
    try {
      response = await this.fetchImpl(this.plugin.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(this.timeoutMs), controller.signal]),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new SessionPluginError('插件连接已关闭', { status: 502, code: 'PLUGIN_CLOSED' });
      }
      const timeout = error?.name === 'TimeoutError' || /timeout|abort/i.test(String(error?.message || ''));
      throw new SessionPluginError(
        timeout ? `HTTP 插件响应超时（>${this.timeoutMs}ms）` : `无法连接 HTTP 插件：${scrubText(error.message, this.secretValues)}`,
        { status: timeout ? 504 : 502, code: timeout ? 'PLUGIN_TIMEOUT' : 'PLUGIN_NETWORK_ERROR' },
      );
    } finally {
      this.inFlight.delete(controller);
    }
    if (response.status >= 300 && response.status < 400) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      this.close();
      throw new SessionPluginError(`HTTP 插件返回重定向（HTTP ${response.status}），为防止凭据泄漏已拒绝跟随`, {
        status: 502,
        code: 'PLUGIN_REDIRECT_BLOCKED',
      });
    }
    const sid = response.headers?.get?.('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      if ([401, 404].includes(response.status) || response.status >= 500) this.close();
      throw new SessionPluginError(`HTTP 插件返回异常状态（HTTP ${response.status}）`, { status: 502, code: 'PLUGIN_HTTP_ERROR' });
    }
    if (payload.id === undefined) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      return null;
    }
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const text = await readResponseTextBounded(response, MAX_RPC_PAYLOAD_BYTES);
    let msg = null;
    if (contentType.includes('text/event-stream')) {
      const blocks = text.split(/\r?\n\r?\n/);
      let fallbackMsg = null;
      for (const block of blocks) {
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          dataLines.push(line.slice(5).trimStart());
        }
        const data = dataLines.join('\n').trim();
        if (!data || data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          if (parsed && typeof parsed === 'object') {
            if (parsed.id === payload.id) { msg = parsed; break; }
            if (!fallbackMsg && parsed.id === undefined && (parsed.result !== undefined || parsed.error !== undefined)) {
              fallbackMsg = parsed;
            }
          }
        } catch { /* ignore non-JSON SSE chunks */ }
      }
      if (!msg) msg = fallbackMsg;
    } else {
      try { msg = JSON.parse(text); } catch { msg = null; }
    }
    if (!msg) throw new SessionPluginError('HTTP 插件返回了无法解析的响应', { status: 502, code: 'PLUGIN_BAD_RESPONSE' });
    if (msg.error) {
      const err = new SessionPluginError(`插件返回错误：${scrubText(msg.error.message || '未知错误', this.secretValues)}`, { status: 502, code: `MCP_${msg.error.code ?? 'ERROR'}` });
      err.rpcCode = msg.error.code;
      throw err;
    }
    return msg.result;
  }

  async ensureConnected() {
    if (this.initialized) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = (async () => {
      const initResult = await this.postRpc({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'nomoto-console', version: '2.0.0' } },
      });
      this.serverCapabilities = initResult?.capabilities || null;
      try { await this.postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }); } catch { /* optional */ }
      this.initialized = true;
    })().finally(() => { this.connectPromise = null; });
    return this.connectPromise;
  }

  async request(method, params) {
    await this.ensureConnected();
    return this.postRpc({ jsonrpc: '2.0', id: this.nextId++, method, ...(params !== undefined ? { params } : {}) });
  }

  close() {
    this.initialized = false;
    this.sessionId = null;
    this.serverCapabilities = null;
    for (const controller of this.inFlight) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    this.inFlight.clear();
  }
}

// ---------- plugins.json 持久化读写 ----------
function readPluginsFile(file, secretValues = []) {
  if (!file || !existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
    const valid = [];
    for (const item of list) {
      try {
        valid.push(normalizePluginInput(item, {
          existing: null,
          now: item.createdAt || new Date().toISOString(),
          secretValues,
          preserveUpdatedAt: true,
        }));
      } catch { /* 跳过损坏条目，避免单条损坏阻断控制台 */ }
    }
    return valid;
  } catch {
    return [];
  }
}

function writePluginsFileAtomic(file, plugins) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify({ schema: PLUGINS_SCHEMA, plugins }, null, 2) + '\n';
  try {
    writeFileSync(tmp, payload, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* 临时文件已替换或不存在 */ }
  }
}

export function loadEnabledAcpMcpServers(root, { env = process.env, capabilities = null } = {}) {
  if (!root) return [];
  const file = path.join(root, PLUGINS_FILE_NAME);
  return toAcpMcpServers(readPluginsFile(file), { env, capabilities });
}

function detectPanelUri(tools, resources, fallback = null) {
  for (const tool of Array.isArray(tools) ? tools : []) {
    const uri = tool?._meta?.ui?.resourceUri || tool?._meta?.['ui/resourceUri'];
    if (typeof uri === 'string' && UI_URI_RE.test(uri.trim())) return uri.trim();
  }
  for (const resource of Array.isArray(resources) ? resources : []) {
    const uri = String(resource?.uri || '').trim();
    const mime = String(resource?.mimeType || '').toLowerCase();
    if (UI_URI_RE.test(uri) && (!mime || mime.includes('html') || mime.includes('mcp-app'))) return uri;
  }
  return fallback && UI_URI_RE.test(fallback) ? fallback : null;
}

export function bindNotebooklmSessionEnv(servers, sessionId) {
  const list = Array.isArray(servers) ? servers : [];
  if (!sessionId) return list;
  return list.map(server => {
    if (server?.name !== 'notebooklm' || !Array.isArray(server.env)) return server;
    return { ...server, env: [...server.env.filter(e => e?.name !== 'NOTEBOOKLM_SESSION_ID'), { name: 'NOTEBOOKLM_SESSION_ID', value: String(sessionId) }] };
  });
}

export function buildBuiltinPluginInput(builtinId, context = {}) {
  if (builtinId !== 'notebooklm') {
    throw new SessionPluginError(`不支持的内置插件：${builtinId}`, { status: 400, code: 'BUILTIN_PLUGIN_UNKNOWN' });
  }
  const dataDir = path.resolve(String(
    context.notebooklmDataDir || context.env?.NOTEBOOKLM_DATA_DIR || process.env.NOTEBOOKLM_DATA_DIR
      || path.join(homedir(), '.local', 'share', 'nomoto-notebooklm'),
  ));
  return {
    id: 'notebooklm',
    name: 'NotebookLM 研究助手',
    description: '内置可选插件：用本机 NotebookLM（Google AI Pro 个人版）做来源问答、Fast/Deep Research 与 Studio 导图/报告，Cookie 仅存本机专用目录。',
    transport: 'stdio',
    command: process.execPath,
    args: [fileURLToPath(new URL('./plugins/notebooklm/server.mjs', import.meta.url))],
    enabled: true,
    hasPanel: true,
    panelUri: 'ui://notebooklm/panel',
    plainEnv: { NOTEBOOKLM_DATA_DIR: dataDir },
  };
}

/**
 * 官方插件市场静态目录声明（Spec §2.2）。
 *
 * 纯函数、无 IO：只声明元数据与能力标签，运行时安装/健康状态由调用方合并。
 *
 * @returns {object[]} 官方插件市场条目（notebooklm、billion-context）
 */
export function officialMarketplaceCatalog() {
  return [
    {
      id: 'notebooklm',
      name: 'NotebookLM 研究助手',
      description: '内置官方插件：用本机 NotebookLM 做来源问答、Fast/Deep Research 与 Studio 导图/报告，Cookie 仅存本机专用目录。',
      kind: 'mcp',
      official: true,
      builtin: true,
      installKind: 'builtin',
      transport: 'stdio',
      capabilities: ['tools', 'resources', 'panel'],
      panelUri: 'ui://notebooklm/panel',
      supportedHosts: [...HOST_LABELS_KEYS],
      desktopLoginRequired: true,
      installed: false,
      enabled: false,
    },
    {
      id: BILLION_CONTEXT_PLUGIN_ID,
      name: 'billion-context 上下文压缩',
      description: '官方运行时压缩插件：在本机隔离目录安装上游包并托管 127.0.0.1 压缩代理，为会话/后台任务自动折叠早期上下文；异常时自动降级直连。',
      kind: 'runtime-proxy',
      official: true,
      builtin: false,
      installKind: 'runtime-proxy',
      transport: 'runtime-proxy',
      capabilities: ['context-compact', 'proxy'],
      panelUri: null,
      supportedHosts: [...BILLION_CONTEXT_SUPPORTED_HOSTS],
      desktopLoginRequired: false,
      // 运行时状态字段（未安装时的诚实默认值，绝不伪造版本号或健康状态）
      installed: false,
      enabled: false,
      applyToUserSessions: false,
      applyToBackgroundTasks: false,
      applyToAntigravity: false,
      proxyHealth: { status: 'stopped', reason: null, checkedAt: null },
      version: null,
      pid: null,
      stats: null,
    },
  ];
}

const HOST_LABELS_KEYS = Object.freeze(Object.keys(HOST_LABELS));

/**
 * 把 billion-context 运行时状态快照合并进静态目录条目（Spec §2.2）。
 *
 * @param {object|null|undefined} snapshot - readStatusSnapshot 的返回值（null 表示读取失败）
 * @returns {object} 合并后的市场条目；读取失败时诚实标注 statusError
 */
export function mergeBillionContextMarketplace(snapshot) {
  const base = officialMarketplaceCatalog().find(item => item.id === BILLION_CONTEXT_PLUGIN_ID);
  if (!snapshot || typeof snapshot !== 'object') {
    return { ...base, statusError: '状态读取失败，已按未安装展示' };
  }
  return {
    ...base,
    installed: snapshot.installed === true,
    enabled: snapshot.enabled === true,
    applyToUserSessions: snapshot.applyToUserSessions === true,
    applyToBackgroundTasks: snapshot.applyToBackgroundTasks === true,
    applyToAntigravity: snapshot.applyToAntigravity === true,
    proxyHealth: snapshot.proxyHealth && typeof snapshot.proxyHealth === 'object'
      ? { ...snapshot.proxyHealth }
      : { status: 'stopped', reason: null, checkedAt: null },
    supportedHosts: Array.isArray(snapshot.supportedHosts) && snapshot.supportedHosts.length
      ? [...snapshot.supportedHosts]
      : [...base.supportedHosts],
    version: typeof snapshot.version === 'string' ? snapshot.version : null,
    pid: Number.isInteger(snapshot.pid) ? snapshot.pid : null,
    stats: snapshot.stats && typeof snapshot.stats === 'object' ? { ...snapshot.stats } : null,
  };
}

export function createSessionPluginService({
  root = null,
  home = homedir(),
  codexHome = null,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  secretValues = [],
  fetchImpl = globalThis.fetch,
  // 测试 DI：注入假 installer / proxyManager / pluginDir，缺省走真实实现（Spec §2.2）
  billionContextInstaller = null,
  billionContextProxyManager = null,
  billionContextPluginDir = null,
} = {}) {
  const secrets = normalizeSecretValues(secretValues);
  const file = root ? path.join(root, PLUGINS_FILE_NAME) : null;
  let memoryPlugins = file ? readPluginsFile(file, secrets) : [];
  const clients = new Map();
  const discoveredCache = new Map(); // pluginId -> { tools, resources }
  const frameTickets = new Map(); // token -> { pluginId, uri, mimeType, html, exp }

  const loadAll = () => {
    if (file) memoryPlugins = readPluginsFile(file, secrets);
    return memoryPlugins;
  };

  const withLock = async fn => {
    if (!root) return fn();
    return withStateLockAsync({ root }, fn);
  };

  const persistAll = plugins => {
    memoryPlugins = plugins;
    if (file) writePluginsFileAtomic(file, plugins);
  };

  const revokeFrameTickets = id => {
    for (const [token, entry] of frameTickets) {
      if (entry.pluginId === id) frameTickets.delete(token);
    }
  };

  const closeClient = id => {
    const client = clients.get(id);
    if (client) {
      clients.delete(id);
      client.close();
    }
  };

  const getClient = plugin => {
    let client = clients.get(plugin.id);
    if (client && client.plugin?.updatedAt !== plugin.updatedAt) {
      closeClient(plugin.id);
      client = null;
    }
    if (!client) {
      client = plugin.transport === 'stdio'
        ? new StdioMcpClient(plugin, { env, timeoutMs, secretValues: secrets, onClose: () => { if (clients.get(plugin.id) === client) clients.delete(plugin.id); } })
        : new HttpMcpClient(plugin, { env, timeoutMs, secretValues: secrets, fetchImpl });
      clients.set(plugin.id, client);
    }
    return client;
  };

  const findPlugin = id => {
    const list = loadAll();
    const found = list.find(item => item.id === id);
    if (!found) throw new SessionPluginError(`插件不存在：${id}`, { status: 404, code: 'PLUGIN_NOT_FOUND' });
    return found;
  };

  function pruneTickets() {
    const now = Date.now();
    for (const [key, entry] of frameTickets) {
      if (entry.exp <= now) frameTickets.delete(key);
    }
    while (frameTickets.size >= MAX_FRAME_TICKETS) {
      const oldest = frameTickets.keys().next().value;
      frameTickets.delete(oldest);
    }
  }

  // ─── billion-context 运行时插件生命周期（Spec §2.2 / §3 / §4）─────────────
  const bcPluginDir = billionContextPluginDir || resolvePluginDir(root ? { ...env, AGENT_AUTOLOOP_HOME: root } : env);
  // Codex 的 bili MCP 工具面脚本（billion-context 包自带）；存在才接，缺包不阻断接线。
  const bcMcpScriptPath = path.join(bcPluginDir, 'node_modules', 'billion-context', 'dist', 'mcp.js');
  let bcProxyManager = billionContextProxyManager || null;
  let bcExitHandler = null;
  let bcClosePromise = null;
  const bcRelays = new Set();

  const detachBcExitFallback = () => {
    if (!bcExitHandler) return;
    process.removeListener('exit', bcExitHandler);
    bcExitHandler = null;
  };

  const attachBcExitFallback = manager => {
    if (bcExitHandler || !manager) return;
    // 只挂同步 exit 兜底（SIGKILL 防孤儿），绝不注册 SIGINT/SIGTERM 钩子抢杀宿主收尾：
    // scripts/hub-acp-worker.mjs 与 scripts/start.mjs 各自持有信号生命周期（ACP cancel/close 与 server.close）。
    bcExitHandler = () => {
      try {
        const pid = manager.getPid?.();
        if (pid) process.kill(pid, 'SIGKILL');
      } catch { /* 进程已退出 */ }
    };
    process.on('exit', bcExitHandler);
  };

  const bcManager = () => {
    if (!bcProxyManager) {
      bcProxyManager = createProxyManager({ pluginDir: bcPluginDir, env });
      attachBcExitFallback(bcProxyManager);
    }
    return bcProxyManager;
  };

  // P1-2：close() 之后绝不再启动/收养代理（防止服务关闭后复活泄漏进程）。
  let bcClosed = false;

  // P1-1：proxyInfo 必须携带真实代理监听地址（127.0.0.1:<port> + manager 实际 proxyUrl），
  // 绝不把宿主名（claude/codex/antigravity）当代理 host，否则拼出 http://<宿主名>:<port>/bili/...
  // 这类畸形上游地址，会话根本达不到模型。
  const bcProxyInfo = manager => ({
    host: PROXY_HOST,
    port: typeof manager?.getPort === 'function' ? manager.getPort() : null,
    proxyUrl: typeof manager?.getProxyUrl === 'function' ? manager.getProxyUrl() : null,
    geminiUpstreamUrl: typeof manager?.getGeminiUpstreamUrl === 'function' ? manager.getGeminiUpstreamUrl() : null,
  });

  const bcDegradedResult = ({ baseEnv, host, sessionId }, reason) => ({
    wired: false,
    degraded: true,
    degradedReason: reason,
    env: buildDirectEnv(baseEnv || {}, String(host || '').toLowerCase().trim()),
    proxyConfig: null,
    host: String(host || '').toLowerCase().trim(),
    sessionId: sessionId || null,
    headers: {},
    pluginId: BILLION_CONTEXT_PLUGIN_ID,
    installed: false,
    enabled: false,
  });

  const bcBuildWiring = ({ host, sessionKind, sessionId, baseEnv, healthTimeoutMs, config, manager, proxyHealth }) => {
    const wiring = buildSessionWiring({
      host,
      config,
      sessionKind,
      proxyHealth,
      proxyInfo: { ...bcProxyInfo(manager), sessionId },
      baseEnv,
      healthTimeoutMs,
      mcpScriptPath: existsSync(bcMcpScriptPath) ? bcMcpScriptPath : null,
    });
    return {
      ...wiring,
      pluginId: BILLION_CONTEXT_PLUGIN_ID,
      installed: config.installed === true,
      enabled: config.enabled === true,
    };
  };

  // 同步安全快照：以最近一次已知健康状态构造（兼容 scheduling-session 等不 await 的
  // 遗留同步调用方）。活体探测由 bcLiveWiring 并行推进并持续刷新代理健康缓存。
  const bcSyncWiring = input => {
    if (bcClosed) return bcDegradedResult(input, '插件服务已关闭，原样直连');
    try {
      const config = loadConfig(bcPluginDir);
      const manager = bcProxyManager || (config.installed && config.enabled ? bcManager() : null);
      const proxyHealth = manager
        ? manager.getHealth()
        : { status: 'stopped', reason: config.installed && config.enabled ? '代理未启动' : null, checkedAt: null };
      return bcBuildWiring({ ...input, config, manager, proxyHealth });
    } catch (error) {
      // 接线构造任何异常都降级直连，绝不阻塞会话启动
      return bcDegradedResult(input, error?.message || '接线失败，已自动跳过直连');
    }
  };

  // P1-2：活体接线核心——懒启动/收养代理 + 活体健康探测（manager.checkHealth 内置
  // <=800ms 硬超时），绝不只信陈旧缓存；unhealthy/超时一律干净降级直连，绝不抛出。
  const bcLiveWiring = async input => {
    if (bcClosed) return bcDegradedResult(input, '插件服务已关闭，原样直连');
    try {
      const config = loadConfig(bcPluginDir);
      const manager = bcProxyManager || (config.installed && config.enabled ? bcManager() : null);
      let proxyHealth = manager
        ? manager.getHealth()
        : { status: 'stopped', reason: config.installed && config.enabled ? '代理未启动' : null, checkedAt: null };
      if (manager && isSessionWired(config, input.sessionKind, input.host)) {
        // 活体探测先行（进程未运行时 checkHealth 立即返回 stopped，零额外开销）
        if (typeof manager.checkHealth === 'function') {
          try {
            const live = await manager.checkHealth();
            if (live) proxyHealth = live;
          } catch { /* 保留最近已知状态 */ }
        }
        // 控制台重启或独立后台 worker 首次接线：代理未启动（stopped）或刚拉起尚未监听（notReady）时
        // 调用/汇入单飞 manager.start()；已监听但探测 503/超时则立刻按 <=800ms 上限降级直连，避免阻塞会话启动。
        if (!bcClosed && (proxyHealth?.status === 'stopped' || proxyHealth?.notReady === true) && typeof manager.start === 'function') {
          try {
            const started = await manager.start();
            if (started?.health) proxyHealth = started.health;
          } catch { /* 启动失败：按最近健康状态降级 */ }
        }
        if (bcClosed) {
          if (typeof manager.stop === 'function') { try { await manager.stop(); } catch { /* 忽略 */ } }
          return bcDegradedResult(input, '插件服务已关闭，原样直连');
        }
      }
      const wiring = await prepareSessionWiring({
        ...input, config, proxyHealth,
        proxyInfo: { ...bcProxyInfo(manager), sessionId: input.sessionId },
        mcpScriptPath: existsSync(bcMcpScriptPath) ? bcMcpScriptPath : null,
      });
      if (wiring.close) {
        const closeRelay = wiring.close;
        let closed;
        wiring.close = () => closed ||= Promise.resolve(closeRelay()).finally(() => bcRelays.delete(wiring));
        bcRelays.add(wiring);
        if (bcClosed) {
          await wiring.close();
          return bcDegradedResult(input, '插件服务已关闭，原样直连');
        }
      }
      return Object.assign(wiring, { pluginId: BILLION_CONTEXT_PLUGIN_ID, installed: config.installed === true, enabled: config.enabled === true });
    } catch (error) {
      return bcDegradedResult(input, error?.message || '接线失败，已自动跳过直连');
    }
  };

  // P1-2：服务实例创建即预热——盘上已 installed+enabled 且至少一个作用域开启时立刻懒启动/收养代理
  // （fire-and-forget，绝不阻塞构造），保证新实例的首批会话即可接上健康代理。
  void Promise.resolve().then(async () => {
    if (bcClosed) return;
    try {
      const config = loadConfig(bcPluginDir);
      if (config.installed === true && config.enabled === true && (config.applyToUserSessions || config.applyToBackgroundTasks)) {
        const manager = bcManager();
        await manager.start();
        if (bcClosed && typeof manager.stop === 'function') {
          try { await manager.stop(); } catch { /* 忽略 */ }
        }
      }
    } catch { /* 预热失败不影响主流程：会话接线时仍会懒启动重试 */ }
  });

  const bcState = () => {
    const config = loadConfig(bcPluginDir);
    let snapshot = null;
    try {
      snapshot = readStatusSnapshot({
        pluginDir: bcPluginDir,
        proxyManager: bcProxyManager || (config.installed && config.enabled ? bcManager() : null),
      });
    } catch {
      snapshot = null;
    }
    return { config, snapshot };
  };

  const bcEntry = () => mergeBillionContextMarketplace(bcState().snapshot);

  const bcNotebooklmEntry = () => {
    const base = officialMarketplaceCatalog().find(item => item.id === 'notebooklm');
    const list = loadAll();
    const plugin = list.find(item => item?.id === 'notebooklm') || null;
    const installed = Boolean(plugin);
    return { ...base, installed, enabled: installed ? plugin.enabled !== false : false };
  };

  const bcAssertInstalled = config => {
    if (config?.installed !== true) {
      throw new SessionPluginError('billion-context 插件尚未安装，请先在市场页安装并勾选隐私同意。', {
        status: 409,
        code: 'NOT_INSTALLED',
      });
    }
  };

  const bcAssertMarketplaceId = raw => {
    const id = String(raw || '').trim();
    if (id !== BILLION_CONTEXT_PLUGIN_ID) {
      throw new SessionPluginError(`官方插件市场暂不支持该安装操作：${id}`, {
        status: 400,
        code: 'MARKETPLACE_PLUGIN_NOT_INSTALLABLE',
      });
    }
    return id;
  };

  return {
    list() {
      return loadAll().map(toPublicPlugin);
    },

    get(id) {
      return toPublicPlugin(findPlugin(id));
    },

    enabledAcpMcpServers({ capabilities = null } = {}) {
      return toAcpMcpServers(loadAll(), { env, capabilities });
    },

    // ─── 官方插件市场（Spec §2.2 / §3）──────────────────────────────────────

    /**
     * 列出官方插件市场目录：始终返回完整两项官方插件，
     * 单插件状态读取异常整接口不报错（该项诚实标注 statusError）。
     */
    listMarketplace() {
      let notebooklm = null;
      try {
        notebooklm = bcNotebooklmEntry();
      } catch (error) {
        notebooklm = { id: 'notebooklm', statusError: error?.message || '状态读取失败' };
      }
      let billionContext = null;
      try {
        billionContext = bcEntry();
      } catch (error) {
        billionContext = { id: BILLION_CONTEXT_PLUGIN_ID, statusError: error?.message || '状态读取失败' };
      }
      return [notebooklm, billionContext];
    },

    getMarketplacePlugin(rawId) {
      const id = String(rawId || '').trim();
      const entry = this.listMarketplace().find(item => item?.id === id);
      if (!entry) {
        throw new SessionPluginError(`官方插件市场不存在该插件：${id}`, {
          status: 404,
          code: 'MARKETPLACE_PLUGIN_NOT_FOUND',
        });
      }
      return entry;
    },

    /**
     * 安装官方运行时插件（当前仅 billion-context）。
     *
     * 未勾选隐私同意必须以 400 CONSENT_REQUIRED 拒装；安装成功后默认三层全开并启动代理。
     */
    async installMarketplacePlugin(rawId, body = {}) {
      bcAssertMarketplaceId(rawId);
      const payload = body && typeof body === 'object' ? body : {};
      if (payload.consentAccepted !== true) {
        throw new SessionPluginError('请先阅读并勾选隐私与风险知情同意，再安装 billion-context 插件。', {
          status: 400,
          code: 'CONSENT_REQUIRED',
        });
      }
      const config = await installBillionContext({
        pluginDir: bcPluginDir,
        homeDir: root,
        consentAccepted: true,
        version: typeof payload.version === 'string' && payload.version ? payload.version : 'latest',
        installerFn: typeof payload.installerFn === 'function'
          ? payload.installerFn
          : (typeof billionContextInstaller === 'function' ? billionContextInstaller : null),
        env,
        installTimeoutMs: Number.isFinite(payload.installTimeoutMs) ? payload.installTimeoutMs : undefined,
      });
      // 安装成功后立即托管代理；代理启动/健康失败不抛出，按 degraded 诚实展示
      let health = { status: 'stopped', reason: null, checkedAt: null };
      if (config?.enabled === true) {
        try {
          const result = await bcManager().start();
          health = result?.health || bcProxyManager.getHealth();
        } catch (error) {
          health = { status: 'degraded', reason: error?.message || '代理启动失败', checkedAt: new Date().toISOString() };
        }
      }
      return {
        plugin: bcEntry(),
        installed: true,
        version: config?.version || null,
        proxyHealth: health,
      };
    },

    /**
     * 原子更新三层开关（enabled / applyToUserSessions / applyToBackgroundTasks）。
     *
     * 关总开关立即停代理；开总开关确保代理健康启动。未安装返回 409 NOT_INSTALLED。
     */
    async updateMarketplacePluginSettings(rawId, patch = {}) {
      bcAssertMarketplaceId(rawId);
      const { config } = bcState();
      bcAssertInstalled(config);
      const payload = patch && typeof patch === 'object' ? patch : {};
      const next = { ...config };
      if (typeof payload.enabled === 'boolean') next.enabled = payload.enabled;
      if (typeof payload.applyToUserSessions === 'boolean') next.applyToUserSessions = payload.applyToUserSessions;
      if (typeof payload.applyToBackgroundTasks === 'boolean') next.applyToBackgroundTasks = payload.applyToBackgroundTasks;
      if (typeof payload.applyToAntigravity === 'boolean') next.applyToAntigravity = payload.applyToAntigravity;
      const saved = saveConfig(bcPluginDir, next);

      let health = bcProxyManager ? bcProxyManager.getHealth() : { status: 'stopped', reason: null, checkedAt: null };
      if (saved.enabled === true) {
        try {
          const result = await bcManager().start();
          health = result?.health || bcProxyManager.getHealth();
        } catch (error) {
          health = { status: 'degraded', reason: error?.message || '代理启动失败', checkedAt: new Date().toISOString() };
        }
      } else if (bcProxyManager) {
        // 关总开关：立即停代理并回收子进程（Spec §4.5）
        try {
          await bcProxyManager.stop();
        } catch { /* 回收失败不阻断开关落盘 */ }
        health = { status: 'stopped', reason: '插件总开关已关闭', checkedAt: new Date().toISOString() };
      }
      return mergeBillionContextMarketplace({ ...saved, proxyHealth: health, pid: bcProxyManager?.getPid() ?? null });
    },

    /** 重启本机隔离压缩代理并重新健康检查；失败不抛出（不崩溃主服务）。 */
    async restartMarketplacePlugin(rawId) {
      bcAssertMarketplaceId(rawId);
      const { config } = bcState();
      bcAssertInstalled(config);
      let health;
      if (config.enabled !== true) {
        health = { status: 'stopped', reason: '插件总开关已关闭，未启动代理', checkedAt: new Date().toISOString() };
      } else {
        try {
          const result = await bcManager().restart();
          health = result?.health || bcProxyManager.getHealth();
        } catch (error) {
          health = { status: 'degraded', reason: error?.message || '代理重启失败', checkedAt: new Date().toISOString() };
        }
      }
      return { plugin: bcEntry(), proxyHealth: health };
    },

    /** 卸载：停代理、清理接线配置与隔离目录；幂等成功，可选 purgeCache。 */
    async uninstallMarketplacePlugin(rawId, opts = {}) {
      bcAssertMarketplaceId(rawId);
      const options = opts && typeof opts === 'object' ? opts : {};
      const manager = bcProxyManager;
      bcProxyManager = null;
      await uninstallBillionContext({
        pluginDir: bcPluginDir,
        proxyManager: manager,
        purgeCache: options.purgeCache === true,
      });
      detachBcExitFallback();
      // 卸载后配置回到未安装默认值（幂等：config.json 已由 uninstall 删除）
      return { plugin: bcEntry(), installed: false };
    },

    /**
     * 为会话/后台任务构造 billion-context 接线环境。
     *
     * 返回值是「thenable 接线结果」：
     * - 同步字段：以最近一次已知健康状态构造的安全快照（兼容 scheduling-session 等
     *   不 await 的遗留同步调用方，行为契约与旧版一致）；
     * - `await` 返回值（或调用方自行 .then）：活体接线核心结果——懒启动/收养代理 +
     *   <=800ms 活体健康探测（manager.checkHealth 内置硬超时），绝不只信陈旧缓存。
     *   后台 worker / Job 1B（console-acp-worker）等异步调用方应直接 await 本返回值。
     *
     * 代理未就绪或不健康时自动降级原样直连并标注 degraded，绝不阻塞会话启动、绝不抛出。
     */
    resolveBillionContextWiring({
      host = '',
      sessionKind = 'userSession',
      sessionId = null,
      env: baseEnv = env,
      healthTimeoutMs = 800,
      onDegraded,
    } = {}) {
      const input = { host, sessionKind, sessionId, baseEnv, healthTimeoutMs, onDegraded };
      // 同步安全快照：同步调用方立即拿到可用结果（不可枚举 then，展开/序列化不受影响）
      const snapshot = bcSyncWiring(input);
      // 活体接线核心按需在 await/.then 时推进：懒启动 + <=800ms 活体探测，同步调用方不触发悬空异步任务
      let live = null;
      Object.defineProperty(snapshot, 'then', {
        value: (onFulfilled, onRejected) => (live ||= bcLiveWiring(input)).then(onFulfilled, onRejected),
        enumerable: false,
        configurable: true,
        writable: true,
      });
      return snapshot;
    },

    async addPlugin(input) {
      return withLock(async () => {
        const current = loadAll();
        const normalized = normalizePluginInput(input, { secretValues: secrets });
        if (current.some(item => item.id === normalized.id)) {
          throw new SessionPluginError(`插件「${normalized.id}」已存在`, { status: 409, code: 'PLUGIN_DUPLICATE' });
        }
        persistAll([...current, normalized]);
        return toPublicPlugin(normalized);
      });
    },

    async updatePlugin(id, patch) {
      return withLock(async () => {
        const current = loadAll();
        const index = current.findIndex(item => item.id === id);
        if (index < 0) throw new SessionPluginError(`插件不存在：${id}`, { status: 404, code: 'PLUGIN_NOT_FOUND' });
        const updated = normalizePluginInput(patch, { existing: current[index], secretValues: secrets });
        const next = [...current];
        next[index] = updated;
        persistAll(next);
        closeClient(id);
        revokeFrameTickets(id);
        return toPublicPlugin(updated);
      });
    },

    async setPluginEnabled(id, enabled) {
      return this.updatePlugin(id, { enabled: Boolean(enabled) });
    },

    async removePlugin(id) {
      return withLock(async () => {
        const current = loadAll();
        const next = current.filter(item => item.id !== id);
        if (next.length === current.length) {
          throw new SessionPluginError(`插件不存在：${id}`, { status: 404, code: 'PLUGIN_NOT_FOUND' });
        }
        closeClient(id);
        revokeFrameTickets(id);
        discoveredCache.delete(id);
        persistAll(next);
        return { removed: true, id };
      });
    },

    scanLocal() {
      const existing = loadAll();
      return scanLocalMcpConfigs({ home, codexHome, env, existingPlugins: existing, secretValues: secrets }).map(publicCandidate);
    },

    async importLocal({ candidateKeys = null, ids = null } = {}) {
      return withLock(async () => {
        const current = loadAll();
        const scanned = scanLocalMcpConfigs({ home, codexHome, env, existingPlugins: current, secretValues: secrets });
        const selectedKeys = Array.isArray(candidateKeys) ? new Set(candidateKeys.map(String)) : null;
        const selectedIds = Array.isArray(ids) ? new Set(ids.map(String)) : null;
        const targets = scanned.filter(item => {
          if (selectedKeys) return selectedKeys.has(item.candidateKey);
          if (selectedIds) return selectedIds.has(item.id);
          return true;
        });

        const next = [...current];
        const imported = [];
        const skipped = [];
        const rejected = [];

        for (const candidate of targets) {
          if (candidate.invalid || !candidate._normalized) {
            rejected.push({ candidateKey: candidate.candidateKey, id: candidate.id, host: candidate.host, reason: candidate.invalidReason || '非法配置' });
            continue;
          }
          const sig = transportSignature(candidate._normalized);
          const dup = next.find(item => item.id === candidate._normalized.id || transportSignature(item) === sig);
          if (dup) {
            skipped.push({ candidateKey: candidate.candidateKey, id: candidate.id, host: candidate.host, reason: `与已有插件「${dup.id}」重复，已自动跳过` });
            continue;
          }
          next.push(candidate._normalized);
          imported.push(toPublicPlugin(candidate._normalized));
        }

        if (imported.length) persistAll(next);
        return {
          imported,
          skipped,
          rejected,
          plugins: next.map(toPublicPlugin),
        };
      });
    },

    async discoverPlugin(id) {
      const plugin = findPlugin(id);
      const client = getClient(plugin);
      const toolsResult = await client.request('tools/list', {});
      const tools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : [];
      let resources = [];
      try {
        const resResult = await client.request('resources/list', {});
        resources = Array.isArray(resResult?.resources) ? resResult.resources : [];
      } catch (error) {
        // 无面板或未声明 resources 能力的 MCP server 可能拒绝 resources/list（-32601 或其他 RPC 错误）
        const unsupported = error?.rpcCode === -32601 || (error?.rpcCode !== undefined && client.serverCapabilities && !client.serverCapabilities.resources);
        if (!unsupported) throw error;
      }

      const panelUri = detectPanelUri(tools, resources, plugin.panelUri);
      const hasPanel = Boolean(panelUri);
      discoveredCache.set(id, { tools, resources });

      const updated = await withLock(async () => {
        const current = loadAll();
        const index = current.findIndex(item => item.id === id);
        if (index < 0) return plugin;
        const nextItem = {
          ...current[index],
          hasPanel,
          panelUri,
          toolsCount: tools.length,
          lastDiscoveredAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const next = [...current];
        next[index] = nextItem;
        persistAll(next);
        return nextItem;
      });

      return {
        plugin: toPublicPlugin(updated),
        tools: tools.map(tool => ({
          name: String(tool?.name || ''),
          description: String(tool?.description || ''),
          panelUri: tool?._meta?.ui?.resourceUri || tool?._meta?.['ui/resourceUri'] || null,
        })),
        resources: resources.map(res => ({
          uri: String(res?.uri || ''),
          name: String(res?.name || ''),
          mimeType: String(res?.mimeType || ''),
        })),
      };
    },

    async loadPanel(id, { uri = null } = {}) {
      let plugin = findPlugin(id);
      if (!plugin.enabled) {
        throw new SessionPluginError(`插件「${plugin.name}」当前已停用，请先启用后再打开面板`, { status: 400, code: 'PLUGIN_DISABLED' });
      }
      let targetUri = uri ? validatePanelUri(uri) : plugin.panelUri;
      if (!targetUri) {
        const discovered = await this.discoverPlugin(id);
        plugin = findPlugin(id);
        targetUri = discovered.plugin.panelUri;
      }
      if (!targetUri) {
        throw new SessionPluginError(`插件「${plugin.name}」无可视化面板（仅支持对话调用工具）`, { status: 404, code: 'NO_PANEL' });
      }
      const client = getClient(plugin);
      const readResult = await client.request('resources/read', { uri: targetUri });
      const contents = Array.isArray(readResult?.contents) ? readResult.contents : [];
      const first = contents[0];
      let rawHtml = '';
      if (typeof first?.text === 'string') {
        rawHtml = first.text;
      } else if (typeof first?.blob === 'string') {
        if (first.blob.length > Math.ceil(MAX_PANEL_HTML_BYTES * 4 / 3) + 16) {
          throw new SessionPluginError('插件面板内容超过 1MB 安全上限，已拒绝加载', { status: 502, code: 'PANEL_TOO_LARGE' });
        }
        rawHtml = Buffer.from(first.blob, 'base64').toString('utf8');
      }
      if (!rawHtml) {
        throw new SessionPluginError('插件未返回可展示的面板 HTML 内容', { status: 502, code: 'EMPTY_PANEL' });
      }
      if (Buffer.byteLength(rawHtml, 'utf8') > MAX_PANEL_HTML_BYTES) {
        throw new SessionPluginError('插件面板内容超过 1MB 安全上限，已拒绝加载', { status: 502, code: 'PANEL_TOO_LARGE' });
      }
      const html = scrubKnownSecretsOnly(rawHtml, secrets);
      const mimeType = String(first?.mimeType || 'text/html;profile=mcp-app');
      const baseMime = mimeType.split(';')[0].trim().toLowerCase();
      if (baseMime !== 'text/html') {
        throw new SessionPluginError(`插件面板仅支持 text/html 类型，拒绝：${mimeType}`, { status: 502, code: 'UNSUPPORTED_PANEL_MIME' });
      }
      const cached = discoveredCache.get(id);
      return {
        plugin: toPublicPlugin(plugin),
        uri: targetUri,
        mimeType,
        html,
        tools: (cached?.tools || []).map(t => ({ name: String(t?.name || ''), description: String(t?.description || '') })),
      };
    },

    createPanelFrameTicket(pluginId, { uri, mimeType, html }, deviceId = null) {
      const latest = findPlugin(pluginId);
      if (!latest.enabled) {
        throw new SessionPluginError(`插件「${latest.name}」当前已停用，无法签发面板凭证`, { status: 400, code: 'PLUGIN_DISABLED' });
      }
      pruneTickets();
      const token = randomBytes(24).toString('hex');
      frameTickets.set(token, {
        pluginId,
        deviceId,
        uri,
        mimeType,
        html: scrubKnownSecretsOnly(html, secrets),
        exp: Date.now() + FRAME_TICKET_TTL_MS,
      });
      return {
        token,
        frameUrl: `/api/session-plugins/${encodeURIComponent(pluginId)}/panel-frame?token=${encodeURIComponent(token)}`,
      };
    },

    redeemPanelFrameTicket(pluginId, token, deviceId = null) {
      const key = String(token || '').trim();
      if (!key) return null;
      const entry = frameTickets.get(key) || null;
      if (!entry || entry.deviceId !== deviceId) return null;
      frameTickets.delete(key);
      if (entry.pluginId !== pluginId || entry.exp <= Date.now()) return null;
      return entry;
    },

    async callTool(id, { name, arguments: args = {} } = {}, { panelOnly = false } = {}) {
      const plugin = findPlugin(id);
      if (!plugin.enabled) {
        throw new SessionPluginError(`插件「${plugin.name}」当前已停用`, { status: 400, code: 'PLUGIN_DISABLED' });
      }
      const toolName = String(name || '').trim();
      if (!toolName || toolName.length > 200) {
        throw new SessionPluginError('缺少有效的工具名称（name）');
      }
      if (args !== null && args !== undefined && (typeof args !== 'object' || Array.isArray(args))) {
        throw new SessionPluginError('工具参数（arguments）必须是 JSON 对象');
      }
      if (panelOnly && !plugin.panelUri) {
        throw new SessionPluginError('此插件没有可用面板', { status: 403, code: 'NO_PANEL' });
      }
      const client = getClient(plugin);
      if (panelOnly) {
        const { tools } = await client.request('tools/list', {});
        const allowed = Array.isArray(tools) && tools.some(tool => {
          const ui = tool?._meta?.ui;
          const uri = ui?.resourceUri ?? tool?._meta?.['ui/resourceUri'];
          return tool?.name === toolName && (!uri || uri === plugin.panelUri)
            && (!Array.isArray(ui?.visibility) || ui.visibility.includes('app'));
        });
        const latest = findPlugin(id);
        if (!allowed || !latest.enabled || latest.updatedAt !== plugin.updatedAt) {
          throw new SessionPluginError('工具未授权给此插件面板', { status: 403, code: 'PLUGIN_TOOL_NOT_ALLOWED' });
        }
      }
      const result = await client.request('tools/call', { name: toolName, arguments: args || {} });
      return scrubKnownSecretsDeep(result, secrets);
    },

    async reconnectPlugin(id) {
      findPlugin(id);
      closeClient(id);
      return this.discoverPlugin(id);
    },

    /**
     * 优雅回收：关闭全部 MCP 客户端、可靠停止 billion-context 代理子进程后再摘除 exit 兜底。
     * 幂等且复用同一次回收 promise，保证 dispose() 与 close() 并发调用都等到子进程退出。
     */
    async close() {
      if (bcClosePromise) return bcClosePromise;
      bcClosePromise = (async () => {
        for (const id of [...clients.keys()]) closeClient(id);
        frameTickets.clear();
        discoveredCache.clear();
        // 先置关闭位：预热/接线核心在 close 之后再也不会启动或收养代理（零孤儿进程）
        bcClosed = true;
        await Promise.all([...bcRelays].map(wiring => wiring.close()));
        if (bcProxyManager) {
          const manager = bcProxyManager;
          bcProxyManager = null;
          try { await manager.stop(); } catch { /* 回收失败不阻断关闭 */ }
        }
        // 等 manager.stop() 彻底回收子进程后再摘除 exit 兜底：若宿主提前 process.exit(0)，exit 钩子仍能同步 SIGKILL
        detachBcExitFallback();
      })();
      return bcClosePromise;
    },

    dispose() {
      for (const id of [...clients.keys()]) closeClient(id);
      frameTickets.clear();
      // 代理子进程回收经 close() 异步兜底；exit 同步兜底保留至 stop() 完成，零孤儿
      void Promise.resolve(this.close()).catch(() => {});
    },
  };
}
