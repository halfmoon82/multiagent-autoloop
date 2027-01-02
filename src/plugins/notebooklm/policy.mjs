// NotebookLM 插件的纯策略与私有设置读写：不触碰 plugins.json，不引入外部依赖。
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const CONSENT_VERSION = 1;
export const CAPABILITIES = ['sourceQa', 'fastResearch', 'deepResearch', 'studioMindmap', 'studioReport'];
export const CAPABILITY_LABELS = {
  sourceQa: '多来源导入与引用问答',
  fastResearch: 'Fast Research 自动找资料',
  deepResearch: 'Deep Research 后台深度研究',
  studioMindmap: 'Studio 思维导图',
  studioReport: 'Studio 研究报告',
};
export const LOGIN_STATUSES = ['unknown', 'ok', 'login_required', 'expired'];
export const DEFAULT_DATA_DIR = path.join(homedir(), '.local', 'share', 'nomoto-notebooklm');

const SAFE_FILE_EXTS = new Set([
  '.pdf', '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.html', '.htm', '.xml',
  '.doc', '.docx', '.ppt', '.pptx', '.epub',
  '.mp3', '.mp4', '.wav', '.m4a', '.ogg', '.flac', '.aac',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);
const FORBIDDEN_FILE_NAMES = new Set(['.env', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials', 'cookies']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'music.youtube.com']);

export class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
  }
}

export function resolveDataDir(env = process.env) {
  const raw = String(env.NOTEBOOKLM_DATA_DIR || '').trim();
  return path.resolve(raw || DEFAULT_DATA_DIR);
}

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export function atomicWriteFile(file, content, mode = 0o600) {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* 已 rename */ }
  }
}

export function defaultSettings() {
  return {
    schema: 1,
    consentGiven: false,
    consentAt: null,
    consentVersion: CONSENT_VERSION,
    capabilities: Object.fromEntries(CAPABILITIES.map(key => [key, true])),
    loginStatus: 'unknown',
    loginPro: false,
  };
}

export function loadSettings(dataDir) {
  const base = defaultSettings();
  const file = path.join(dataDir, 'settings.json');
  if (!existsSync(file)) return base;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const out = {
      ...base,
      consentGiven: raw?.consentGiven === true,
      consentAt: typeof raw?.consentAt === 'string' ? raw.consentAt : null,
      consentVersion: CONSENT_VERSION,
      capabilities: { ...base.capabilities },
      loginStatus: LOGIN_STATUSES.includes(raw?.loginStatus) ? raw.loginStatus : 'unknown',
      loginPro: raw?.loginPro === true,
    };
    for (const key of CAPABILITIES) {
      if (typeof raw?.capabilities?.[key] === 'boolean') out.capabilities[key] = raw.capabilities[key];
    }
    return out;
  } catch {
    return base;
  }
}

export function saveSettings(dataDir, settings) {
  ensurePrivateDir(dataDir);
  const clean = {
    schema: 1,
    consentGiven: settings.consentGiven === true,
    consentAt: settings.consentGiven ? (settings.consentAt || new Date().toISOString()) : null,
    consentVersion: CONSENT_VERSION,
    capabilities: Object.fromEntries(CAPABILITIES.map(key => [key, settings.capabilities?.[key] === true])),
    loginStatus: LOGIN_STATUSES.includes(settings.loginStatus) ? settings.loginStatus : 'unknown',
    loginPro: settings.loginPro === true,
  };
  atomicWriteFile(path.join(dataDir, 'settings.json'), JSON.stringify(clean, null, 2) + '\n', 0o600);
  return clean;
}

export function requireConsent(settings) {
  if (!settings || settings.consentGiven !== true) {
    throw new PolicyError('CONSENT_REQUIRED', '请先在 NotebookLM 插件面板阅读并勾选知情同意风险说明，再使用研究能力。');
  }
}

export function requireCapability(settings, capability) {
  requireConsent(settings);
  if (!CAPABILITIES.includes(capability) || settings.capabilities?.[capability] !== true) {
    const label = CAPABILITY_LABELS[capability] || capability;
    throw new PolicyError('CAPABILITY_DISABLED', `「${label}」已在 NotebookLM 插件面板关闭；请勿重试该能力，可告知用户或经用户同意改用已开启的能力。`);
  }
}

