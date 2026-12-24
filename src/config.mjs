import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultWhisperPath, DEFAULT_WHISPER_MODEL } from './whisper-transcribe.mjs';
import { DEFAULT_PROJECTS_ROOT } from './project-create.mjs';
import { withStateLockAsync } from './detour.mjs';
import { normalizeTrustedWritePaths } from './session-permission.mjs';

// 调度会话全局上限：默认 6、允许 1–12。缺失/非法/越界都回退 6 并告警，绝不因配置错误阻止启动。
export const DEFAULT_MAX_SESSIONS = 6;
export const MIN_SESSIONS = 1;
export const MAX_SESSIONS_UPPER_BOUND = 12;

export class ConfigWriteError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function readSessionCloseoutSetting(root) {
  const file = path.join(root, 'config.json');
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new ConfigWriteError(`读不到 ${file}：${error.message}`, 500); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConfigWriteError(`${file} 内容不是对象`, 500);
  if (parsed.sessionCloseoutEnabled === undefined) return true;
  if (typeof parsed.sessionCloseoutEnabled !== 'boolean') throw new ConfigWriteError('会话收口自检配置无效', 500);
  return parsed.sessionCloseoutEnabled;
}

export async function saveSessionCloseoutSetting(config, value, deps = {}) {
  if (typeof value !== 'boolean') throw new ConfigWriteError('会话收口自检设置必须为布尔值');
  const file = path.join(config.root, 'config.json');
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const saved = await withStateLockAsync(config, async () => {
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { throw new ConfigWriteError(`读不到 ${file}：${error.message}`, 500); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConfigWriteError(`${file} 内容不是对象`, 500);
    try {
      writeFileSync(temp, JSON.stringify({ ...parsed, sessionCloseoutEnabled: value }, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, file);
    } catch (error) { throw new ConfigWriteError(`保存会话收口自检设置失败：${error.message}`, 500); }
    finally { try { unlinkSync(temp); } catch { /* 临时文件已替换或不存在 */ } }
    return value;
  });
  // 本地持久化先成功，再在状态锁外联动 Hub 规则；Hub 不可达只记日志待启动对账补偿。
  try {
    const { syncSessionCloseoutRule } = await import('./session-closeout.mjs');
    await syncSessionCloseoutRule(config, value, deps);
  } catch (error) {
    console.error(`[config] 会话收口规则联动失败（本地设置已保存，待对账补偿）：${error.message}`);
  }
  return saved;
}

export function maxSessionsIssue(value) {
  if (value === undefined || value === null || value === '') return '未配置，使用默认值';
  if (typeof value !== 'number' || !Number.isInteger(value)) return '不是整数';
  if (value < MIN_SESSIONS || value > MAX_SESSIONS_UPPER_BOUND) return `值 ${value} 越界（允许 ${MIN_SESSIONS}–${MAX_SESSIONS_UPPER_BOUND}）`;
  return null;
}

export function resolveMaxSessions(value, issue = maxSessionsIssue(value)) {
  if (!issue) return value;
  console.warn(`[config] maxSessions ${issue}，回退为 ${DEFAULT_MAX_SESSIONS}（允许 ${MIN_SESSIONS}–${MAX_SESSIONS_UPPER_BOUND}）`);
  return DEFAULT_MAX_SESSIONS;
}

// 调度会话上限的对外形态：当前值（运行中管理器优先）、默认值与上下限同源下发，网页与 App 共用。
export function sessionLimitPayload(config) {
  return {
    maxSessions: config.schedulingSessions?.maxSessions ?? config.maxSessions ?? DEFAULT_MAX_SESSIONS,
    default: DEFAULT_MAX_SESSIONS,
    min: MIN_SESSIONS,
    max: MAX_SESSIONS_UPPER_BOUND,
    warning: config.maxSessionsWarning || null,
  };
}

// 表单输入可能是整数字符串；其余非整数一律按非法值拒绝，不做静默取整。返回 { value } 或 { error }。
export function parseMaxSessionsValue(value) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return { error: '请填写最大会话数' };
  const numeric = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  const issue = maxSessionsIssue(numeric);
  return issue ? { error: `最大会话数${issue}` } : { value: numeric };
}

// 管理后台的独立设置在状态锁内合并，避免覆盖其他配置。
export async function saveMaxSessions(config, value) {
  const issue = maxSessionsIssue(value);
  if (issue) throw new ConfigWriteError(`最大会话数${issue}`);
  return saveConfigField(config, 'maxSessions', value, '最大会话数');
}

export async function saveProjectLocalOnly(config, value) {
  if (typeof value !== 'boolean') throw new ConfigWriteError('仅本地 Git 设置必须为布尔值');
  return saveConfigField(config, 'projectLocalOnly', value, '项目创建设置');
}

async function saveConfigField(config, field, value, label) {
  const file = path.join(config.root, 'config.json');
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  return withStateLockAsync(config, async () => {
    let parsed;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { throw new ConfigWriteError(`读不到 ${file}：${error.message}`, 500); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConfigWriteError(`${file} 内容不是对象`, 500);
    try {
      writeFileSync(temp, JSON.stringify({ ...parsed, [field]: value }, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, file);
    } catch (error) {
      throw new ConfigWriteError(`保存${label}失败：${error.message}`, 500);
    } finally {
      try { unlinkSync(temp); } catch { /* 已成功 rename 或从未创建 */ }
    }
    return value;
  });
}

// 公网域名（Cloudflare Tunnel）：单个小写 DNS 主机名，无端口/路径/通配/协议。缺省为 null；非法值告警回退 null，不阻断启动。
const PUBLIC_HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
export function resolvePublicHost(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && PUBLIC_HOST_PATTERN.test(value)) return value;
  console.warn('[config] publicHost 非法（需单个小写域名，无端口/路径/通配），已忽略，仅接受本机地址');
  return null;
}

// 新建项目的根目录：config.json 的 projectsRoot（须为绝对路径）覆盖默认值；非法值告警回退默认，不阻断启动。
export function resolveProjectsRoot(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_PROJECTS_ROOT;
  if (typeof value === 'string' && path.isAbsolute(value)) return path.resolve(value);
  console.warn(`[config] projectsRoot 需为绝对路径，已回退为 ${DEFAULT_PROJECTS_ROOT}`);
  return DEFAULT_PROJECTS_ROOT;
}

// 华为 Push Kit 凭据：只读运行目录 config.json 的 huaweiPush.{clientId,clientSecret}，缺一则整体停用（返回 null）。
// 端点可覆盖（测试/私有网关），但必须是 https 或本机 http。
export function resolveHuaweiPush(value) {
  if (!value || typeof value !== 'object') return null;
  const clientId = typeof value.clientId === 'string' ? value.clientId.trim() : '';
  const clientSecret = typeof value.clientSecret === 'string' ? value.clientSecret.trim() : '';
  if (!clientId || !clientSecret) return null;
  const endpoint = (raw, fallback) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try { const u = new URL(raw); if (u.protocol === 'https:' || ['127.0.0.1', 'localhost'].includes(u.hostname)) return raw.replace(/\/$/, ''); } catch { /* 回退默认 */ }
    console.warn('[config] huaweiPush 端点非法，已回退默认');
    return fallback;
  };
  return {
    clientId, clientSecret,
    appId: typeof value.appId === 'string' && value.appId.trim() ? value.appId.trim() : clientId,
    tokenUrl: endpoint(value.tokenUrl, 'https://oauth-login.cloud.huawei.com/oauth2/v3/token'),
    apiBase: endpoint(value.apiBase, 'https://push-api.cloud.huawei.com'),
  };
}

// 运行目录 huawei-push.json 兜底：P4 交付物按 oauthClientId/oauthClientSecret 字段落盘，
// 与 config.json 内嵌 huaweiPush.{clientId,clientSecret} 字段名不同；内嵌缺失时从这里映射。
// 文件缺失/损坏一律返回 null（推送整体停用、界面如实标注），绝不抛错阻断控制台启动。
export function resolveHuaweiPushFile(root) {
  try {
    const raw = JSON.parse(readFileSync(path.join(root, 'huawei-push.json'), 'utf8'));
    return resolveHuaweiPush({
      clientId: raw?.oauthClientId ?? raw?.clientId,
      clientSecret: raw?.oauthClientSecret ?? raw?.clientSecret,
      appId: raw?.appId, tokenUrl: raw?.tokenUrl, apiBase: raw?.apiBase,
    });
  } catch { return null; }
}

// 受信写入目录：config.json 的 trustedWritePaths（字符串数组，绝对路径或 ~/ 开头，整段 `*` 匹配一层目录）。
// 缺省用默认（知识库与 Claude 记忆目录）；显式 [] 表示不信任任何目录；类型非法告警回退默认；非绝对路径条目丢弃。
// 规范化逻辑与运行路径共用 session-permission.mjs 的同一实现（权限裁定每次现读 config.json，见 trustedWritePathsFromConfig）。
export function resolveTrustedWritePaths(value, home = process.env.HOME) {
  return normalizeTrustedWritePaths(value, home);
}

// 推送来源显示名（如「笔记本」）：config.json 的 consoleName，可选；去控制字符、限 60 字，缺省 null（分发器回退主机名）。
export function resolveConsoleName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
  return name || null;
}

export function loadConsoleConfig(root = process.env.AGENT_AUTOLOOP_HOME) {
  if (!root) throw new Error('请设置 AGENT_AUTOLOOP_HOME 为试点数据目录');
  const file = path.join(root, 'config.json');
  let config;
  try { config = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { throw new Error(`读不到 ${file}：${error.message}`); }
  if (!config.url || !config.owner) throw new Error(`${file} 缺少中台地址或本人密钥`);
  const hubUrl = new URL(config.url);
  if (!['http:', 'https:'].includes(hubUrl.protocol)) throw new Error('中台地址只支持 HTTP 或 HTTPS');
  const projectsRoot = resolveProjectsRoot(config.projectsRoot);
  const configuredRoots = Array.isArray(config.projectRoots) ? config.projectRoots.filter(item => typeof item === 'string' && item.trim()) : [];
  const environmentRoots = (process.env.AUTOLOOP_PROJECT_ROOTS || '').split(/[,:]/).map(item => item.trim()).filter(Boolean);
  const projectRoots = [];
  const seenRoots = new Set();
  for (const item of [...configuredRoots, ...environmentRoots]) {
    const canonical = path.resolve(item);
    if (!seenRoots.has(canonical)) { seenRoots.add(canonical); projectRoots.push(canonical); }
  }
  // 新建项目的根目录必须在项目发现范围内，创建后才会自动出现在项目列表。
  if (!seenRoots.has(projectsRoot)) projectRoots.push(projectsRoot);
  const maxSessionsIssueText = maxSessionsIssue(config.maxSessions);
  return {
    root,
    hubUrl: hubUrl.toString().replace(/\/$/, ''),
    ownerKey: config.owner,
    // 调度会话全局上限（1–12）：越界回退 6 + 告警；告警原因透出给控制台如实展示。
    maxSessions: resolveMaxSessions(config.maxSessions, maxSessionsIssueText),
    maxSessionsWarning: maxSessionsIssueText,
    // 本机 worker 的并发容量：只用于把排队原因说准（容量满 / 同一会话或规则串行），不参与调度裁定。
    // 与中台 worker 同读 config.json.worker.capacity；缺失或非法给 null，界面不编造数字。
    workerCapacity: Number.isSafeInteger(config.worker?.capacity) && config.worker.capacity > 0 ? config.worker.capacity : null,
    // 事件 API 用 source 密钥认证；缺失时保持 null，由调用处 fail closed，绝不回退 owner 密钥。
    sourceKey: typeof config.source?.key === 'string' && config.source.key ? config.source.key : null,
    sourceName: typeof config.source?.name === 'string' && config.source.name ? config.source.name : null,
    rulesFile: path.join(root, 'rules.json'),
    cliPath: path.join(root, 'app', 'bin', 'agent-autoloop.ts'),
    publicHost: resolvePublicHost(config.publicHost),
    host: '127.0.0.1',
    port: Number(process.env.AUTOLOOP_CONSOLE_PORT || 0),
    // 语音转写：本机 whisper CLI 路径与模型。config.json 的 whisper.path 覆盖优先级最高；
    // 未配置时按 AUTOLOOP_WHISPER_PATH 环境变量 → PATH 探测解析，可能为 null（转写不可用，走 503 降级）。
    whisper: {
      path: typeof config.whisper?.path === 'string' && config.whisper.path ? config.whisper.path : defaultWhisperPath(),
      model: typeof config.whisper?.model === 'string' && config.whisper.model ? config.whisper.model : DEFAULT_WHISPER_MODEL,
    },
    projectsRoot,
    projectRoots,
    projectLocalOnly: config.projectLocalOnly === true,
    huaweiPush: resolveHuaweiPush(config.huaweiPush) ?? resolveHuaweiPushFile(root),
    consoleName: resolveConsoleName(config.consoleName),
    trustedWritePaths: resolveTrustedWritePaths(config.trustedWritePaths),
  };
}