export function assertSafeSourceInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PolicyError('INVALID_SOURCE', '来源必须是对象。');
  }
  const type = String(input.type || '').trim();
  const value = typeof input.value === 'string' ? input.value.trim() : '';
  if (!['url', 'youtube', 'text', 'file'].includes(type)) {
    throw new PolicyError('INVALID_SOURCE', `不支持的来源类型：${type || '(空)'}`);
  }
  if (!value) throw new PolicyError('INVALID_SOURCE', '来源内容不能为空。');
  if (type === 'url' || type === 'youtube') {
    let url;
    try { url = new URL(value); } catch { throw new PolicyError('INVALID_SOURCE_URL', '来源链接不是合法 URL。'); }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new PolicyError('UNSAFE_SOURCE', '来源链接只允许 http 或 https 协议。');
    }
    if (url.username || url.password) throw new PolicyError('UNSAFE_SOURCE', '来源链接不能包含账号或密码。');
    if (type === 'youtube' && !YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) {
      throw new PolicyError('INVALID_SOURCE_URL', 'YouTube 来源必须是 youtube.com 或 youtu.be 链接。');
    }
    return { type, value: url.toString() };
  }
  if (type === 'text') {
    if (value.length > 200000) throw new PolicyError('UNSAFE_SOURCE', '单次粘贴文字不能超过 20 万字符，请拆分或改用文件。');
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE\sKEY-----/.test(value)) {
      throw new PolicyError('UNSAFE_SOURCE', '检测到疑似私钥内容，已拒绝上传到 Notebook。');
    }
    return { type, value };
  }
  if (value.includes('\0') || !path.isAbsolute(value)) {
    throw new PolicyError('INVALID_SOURCE_FILE', '本机文件路径必须是绝对路径。');
  }
  const lowerBase = path.basename(value).toLowerCase();
  const ext = path.extname(lowerBase);
  if (FORBIDDEN_FILE_NAMES.has(lowerBase) || lowerBase.startsWith('.env') || !SAFE_FILE_EXTS.has(ext) || ['.key', '.pem', '.p12', '.p8', '.pfx'].includes(ext)) {
    throw new PolicyError('UNSAFE_SOURCE', `不允许上传该类型文件（${ext || lowerBase}）；仅支持常见文档、文本、音频与图片，且拒绝密钥/凭据文件。`);
  }
  let real;
  let st;
  try {
    real = realpathSync(value);
    st = statSync(real);
  } catch {
    throw new PolicyError('INVALID_SOURCE_FILE', '找不到指定的本机文件。');
  }
  const realBase = path.basename(real).toLowerCase();
  if (FORBIDDEN_FILE_NAMES.has(realBase) || realBase.startsWith('.env') || !SAFE_FILE_EXTS.has(path.extname(realBase))) {
    throw new PolicyError('UNSAFE_SOURCE', '文件真实后缀不在允许清单内，已拒绝上传。');
  }
  if (!st.isFile()) throw new PolicyError('INVALID_SOURCE_FILE', '指定路径不是普通文件。');
  if (st.size > 100 * 1024 * 1024) throw new PolicyError('UNSAFE_SOURCE', '单个文件超过 100MB 上限。');
  return { type: 'file', value: real };
}

export function assertNotebookUrl(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  let url;
  try { url = new URL(String(raw).trim()); } catch { throw new PolicyError('INVALID_NOTEBOOK_URL', '笔记本链接不是合法 URL。'); }
  if (url.protocol !== 'https:' || !['notebook.google.com', 'notebooklm.google.com'].includes(url.hostname)) {
    throw new PolicyError('INVALID_NOTEBOOK_URL', '笔记本链接必须是 notebook.google.com 的 https 链接。');
  }
  if (!/^\/notebook\/[0-9a-z-]+/i.test(url.pathname)) {
    throw new PolicyError('INVALID_NOTEBOOK_URL', '笔记本链接必须包含 /notebook/<id> 路径。');
  }
  return url.toString();
}
