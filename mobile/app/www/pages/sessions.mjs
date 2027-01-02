// 会话页：把 sessions / question-group 的只读视图模型接到 App 壳。
// 页面只改 #page-sessions 容器，跨页互调走 ctx.hooks；所有上游文本用 textContent 渲染，不拼接 HTML。
// 视图模型经相对路径 ../src/... 加载（受限静态服务 /mobile/src/）；Node 下不装配 DOM。
import { renderIcons } from '../icons.mjs';
import { copyText, fetchWithTimeout, createInflightGate, attachForegroundResume, OFFLINE_GRACE_MS } from '../shell.mjs';
import { looksLikeDispatchPrompt, DISPATCH_PRESELECT_HINT } from './dispatch-prompt.mjs';
import { t, i18nTable, getLang, onLangChange } from '../i18n.mjs';

const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/sessions/index.mjs');
const loadQuestionModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/question-group/index.mjs');

// 回复复制（网页/App 共用模块，按需加载）：加载失败时退回纯文本气泡。
const loadPassphraseModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/passphrase/index.mjs');
let passphraseModel = null;

const loadAutogrow = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/composer-autogrow/index.mjs');

// 通知接线：点击通知打开具体会话（takePendingSession / open-session），进出详情登记正在看的会话（setActiveSession）。
const loadNotifyModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/notifications/index.mjs');
const OPEN_SESSION_EVENT_NAME = 'autoloop:open-session';
// 队列为空时「立即引导」不可用的提示（设计稿 ② E，与网页 public/views.mjs QUEUE_EMPTY_HINT 同文案）。
export const MOBILE_MISSION_GATE_PREFIX = '【回合末本地门检】';
export function mobileMissionGateKind(text) {
  const value = String(text ?? '').trimStart();
  if (!value.startsWith('【回合末本地门检')) return '';
  return /(停止自动续推|安全停靠|已停靠|停靠在|等待主人拍板|连续自动推进\s*\d+\s*轮仍停)/.test(value) ? 'warn' : 'info';
}

// 走移动端设备鉴权写通道 PUT /api/mobile/sessions/:id/mission（服务端同一 updateMission 合并完整 items / goal）。
export async function putSessionMission(client, sessionId, patch, { fetchImpl } = {}) {
  const base = client?.origin || (typeof location !== 'undefined' ? location.origin : '');
  const url = new URL(`/api/mobile/sessions/${encodeURIComponent(String(sessionId || ''))}/mission`, base);
  const token = typeof client?.tokenStore?.get === 'function' ? await client.tokenStore.get() : null;
  const doFetch = fetchImpl || ((u, init) => globalThis.fetch(u, init));
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(30000) : undefined;
  const response = await doFetch(url.toString(), {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', ...(token ? { 'x-device-token': token } : {}) },
    body: JSON.stringify(patch || {}),
    ...(timeoutSignal ? { signal: timeoutSignal } : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || `主线保存失败（${response.status}）`);
  return payload;
}

// 经移动端只读中继按 id 读取完整会话 mission（摘要投影不带 mission 字段），不另起定时器。
export async function readSessionMission(client, sessionId, { fetchImpl } = {}) {
  const base = client?.origin || (typeof location !== 'undefined' ? location.origin : '');
  const url = new URL('/api/mobile/api/sessions', base);
  url.searchParams.set('id', String(sessionId || ''));
  const token = typeof client?.tokenStore?.get === 'function' ? await client.tokenStore.get() : null;
  const doFetch = fetchImpl || ((u, init) => globalThis.fetch(u, init));
  const response = await doFetch(url.toString(), {
    method: 'GET',
    headers: { 'accept': 'application/json', 'x-console-request': '1', ...(token ? { 'x-device-token': token } : {}) },
  });
  if (!response.ok) return null;
  const payload = await response.json().catch(() => null);
  const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.sessions) ? payload.sessions : []);
  const found = list.find(item => item?.id === sessionId);
  return found ? { mission: found.mission || null, missionSummary: found.missionSummary || null } : null;
}

export const QUEUE_EMPTY_HINT = '队列里没有消息，无需引导';
// 「立即引导」退回队列时的提示（与网页 public/views.mjs steerNotice 同文案）；成功注入不弹提示，转录即可见。
export const STEER_QUEUED_HINT = '当前平台暂不支持运行中引导，这条已置顶，本轮结束后第一个发出。';

export { loadViewModel };

// ---- 列表韧性（2026-12-09 主人：隧道抖动时 App 会话列表消失，要能自动恢复）----
// 两件事：①最近一次成功快照存 localStorage，冷启动/读取失败先显示旧列表（附横幅如实标注），
// 不整表变错误空态；②失败按 3s→30s 退避自动重试，成功复位。纯逻辑导出，Node 边界测试守门。
export const SESSIONS_CACHE_PREFIX = 'autoloop:sessions-cache:v1:';
export const sessionsCacheKey = origin => `${SESSIONS_CACHE_PREFIX}${String(origin || '')}`;

export function readSessionsCache(storage, origin) {
  try {
    const raw = storage?.getItem?.(sessionsCacheKey(origin));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed?.snapshot?.sessions)) return null;
    return { at: typeof parsed.at === 'string' ? parsed.at : '', snapshot: parsed.snapshot };
  } catch { return null; }
}

// 只缓存摘要快照（sessions/archives 摘要数组很小）；失败态（sessions=null）绝不写入，避免旧缓存被空态覆盖。
export function writeSessionsCache(storage, origin, snapshot, now = () => new Date()) {
  if (typeof storage?.setItem !== 'function' || !Array.isArray(snapshot?.sessions)) return false;
  try {
    storage.setItem(sessionsCacheKey(origin), JSON.stringify({
      at: now().toISOString(),
      snapshot: {
        sessions: snapshot.sessions,
        archives: Array.isArray(snapshot.archives) ? snapshot.archives : [],
        currentId: snapshot.currentId || null,
      },
    }));
    return true;
  } catch { return false; } // 隐私模式/配额：缓存只是加速与兜底，写不进不影响主流程
}

// 解除绑定/退出登录时清空全部控制台的会话缓存（标题属于设备授权期数据，授权失效即清）。
export function clearSessionsCaches(storage) {
  try {
    const keys = [];
    for (let i = 0; i < (storage?.length || 0); i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(SESSIONS_CACHE_PREFIX)) keys.push(key);
    }
    keys.forEach(key => storage.removeItem(key));
  } catch { /* 存储不可用时无可清 */ }
}

// 横幅时间用本地时区格式化：缓存 at 是 toISOString（UTC），直接截串在东八区会差 8 小时（审阅 P1-1）。
// 无效日期返回空串，调用方退回「显示上次的列表」。
export function formatCacheTime(at) {
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return '';
  return `${String(parsed.getHours()).padStart(2, '0')}:${String(parsed.getMinutes()).padStart(2, '0')}`;
}

// 失败退避重试：3s 起步翻倍、封顶 30s；pending 期间不重复排期；成功复位。
export function createLoadRetry({ setTimeoutFn = (fn, ms) => setTimeout(fn, ms), clearTimeoutFn = timer => clearTimeout(timer), baseMs = 3000, maxMs = 30000 } = {}) {
  let attempts = 0;
  let timer = null;
  return {
    failure(retry) {
      if (timer) return null;
      const delay = Math.min(maxMs, baseMs * (2 ** attempts));
      attempts += 1;
      timer = setTimeoutFn(() => { timer = null; retry(); }, delay);
      return delay;
    },
    success() { attempts = 0; if (timer) { clearTimeoutFn(timer); timer = null; } },
    cancel() { if (timer) { clearTimeoutFn(timer); timer = null; } },
    pending: () => timer !== null,
    attempts: () => attempts,
  };
}

// ---- 新建项目（app-project-create）：纯逻辑，便于脱离 DOM 测试 ----
// 名称口径与服务端 src/project-create.mjs 的 isProjectName 一致。
export const PROJECT_NAME_PATTERN = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u;
const PROJECT_REMOTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const PROJECT_NAME_MAX = 100;
const validRemoteRepoName = value => PROJECT_REMOTE_PATTERN.test(value) && value.length <= PROJECT_NAME_MAX && !/\.git$/i.test(value);
export const PROJECT_REMOTE_OWNER = 'halfmoon82';
// 设备鉴权写路由：App 经设备令牌访问，不直连需会话头的网页路由；服务端登记该路由前请求会以 404 失败并如实提示。
export const PROJECT_CREATE_PATH = '/api/mobile/projects';
// design:update-check-agents-init 与网页 public/index.html 的 AGENTS.md 选项文案逐字一致（test/mobile-app-project-create.test.mjs 守门）。
export const AGENTS_OPTION_TEXT = Object.freeze({
  label: '按架构规范初始化 AGENTS.md',
  hint: '初始提交里附带 AGENTS.md：项目目标与边界、技术栈与命令、目录边界、AI 工作协议、测试、日志、Git/worktree、发布回滚、安全禁区。使用固定模板，只替换项目名与部署选项。',
  deployLabel: '同意 agent 验证通过后直接部署',
  deployOff: '关闭：AGENTS.md 写明「部署前须主人批准」。',
  deployOn: '开启：AGENTS.md 写明「验证绿后可直接部署；部署后须跑冒烟并保留回滚路径」。',
});

export function validateProjectName(name) {
  const text = String(name ?? '');
  if (!text) return { ok: false, reason: 'empty', message: t('输入名称后预览将创建的路径') };
  if (text.length > PROJECT_NAME_MAX || !PROJECT_NAME_PATTERN.test(text)) {
    return { ok: false, reason: 'invalid', message: t('仅支持字母、数字与中划线，不能以中划线开头结尾（最长 100 个字符）') };
  }
  return { ok: true, reason: null, message: '' };
}

export function previewProjectPaths(name) {
  if (!validateProjectName(name).ok) return null;
  const local = `Projects/${name}`;
  const remote = `github.com/${PROJECT_REMOTE_OWNER}/${name}`;
  return {
    local, remote,
    localText: t('本地：{0}（git init + 初始提交）', local),
    remoteText: t('远端：{0}（私有，origin + 首推）', remote),
  };
}

/**
 * 提交新建（或远端失败后的重试关联）。结局：
 * success / invalid（名称非法）/ local-error（本地失败，未产生变更）/ remote-error（远端失败，本地保留可重试）/ network-error。
 * 不抛异常：界面按结局就地展示。
 */
export async function requestProjectCreate(client, { name, remoteName, visibility, retryRemote = false, retryWiring = false, agentsMd = false, directDeploy = false } = {}, { fetchImpl } = {}) {
  const clean = String(name ?? '').trim();
  const check = validateProjectName(clean);
  if (!check.ok) return { status: 'invalid', message: check.message };
  let token;
  try { token = await client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) return { status: 'network-error', message: t('尚未绑定设备，请重新绑定后再操作') };
  const doFetch = fetchImpl || ((url, init) => globalThis.fetch(url, init));
  let response;
  try {
    response = await doFetch(new URL(PROJECT_CREATE_PATH, client.origin).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token },
      // 子选项依赖父选项：只有 agentsMd 严格为 true 才带 directDeploy；缺省不带字段，与旧请求逐字一致。
      body: JSON.stringify(
        retryWiring
          ? { name: clean, retryWiring: true }
          : {
              name: clean,
              ...(remoteName !== undefined ? { remoteName } : {}),
              ...(visibility !== undefined ? { visibility } : {}),
              ...(retryRemote ? { retryRemote: true } : {}),
              ...(agentsMd === true && !retryRemote ? { agentsMd: true, directDeploy: directDeploy === true } : {}),
            },
      ),
    });
  } catch { return { status: 'network-error', message: t('无法连接控制台，操作未提交，请重试') }; }
  let payload = {};
  try { payload = await response.json(); } catch { /* 非 JSON 响应走通用文案 */ }
  if (response.ok) {
    const project = payload?.project && payload.project.path ? { name: String(payload.project.name || clean), path: String(payload.project.path) } : null;
    if (!project) return { status: 'network-error', message: t('控制台返回的结果不完整，请刷新项目列表确认') };
    return { status: 'success', project, remoteUrl: payload?.remote?.url ? String(payload.remote.url) : null };
  }
  const message = String(payload?.error || t('操作失败（{0}），请重试', response.status));
  if (payload?.kind === 'validation') return { status: 'invalid', message };
  if (payload?.kind === 'wiring') {
    const project = payload.project?.path ? { name: String(payload.project.name || clean), path: String(payload.project.path) } : null;
    return {
      status: 'wiring-error',
      message,
      retryable: payload.retryable !== false,
      project,
      remoteUrl: payload?.remote?.url ? String(payload.remote.url) : null,
    };
  }
  if (payload?.kind === 'remote') {
    const project = payload.project?.path ? { name: String(payload.project.name || clean), path: String(payload.project.path) } : null;
    return { status: 'remote-error', message, retryable: payload.retryable !== false, project };
  }
  if (payload?.kind === 'local') return { status: 'local-error', message, retryable: false };
  return { status: 'network-error', message };
}

// ---- 新建会话单次「模型档位」选择器（2026-12-27 分档重定，与网页 public/app.mjs 同口径） ----
// 调度会话置灰禁选；所选平台未配专家档（xhigh）时禁用 xhigh 项并提示原因；切换平台时同步回退。
// 平台留默认时按 defaultPlatformId 取当前会话类型的默认平台（P2-1）：/api/session-platforms 的 isDefault
// 是 design/normal 并集，用它 find 会拿到排在前面的另一类默认平台，导致专家档误判与提示平台名错误。
export const NEW_SESSION_TIER_OPTIONS = Object.freeze([
  { id: '', label: '默认（跟随管理后台）' },
  { id: 'light', label: '便宜档（light）' },
  { id: 'standard', label: '中档（standard）' },
  { id: 'heavy', label: '高档（heavy）' },
  { id: 'xhigh', label: '专家档（xhigh）' },
]);

// 分类型默认平台 id（P2-1）：与 mobile/src/core/admin.mjs 的 sessionDefaultPlatformId 同口径
// —— 只有 enabled === true 的管理后台配置才认 sessions.<kind>.platform。这里不静态 import 该模块
// （受限静态服务下 Node 侧路径不存在会炸单测），只复刻这三行判定。
function defaultPlatformIdForKind(data, kind = 'normal') {
  if (!data || typeof data !== 'object' || data.enabled !== true) return '';
  return String(data.sessions?.[kind]?.platform ?? '').trim();
}

// 读管理后台配置 GET /api/mobile/admin/platform-models（与写路由同口径：同源 + 控制台请求头 + 设备凭证，
// 见 mobile/src/core/write.mjs 的 admin()）。读取失败返回 null，让档位判定退回旧的 isDefault 口径。
export async function loadAdminPlatformModels(client, { fetchImpl } = {}) {
  if (!client || !client.origin) return null;
  let token;
  try { token = await client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) return null;
  const url = new URL('/api/mobile/admin/platform-models', client.origin);
  const doFetch = fetchImpl || ((target, init) => globalThis.fetch(target, init));
  try {
    const response = await doFetch(url.toString(), { headers: { 'x-console-request': '1', 'x-device-token': token } });
    if (!response || response.ok !== true) return null;
    return await response.json();
  } catch { return null; }
}

export function resolveSessionTierControl({ kind = 'normal', platforms = [], selectedPlatform = '', selectedTier = '', defaultPlatformId = '' } = {}) {
  const validTier = ['light', 'standard', 'heavy', 'xhigh'].includes(selectedTier) ? selectedTier : '';
  if (kind === 'scheduling') {
    return {
      disabled: true,
      selectedTier: '',
      xhighDisabled: true,
      hint: t('调度会话由中台规则按策略自动定档，不支持单次指定档位。'),
      options: NEW_SESSION_TIER_OPTIONS.map(item => ({ ...item, label: t(item.label), disabled: item.id === 'xhigh' })),
    };
  }
  const list = Array.isArray(platforms) ? platforms : [];
  const chosenId = String(selectedPlatform || '').trim();
  // 平台留默认时按会话类型取管理后台默认平台；没配（或取不到）才退回 isDefault 旧口径。
  const fallbackDefaultId = String(defaultPlatformId || '').trim();
  const selected = chosenId
    ? list.find(item => item && item.id === chosenId) || null
    : (fallbackDefaultId
      ? list.find(item => item && item.id === fallbackDefaultId) || null
      : list.find(item => item && item.isDefault) || null);
  const hasXhigh = selected
    ? Boolean(String(selected.tiers?.xhigh || '').trim())
    : (!list.length || list.some(item => Boolean(String(item?.tiers?.xhigh || '').trim())));
  const effectiveTier = !hasXhigh && validTier === 'xhigh' ? '' : validTier;
  const options = NEW_SESSION_TIER_OPTIONS.map(item => {
    if (item.id !== 'xhigh') return { ...item, label: t(item.label), disabled: false };
    return { ...item, label: hasXhigh ? t(item.label) : t('专家档（xhigh · 未配置）'), disabled: !hasXhigh };
  });
  let hint = '';
  if (!hasXhigh) {
    const label = selected ? (selected.name || selected.id) : t('当前默认平台');
    hint = t('{0} 未配置专家档（xhigh），已禁用专家档选项；可在「管理后台 → 平台与模型」中选填。', label);
  } else if (kind === 'design') {
    hint = t('留空按管理后台默认（设计会话默认专家档，未配时回退高档）。');
  }
  return { disabled: false, selectedTier: effectiveTier, xhighDisabled: !hasXhigh, hint, options };
}

// 携带单次显式 tier 创建会话：直连设备鉴权写路由 POST /api/mobile/sessions（未选 tier 时继续走既有 write.createSession）。
export async function requestCreateSessionWithTier(client, { project, prompt, kind, platform, tier, attachments } = {}, { fetchImpl } = {}) {
  const value = String(project ?? '').trim();
  const firstTurn = String(prompt ?? '').trim();
  if (!value || !firstTurn) throw new Error(t('请选择项目并输入首轮提示词'));
  let token;
  try { token = await client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) throw new Error(t('尚未绑定设备，请重新绑定后再操作'));
  const url = new URL('/api/mobile/sessions', client.origin);
  if (url.origin !== new URL(client.origin).origin) throw new Error(t('写操作目标不是当前控制台'));
  const body = { project: value, prompt: firstTurn };
  if (kind) body.kind = String(kind);
  if (platform) body.platform = String(platform);
  if (tier) body.tier = String(tier);
  if (Array.isArray(attachments) && attachments.length) body.attachments = attachments;
  const doFetch = fetchImpl || ((target, init) => globalThis.fetch(target, init));
  let response;
  try {
    response = await doFetch(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token },
      body: JSON.stringify(body),
    });
  } catch { throw new Error(t('无法连接控制台，操作未提交，请重试')); }
  let payload = {};
  try { payload = await response.json(); } catch { /* 非 JSON 响应用通用文案 */ }
  if (!response.ok) throw new Error(String(payload?.error || t('操作失败（{0}），请重试', response.status)));
  return payload;
}

// ---- 继续调度的平台下拉（设计稿 ⑤，与网页 public/views.mjs 同一套） ----
// design:resume-platform-dropdown：「继续调度」旁加平台下拉，留空 = 管理后台平台；选了以选的为准。
// 平台分档只管设计/普通会话；调度会话由中台规则分派执行者，下拉置灰（服务端同样拒绝指定平台）。
export const RESUME_DEFAULT_LABEL = '默认（管理后台设置）';
export function resumePlatformOptions(platforms = [], kind = 'scheduling') {
  const tiered = kind === 'design' || kind === 'normal';
  if (!tiered) return { disabled: true, hint: t('调度会话由中台规则分派执行者，不按平台启动'), options: [{ id: '', label: t('中台规则分派') }] };
  const items = (Array.isArray(platforms) ? platforms : []).filter(item => item && typeof item.id === 'string' && item.id)
    .map(item => ({ id: item.id, label: `${item.name || item.id}${item.defaultModel ? ` · ${item.defaultModel}` : ''}${item.availability === 'unknown' ? t(' · ⚠ 状态未知{0}，可试运行', item.unavailableReason ? t('（{0}）', item.unavailableReason) : '') : ''}` }));
  return { disabled: false, hint: '', options: [{ id: '', label: t(RESUME_DEFAULT_LABEL) }, ...items] };
}

// design:resume-no-fallback：带上所选平台调设备鉴权写路由；失败（分档未开启 / 握手失败）抛出服务端原文，
// 不换平台重试、不回退旧平台。成功返回新会话。
export async function requestResume(client, id, platform = '', { fetchImpl } = {}) {
  const value = String(id ?? '').trim();
  if (!value) throw new Error(t('会话不存在或已失效'));
  let token;
  try { token = await client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) throw new Error(t('尚未绑定设备，请重新绑定后再操作'));
  const url = new URL(`/api/mobile/sessions/${encodeURIComponent(value)}/continue`, client.origin);
  if (url.origin !== new URL(client.origin).origin) throw new Error(t('写操作目标不是当前控制台'));
  const chosen = String(platform ?? '').trim();
  const doFetch = fetchImpl || ((target, init) => globalThis.fetch(target, init));
  let response;
  try {
    response = await doFetch(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token },
      body: JSON.stringify(chosen ? { platform: chosen } : {}),
    });
  } catch { throw new Error(t('无法连接控制台，操作未提交，请重试')); }
  let payload = {};
  try { payload = await response.json(); } catch { /* 非 JSON 响应用通用文案 */ }
  if (!response.ok) throw new Error(String(payload?.error || t('操作失败（{0}），请重试', response.status)));
  return payload;
}

// ---- 会话搜索（app-session-search，设计面 app-session-search）：纯逻辑，便于脱离 DOM 测试 ----
// 口径与网页版 public/views.mjs 的 searchSessions 一致：标题 / 首轮提示词 / 项目名 / 归档摘要（不含完整转录）。
// 设计合同：states results / empty-result；interactions keyword-search / grouped-active-archived / open-archived-result。
export const SEARCH_SCOPE_TEXT = '搜索范围：标题、首轮提示词、项目名、归档摘要（不含完整转录）。';
const flatText = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// 续跑会话的提示词带「【会话续跑】」包装，标题要还原成原任务说明（同口径：src/session-title.mjs，契约测试守门）。
export function originalPromptText(value) {
  let text = String(value ?? '').trim();
  for (let depth = 0; depth < 10 && text.startsWith('【会话续跑】'); depth += 1) {
    const mark = '【首轮调度说明】\n';
    const start = text.indexOf(mark);
    if (start >= 0) {
      const body = text.slice(start + mark.length);
      const end = body.indexOf('\n\n【最近转录】');
      text = (end >= 0 ? body.slice(0, end) : body).trim();
      if (text) continue;
    }
    const firstOwner = /【主人】([^\n]+)/.exec(text);
    return firstOwner ? firstOwner[1].trim() : String(value ?? '').trim();
  }
  return text;
}
const SUMMARY_MAX = 240;
// 与 src/session-archive.mjs 的 archiveSearchSummary 同口径（契约测试守门）：只取存档已有元数据，不遍历全文、不建索引。
export function archiveSearchSummary(record) {
  const hasMessages = Array.isArray(record?.messages);
  if (!hasMessages && record?.searchSummary && typeof record.searchSummary === 'object') {
    const title = (flatText(record.searchSummary.title) || flatText(record?.taskTitle)
      || flatText(originalPromptText(record?.prompt || ''))).slice(0, 120);
    const summary = flatText(record.searchSummary.summary || '').slice(0, SUMMARY_MAX);
    return { title, summary };
  }
  const messages = hasMessages ? record.messages : [];
  const firstUser = messages.find(message => message?.role === 'user' && message.text);
  const lastAgent = [...messages].reverse().find(message => message?.role !== 'user' && message?.text);
  const title = (flatText(record?.searchSummary?.title) || flatText(record?.taskTitle)
    || flatText(originalPromptText(firstUser?.text || record?.prompt || ''))).slice(0, 120);
  const summary = flatText(lastAgent?.text || '').slice(0, SUMMARY_MAX);
  return { title, summary };
}
const searchProjectLabel = raw => {
  const text = String(raw ?? '').trim().replace(/[/\\]+$/, '');
  return text ? (text.split(/[/\\]/).filter(Boolean).pop() || text) : '';
};
const sourcesOf = (fields, needle) => fields
  .filter(([, text]) => flatText(text).toLowerCase().includes(needle)).map(([label]) => label);

/**
 * 在已套用项目筛选的快照上做搜索。返回 null 表示没有关键词（沿用既有列表）。
 * 与类型筛选取交集（进行中/已归档两组都受限），项目筛选由调用方在快照层先行过滤。
 * 归档摘要缺失（原始存档读不到或没有智能体回复）时该条降级为标题/首轮提示词/项目名匹配，并带 degraded 标记。
 */
export function searchSessionList({ query = '', sessions = [], archives = [], rawArchives = [], kind = 'all' } = {}) {
  const needle = flatText(query).toLowerCase();
  if (!needle) return null;
  const rawById = new Map((Array.isArray(rawArchives) ? rawArchives : []).filter(item => item?.id).map(item => [item.id, item]));
  const activeHits = [];
  for (const item of Array.isArray(sessions) ? sessions : []) {
    if (kind !== 'all' && item?.kind !== kind) continue;
    const sources = sourcesOf([['标题', item.title], ['首轮提示词', item.prompt], ['项目名', item.projectLabel || searchProjectLabel(item.project)]], needle);
    if (sources.length) activeHits.push({ item, sources });
  }
  const archivedHits = [];
  for (const item of Array.isArray(archives) ? archives : []) {
    if (kind !== 'all' && item?.kind !== kind) continue;
    const raw = rawById.get(item.id) || null;
    const summary = raw && !raw.summaryError ? archiveSearchSummary(raw) : null;
    const degraded = !summary?.summary;
    const sources = sourcesOf([
      ['标题', summary?.title || item.title],
      ['首轮提示词', raw?.prompt],
      ['项目名', item.projectLabel || searchProjectLabel(item.project)],
      ['归档摘要', summary?.summary],
    ], needle);
    if (sources.length) archivedHits.push({ item, sources, degraded, excerpt: sources.includes('归档摘要') ? summary.summary : '' });
  }
  return { query: needle, active: activeHits, archived: archivedHits, total: activeHits.length + archivedHits.length };
}

// 命中高亮切片：命中段 hit=true，其余普通；渲染方用 <mark> 与文本节点，不拼 HTML。
export function highlightParts(text, query) {
  const value = String(text ?? '');
  if (!value) return [];
  const needle = String(query ?? '').toLowerCase();
  if (!needle) return [{ text: value, hit: false }];
  const lower = value.toLowerCase();
  const parts = [];
  let from = 0;
  for (let index = lower.indexOf(needle, from); index !== -1; index = lower.indexOf(needle, from)) {
    if (index > from) parts.push({ text: value.slice(from, index), hit: false });
    parts.push({ text: value.slice(index, index + needle.length), hit: true });
    from = index + needle.length;
  }
  if (from < value.length) parts.push({ text: value.slice(from), hit: false });
  return parts;
}

const CONTEXT_KEY = 'nomoto-sessions-context';

const node = (tag, { className, text, attrs = {} } = {}, children = []) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  for (const child of children) if (child) element.appendChild(child);
  return element;
};

// 设计会话产品决策卡（设计稿 ⑨，与网页同文案）：待决 / 已选定 / 不合格退回三态，沿用会话内「需要您确认」卡样式。
// design:decision-pick-option 每个选项一颗「选这个」，点选即记录并回写设计会话；选定后只显示结果，不可再改。
export const DECISION_REJECTED_TEXT = '这张卡不合格，已退回设计会话重写，不会展示给你';
const decisionStamp = value => {
  const time = Date.parse(String(value ?? ''));
  if (!Number.isFinite(time)) return '';
  const d = new Date(time); const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export function decisionCardNodes(session, onPick, drafts = new Map()) {
  const nodes = [];
  for (const decision of Array.isArray(session?.decisions) ? session.decisions : []) {
    if (!decision || typeof decision.id !== 'string') continue;
    const title = node('strong', { className: 'sessions-permission-title', text: decision.question || '' });
    if (decision.status === 'chosen' && decision.chosen) {
      nodes.push(node('details', { className: 'sessions-permission-card sessions-decision-card chosen', attrs: { 'data-decision': decision.id } }, [
        node('summary', { text: t('已选择 · 查看决策') }),
        title,
        node('div', { className: 'sessions-decision-banner ok', text: t('已选：{0} · {1} · {2}', decision.chosen.option, decision.chosen.by || t('主人'), decisionStamp(decision.chosen.at)) }),
      ]));
      continue;
    }
    const options = (Array.isArray(decision.options) ? decision.options : []).map(option => {
      const pick = node('button', { type: 'button', className: `sessions-design-btn${option.recommended ? ' primary' : ''}`, text: t('选这个'), attrs: { 'data-action': 'decision-pick', 'data-option': option.label } });
      pick.addEventListener('click', event => { event?.stopPropagation?.(); onPick?.(decision.id, option.label, pick); });
      return node('div', { className: 'sessions-decision-option' }, [
        node('span', { className: 'sessions-decision-text' }, [
          node('b', { text: `${option.label}${option.recommended ? t('（推荐）') : ''}` }),
          node('span', { text: t('收益：{0}', option.benefit) }),
          node('span', { text: t('代价：{0}', option.cost) }),
        ]),
        pick,
      ]);
    });
    const input = node('textarea', { attrs: { placeholder: t('写下你的决定'), maxlength: '4000', 'aria-label': t('我有其他想法') } });
    input.value = drafts.get(decision.id) || '';
    input.addEventListener('input', () => drafts.set(decision.id, input.value));
    const submit = node('button', { type: 'button', className: 'sessions-design-btn primary', text: t('提交想法') });
    submit.addEventListener('click', event => { event?.stopPropagation?.(); const value = input.value.trim(); if (value) onPick?.(decision.id, value, submit, true); });
    nodes.push(node('div', { className: 'sessions-permission-card sessions-decision-card', attrs: { role: 'alert', 'data-decision': decision.id } }, [
      title,
      decision.impact ? node('p', { className: 'sessions-permission-reason', text: decision.impact }) : null,
      node('div', { className: 'sessions-decision-options' }, options),
      decision.reason ? node('p', { className: 'sessions-decision-reason', text: t('推荐理由：{0}', decision.reason) }) : null,
      node('div', { className: 'sessions-decision-other' }, [node('strong', { text: t('我有其他想法') }), input, submit]),
    ]));
  }
  for (const reject of Array.isArray(session?.decisionRejects) ? session.decisionRejects : []) {
    nodes.push(node('div', { className: 'sessions-decision-banner bad', text: t(DECISION_REJECTED_TEXT), attrs: { 'data-decision-rejected': String(reject?.id ?? '') } }));
  }
  return nodes;
}
const decisionKeyOf = entry => JSON.stringify([(entry?.decisions || []).map(item => `${item.id}:${item.status}`), (entry?.decisionRejects || []).map(item => item.id),
  entry?.upgrade ? `${entry.upgrade.status}:${entry.upgrade.error || ''}` : '', entry?.closeoutAsk ? `${entry.closeoutAsk.status}:${entry.closeoutAsk.error || ''}` : '',
  entry?.designChallenge ? `${entry.designChallenge.status}:${entry.designChallenge.ready}:${entry.designChallenge.phase || ''}:${entry.designChallenge.wishDigest || ''}:${entry.designChallenge.round || 0}` : '',
  entry?.designDispatch ? `${entry.designDispatch.status}:${entry.designDispatch.ready}:${entry.designDispatch.planId || ''}:${entry.designDispatch.existingRunId || ''}:${entry.designDispatch.deliveryPending ? 1 : 0}:${entry.designDispatch.planDigest || ''}:${entry.designDispatch.targetSessionId || ''}:${entry.designDispatch.reason || ''}` : '']);

// 新建页默认态提示（设计稿 ①，与网页同文案）。
// design:newsession-attach —— 新建会话与会话内 composer 共用的附件读取与多选口径（单个 5MB、合计 30MB，与网页一致）。
export function readAttachmentFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t('无法读取附件 {0}', file.name)));
    reader.onload = () => resolve({ name: file.name, type: file.type || 'application/octet-stream', size: file.size, dataBase64: String(reader.result).split(',')[1] || '' });
    reader.readAsDataURL(file);
  });
}
export async function collectAttachmentFiles({ files, pending, read = readAttachmentFile }) {
  const problems = [];
  let total = pending.reduce((sum, item) => sum + (item.size || 0), 0);
  for (const file of files) {
    if (file.size > 5 * 1024 * 1024) { problems.push(t('{0} 超过 5MB，未添加；其他附件不受影响', file.name)); continue; }
    // 合计上限与服务端 MAX_ATTACHMENT_TOTAL_BYTES 同口径（30MB）：只跳过让合计越界的这个文件。
    if (total + file.size > 30 * 1024 * 1024) { problems.push(t('{0} 加入后附件合计超过 30MB，未添加；其他附件不受影响', file.name)); continue; }
    try { pending.push(await read(file)); total += file.size; }
    catch (error) { problems.push(t('{0}，未添加；其他附件不受影响', error?.message || t('无法读取附件 {0}', file.name))); }
  }
  return problems;
}

export const NEW_SESSION_DEFAULT_HINT = '默认普通会话。需要从完整 PRD 开始的大项目，会话里会建议你改开设计会话。';

// 「建议改开设计会话」卡（设计稿 ②，与网页同文案）。
// design:upgrade-card-suggest 普通会话首轮按 S1 建议升级时出卡：评分行 + 理由 + 「开设计会话」「留在本会话」。
// design:upgrade-stay 选定后只显示结果、不再有按钮；留在本会话后不再就此提醒。新建失败如实显示原因，卡仍可再选。
export const UPGRADE_TEXT = i18nTable({
  title: '建议改开设计会话',
  open: '开设计会话', stay: '留在本会话',
  choseDesign: '已选：开设计会话',
  choseStay: '已选：留在本会话。本会话不再就此提醒。',
  closed: '已新建设计会话，并带上了本会话的摘要。本会话已自动关闭，转录保留在归档里。',
  closePending: '已新建设计会话。本会话还在运行一轮，不会被打断，这一轮结束后自动关闭。',
  failed: reason => t('没能新建设计会话：{0}。本会话保持不变，不会关闭。', reason),
});
// design:closeout-ask-close-card 收口汇报全部处理完后的「收口已完成，是否关闭本会话」卡（与网页同文案）。
// design:closeout-ask-close-keep 选保留后卡收起；design:closeout-ask-close-no-auto 关闭只由主人点出。
export const CLOSEOUT_ASK_TEXT = i18nTable({
  title: '收口已完成，是否关闭本会话',
  close: '关闭会话', confirmClose: '确认关闭', keep: '保留',
  failed: reason => t('没能关闭会话：{0}。卡片保持待选，你可以稍后再点。', reason),
});
export function closeoutAskNodes(ask, onChoose) {
  if (!ask || typeof ask !== 'object' || ask.status !== 'pending') return [];
  const close = node('button', { type: 'button', className: 'sessions-design-btn primary', text: CLOSEOUT_ASK_TEXT.close, attrs: { 'data-action': 'closeout-close' } });
  const keep = node('button', { type: 'button', className: 'sessions-design-btn', text: CLOSEOUT_ASK_TEXT.keep, attrs: { 'data-action': 'closeout-keep' } });
  // 关闭会话需二次确认：第一次点只把按钮改成「确认关闭」，再点一次才提交。
  let closeArmed = false;
  close.addEventListener('click', event => {
    event?.stopPropagation?.();
    if (!closeArmed) { closeArmed = true; close.textContent = CLOSEOUT_ASK_TEXT.confirmClose; close.dataset.confirm = '1'; return; }
    onChoose?.('closeout-close');
  });
  keep.addEventListener('click', event => { event?.stopPropagation?.(); onChoose?.('closeout-keep'); });
  const nodes = [node('div', { className: 'sessions-permission-card sessions-closeout-ask-card', attrs: { role: 'alert', 'data-closeout-ask': 'pending' } }, [
    node('strong', { className: 'sessions-permission-title', text: CLOSEOUT_ASK_TEXT.title }),
    node('div', { className: 'sessions-permission-actions' }, [close, keep]),
  ])];
  if (ask.error) nodes.push(node('div', { className: 'sessions-decision-banner bad', text: CLOSEOUT_ASK_TEXT.failed(String(ask.error).replace(/[。.]+$/, '')) }));
  return nodes;
}
export function upgradeCardNodes(upgrade, onChoose) {
  if (!upgrade || typeof upgrade !== 'object') return [];
  const title = node('strong', { className: 'sessions-permission-title', text: UPGRADE_TEXT.title });
  if (upgrade.status === 'design' || upgrade.status === 'stay') {
    return [node('div', { className: 'sessions-permission-card sessions-upgrade-card chosen', attrs: { 'data-upgrade': upgrade.status } }, [
      title, node('p', { className: 'sessions-permission-reason', text: upgrade.status === 'design' ? UPGRADE_TEXT.choseDesign : UPGRADE_TEXT.choseStay }),
    ])];
  }
  const open = node('button', { type: 'button', className: 'sessions-design-btn primary', text: UPGRADE_TEXT.open, attrs: { 'data-action': 'upgrade-design' } });
  const stay = node('button', { type: 'button', className: 'sessions-design-btn', text: UPGRADE_TEXT.stay, attrs: { 'data-action': 'upgrade-stay' } });
  open.addEventListener('click', event => { event?.stopPropagation?.(); onChoose?.('design'); });
  stay.addEventListener('click', event => { event?.stopPropagation?.(); onChoose?.('stay'); });
  const nodes = [node('div', { className: 'sessions-permission-card sessions-upgrade-card', attrs: { role: 'alert', 'data-upgrade': 'pending' } }, [
    title,
    node('p', { className: 'sessions-permission-reason', text: t('S1：{0} → 建议设计会话', upgrade.score) }),
    upgrade.reason ? node('p', { className: 'sessions-permission-reason', text: t('理由：{0}', upgrade.reason) }) : null,
    node('div', { className: 'sessions-permission-actions' }, [open, stay]),
  ])];
  if (upgrade.error) nodes.push(node('div', { className: 'sessions-decision-banner bad', text: UPGRADE_TEXT.failed(String(upgrade.error).replace(/[。.]+$/, '')) }));
  return nodes;
}

/** 页面挂载点。ctx 含 client / state / hooks。 */
export function mount(ctx) {
  if (typeof document === 'undefined') return;
  const host = document.getElementById('page-sessions');
  if (!host) return;

  const modelPromise = Promise.all([loadViewModel(), loadQuestionModel()]);
  const notifyPromise = loadNotifyModel().catch(() => null);
  // 正在看的会话：只有会话页可见且停在详情时才算，其余一律清空（切 Tab、返回列表、进设置页）。
  const syncActiveSession = () => {
    const id = !host.hidden && state.view === 'detail' ? state.detailSessionId : null;
    void notifyPromise.then(nmodel => { nmodel?.setActiveSession?.(window, id); });
  };
  // 自动长高模块与视图模型并行加载；到位前输入框保持 CSS 最小高度，到位后统一接管。
  let autogrow = null;
  const growers = [];
  // 主区高度：详情页以消息+输入栏所在视图为准，其余取可视视口。
  const mainHeight = () => (typeof window.visualViewport?.height === 'number' ? window.visualViewport.height : window.innerHeight);
  const grow = (el, options = {}) => {
    if (!autogrow || !el) return;
    growers.push(autogrow.attachAutogrow(el, { getMainHeight: mainHeight, ...options }));
  };
  const regrow = () => { for (const item of growers) item.refresh(); };
  const growLater = (el, options) => { void loadAutogrow().then(module => { autogrow = module; grow(el, options); }); };
  let smodel = null;
  let qmodel = null;
  let reader = null;
  let write = null;
  let reload = () => {};
  // 列表韧性：最近一次读取成功的快照（含冷启动时从本地缓存水合的），读取失败时顶上去显示；
  // 失败按退避自动重试，成功复位。connBanner 只清自己挂的横幅，不动其他流程的提示。
  let lastGood = null;
  let connBanner = false;
  const loadRetry = createLoadRetry();
  const cacheStorage = (() => { try { return window.localStorage; } catch { return null; } })();
  // 离线计时统一（PRD R1）：列表读取连续失败满约 15 秒才挂连接横幅，期间保留旧列表静默重试；任何一次成功清零。
  let connFailingSince = null;
  let connPendingText = '';
  let connGraceTimer = null;
  const showConnBanner = text => {
    if (connFailingSince === null) connFailingSince = Date.now();
    const remaining = OFFLINE_GRACE_MS - (Date.now() - connFailingSince);
    if (remaining > 0) {
      connPendingText = text;
      if (connGraceTimer === null) {
        connGraceTimer = setTimeout(() => {
          connGraceTimer = null;
          if (connFailingSince !== null && connPendingText) { connBanner = true; showBanner(connPendingText); }
        }, remaining);
      }
      return;
    }
    connBanner = true;
    showBanner(text);
  };
  const clearConnBanner = () => {
    connFailingSince = null;
    connPendingText = '';
    if (connGraceTimer !== null) { clearTimeout(connGraceTimer); connGraceTimer = null; }
    if (connBanner) { connBanner = false; showBanner(''); }
  };
  const scheduleLoadRetry = () => loadRetry.failure(() => {
    // 与自动刷新同一 guard：左滑/手势进行中不整表重建，顺延到下一拍。
    if (state.view === 'list' && typeof listInteractionBusy === 'function' && listInteractionBusy()) { scheduleLoadRetry(); return; }
    void load({ quiet: true });
  });
  let pendingOpener = null;
  const questionComposingSet = new Set();
  let questionPressTarget = null;
  document.addEventListener('compositionstart', event => { if (event?.target) questionComposingSet.add(event.target); }, true);
  document.addEventListener('compositionend', event => { if (event?.target) questionComposingSet.delete(event.target); }, true);
  document.addEventListener('pointerdown', event => { questionPressTarget = event?.target || null; }, true);
  document.addEventListener('pointerup', () => { questionPressTarget = null; }, true);
  document.addEventListener('pointercancel', () => { questionPressTarget = null; }, true);
  document.addEventListener('pointerleave', event => { if (!event?.relatedTarget) questionPressTarget = null; }, true);
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', () => { questionPressTarget = null; questionComposingSet.clear(); });
  }
  const hasQuestionLiveInteraction = cardEl => {
    if (!cardEl) return false;
    if (cardEl.querySelector?.('[data-inline-prompt]')) return true;
    if (ctx.hooks?.isVoiceActive?.(cardEl)) return true;
    for (const target of questionComposingSet) {
      if (target === cardEl || cardEl.contains?.(target)) return true;
    }
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && (active === cardEl || cardEl.contains?.(active))) {
      const tag = String(active.tagName || active.tag || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || active.isContentEditable) return true;
    }
    if (questionPressTarget && (questionPressTarget === cardEl || cardEl.contains?.(questionPressTarget))) return true;
    return false;
  };

  const state = {
    kind: 'all', query: '', search: null, archivedExpanded: false, error: '',
    view: 'list', session: null, group: null, messages: [],
    follow: true, listScroll: 0, promptExpanded: false,
    drafts: { composer: '', question: '' }, respondingSince: 0,
    projects: [], cards: [], newPrompt: '', selectedKind: null, kindPicked: false, platforms: [], selectedPlatform: '', selectedTier: '', permissionKey: '',
    adminPlatformModels: null, // 管理后台配置快照（P2-1 分类型默认平台），null = 尚未取到，按旧 isDefault 口径
    list: null, rawArchives: [], menuText: '',
  };

  // 切页/旋转后恢复草稿、滚动与进度；仅存纯数据，不写凭据。
  try {
    const saved = JSON.parse(typeof sessionStorage !== 'undefined' ? (sessionStorage.getItem(CONTEXT_KEY) || 'null') : 'null');
    if (saved && typeof saved === 'object') {
      state.kind = saved.kind || 'all';
      state.query = saved.query || '';
      state.archivedExpanded = saved.archivedExpanded === true;
      state.listScroll = Number(saved.listScroll) || 0;
      state.drafts = { composer: String(saved.drafts?.composer || ''), question: String(saved.drafts?.question || '') };
      state.savedGroup = saved.group || null;
      state.savedSessionId = saved.sessionId || null;
    }
  } catch { /* 存储损坏时按初态处理，不阻断页面 */ }

  const saveContext = () => {
    try {
      if (typeof sessionStorage === 'undefined') return;
      const payload = {
        kind: state.kind, query: state.query, archivedExpanded: state.archivedExpanded,
        listScroll: state.listScroll,
        drafts: state.drafts, sessionId: state.session?.id || null,
        group: qmodel && state.group ? qmodel.snapshotGroup(state.group) : null,
      };
      sessionStorage.setItem(CONTEXT_KEY, JSON.stringify(payload));
    } catch { /* 隐私模式下不可用也不影响使用 */ }
  };

  // ---- 固定骨架：后续只更新内部节点，不整块重建 ----
  const banner = node('div', { className: 'sessions-banner', attrs: { hidden: '' } }, [
    node('span', { className: 'sessions-banner-text' }),
  ]);
  const bannerRetry = node('button', { type: 'button', className: 'sessions-retry', text: t('重试') });
  bannerRetry.addEventListener('click', () => { void reload(); });
  banner.appendChild(bannerRetry);

  // 头部「＋」：纯图标，打开新建项目 bottom sheet（aria-label/title 均为「新建项目」）。
  // 「管理项目」只在顶部全局入口出现（project-filter），会话页不再重复放。
  const projectCreateBtn = node('button', {
    type: 'button', className: 'sessions-project-create-btn icon-btn',
    attrs: { 'aria-label': t('新建项目'), title: t('新建项目'), 'data-action': 'new-project' },
  }, [node('span', { attrs: { 'data-icon': 'plus', 'aria-hidden': 'true' } })]);
  const heading = node('div', { className: 'page-heading sessions-heading' }, [
    node('p', { className: 'eyebrow', text: 'SESSIONS' }),
    node('h1', { className: 'page-title', text: t('会话管理') }),
    node('p', { className: 'page-subtitle', text: t('对话、调度与 PRD 设计，各就其位。') }),
    projectCreateBtn,
  ]);
  const newButton = node('button', { type: 'button', className: 'sessions-new-btn primary-btn full-btn', text: t('＋ 新建会话') });
  const searchInput = node('input', {
    className: 'sessions-search',
    attrs: { type: 'search', placeholder: t('搜索会话'), 'aria-label': t('搜索会话') },
  });
  const searchRow = node('div', { className: 'sessions-search-box search-box' }, [
    node('span', { className: 'search-icon', attrs: { 'data-icon': 'search', 'aria-hidden': 'true' } }),
    searchInput,
  ]);
  const filters = node('div', { className: 'sessions-filters filter-rail' });
  const currentBox = node('div', { className: 'sessions-current' });
  const listBox = node('div', { className: 'sessions-items' });
  const archivedToggle = node('button', { type: 'button', className: 'sessions-archived-toggle' });
  const archivedBox = node('div', { className: 'sessions-archived-list', attrs: { hidden: '' } });
  const listView = node('section', { className: 'sessions-view', attrs: { 'data-view': 'list' } }, [
    heading, newButton, searchRow, filters, currentBox, listBox, archivedToggle, archivedBox,
  ]);

  const detailTitleText = node('span', { className: 'sessions-detail-title-text' });
  const detailTitle = node('button', { className: 'sessions-detail-title', attrs: { type: 'button', 'aria-expanded': 'false', 'aria-haspopup': 'dialog' } }, [detailTitleText]);
  const titleDialogText = node('p');
  const titleDialogClose = node('button', { type: 'button', text: getLang() === 'zh' ? '关闭' : t('关闭对话框') });
  const titleDialog = node('dialog', { className: 'sessions-title-dialog', attrs: { 'aria-label': t('完整会话标题') } }, [titleDialogText, titleDialogClose]);
  detailTitle.addEventListener('click', () => {
    titleDialogText.textContent = detailTitleText.textContent;
    titleDialog.showModal();
    detailTitle.setAttribute('aria-expanded', 'true');
  });
  titleDialogClose.addEventListener('click', () => titleDialog.close());
  titleDialog.addEventListener('close', () => detailTitle.setAttribute('aria-expanded', 'false'));
  const titleReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let titleAnimation = null;
  let titleMeasurement = '';
  const measureTitle = () => {
    const width = detailTitle.clientWidth;
    const textWidth = detailTitleText.scrollWidth;
    const key = JSON.stringify([detailTitleText.textContent, width, textWidth, titleReducedMotion.matches]);
    if (key === titleMeasurement) return;
    titleMeasurement = key;
    titleAnimation?.cancel();
    titleAnimation = null;
    const overflow = textWidth - width;
    const scrolling = width > 0 && overflow > 1 && !titleReducedMotion.matches;
    detailTitle.classList.toggle('is-scrolling', scrolling);
    if (!scrolling) return;
    // Leave the last glyph before the 18px fade; each end rests for 1.5s at a fixed 24px/s.
    const distance = overflow + 18;
    const duration = distance / 24 * 1000 + 3000;
    const pause = 1500 / duration;
    titleAnimation = detailTitleText.animate([
      { transform: 'translateX(0px)', offset: 0 },
      { transform: 'translateX(0px)', offset: pause },
      { transform: `translateX(-${distance}px)`, offset: 1 - pause },
      { transform: `translateX(-${distance}px)`, offset: 1 },
    ], { duration, iterations: Infinity, easing: 'linear' });
  };
  const titleObserver = new ResizeObserver(measureTitle);
  titleObserver.observe(detailTitle);
  titleObserver.observe(detailTitleText);
  titleReducedMotion.addEventListener('change', measureTitle);
  const setDetailTitle = text => {
    if (detailTitleText.textContent !== text) {
      detailTitleText.textContent = text;
      if (titleDialog.open) titleDialogText.textContent = text;
    }
    measureTitle();
  };
  const detailMeta = node('span', { className: 'sessions-detail-meta' });
  const detailPrompt = node('button', { type: 'button', className: 'sessions-detail-prompt', attrs: { hidden: '' } });
  const artifactsLabel = node('span', { text: t('产物') });
  const artifactsBtn = node('button', { type: 'button', className: 'sessions-artifacts-btn' }, [
    node('span', { attrs: { 'data-icon': 'file', 'aria-hidden': 'true' } }),
    artifactsLabel,
  ]);
  const pluginEntry = node('button', { className: 'sessions-plugin-entry', text: '🔌', attrs: { type: 'button', 'aria-label': t('会话插件'), title: t('会话插件'), hidden: '' } });
  const detailBack = node('button', { type: 'button', className: 'sessions-back icon-btn', attrs: { 'aria-label': t('返回会话列表') } }, [
    node('span', { attrs: { 'data-icon': 'back', 'aria-hidden': 'true' } }),
  ]);
  const detailHero = node('div', { className: 'sessions-detail-hero' }, [
    detailBack,
    node('div', { className: 'sessions-detail-title-block' }, [detailTitle, detailMeta]),
    artifactsBtn, pluginEntry,
  ]);
  const detailContextText = node('span', { className: 'sessions-context-text' });
  const detailContext = node('div', { className: 'sessions-context-bar' }, [detailContextText]);
  const infoToggle = node('button', { type: 'button', className: 'sessions-info-toggle', text: t('会话详情'), attrs: { 'aria-expanded': 'false' } });
  const queueToggle = node('button', { type: 'button', className: 'sessions-queue-toggle', attrs: { 'aria-expanded': 'false' } });
  const missionToggle = node('button', { type: 'button', className: 'sessions-mission-toggle mission-drawer-trigger', text: '主线 (0/0) ▾', attrs: { type: 'button', 'aria-expanded': 'false', 'data-mission-action': 'toggle-drawer' } });
  const sessionTools = node('div', { className: 'sessions-tools' }, [infoToggle, queueToggle, missionToggle]);
  const infoPanel = node('div', { className: 'sessions-info-panel', attrs: { hidden: '' } }, [detailPrompt]);
  const queuePanel = node('div', { className: 'sessions-queue-panel', attrs: { hidden: '' } });
  const missionPanel = node('div', { className: 'sessions-mission-panel', attrs: { hidden: '', 'data-mission-panel': '' } });
  const pendingStrip = node('button', { type: 'button', className: 'sessions-pending-strip', attrs: { hidden: '' } });
  pendingStrip.addEventListener('click', () => { questionBox.scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  const questionBox = node('div', { className: 'sessions-question' });
  // 另一处已办结（幂等成功）的轻提示：独立于 questionBox（卡组清空时它会隐藏）。
  const cardNoticeEl = node('p', { className: 'hint', attrs: { role: 'status', 'data-card-handled-notice': '', hidden: '' } });
  // 消息区：详情页 flex 列中唯一的滚动区（flex:1; min-height:0; overflow:auto），顶部与输入栏不随消息流滚走。
  const messageWindow = node('div', { className: 'sessions-message-window' });
  // design:composer-status-line —— 状态行（设计稿 ② B，与网页同源同义）：只剩一行变化的小字
  // （最近活动 + 已运行时长），无胶囊、无圆点、无「正在运行」字样；空闲整行隐藏。
  // 字段同一响应里的 busy/status、turnStartedAt（已运行时长）、activity（工具调用带标题）。
  // 固定节点、只改文本：每秒轮询刷新时长（忙时 1 秒一拍），不重建按钮或消息。
  // 「正在运行」只留给读屏（role=status 播报完整语义），视觉上不出现胶囊与字样。
  const runStatusPill = node('span', { className: 'sessions-sr-only sessions-run-pill' });
  const runStatusActivity = node('span', { className: 'sessions-run-activity', attrs: { hidden: '' } });
  const runStatusElapsed = node('span', { className: 'sessions-run-elapsed', attrs: { hidden: '' } });
  const runStatus = node('div', { className: 'sessions-run-status', attrs: { role: 'status', 'data-run-status': 'idle', hidden: '' } }, [
    runStatusPill, runStatusActivity, runStatusElapsed,
  ]);
  const backBottom = node('button', { type: 'button', className: 'sessions-back-bottom', text: t('回到底部 ↓'), attrs: { hidden: '' } });
  const composerInput = node('textarea', {
    className: 'sessions-composer-input',
    attrs: { rows: '2', placeholder: t('继续补充，或使用语音…'), 'aria-label': t('输入回答或消息'), enterkeyhint: 'send' },
  });
  const micBtn = node('button', { type: 'button', className: 'sessions-mic mic-btn', attrs: { 'aria-label': t('语音输入'), hidden: '' } }, [
    node('span', { attrs: { 'data-icon': 'mic', 'aria-hidden': 'true' } }),
  ]);
  const composerSend = node('button', { type: 'button', className: 'sessions-send send-btn', attrs: { disabled: '', 'aria-label': t('发送') } }, [
    node('span', { attrs: { 'data-icon': 'send', 'aria-hidden': 'true' } }),
  ]);
  // 打断（设计稿 ② G/H，与网页同一套）：输入为空 = 纯停止；有内容 = 停止当前轮并立即发送。
  const steerBtn = node('button', { type: 'button', className: 'sessions-steer-btn', text: t('打断'), attrs: { hidden: '', title: t('输入为空：只停止当前轮；有内容：停止并立即发送'), 'aria-label': t('打断') } });
  // 运行中发送键变「排队」（设计稿 ② B）：本轮结束后自动发送。
  const sendQueueLabel = node('span', { className: 'sessions-send-label', text: t('排队'), attrs: { hidden: '' } });
  composerSend.appendChild(sendQueueLabel);
  // 运行中的发送口径说明只留给读屏，不再占一行可见文字（设计稿 ② B 只有状态小字一行）。
  const sendMode = node('span', { className: 'sessions-send-mode sessions-sr-only', attrs: { hidden: '' } });
  const attachmentInput = node('input', { className: 'sessions-attachment-input', attrs: { type: 'file', hidden: '', multiple: '', accept: '*/*' } });
  const attachBtn = node('button', { type: 'button', className: 'sessions-attach-btn', attrs: { 'aria-label': t('添加附件'), title: t('可一次多选，单个文件不超过 5MB') } }, [
    node('span', { attrs: { 'data-icon': 'plus', 'aria-hidden': 'true' } }),
    node('span', { className: 'sessions-attach-label', text: t('添加附件') }),
  ]);
  // 待发附件芯片在输入框内、工具行之上自动换行：多少个都完整显示，不被截断（设计稿 ② D）。
  const attachmentList = node('div', { className: 'sessions-attachments' });
  // 上下文圆环（Spec §1.2）：普通/设计会话工具行常驻 24px 紧凑 SVG 圆环，绿/橙/红/灰四态着色；
  // 调度会话（kind=scheduling）严格不渲染——可见性判定在视图模型 buildContextRing，这里只画纯对象。
  const contextRingBtn = node('button', {
    type: 'button', className: 'sessions-context-ring-btn',
    attrs: { 'data-context-ring': '1', 'aria-label': '上下文用量', 'aria-expanded': 'false', 'aria-haspopup': 'dialog', hidden: '' },
  });
  const ringSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ringSvg.setAttribute('viewBox', '0 0 24 24');
  ringSvg.setAttribute('aria-hidden', 'true');
  ringSvg.setAttribute('focusable', 'false');
  const ringTrackEl = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  const ringArcEl = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  for (const [element, className] of [[ringTrackEl, 'sessions-context-ring-track'], [ringArcEl, 'sessions-context-ring-arc']]) {
    element.setAttribute('class', className);
    element.setAttribute('cx', '12'); element.setAttribute('cy', '12'); element.setAttribute('r', '10');
    ringSvg.appendChild(element);
  }
  contextRingBtn.appendChild(ringSvg);
  // 紧凑弹层：绝对定位悬在 composer 上方（.sessions-composer 为定位容器），不遮挡草稿输入框；
  // 点外部/再点圆环/Escape/切换会话收起。所有动态文本一律 textContent。
  const contextUsageText = node('p', { className: 'sessions-context-usage', attrs: { 'data-context-usage': '1' } });
  const contextLevelText = node('p', { className: 'sessions-context-level', attrs: { 'data-context-level': '1' } });
  const contextModeText = node('p', { className: 'sessions-context-mode', attrs: { 'data-context-mode': '1' } });
  const contextHintText = node('p', { className: 'sessions-context-hint', attrs: { role: 'status', 'data-context-hint': '1', hidden: '' } });
  const contextStatusText = node('p', { className: 'sessions-context-status', attrs: { role: 'status', 'data-context-status': '1', hidden: '' } });
  const contextCompactBtn = node('button', { type: 'button', className: 'sessions-context-compact', text: t('手动压缩'), attrs: { 'data-context-compact': '1' } });
  const contextPopover = node('div', {
    className: 'sessions-context-popover',
    attrs: { 'data-context-popover': '1', role: 'group', 'aria-label': t('上下文用量与手动压缩'), hidden: '' },
  }, [contextUsageText, contextLevelText, contextModeText, contextCompactBtn, contextHintText, contextStatusText]);
  // 输入框独占上一行，加号/语音/打断/圆环/发送固定在下方独立工具行：行高恒定，不随输入框增高漂移。
  // 圆环 DOM 顺序严格紧邻发送键左侧（发送键 margin-left:auto 把「圆环+发送」整体推到行尾），
  // 圆环与发送键之间绝不夹其他可见按钮；圆环隐藏（调度会话）时发送键仍靠右。
  const composerTools = node('div', { className: 'sessions-composer-tools' }, [attachBtn, micBtn, steerBtn, contextRingBtn, composerSend]);
  const composerRow = node('div', { className: 'sessions-composer' }, [
    sendMode, composerInput, attachmentList, composerTools, contextPopover,
  ]);
  // 打断成功的一行小字（设计稿 ② G「已停止当前轮」），几秒后自动隐去；失败走红色横幅。
  const composerNote = node('p', { className: 'sessions-composer-note', attrs: { role: 'status', hidden: '' } });
  let composerNoteTimer = null;
  const flashComposerNote = text => {
    composerNote.textContent = text;
    composerNote.hidden = false;
    if (composerNoteTimer) clearTimeout(composerNoteTimer);
    composerNoteTimer = setTimeout(() => { composerNote.hidden = true; composerNote.textContent = ''; }, 3000);
  };
  const queuePreview = node('div', { className: 'sessions-queue-preview', attrs: { hidden: '' } });
  const detailActions = node('div', { className: 'sessions-detail-actions' });
  const detailTop = node('div', { className: 'sessions-detail-top' }, [
    detailActions, detailContext, sessionTools, infoPanel, queuePanel, missionPanel, pendingStrip, cardNoticeEl,
  ]);
  const pluginTabs = {
    chat: node('button', { text: t('对话'), attrs: { type: 'button', 'aria-pressed': 'true' } }),
    plugin: node('button', { text: t('插件'), attrs: { type: 'button', 'aria-pressed': 'false' } }),
  };
  const pluginPager = node('div', { className: 'sessions-plugin-toggle', attrs: { role: 'group', 'aria-label': t('会话页面'), hidden: '' } }, Object.values(pluginTabs));
  detailContext.append(pluginPager);
  const chatPage = node('div', { className: 'sessions-chat-page' }, [
    detailTop, messageWindow, backBottom, queuePreview, attachmentInput, composerNote, composerRow,
  ]);
  const pluginPanel = node('section', { className: 'sessions-plugin-panel', attrs: { 'aria-label': t('插件面板'), hidden: '' } });
  const pluginContextText = node('span', { className: 'sessions-context-text', text: t('插件') });
  const pluginContext = node('div', { className: 'sessions-context-bar sessions-plugin-context' }, [pluginContextText]);
  const pluginPage = node('div', { className: 'sessions-plugin-page' }, [pluginContext, pluginPanel]);
  // 面板模块会替换加载/错误/iframe 内容，页头留在外面；名称取实际 iframe 的标题。
  function renderPluginContext() {
    const name = pluginPanel.querySelector('iframe')?.title;
    pluginContextText.textContent = name ? t('插件 · {0}', name) : t('插件');
  }
  new MutationObserver(renderPluginContext).observe(pluginPanel, { childList: true });
  const pluginTrack = node('div', { className: 'sessions-plugin-track' }, [chatPage, pluginPage]);
  const detailView = node('section', { className: 'sessions-view', attrs: { 'data-view': 'detail', hidden: '' } }, [
    detailHero, pluginTrack,
  ]);

  const archiveBody = node('div', { className: 'sessions-archive-body' });
  const archiveRestore = node('button', { type: 'button', className: 'sessions-restore primary', text: t('继续调度 · 新建会话') });
  const archiveBack = node('button', { type: 'button', className: 'sessions-back', text: t('‹ 会话列表') });
  // 已关闭会话的显式登记产物（DAG 终态报告/交付物）入口：与会话详情「产物」同一产物浏览器，按归档会话 ID 读取。
  const archiveArtifactsLabel = node('span', { text: t('产物') });
  const archiveArtifacts = node('button', { type: 'button', className: 'sessions-artifacts-btn sessions-archive-artifacts', attrs: { hidden: '' } }, [
    node('span', { attrs: { 'data-icon': 'file', 'aria-hidden': 'true' } }),
    archiveArtifactsLabel,
  ]);
  // design:resume-platform-dropdown：「继续调度」旁的平台下拉。
  const archivePlatform = node('select', { className: 'sessions-project-select sessions-resume-platform', attrs: { 'aria-label': t('继续调度的平台') } });
  const archiveResume = node('div', { className: 'sessions-resume-row' }, [archivePlatform, archiveRestore]);
  const archiveView = node('section', { className: 'sessions-view', attrs: { 'data-view': 'archive', hidden: '' } }, [
    archiveBack, archiveArtifacts, archiveBody, archiveResume,
  ]);

  const newProjects = node('select', { className: 'sessions-project-select', attrs: { 'aria-label': t('项目工作区') } });
  const newProjectsBox = node('div', { className: 'sessions-new-project-row' }, [newProjects]);
  const newPrompt = node('textarea', {
    className: 'sessions-new-prompt',
    attrs: { rows: '2', placeholder: t('例如：设计移动端控制台并拆解产品需求…'), 'aria-label': t('首轮提示词') },
  });
  const newMic = node('button', { type: 'button', className: 'sessions-mic sessions-new-mic mic-btn', attrs: { 'aria-label': t('语音输入'), hidden: '' } }, [node('span', { attrs: { 'data-icon': 'mic', 'aria-hidden': 'true' } })]);
  const newPromptRow = node('div', { className: 'sessions-new-prompt-row' }, [newPrompt, newMic]);
  const newKinds = node('div', { className: 'sessions-new-kinds' });
  const newPlatform = node('select', { className: 'sessions-project-select sessions-platform-select', attrs: { 'aria-label': t('会话平台') } });
  const newTier = node('select', { className: 'sessions-project-select sessions-tier-select', attrs: { id: 'sessions-new-tier-select', 'aria-label': t('模型档位'), 'data-new-session-tier': '' } });
  // P2-2 可见标题（设计稿 mobile-new-session-after.jpg）：档位选择器不能只有 aria-label，须有看得见的「模型档位」。
  const newTierLabel = node('label', { className: 'sessions-tier-label', text: t('模型档位'), attrs: { for: 'sessions-new-tier-select', 'data-new-session-tier-label': '' } });
  const newTierHint = node('p', { className: 'hint sessions-tier-hint', attrs: { hidden: '', 'data-new-session-tier-hint': '' } });
  const newTierBox = node('div', { className: 'sessions-tier-field' }, [newTierLabel, newTier, newTierHint]);
  const newRecommend = node('p', { className: 'hint sessions-recommend' });
  // design:newsession-attach 新建会话附件：按钮 + 芯片列表，复用 composer 同款样式与多选口径。
  // 独立 class（sessions-new-*）：与详情 composer 的同名控件区分，浏览器测试与样式互不干扰。
  const newAttachmentInput = node('input', { className: 'sessions-new-attachment-input', attrs: { type: 'file', hidden: '', multiple: '', accept: '*/*' } });
  const newAttachBtn = node('button', { type: 'button', className: 'sessions-new-attach-btn', attrs: { 'aria-label': t('添加附件'), title: t('可一次多选，单个文件不超过 5MB') } }, [
    node('span', { 'aria-hidden': 'true', text: '＋' }),
    node('span', { className: 'sessions-attach-label', text: t('添加附件') }),
  ]);
  const newAttachmentList = node('div', { className: 'sessions-new-attachments sessions-attachments' });
  const newSubmit = node('button', { type: 'button', className: 'primary sessions-new-submit', text: t('创建并发送首轮') });
  const newView = node('section', { className: 'sessions-view', attrs: { 'data-view': 'new', hidden: '' } }, [
    node('button', { type: 'button', className: 'sessions-back', text: t('‹ 会话列表') }),
    node('div', { className: 'page-heading sessions-new-heading' }, [
      node('p', { className: 'eyebrow', text: 'NEW SESSION' }),
      node('h1', { className: 'page-title', text: t('您想做什么？') }),
      node('p', { className: 'page-subtitle', text: t('默认普通会话，您也可以手动选择类型。') }),
    ]),
    newProjectsBox, newPlatform, newTierBox, newPromptRow, newAttachBtn, newAttachmentInput, newAttachmentList, newRecommend, newKinds, newSubmit,
  ]);

  // ---- 新建项目 bottom sheet（固定节点，仅更新内部文本，不整块重建） ----
  const pcStaticText = [];
  const pcText = (tag, className, key, attrs = {}) => {
    const element = node(tag, { className, text: t(key), attrs });
    pcStaticText.push([element, key]);
    return element;
  };
  const pcMask = node('div', { className: 'project-create-mask', attrs: { hidden: '' } });
  const pcName = node('input', { className: 'project-create-input', attrs: { type: 'text', id: 'project-create-name', placeholder: '例如 my-new-tool', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-describedby': 'project-create-preview' } });
  const pcRepoName = node('input', { className: 'project-create-input', attrs: { type: 'text', id: 'project-create-repo-name', placeholder: '例如 my-project', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '100' } });
  const pcPrivate = node('input', { attrs: { type: 'radio', name: 'project-create-visibility', value: 'private', checked: '' } });
  const pcPublic = node('input', { attrs: { type: 'radio', name: 'project-create-visibility', value: 'public' } });
  const pcPreview = node('div', { className: 'project-create-preview', attrs: { id: 'project-create-preview', 'aria-live': 'polite' } });
  const pcLocal = node('p', { className: 'project-create-path' });
  const pcRemote = node('p', { className: 'project-create-path' });
  const pcHint = node('p', { className: 'hint project-create-hint', text: '输入名称后预览将创建的路径' });
  pcPreview.append(pcLocal, pcRemote, pcHint);
  const pcBusy = node('p', { className: 'hint project-create-busy', attrs: { hidden: '', role: 'status' } });
  const pcOk = node('p', { className: 'project-create-msg project-create-ok', attrs: { hidden: '', role: 'status' } });
  const pcErr = node('p', { className: 'project-create-msg project-create-err', attrs: { hidden: '', role: 'alert' } });
  const pcRemoteLink = node('a', { className: 'project-create-link', attrs: { hidden: '', target: '_blank', rel: 'noopener noreferrer' } });
  const pcCancel = node('button', { type: 'button', className: 'project-create-cancel', text: t('取消') });
  const pcAgents = node('input', { attrs: { type: 'checkbox', id: 'project-create-agents' } });
  const pcDeploy = node('input', { attrs: { type: 'checkbox', id: 'project-create-deploy' } });
  const pcDeployHint = node('p', { className: 'hint', text: AGENTS_OPTION_TEXT.deployOff });
  const pcDeployBox = node('div', { className: 'project-create-deploy', attrs: { hidden: '' } }, [
    node('label', { className: 'project-create-check' }, [pcDeploy, pcText('span', '', AGENTS_OPTION_TEXT.deployLabel)]),
    pcDeployHint,
  ]);
  const pcAgentsBox = node('div', { className: 'project-create-agents' }, [
    node('label', { className: 'project-create-check' }, [pcAgents, pcText('span', '', AGENTS_OPTION_TEXT.label)]),
    pcText('p', 'hint', AGENTS_OPTION_TEXT.hint),
    pcDeployBox,
  ]);
  const pcSubmit = node('button', { type: 'button', className: 'primary project-create-submit', text: '创建项目', attrs: { disabled: '' } });
  const pcSheet = node('div', { className: 'project-create-sheet', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '新建项目', hidden: '' } }, [
    pcText('h2', 'project-create-title', '新建项目'),
    pcText('p', 'hint', '创建本地项目并关联 GitHub 仓库。'),
    pcText('label', 'project-create-label', '项目名称', { for: 'project-create-name' }),
    pcName,
    pcText('label', 'project-create-label', 'GitHub 仓库名称', { for: 'project-create-repo-name' }),
    pcRepoName,
    pcText('p', 'hint', '支持英文字母、数字、点、下划线和中划线，须以字母或数字开头且不能以 .git 结尾。'),
    pcText('div', 'project-create-label', '远端仓库可见性'),
    node('div', { className: 'project-create-visibility-row' }, [
      node('label', { className: 'project-create-check' }, [pcPrivate, pcText('span', '', '私有')]),
      node('label', { className: 'project-create-check' }, [pcPublic, pcText('span', '', '公开')]),
    ]),
    pcText('p', 'hint', '公开仓库及其内容可被任何人查看。'),
    pcAgentsBox, pcPreview, pcBusy, pcOk, pcErr, pcRemoteLink,
    node('div', { className: 'project-create-actions' }, [pcCancel, pcSubmit]),
  ]);

  const menuCopy = node('button', { type: 'button', text: t('复制') });
  const menu = node('div', { className: 'sessions-menu', attrs: { hidden: '' } }, [menuCopy]);
  host.replaceChildren(banner, listView, detailView, archiveView, newView, menu, pcMask, pcSheet, titleDialog);
  renderIcons(host);

  const views = { list: listView, detail: detailView, archive: archiveView, new: newView };
  let detailTimer = null;
  // 详情跟随/滚底基于消息窗自身滚动。
  const pageMetrics = () => ({
    scrollTop: messageWindow.scrollTop,
    scrollHeight: messageWindow.scrollHeight,
    clientHeight: messageWindow.clientHeight,
  });
  const scrollToBottom = behavior => messageWindow.scrollTo({ top: messageWindow.scrollHeight, behavior: behavior || 'auto' });

  // 悬浮底部：详情视图高度 = 可视视口（已扣软键盘）减去其顶部偏移，输入栏因此始终贴在键盘上方；
  // visualViewport 不可用时退回 CSS 的 100dvh 兜底。
  // 高度以滚动容器 .content 的可视高度为准，减去详情区在容器内的固定偏移（与当前滚动位置无关）。
  // 此前用 getBoundingClientRect().top：键盘弹出时系统把页面滚动一段，键盘收起的 resize 触发时仍停在滚动后位置，
  // 量到错误的 top，详情区高度算错且不再重算——输入框悬空、顶部「回会话列表」滑不上去（2026-12-03 主人真机反馈）。
  const fitDetail = () => {
    if (state.view !== 'detail') { detailView.style.height = ''; detailView.style.minHeight = ''; messageWindow.style.minHeight = ''; return; }
    const vv = window.visualViewport;
    const scroller = detailView.closest('.content');
    if (!vv || !scroller) { detailView.style.height = ''; detailView.style.minHeight = ''; messageWindow.style.minHeight = ''; return; }
    const offset = detailView.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    // 可用高度是不变量：详情高不得超过滚动容器可用高度，否则外层出现溢出——系统为露出聚焦输入框
    // 会把外层滚下去，顶部标题/产物被滚出视口，而消息窗（overscroll contain）与顶部区自身滚动吃掉
    // 手势拉不回去；关键盘后也可能停在错误高度（2026-12-05 主人真机：键盘+排队消息+立即引导后卡死）。
    // 此前 240px 下限在键盘上弹（典型可用 ~190px）时必然溢出；CSS min-height:15rem 同样压过内联
    // height，拟合时一并清零。空间再小也让详情精确等于可用高度： cramped 但输入栏可达、外层零溢出。
    detailView.style.minHeight = '0';
    detailView.style.height = `${Math.max(0, Math.floor(scroller.clientHeight - Math.max(0, offset)))}px`;
    // 设计基线给消息窗 min-height:12rem（大历史区）；键盘把可用高度压到放不下时它会顶爆视图，
    // 把排队预览与输入栏挤出裁剪区。空间不足（拟合后仍溢出）时内联清零让它让位，恢复后还原。
    messageWindow.style.minHeight = '';
    if (detailView.scrollHeight > detailView.clientHeight + 1) messageWindow.style.minHeight = '0px';
  };
  // 键盘收起后系统给出的视口尺寸会分几次到位：复位滚动并在随后几帧内重新定高，直到稳定。
  let refitTimers = [];
  const refitAfterKeyboard = () => {
    for (const timer of refitTimers) clearTimeout(timer);
    refitTimers = [0, 120, 350].map(delay => setTimeout(() => {
      if (state.view !== 'detail') return;
      const scroller = detailView.closest('.content');
      if (scroller) scroller.scrollTop = 0;
      window.scrollTo(0, 0);
      fitDetail(); regrow();
    }, delay));
  };
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => { fitDetail(); regrow(); refitAfterKeyboard(); });
  }
  window.addEventListener('resize', () => { fitDetail(); regrow(); refitAfterKeyboard(); });
  host.addEventListener('focusout', () => { if (state.view === 'detail') refitAfterKeyboard(); });

  // 页面栈与会话页子视图对齐：栈上最多一条会话页记录，代表当前子视图；回列表即全部出栈。
  // 此前各入口各自 pushView、只有「‹ 会话列表」按钮 popView：新建会话提交、归档恢复、详情内再开会话（通知点开）
  // 等路径回到列表时栈里残留记录，壳的下拉手势在 stack.depth > 0 时一律不武装——
  // 会话列表从此下拉不刷新，只能杀 App（2026-12-03 主人真机反馈）。
  const syncNavStack = (name, navId) => {
    const hooks = ctx.hooks;
    if (typeof hooks?.currentView !== 'function' || typeof hooks.popView !== 'function') return;
    while (hooks.currentView()?.type === 'sessions') hooks.popView();
    if (name !== 'list' && typeof hooks.pushView === 'function') hooks.pushView({ type: 'sessions', view: name, ...(navId ? { id: navId } : {}) });
  };
  let archiveOpenSeq = 0;
  let archiveDisplay = null;
  const showView = (name, { navId = null } = {}) => {
    if (name !== 'detail' && titleDialog.open) titleDialog.close();
    if (name !== 'archive') archiveOpenSeq += 1;
    syncNavStack(name, navId);
    state.view = name;
    sessionPlugins?.enter(name === 'detail' ? navId : null);
    if (name !== 'detail') stopDetailPolling();
    // 详情轮询只更新快照不重绘隐藏的列表；回到列表时按当前类型/搜索/项目筛选重建一次，不显示旧状态。
    if (name === 'list' && state.listStale) { state.listStale = false; applyFilters(); }
    if (name !== 'detail') syncActiveSession();
    for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
    host.classList.toggle('sessions-detail-open', name === 'detail'); // 详情页自己按视口定高，去掉页面底部留白
    if (name === 'detail') { window.scrollTo(0, 0); fitDetail(); }
    if (name === 'detail' && state.follow) scrollToBottom();
    regrow();
  };

  let bannerMessage = '';
  const showBanner = message => {
    bannerMessage = message;
    const text = typeof message === 'function' ? message() : message;
    banner.querySelector('.sessions-banner-text').textContent = String(text || '');
    banner.hidden = !text;
  };

  infoToggle.addEventListener('click', () => {
    infoPanel.hidden = !infoPanel.hidden;
    infoToggle.setAttribute('aria-expanded', String(!infoPanel.hidden));
    if (!infoPanel.hidden) renderPrompt(state.session);
  });
  queueToggle.addEventListener('click', () => {
    queuePanel.hidden = !queuePanel.hidden;
    queueToggle.setAttribute('aria-expanded', String(!queuePanel.hidden));
  });

  // ---- 主线目标抽屉（与网页 session.mission 同源，复用详情轮询节奏同步，无新增定时器） ----
  const missionById = new Map();
  const summaryById = new Map();
  const mobileMissionUi = { sessionId: '', open: false, saving: false };
  let missionFetchInflight = false;
  let lastMissionFetchAt = 0;
  const currentMobileMission = session => {
    const cached = missionById.get(session?.id);
    const remote = session?.mission || null;
    if (!cached) return remote;
    if (!remote) return cached;
    const cachedAt = Date.parse(cached.updatedAt || '');
    const remoteAt = Date.parse(remote.updatedAt || '');
    if (!Number.isNaN(remoteAt) && (Number.isNaN(cachedAt) || remoteAt > cachedAt)) {
      missionById.set(session.id, remote);
      return remote;
    }
    return cached;
  };
  const mobileGateNotice = session => {
    const messages = Array.isArray(session?.messages) ? session.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const kind = mobileMissionGateKind(messages[i]?.text);
      if (kind) return { text: String(messages[i].text), kind };
    }
    return null;
  };

  function renderMissionSection(session) {
    if (!session?.id || !['normal', 'design'].includes(session.kind)) { missionToggle.hidden = true; missionPanel.hidden = true; return; }
    missionToggle.hidden = false;
    if (mobileMissionUi.sessionId !== session.id) {
      mobileMissionUi.sessionId = session.id;
      mobileMissionUi.open = false;
    }
    const mission = currentMobileMission(session);
    const items = Array.isArray(mission?.items) ? mission.items : [];
    const done = items.filter(item => item?.done === true).length;
    const gate = mobileGateNotice(session);
    const hard = gate?.kind === 'warn';
    const open = mobileMissionUi.open;
    missionToggle.textContent = `${t('主线 ({0}/{1})', done, items.length)}${hard && !open ? t(' · 待拍板') : ''}${open ? ' ▴' : ' ▾'}`;
    missionToggle.setAttribute('aria-label', t('展开/收起本会话主线目标抽屉'));
    missionToggle.setAttribute('aria-expanded', String(open));
    missionToggle.classList.toggle('active', open);
    missionToggle.classList.toggle('warn', hard && !open);
    missionPanel.hidden = !open;
    if (!open) { missionPanel.replaceChildren(); return; }
    const active = document.activeElement;
    if (active && active.tagName === 'INPUT' && missionPanel.contains(active)) return;

    missionPanel.classList.toggle('paused-hard', hard);
    missionPanel.replaceChildren();
    const summary = session.missionSummary || summaryById.get(session.id);
    const goalText = mission?.goal ? `${t('主线目标：{0}', mission.goal)}${summary?.historyIncomplete ? t('（历史不完整）') : ''}${summary?.outdated ? t('（等待更新）') : ''}${summary?.status === 'error' ? t('（更新失败）') : ''}`
      : summary?.status === 'error' ? t('自动归纳暂不可用') : t('正在根据会话记录归纳');
    const prText = Array.isArray(mission?.prs) && mission.prs.length ? t('（PR：{0}）', mission.prs.map(p => `#${p.number} ${p.state || '?'}${p.ci ? ' ' + p.ci : ''}`).join(t('、'))) : '';
    missionPanel.appendChild(node('div', { className: 'sessions-mission-goal-line', text: goalText + prText }));
    const listBox = node('div', { className: 'sessions-mission-checklist' });
    for (const item of items) {
      const box = node('input', { className: 'sessions-mission-checkbox', attrs: { type: 'checkbox', 'data-mission-check': String(item.id || '') } });
      box.checked = item?.done === true;
      listBox.appendChild(node('label', { className: `sessions-mission-item mission-check-item${item?.done === true ? ' done' : ''}` }, [
        box, node('span', { text: item?.text || '' }),
      ]));
    }
    missionPanel.appendChild(listBox);

    const authCard = node('div', { className: 'sessions-mission-bound mission-bound-auth' }, [
      node('strong', { text: t('✓ 已获授权可直接推进的范围') }),
      node('div', { className: 'sessions-mission-bound-text', text: mission?.authorizedScope || t('未填写') }),
    ]);
    const ownerCard = node('div', { className: 'sessions-mission-bound mission-bound-owner' }, [
      node('strong', { text: t('⚑ 需主人拍板的边界') }),
      node('div', { className: 'sessions-mission-bound-text', text: mission?.ownerBoundary || t('未填写') }),
    ]);
    missionPanel.appendChild(node('div', { className: 'sessions-mission-bounds' }, [authCard, ownerCard]));
    if (hard) missionPanel.appendChild(node('div', { className: 'sessions-mission-hard-stop', text: t('已停靠等待主人查看：{0}', gate.text) }));
  }

  async function syncMobileMission(sessionId, force = false) {
    if (!sessionId || missionFetchInflight) return;
    if (!force && Date.now() - lastMissionFetchAt < 1500) return;
    missionFetchInflight = true;
    lastMissionFetchAt = Date.now();
    try {
      const result = await readSessionMission(ctx.client, sessionId);
      if (result?.mission) missionById.set(sessionId, result.mission);
      if (result?.missionSummary) summaryById.set(sessionId, result.missionSummary);
      if (state.session?.id === sessionId) renderMissionSection(state.session);
    } catch { /* 轮询同步失败保留下次 */ } finally { missionFetchInflight = false; }
  }

  async function saveMobileMission(patch) {
    const session = state.session;
    if (!session?.id || mobileMissionUi.saving) return false;
    mobileMissionUi.saving = true;
    try {
      const result = await putSessionMission(ctx.client, session.id, patch);
      if (result?.mission) missionById.set(session.id, result.mission);
      if (result?.missionSummary) summaryById.set(session.id, result.missionSummary);
      renderMissionSection(session);
      return true;
    } catch (error) {
      if (patch.autoSummary) summaryById.set(session.id, { status: 'error' });
      showBanner(t('主线保存失败：{0}', error?.message || t('请重试')));
      return false;
    } finally { mobileMissionUi.saving = false; }
  }

  missionToggle.addEventListener('click', () => {
    if (!state.session?.id) return;
    mobileMissionUi.open = !mobileMissionUi.open;
    renderMissionSection(state.session);
    if (mobileMissionUi.open) void syncMobileMission(state.session.id, true);
  });
  missionPanel.addEventListener('change', event => {
    const box = event.target?.closest?.('input[data-mission-check]');
    if (!box || !state.session?.id) return;
    const mission = currentMobileMission(state.session);
    const items = (Array.isArray(mission?.items) ? mission.items : []).map(item => ({
      id: String(item.id || ''), text: String(item.text || ''), done: item.id === box.dataset.missionCheck ? box.checked : item.done === true,
    }));
    void saveMobileMission({ items });
  });

  const goList = () => {
    showView('list');
    saveContext();
  };

  let sessionPlugins;
  void import('../src/features/session-plugins/index.mjs').then(({ mountSessionPlugins }) => {
    sessionPlugins = mountSessionPlugins({
      node, view: detailView, chat: chatPage, pager: pluginPager, tabs: pluginTabs, panel: pluginPanel,
      entry: pluginEntry, getClient: () => ctx.client, isActive: () => !host.hidden && state.view === 'detail',
      onPage: page => {
        (page === 'plugin' ? pluginContext : detailContext).append(pluginPager);
        pluginPage.inert = page !== 'plugin';
        detailBack.setAttribute('aria-label', page === 'plugin' ? '返回对话' : '返回会话列表');
        fitDetail();
        if (page === 'chat') regrow();
      },
      fetchJson: fetchWithTimeout(),
    });
    if (state.view === 'detail') sessionPlugins.enter(state.detailSessionId);
  }).catch(() => { /* 插件模块不可用时继续使用会话 */ });

  // ---- 列表 ----
  // 手指按下未松开时不重建：重建会把按下的按钮换成新节点，click 不触发（决策卡「选这个」点不中）；松开后补渲染。
  let detailPressed = false; let detailRenderDeferred = false;
  const decisionDrafts = new Map();
  let decisionSubmitting = false;
  detailActions.addEventListener('pointerdown', () => {
    detailPressed = true;
    // 按下时才挂一次性全局松手监听（同一函数重复挂会被浏览器去重），不随页面挂载累积
    globalThis.addEventListener?.('pointerup', releaseDetailPress, { capture: true, once: true });
    globalThis.addEventListener?.('pointercancel', releaseDetailPress, { capture: true, once: true });
  });
  const releaseDetailPress = () => {
    if (!detailPressed) return;
    setTimeout(() => { // click 在 pointerup 之后派发，延后一拍再放行重建
      detailPressed = false;
      if (detailRenderDeferred) { detailRenderDeferred = false; renderDetailActions(); }
    }, 0);
  };
  function renderDetailActions() {
    if (detailPressed) { detailRenderDeferred = true; return; }
    const openDecisions = new Set([...detailActions.querySelectorAll('details.chosen[open]')].map(item => item.dataset.decision));
    const row = state.session ? designActionsRow(state.session) : null;
    const drafts = state.session ? (decisionDrafts.get(state.session.id) || new Map()) : new Map();
    if (state.session) decisionDrafts.set(state.session.id, drafts);
    const decisions = state.session ? decisionCardNodes(decisionsFor(state.session.id), (decisionId, option, button, other) => void pickDecision(state.session, decisionId, option, button, other), drafts) : [];
    for (const decision of decisions) if (decision.tagName === 'DETAILS' && openDecisions.has(decision.dataset.decision)) decision.open = true;
    const upgrade = state.session ? upgradeCardNodes(decisionsFor(state.session.id).upgrade, choice => void chooseUpgrade(state.session, choice)) : [];
    const closeoutAsk = state.session ? closeoutAskNodes(decisionsFor(state.session.id).closeoutAsk, choice => void chooseUpgrade(state.session, choice)) : [];
    detailActions.replaceChildren(...(row ? [row] : []), ...permissionCards(state.session), ...decisions, ...upgrade, ...closeoutAsk);
  }
  onLangChange(() => {
    showBanner(bannerMessage);
    micBtn.title = t(micBtn.hidden ? '当前未启用语音输入' : '语音输入');
    newMic.title = micBtn.title;
    pluginTabs.chat.textContent = t('对话');
    pluginTabs.plugin.textContent = t('插件');
    pluginPager.setAttribute('aria-label', t('会话页面'));
    pluginPanel.setAttribute('aria-label', t('插件面板'));
    renderPluginContext();
    titleDialogClose.textContent = getLang() === 'zh' ? '关闭' : t('关闭对话框');
    titleDialog.setAttribute('aria-label', t('完整会话标题'));
    menuCopy.textContent = t('复制');
    if (state.view === 'detail' && state.session) renderDetailActions();
    if (state.view === 'new') renderNewForm();
    if (state.view === 'list') applyFilters();
    if (state.view === 'archive' && state.archiveRecord) renderResumePlatform(state.archiveRecord);
    if (state.view === 'archive' && archiveDisplay) renderArchiveContent(archiveDisplay);
    archiveBack.textContent = t('‹ 会话列表');
    archiveRestore.textContent = t('继续调度 · 新建会话');
    archiveArtifactsLabel.textContent = t('产物');
    artifactsLabel.textContent = t('产物');
    infoToggle.textContent = t('会话详情');
    pluginEntry.setAttribute('aria-label', t('会话插件'));
    pluginEntry.title = t('会话插件');
    detailBack.setAttribute('aria-label', t('返回会话列表'));
    backBottom.textContent = t('回到底部 ↓');
    composerInput.placeholder = t('继续补充，或使用语音…');
    composerInput.setAttribute('aria-label', t('输入回答或消息'));
    micBtn.setAttribute('aria-label', t('语音输入'));
    composerSend.setAttribute('aria-label', t(state.session?.busy ? '排队' : '发送'));
    sendQueueLabel.textContent = t('排队');
    steerBtn.textContent = t('打断');
    steerBtn.setAttribute('aria-label', t('打断'));
    steerBtn.title = t('输入为空：只停止当前轮；有内容：停止并立即发送');
    attachBtn.setAttribute('aria-label', t('添加附件'));
    attachBtn.title = t('可一次多选，单个文件不超过 5MB');
    attachBtn.querySelector('.sessions-attach-label').textContent = t('添加附件');
    contextPopover.setAttribute('aria-label', t('上下文用量与手动压缩'));
    if (state.view === 'detail' && state.session) renderContextRing(state.session);
    if (state.view === 'detail' && state.session) renderRunStatus(state.session);
    if (state.view === 'detail' && state.session) translateQueuePanel(state.session);
    if (state.view === 'detail' && state.session) {
      renderMissionSection(state.session);
      renderDetailContext(state.session);
      renderPrompt(state.session);
      renderAttachments();
      translateMessageLabels();
      translateQuestionLabels();
    }
    if (state.view === 'new') renderNewAttachments();
    heading.querySelector('.page-title').textContent = t('会话管理');
    heading.querySelector('.page-subtitle').textContent = t('对话、调度与 PRD 设计，各就其位。');
    newButton.textContent = t('＋ 新建会话');
    searchInput.placeholder = t('搜索会话');
    searchInput.setAttribute('aria-label', t('搜索会话'));
    bannerRetry.textContent = t('重试');
    archivePlatform.setAttribute('aria-label', t('继续调度的平台'));
    newView.querySelector('.sessions-back').textContent = t('‹ 会话列表');
    newView.querySelector('.page-title').textContent = t('您想做什么？');
    newView.querySelector('.page-subtitle').textContent = t('默认普通会话，您也可以手动选择类型。');
    newProjects.setAttribute('aria-label', t('项目工作区'));
    newPlatform.setAttribute('aria-label', t('会话平台'));
    newPrompt.setAttribute('aria-label', t('首轮提示词'));
    newPrompt.placeholder = t('例如：设计移动端控制台并拆解产品需求…');
    newMic.setAttribute('aria-label', t('语音输入'));
    newAttachBtn.setAttribute('aria-label', t('添加附件'));
    newAttachBtn.title = t('可一次多选，单个文件不超过 5MB');
    newAttachBtn.querySelector('.sessions-attach-label').textContent = t('添加附件');
    newSubmit.textContent = t('创建并发送首轮');
    newTierLabel.textContent = t('模型档位');
    newTier.setAttribute('aria-label', t('模型档位'));
    projectCreateBtn.setAttribute('aria-label', t('新建项目'));
    projectCreateBtn.title = t('新建项目');
    for (const [element, key] of pcStaticText) element.textContent = t(key);
    pcSheet.setAttribute('aria-label', t('新建项目'));
    pcName.placeholder = t('例如 my-new-tool');
    pcRepoName.placeholder = t('例如 my-project');
    pcCancel.textContent = t('取消');
    if (!pc.busy && !pc.retryMode) pcSubmit.textContent = t('创建项目');
    if (!pcSheet.hidden) pcRefresh();
  });

  // 决策卡、设计挑战与一键派发状态：会话投影只放行既定展示字段，这里从同一次会话读取的原始响应里按 id 捕获（不多打请求）。
  const rawDecisions = new Map();
  const dispatchUiMap = new Map();
  const decisionsFor = id => rawDecisions.get(id) || { decisions: [], decisionRejects: [], designChallenge: null, designDispatch: null };
  const captureDecisions = payload => {
    const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.sessions) ? payload.sessions : []);
    rawDecisions.clear();
    for (const item of list) {
      if (item && typeof item.id === 'string' && (Array.isArray(item.decisions) || Array.isArray(item.decisionRejects) || item.upgrade || item.closeoutAsk || item.designChallenge || item.designDispatch)) {
        rawDecisions.set(item.id, {
          decisions: Array.isArray(item.decisions) ? item.decisions : [],
          decisionRejects: Array.isArray(item.decisionRejects) ? item.decisionRejects : [],
          upgrade: item.kind === 'normal' && item.upgrade && typeof item.upgrade === 'object' ? item.upgrade : null,
          closeoutAsk: item.closeoutAsk && typeof item.closeoutAsk === 'object' ? item.closeoutAsk : null,
          designChallenge: item.kind === 'design' && item.designChallenge && typeof item.designChallenge === 'object' ? item.designChallenge : null,
          designDispatch: item.kind === 'design' && item.designDispatch && typeof item.designDispatch === 'object' ? item.designDispatch : null,
        });
      }
    }
  };

  // 包一层会话读取：活跃会话响应成功时从副本里取 decisions，原响应原样交给 reader。
  const withDecisionCapture = ({ fetchImpl }) => ({
    fetchImpl: async (url, init) => {
      const response = await fetchImpl(url, init);
      try {
        if (response?.ok && typeof response.clone === 'function' && new URL(String(url)).pathname === smodel?.SESSION_READ_PATHS?.[0]) captureDecisions(await response.clone().json());
      } catch { /* 解析失败交给 reader 报错 */ }
      return response;
    },
  });

  // design:decision-pick-option App 点决策卡：与网页同一 pickDecision，来源记 App；选后不可再改。
  async function pickDecision(session, decisionId, option, button, other = false) {
    if (!ctx.client?.origin || decisionSubmitting) return;
    decisionSubmitting = true;
    detailActions.querySelectorAll?.('[data-action="decision-pick"]')?.forEach?.(item => { item.disabled = true; });
    if (button) button.disabled = true;
    try {
      const token = await ctx.client.tokenStore.get();
      if (typeof token !== 'string' || !token) throw new Error(t('尚未绑定设备，请重新绑定后再操作'));
      let response;
      try {
        response = await globalThis.fetch(new URL(`/api/mobile/sessions/${encodeURIComponent(session.id)}/decisions/${encodeURIComponent(decisionId)}`, ctx.client.origin).toString(), {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token }, body: JSON.stringify({ option, other }),
        });
      } catch { throw new Error(t('无法连接控制台，操作未提交，请重试')); }
      let payload = {};
      try { payload = await response.json(); } catch { /* 非 JSON 响应用通用文案 */ }
      if (!response.ok) throw new Error(String(payload?.error || t('操作失败（{0}），请重试', response.status)));
      decisionDrafts.get(session.id)?.delete(decisionId);
      if (Array.isArray(payload?.decisions)) rawDecisions.set(session.id, { decisions: payload.decisions, decisionRejects: Array.isArray(payload.decisionRejects) ? payload.decisionRejects : [] });
      state.decisionKey = decisionKeyOf(decisionsFor(session.id));
      ctx.hooks?.haptic?.success?.();
      showBanner('');
      renderDetailActions();
    } catch (error) {
      showBanner(() => t('选择失败：{0}', error?.message || t('请重试')));
      renderDetailActions();
    } finally { decisionSubmitting = false; }
  }

  // design:upgrade-open-design / design:upgrade-stay App 点「建议改开设计会话」卡：与网页同一 upgradeSession，来源记 App。
  // 失败（含 409）如实显示原因，原会话不变、卡仍可再选；开设计会话成功后回列表，原会话按服务端结果关闭或等本轮结束再关。
  async function chooseUpgrade(session, choice) {
    if (!ctx.client?.origin) return;
    detailActions.querySelectorAll?.('[data-action^="upgrade-"],[data-action^="closeout-"]')?.forEach?.(item => { item.disabled = true; });
    try {
      const token = await ctx.client.tokenStore.get();
      if (typeof token !== 'string' || !token) throw new Error(t('尚未绑定设备，请重新绑定后再操作'));
      let response;
      try {
        response = await globalThis.fetch(new URL(`/api/mobile/sessions/${encodeURIComponent(session.id)}/upgrade`, ctx.client.origin).toString(), {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token }, body: JSON.stringify({ choice }),
        });
      } catch { throw new Error(t('无法连接控制台，操作未提交，请重试')); }
      let payload = {};
      try { payload = await response.json(); } catch { /* 非 JSON 响应用通用文案 */ }
      if (!response.ok) {
        const reason = String(payload?.error || t('操作失败（{0}）', response.status));
        const entry = decisionsFor(session.id);
        if (choice.startsWith('closeout-')) { if (entry.closeoutAsk) rawDecisions.set(session.id, { ...entry, closeoutAsk: { ...entry.closeoutAsk, error: reason } }); }
        else if (entry.upgrade) rawDecisions.set(session.id, { ...entry, upgrade: { ...entry.upgrade, error: reason } });
        throw new Error(reason);
      }
      const entry = decisionsFor(session.id);
      if (choice.startsWith('closeout-')) {
        rawDecisions.set(session.id, { ...entry, closeoutAsk: payload?.origin?.closeoutAsk || null });
        state.decisionKey = decisionKeyOf(decisionsFor(session.id));
        ctx.hooks?.haptic?.success?.();
        if (choice === 'closeout-close') { showBanner(() => t('会话已关闭，转录保留在归档里。')); showView('list'); await reload(); return; }
        showBanner(''); renderDetailActions(); return;
      }
      if (payload?.origin?.upgrade) rawDecisions.set(session.id, { ...entry, upgrade: payload.origin.upgrade });
      state.decisionKey = decisionKeyOf(decisionsFor(session.id));
      ctx.hooks?.haptic?.success?.();
      if (choice === 'design' && payload?.session) {
        showBanner(() => payload.originClosed ? UPGRADE_TEXT.closed : payload.closePending ? UPGRADE_TEXT.closePending : t('已新建设计会话，并带上了本会话的摘要。本会话没能自动关闭（{0}），可以手动关闭。', payload.closeError || t('原因未知')));
        showView('list');
        await reload();
        return;
      }
      showBanner('');
      renderDetailActions();
    } catch (error) {
      showBanner(() => t('没能完成：{0}', error?.message || t('请重试')));
      renderDetailActions();
    }
  }

  // 会话内决策卡：需要主人确认的越权请求，与调度会话的决策卡同一交互（不弹原生窗口）。
  function permissionCards(session) {
    return (Array.isArray(session?.pendingPermissions) ? session.pendingPermissions : []).map(request => {
      const detail = request.command || request.title || (request.paths || []).join('\n');
      const reply = (button, choice) => button.addEventListener('click', event => {
        event.stopPropagation();
        void answerPermission(session, request.id, choice, card);
      });
      const allow = node('button', { type: 'button', className: 'sessions-design-btn primary', text: t('允许一次'), attrs: { 'data-action': 'permission-allow' } });
      const always = request.canAlways ? node('button', { type: 'button', className: 'sessions-design-btn', text: t('始终允许'), attrs: { 'data-action': 'permission-always' } }) : null;
      const reject = node('button', { type: 'button', className: 'sessions-design-btn', text: t('拒绝'), attrs: { 'data-action': 'permission-reject' } });
      const card = node('div', { className: 'sessions-permission-card', attrs: { role: 'alert', 'data-permission': request.id } }, [
        node('strong', { className: 'sessions-permission-title', text: t('需要您确认') }),
        node('p', { className: 'sessions-permission-reason', text: request.reason || t('这个操作需要您决定') }),
        detail ? node('pre', { className: 'sessions-permission-detail', text: detail }) : null,
        node('div', { className: 'sessions-permission-actions' }, [allow, always, reject].filter(Boolean)),
      ]);
      reply(allow, 'allow'); if (always) reply(always, 'always'); reply(reject, 'reject');
      return card;
    });
  }

  async function answerPermission(session, requestId, choice, card) {
    if (!write) return;
    card.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      await write.answerPermission(session.id, requestId, choice);
      ctx.hooks?.haptic?.success?.();
      session.pendingPermissions = (session.pendingPermissions || []).filter(item => item.id !== requestId);
      for (const item of state.snapshot?.sessions || []) if (item.id === session.id) item.pendingPermissions = (item.pendingPermissions || []).filter(entry => entry.id !== requestId);
      showBanner('');
      renderDetailActions();
      // 未决权限处理完立即按真实待办口径校准角标；最后一条处理完即归 0，不等下一次推送。
      ctx.hooks?.notify?.refresh?.({ force: true });
    } catch (error) {
      card.querySelectorAll('button').forEach(button => { button.disabled = false; });
      showBanner(() => t('答复失败：{0}', error?.message || t('请重试')));
    }
  }

  // 设计会话顶栏并列按钮：「启动设计挑战」（灰/绿系统判断 + 原因 + 三棒进度）；另一位置按是否已放行二选一显示「确认计划 · 放行落盘」或「派发调度会话」。
  function designActionsRow(session) {
    const entry = decisionsFor(session.id);
    const challenge = entry.designChallenge || session.designChallenge || null;
    const dispatch = entry.designDispatch || session.designDispatch || null;
    const enriched = (challenge || dispatch)
      ? { ...session, ...(challenge ? { designChallenge: challenge } : {}), ...(dispatch ? { designDispatch: dispatch } : {}) }
      : session;
    const items = smodel ? smodel.designSessionActions(enriched, { dispatchUi: dispatchUiMap.get(session.id) || null }) : [];
    if (!items.length) return null;
    const wrap = node('div', { className: 'sessions-design-wrap', attrs: { 'data-design-wrap': session.id } });
    wrap.style.margin = '0';
    const row = node('div', { className: 'sessions-design-actions', attrs: { 'data-design-actions': session.id } });
    if (challenge || dispatch) row.style.marginTop = '0';
    let challengeAction = null;
    let dispatchAction = null;
    const challengePhase = challenge?.phase || (challenge?.wishDigest && !challenge?.planDigest ? 'early-wish' : '');
    const deliveryPending = Boolean(dispatch?.status === 'delivery_pending' || dispatch?.deliveryPending);
    const existingRunId = dispatch?.existingRunId || dispatch?.runId || '';
    for (const rawAction of items) {
      let action = rawAction;
      if (action.id === 'design-challenge' && challengePhase === 'early-wish' && action.status === 'ready') {
        action = { ...action, label: '🚀 启动 100 倍破框挑战（早期愿景）' };
      }
      if (action.id === 'design-challenge' && action.status === 'running') {
        action = { ...action, label: t('设计挑战运行中（第 {0}/{1} 轮）…', challenge?.round || 1, challenge?.maxRounds || 2) };
      }
      if (action.id === 'dispatch-plan' && deliveryPending && action.state !== 'dispatching') {
        action = {
          ...action,
          label: existingRunId ? t('补投调度会话（{0}）', existingRunId) : t('补投调度会话'),
          color: 'green',
          state: 'delivery-pending',
          disabled: false,
          reason: dispatch?.reason || t('已建链 {0}，点击幂等补投启动通知', existingRunId),
        };
      }
      const extraCls = (action.id === 'design-challenge' || action.id === 'dispatch-plan')
        ? (action.color === 'green' ? ' challenge-green' : ' challenge-grey')
        : (action.primary ? ' primary' : '');
      const attrs = { 'data-action': action.id, 'data-session-id': session.id };
      if (action.id === 'design-challenge') {
        attrs['data-challenge-color'] = action.color || 'grey';
        attrs['data-challenge-status'] = action.status || 'blocked';
        if (challengePhase) attrs['data-challenge-phase'] = challengePhase;
        if (challenge?.wishDigest) attrs['data-wish-digest'] = challenge.wishDigest;
        challengeAction = action;
      }
      if (action.id === 'dispatch-plan') {
        attrs['data-dispatch-color'] = action.color || 'grey';
        attrs['data-dispatch-state'] = action.state || 'dispatch-gray';
        if (dispatch?.planId) attrs['data-plan-id'] = dispatch.planId;
        if (existingRunId) attrs['data-run-id'] = existingRunId;
        dispatchAction = action;
      }
      const button = node('button', {
        type: 'button',
        className: `sessions-design-btn${extraCls}`,
        attrs,
        text: t(action.label),
      });
      if (action.disabled) button.disabled = true;
      if (action.id === 'dispatch-plan' && action.state === 'dispatching') button.style.opacity = '0.6';
      if (challenge || dispatch) {
        button.style.fontSize = '11px';
        button.style.padding = '3px 6px';
        button.style.minHeight = '28px';
        button.style.lineHeight = '1.15';
      }
      if ((action.id === 'design-challenge' || action.id === 'dispatch-plan') && action.reason) button.title = action.reason;
      button.addEventListener('click', event => {
        event.stopPropagation();
        if (action.id === 'approve-plan') void approvePlan(session, button);
        if (action.id === 'design-challenge' && !button.disabled) void triggerDesignChallenge(session, button);
        if (action.id === 'dispatch-plan' && !button.disabled) void triggerDesignDispatch(session, button);
      });
      row.appendChild(button);
    }
    wrap.appendChild(row);
    if (dispatch?.planId) {
      const planLine = node('div', {
        className: 'sessions-challenge-reason',
        attrs: { 'data-dispatch-plan-id': dispatch.planId },
        text: t('目标计划：{0}{1}', dispatch.planId, existingRunId ? ` · ${t('已建链 {0}', existingRunId)}` : ''),
      });
      planLine.style.margin = '3px 0 0';
      planLine.style.fontSize = '10.5px';
      wrap.appendChild(planLine);
    }
    if (dispatchAction) {
      let banner = null;
      if (dispatchAction.state === 'dispatch-gray' && dispatchAction.reason) {
        banner = node('div', { className: 'sessions-challenge-reason', attrs: { 'data-dispatch-banner': session.id, 'data-dispatch-state': dispatchAction.state }, text: dispatchAction.reason });
        banner.style.color = '#8a5a00';
      } else if (dispatchAction.state === 'delivery-pending') {
        banner = node('div', { className: 'sessions-challenge-reason', attrs: { 'data-dispatch-banner': session.id, 'data-dispatch-state': dispatchAction.state }, text: dispatch?.reason || t('已建链 {0}，点击幂等补投启动通知', existingRunId) });
        banner.style.color = '#8a5a00';
      } else if (dispatchAction.state === 'dispatch-green' && dispatchAction.hint) {
        banner = node('div', { className: 'sessions-challenge-reason', attrs: { 'data-dispatch-banner': session.id, 'data-dispatch-state': dispatchAction.state }, text: dispatchAction.hint });
        banner.style.color = '#0a7d32';
      } else if (dispatchAction.state === 'dispatched') {
        const label = dispatchAction.targetSessionTitle || (dispatchAction.targetSessionId ? dispatchAction.targetSessionId.slice(0, 8) : t('调度会话'));
        const children = [node('span', { text: t('计划已交给调度会话「{0}」{1}', label, existingRunId ? ` · ${existingRunId}` : '') })];
        if (dispatchAction.targetSessionId) {
          children.push(node('span', { text: ' · ' }));
          const jump = node('button', {
            type: 'button',
            className: 'sessions-design-btn',
            attrs: { 'data-action': 'open-dispatched-session', 'data-target-session': dispatchAction.targetSessionId },
            text: t('打开调度会话'),
          });
          jump.style.padding = '1px 6px';
          jump.style.fontSize = '11px';
          jump.style.minHeight = '22px';
          jump.addEventListener('click', event => {
            event.stopPropagation();
            void openDispatchedSession(dispatchAction.targetSessionId);
          });
          children.push(jump);
        }
        banner = node('div', { className: 'sessions-challenge-reason', attrs: { 'data-dispatch-banner': session.id, 'data-dispatch-state': dispatchAction.state } }, children);
        banner.style.color = '#0a7d32';
      } else if (dispatchAction.state === 'dispatch-failed' && dispatchAction.error) {
        banner = node('div', { className: 'sessions-challenge-reason', attrs: { 'data-dispatch-banner': session.id, 'data-dispatch-state': dispatchAction.state }, text: t('没派出去：{0}', dispatchAction.error) });
        banner.style.color = '#b00020';
      }
      if (banner) {
        banner.style.margin = '4px 0 0';
        banner.style.fontSize = '11px';
        banner.style.lineHeight = '1.35';
        wrap.appendChild(banner);
      }
    }
    if (challengeAction?.reason) {
      const reasonBox = node('div', {
        className: 'sessions-challenge-reason',
        attrs: { 'data-challenge-reason': session.id, title: challengeAction.reason },
        text: challengeAction.reason,
      });
      reasonBox.style.margin = '1px 0 0';
      reasonBox.style.padding = '0';
      reasonBox.style.fontSize = '10.5px';
      reasonBox.style.lineHeight = '1.15';
      reasonBox.style.whiteSpace = 'nowrap';
      reasonBox.style.overflow = 'hidden';
      reasonBox.style.textOverflow = 'ellipsis';
      reasonBox.addEventListener('click', () => {
        const collapsed = reasonBox.style.whiteSpace === 'nowrap';
        reasonBox.style.whiteSpace = collapsed ? 'normal' : 'nowrap';
      });
      wrap.appendChild(reasonBox);
    }
    if (Array.isArray(challengeAction?.steps) && challengeAction.steps.length && challengeAction.status === 'running') {
      const strip = node('div', { className: 'sessions-challenge-steps', attrs: { 'data-challenge-steps': session.id } });
      for (const step of challengeAction.steps) {
        const icon = step.state === 'done' ? '✓' : step.state === 'now' ? '●' : step.state === 'failed' ? '✗' : '○';
        const stepEl = node('div', {
          className: `sessions-challenge-step ${step.state || 'pending'}`,
          attrs: { 'data-step': step.key || '', 'data-step-state': step.state || 'pending' },
          text: `${icon} ${step.label}${step.detail ? ` · ${step.detail}` : ''}`,
        });
        strip.appendChild(stepEl);
      }
      wrap.appendChild(strip);
    }
    return (challengeAction || dispatchAction) ? wrap : row;
  }

  async function triggerDesignDispatch(session, button) {
    if (!write) return;
    if (dispatchUiMap.get(session.id)?.dispatching) return;
    dispatchUiMap.set(session.id, { dispatching: true, error: '' });
    if (button) button.disabled = true;
    applyFilters();
    if (state.view === 'detail' && state.session?.id === session.id) renderDetailActions();
    try {
      const data = await write.dispatchPlan(session.id);
      const entry = decisionsFor(session.id);
      if (data?.designDispatch) rawDecisions.set(session.id, { ...entry, designDispatch: data.designDispatch });
      state.decisionKey = decisionKeyOf(decisionsFor(session.id));
      if (data?.deliveryPending || data?.ok === false) {
        dispatchUiMap.set(session.id, { dispatching: false, error: '' });
        showBanner(() => t('DAG 已建链（{0}），请点「补投调度会话」一键恢复投递。', data?.runId || t('在途')));
      } else {
        dispatchUiMap.delete(session.id);
        ctx.hooks?.haptic?.success?.();
        showBanner('');
      }
      applyFilters();
      if (state.view === 'detail' && state.session?.id === session.id) renderDetailActions();
      void (state.view === 'detail' ? refreshDetail({ force: true }) : load({ quiet: true }));
    } catch (error) {
      dispatchUiMap.set(session.id, { dispatching: false, error: error?.message || '请重试' });
      applyFilters();
      if (state.view === 'detail' && state.session?.id === session.id) renderDetailActions();
    }
  }

  async function openDispatchedSession(targetId) {
    if (!targetId) return;
    let target = (state.snapshot?.sessions || []).find(item => item.id === targetId) || null;
    if (!target) {
      await load({ quiet: true });
      target = (state.snapshot?.sessions || []).find(item => item.id === targetId) || null;
    }
    if (target) {
      await openSession(target);
    } else {
      showBanner(() => t('未找到对应的进行中调度会话，可能已归档。'));
    }
  }

  async function triggerDesignChallenge(session, button) {
    if (!ctx.client?.origin) return;
    button.disabled = true;
    try {
      const token = await ctx.client.tokenStore.get();
      if (typeof token !== 'string' || !token) throw new Error('尚未绑定设备，请重新绑定后再操作');
      const entryBefore = decisionsFor(session.id);
      const curChallenge = entryBefore.designChallenge || session.designChallenge || null;
      const expectedDigest = curChallenge?.digest || curChallenge?.wishDigest || undefined;
      const response = await globalThis.fetch(new URL(`/api/mobile/sessions/${encodeURIComponent(session.id)}/design-challenge`, ctx.client.origin).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token },
        body: JSON.stringify(expectedDigest ? { digest: expectedDigest } : {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `启动设计挑战失败（${response.status}）`);
      const entry = decisionsFor(session.id);
      if (data.designChallenge) rawDecisions.set(session.id, { ...entry, designChallenge: data.designChallenge });
      showBanner(() => t('已启动只读设计挑战，完成后结论将自动回传本会话。'));
      ctx.hooks?.haptic?.success?.();
      applyFilters();
      if (state.view === 'detail' && state.session?.id === session.id) renderDetailActions();
    } catch (error) {
      showBanner(() => t('启动设计挑战失败：{0}', error?.message || t('请重试')));
      button.disabled = false;
    }
  }

  async function approvePlan(session, button) {
    if (!write) return;
    button.disabled = true;
    try {
      await write.approvePlan(session.id);
      for (const item of state.snapshot?.sessions || []) if (item.id === session.id) item.planApproved = true;
      session.planApproved = true;
      dispatchUiMap.delete(session.id);
      const entry = decisionsFor(session.id);
      if (entry.designDispatch) {
        const prev = entry.designDispatch;
        const nextDispatch = prev.planReady
          ? { ...prev, status: 'ready', ready: true, color: 'green', reason: '' }
          : { ...prev, status: 'blocked', ready: false, color: 'grey', reason: prev.planReason || '还不能派发：计划文件还没标记为已确认（落盘与登记完成后自动变绿）' };
        rawDecisions.set(session.id, { ...entry, designDispatch: nextDispatch });
        state.decisionKey = decisionKeyOf(decisionsFor(session.id));
      }
      showBanner('');
      ctx.hooks?.haptic?.success?.();
      applyFilters();
      if (state.view === 'detail' && state.session?.id === session.id) renderDetailActions();
      if (entry.designDispatch) void (state.view === 'detail' ? refreshDetail({ force: true }) : load({ quiet: true }));
    } catch (error) {
      showBanner(() => t('放行落盘失败：{0}', error?.message || t('请重试')));
      button.disabled = false;
    }
  }

  // 会话行：左滑露出「关闭」→ 二次确认（点一次变「确认关闭」，再点一次才归档）。滑动中不触发点击进入。
  let openSwipeRow = null;
  let activeRowGestures = 0; // 正在进行的行内手势数（pointerdown 起、pointerup/cancel 止）
  // 列表是否正被主人操作：有展开的左滑行、处于二次确认态、或手指还按在某行上。供自动刷新判断是否让路。
  const listInteractionBusy = () => Boolean(openSwipeRow) || activeRowGestures > 0
    || Boolean(listBox?.querySelector?.('.sessions-close-action[data-confirm="1"]'));
  const sessionStatusText = item => {
    const labels = { initializing: '初始化中', running: '运行中', idle: '待命', error: '异常', unknown: '待复核', closing: '关闭中', closed: '会话已关闭' };
    if (item.status === 'closed' && getLang() === 'zh') return '已关闭';
    return labels[item.status] ? t(labels[item.status]) : (item.statusLabel || t('状态未知'));
  };
  const closeSessionLabel = () => getLang() === 'zh' ? '关闭' : t('关闭会话');
  function sessionItem(item) {
    const swipe = smodel.createRowSwipe();
    const status = item.status === 'running' ? 'active' : (item.status === 'idle' ? 'done' : 'neutral');
    const box = node('button', { type: 'button', className: 'sessions-item session-item', attrs: { 'data-session-id': item.id } }, [
      node('div', { className: 'item-top' }, [
        node('strong', { className: 'item-title', text: item.title || t('会话') }),
        node('span', { className: 'status-chip', attrs: { 'data-status': status }, text: sessionStatusText(item) }),
      ]),
      node('span', { className: 'item-subtitle', text: [item.projectLabel, item.kindLabel && t(item.kindLabel)].filter(Boolean).join(' · ') }),
      node('span', { className: 'item-description', text: [item.updatedLabel, item.queuedCount ? t('{0} 条排队消息', item.queuedCount) : ''].filter(Boolean).join(' · ') }),
    ]);
    const closeBtn = node('button', { type: 'button', className: 'sessions-close-action', text: closeSessionLabel(), attrs: { 'data-action': 'close-session', 'data-session-id': item.id, 'aria-label': t('关闭会话') } });
    const track = node('div', { className: 'sessions-swipe-track' }, [box]);
    const row = node('div', { className: 'sessions-swipe-row', attrs: { 'data-swipe-row': item.id } }, [closeBtn, track]);
    const errorLine = node('p', { className: 'status error', attrs: { hidden: '' } });
    const setOffset = (px, animate) => { track.style.transition = animate ? 'transform 160ms ease-out' : 'none'; track.style.transform = px ? `translateX(${px}px)` : ''; };
    const closeConfirm = smodel.createCloseConfirm();
    const resetConfirm = () => { closeConfirm.reset(); closeBtn.textContent = closeSessionLabel(); closeBtn.dataset.confirm = '0'; };
    resetConfirm();
    const collapse = () => { swipe.close(); setOffset(0, true); resetConfirm(); row.classList.remove('open'); if (openSwipeRow === collapse) openSwipeRow = null; };
    if (item.closeError) { errorLine.textContent = item.closeError; errorLine.hidden = false; }

    let pointerId = null;
    let dragged = false;
    let wasOpen = false;
    row.addEventListener('pointerdown', event => {
      if (pointerId !== null || (event.pointerType === 'mouse' && event.button !== 0)) return;
      if (closeBtn.contains(event.target)) return;
      // 行内手势自己处理：不让主内容区的页签左右滑接手。
      event.stopPropagation();
      if (openSwipeRow && openSwipeRow !== collapse) openSwipeRow();
      wasOpen = swipe.open;
      if (!swipe.start({ x: event.clientX, y: event.clientY })) return;
      pointerId = event.pointerId;
      activeRowGestures += 1;
      dragged = false;
    });
    row.addEventListener('pointermove', event => {
      if (event.pointerId !== pointerId) return;
      const result = swipe.move({ x: event.clientX, y: event.clientY });
      if (result.dragging) {
        dragged = true;
        try { row.setPointerCapture(pointerId); } catch { /* 无效指针：退化为无捕获 */ }
        setOffset(result.offset, false);
      }
    });
    const finish = event => {
      if (event.pointerId !== pointerId) return;
      pointerId = null;
      activeRowGestures = Math.max(0, activeRowGestures - 1);
      const result = swipe.end();
      setOffset(result.offset, true);
      row.classList.toggle('open', result.open);
      if (result.open) { openSwipeRow = collapse; } else if (openSwipeRow === collapse) { openSwipeRow = null; resetConfirm(); }
      if (dragged) { row.dataset.justSwiped = '1'; setTimeout(() => { delete row.dataset.justSwiped; }, 350); }
    };
    row.addEventListener('pointerup', finish);
    row.addEventListener('pointercancel', event => {
      if (event.pointerId !== pointerId) return;
      pointerId = null; activeRowGestures = Math.max(0, activeRowGestures - 1); swipe.cancel(); setOffset(swipe.offset, true);
    });
    box.addEventListener('click', event => {
      // 滑动结束补发的 click、或行处于展开态时的点击：只收起，不进入会话。
      if (dragged || row.dataset.justSwiped === '1') { event.preventDefault(); event.stopPropagation(); dragged = false; return; }
      if (swipe.open) { collapse(); return; }
      void openSession(item);
    });
    closeBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (closeBtn.disabled) return;
      // 二次确认：第一次点「关闭」只进入确认态（按钮变「确认关闭」），再点一次才提交；划走/失败回到初始态。
      const step = closeConfirm.press();
      if (step === 'arm') { closeBtn.textContent = t(closeConfirm.label); closeBtn.dataset.confirm = '1'; return; }
      if (step !== 'submit') return;
      void closeSessionRow(item, closeBtn, errorLine, collapse);
    });

    const wrap = node('div', { className: 'sessions-card-wrap' }, [row, errorLine]);
    const actions = designActionsRow(item);
    if (actions) wrap.appendChild(actions);
    return wrap;
  }

  async function closeSessionRow(item, button, errorLine, collapse) {
    if (!write || !smodel) return;
    const target = (state.snapshot?.sessions || []).find(entry => entry.id === item.id) || item;
    const running = Boolean(target && (target.busy === true || target.status === 'running'));
    const isHub = Boolean(target && (target.hubSubject || target.hubRunId || target.hub));
    button.disabled = true; button.textContent = t('关闭中…');
    try {
      await write.closeSession(item.id);
      state.snapshot.sessions = (state.snapshot.sessions || []).filter(entry => entry.id !== item.id);
      if (state.snapshot.currentId === item.id) state.snapshot.currentId = state.snapshot.sessions[0]?.id || null;
      ctx.hooks?.haptic?.success?.();
      if (running) showBanner(t(isHub ? '已归档，进行中的一轮会继续' : '已归档，进行中的一轮已停止'));
      applyFilters();
      void reload({ quiet: true });
    } catch (error) {
      // 失败保留列表原状并提示原因；收回操作位，允许再次尝试。
      button.disabled = false;
      collapse();
      errorLine.textContent = t('关闭失败：{0}', error?.message || t('请重试'));
      errorLine.hidden = false;
    }
  }

  function renderList(list) {
    if (!list) return;
    const emptyReasons = new Set(['暂无会话', '暂无已归档会话', '会话数据缺失，未读取到会话列表', '归档数据缺失，未读取到已归档会话']);
    const emptyReason = (reason, fallback) => emptyReasons.has(reason || fallback) ? t(reason || fallback) : reason;
    filters.replaceChildren(...list.kindFilter.options.map(option => {
      const chip = node('button', {
        type: 'button',
        className: `sessions-chip${option.id === list.kindFilter.selected ? ' active' : ''}`,
        attrs: { 'data-kind': option.id, 'aria-pressed': String(option.id === list.kindFilter.selected) },
        text: `${t(option.label.replace('会话', ''))} ${(Array.isArray(state.snapshot?.sessions) ? state.snapshot.sessions : []).filter(item => option.id === 'all' || item.kind === option.id).length}`,
      });
      chip.addEventListener('click', () => { state.kind = option.id; saveContext(); applyFilters(); });
      return chip;
    }));

    if (state.search) { renderSearchResults(state.search); return; }
    archivedToggle.hidden = false;

    currentBox.replaceChildren();
    if (list.current && !list.sessions.items.some(item => item.id === list.current.id)) {
      const open = node('button', { type: 'button', className: 'sessions-current-open', text: t('进入会话 ›') });
      open.addEventListener('click', () => { void openSession(list.current); });
      currentBox.append(
        node('div', { className: 'sessions-current-card' }, [
          node('span', { className: 'sessions-eyebrow', text: t('当前会话') }),
          node('strong', { text: list.current.title || t('会话') }),
          node('span', { className: 'sessions-meta', text: [list.current.projectLabel, list.current.statusLabel ? sessionStatusText(list.current) : '', list.current.kindLabel && t(list.current.kindLabel), list.current.updatedLabel].filter(Boolean).join(' · ') }),
        ]),
        open,
      );
    }

    listBox.replaceChildren();
    if (list.sessions.empty) listBox.appendChild(node('p', { className: 'hint', text: emptyReason(list.sessions.reason, '暂无会话') }));
    else for (const item of list.sessions.items) listBox.appendChild(sessionItem(item));

    const archived = list.archived;
    archivedToggle.textContent = t('已归档与历史 · {0}{1}', archived.count || 0, state.archivedExpanded ? ' ⌃' : ' ⌄');
    archivedToggle.setAttribute('aria-expanded', String(state.archivedExpanded));
    archivedBox.hidden = !state.archivedExpanded;
    archivedBox.replaceChildren();
    if (state.archivedExpanded) {
      if (archived.empty) archivedBox.appendChild(node('p', { className: 'hint', text: emptyReason(archived.reason, '暂无已归档会话') }));
      else for (const record of archived.items) archivedBox.appendChild(archivedItem(record));
    }
    listView.scrollTop = state.listScroll;
  }

  // 搜索态：分「进行中」「已归档」两组，带条数、命中来源与关键词高亮；其余既有区块让位。
  function highlighted(tag, text, query, className) {
    return node(tag, { className }, highlightParts(text, query).map(part => (part.hit
      ? node('mark', { text: part.text })
      : document.createTextNode(part.text))));
  }
  function searchHit(hit, kind, query) {
    const archived = kind === 'archived';
    const { item } = hit;
    const title = item.title || item.shortId || String(item.id).slice(0, 8);
    const where = [item.projectLabel, item.kindLabel && t(item.kindLabel), archived ? t('{0} · 只读', item.endStatusLabel ? t(item.endStatusLabel) : t('未知')) : item.updatedLabel].filter(Boolean).join(' · ');
    const degradedNote = hit.degraded ? t('（摘要不可用，仅按标题/提示词/项目名匹配）') : '';
    const box = node('button', {
      type: 'button',
      className: `sessions-item sessions-search-hit${archived ? ' archived' : ''}`,
      attrs: { 'data-hit-kind': kind, 'data-hit-id': item.id },
    }, [
      node('div', { className: 'item-top' }, [
        highlighted('strong', title, query, 'item-title'),
        node('span', { className: `status-chip sessions-search-tag`, attrs: { 'data-status': archived ? 'neutral' : 'active' }, text: t(archived ? '已归档' : '进行中') }),
      ]),
      highlighted('span', where, query, 'item-subtitle'),
      node('span', { className: 'sessions-search-source', text: t('命中：{0}{1}', hit.sources.map(source => t(source)).join(t('、')), degradedNote) }),
      hit.excerpt ? highlighted('span', hit.excerpt.length > 60 ? `${hit.excerpt.slice(0, 60)}…` : hit.excerpt, query, 'sessions-search-excerpt') : null,
    ]);
    box.addEventListener('click', () => {
      if (archived) {
        const raw = state.rawArchives.find(entry => entry?.id === item.id);
        void openArchive(raw || item);
      } else void openSession(item);
    });
    return box;
  }
  function renderSearchResults(search) {
    // app-session-search 设计合同：keyword-search / grouped-active-archived / open-archived-result；states results / empty-result。
    currentBox.replaceChildren();
    archivedToggle.hidden = true;
    archivedBox.hidden = true;
    archivedBox.replaceChildren();
    const nodes = [];
    const group = (label, kind, hits) => {
      if (!hits.length) return;
      nodes.push(node('div', { className: 'sessions-search-group', text: t('{0} {1} 条', t(label), hits.length), attrs: { 'data-search-group': kind } }));
      for (const hit of hits) nodes.push(searchHit(hit, kind, search.query));
    };
    group('进行中', 'active', search.active);
    group('已归档', 'archived', search.archived);
    if (!search.total) {
      const archiveNote = Array.isArray(state.snapshot?.archives) ? '' : t('（已归档会话读取失败，本次仅搜索了进行中会话）');
      nodes.push(node('p', { className: 'hint sessions-search-empty', text: t('没有找到匹配“{0}”的会话。{1}', state.query.trim(), `${t(SEARCH_SCOPE_TEXT)}${archiveNote}`) }));
    }
    listBox.replaceChildren(...nodes);
    listView.scrollTop = state.listScroll;
  }

  function archivedItem(record) {
    const box = node('div', { className: 'sessions-archived-item', attrs: { 'data-archive-id': record.id } }, [
      node('strong', { text: record.title || record.shortId || String(record.id).slice(0, 8) }),
      node('span', { className: 'sessions-meta', text: [record.projectLabel, record.kindLabel && t(record.kindLabel), record.endStatusLabel && t(record.endStatusLabel), t('{0} 条转录', record.transcriptCount)].filter(Boolean).join(' · ') }),
    ]);
    const view = node('button', { type: 'button', text: t('查看') });
    view.addEventListener('click', () => {
      const raw = state.rawArchives.find(item => item?.id === record.id);
      void openArchive(raw || record);
    });
    const restore = node('button', { type: 'button', text: t('继续调度') });
    restore.addEventListener('click', () => { void restoreArchive(record, restore); });
    const actions = node('div', { className: 'sessions-archived-actions' }, [view, restore]);
    if (record.restoreError) actions.appendChild(node('span', { className: 'status error', text: record.restoreError }));
    if (record.restoredTo) actions.appendChild(node('span', { className: 'sessions-meta', text: t('已创建 {0}', record.restoredTo) }));
    box.appendChild(actions);
    return box;
  }

  // ---- 会话详情与待回答组 ----
  async function openSession(session) {
    hideContextPopover(); // 切换会话即收起上下文弹层（Spec §1.2 收起时机）
    state.session = session;
    detailTitle.setAttribute('aria-expanded', 'false');
    detailActions.replaceChildren();
    state.messages = smodel ? smodel.buildDetailMessages(session) : mapMessages(session);
    renderPrompt(session);
    state.follow = true;
    // 决策卡按会话归属过滤（fix4）：有 lane 的卡只进 lane 对应会话，无 lane 的卡按项目归属；
    // 不再只按项目过滤，别的会话的卡不会串进来。
    // 经统一「卡已答」源过滤（openCardsBySession）：在待办/别处刚办结的卡，Hub 状态还没翻过去时
    // 重新打开会话也不再出现（2026-11-26 review P2-1 同根因：主路径原先只按 lane/项目过滤）。
    const cards = smodel?.openCardsBySession
      ? smodel.openCardsBySession(state.cards, session, qmodel?.cardsForSession)
      : (qmodel?.cardsForSession ? qmodel.cardsForSession(state.cards, session) : []);
    state.group = qmodel ? qmodel.cardsToQuestionGroup(cards, { id: 'session-cards', sessionId: session.id }) : null;
    if (qmodel && state.savedGroup && state.savedSessionId === session.id) {
      // 恢复的草稿组里已在别处回答/结案的卡要剔除，不复活残留卡。
      const restored = qmodel.restoreGroup(state.savedGroup);
      state.group = smodel ? smodel.pruneQuestionGroup(restored, smodel.openCardsBySession(state.cards, session, qmodel.cardsForSession).map(card => String(card.id))) : restored;
    }
    setDetailTitle(session.title || '会话');
    state.permissionKey = (session.pendingPermissions || []).map(item => item.id).join(',');
    state.decisionKey = decisionKeyOf(decisionsFor(session.id));
    renderDetailActions();
    renderDetailMeta(session);
    showView('detail', { navId: session.id });
    renderQuestion();
    renderMessages();
    // 定位到底部必须发生在消息渲染之后：先滚后渲染会被新内容把位置顶回最上面。
    if (state.follow) scrollToBottom();
    state.detailSessionId = session.id;
    syncActiveSession();
    startDetailPolling();
    saveContext();
  }

  function renderDetailContext(session) {
    detailContextText.textContent = t('项目 {0} · 会话上下文', session?.projectLabel || t('未识别'));
  }

  function renderDetailMeta(session) {
    detailMeta.textContent = [session?.kindLabel, session?.platformLabel || session?.agent, session?.model, session?.statusLabel].filter(Boolean).join(' · ');
    renderDetailContext(session);
    renderRunStatus(session);
    renderContextRing(session);
    const queue = Array.isArray(session?.queue) ? session.queue : [];
    queueToggle.textContent = t('排队消息 {0}', queue.length);
    queueToggle.setAttribute('aria-expanded', String(!queuePanel.hidden));
    const busy = session?.busy === true;
    steerBtn.hidden = !busy;
    sendQueueLabel.hidden = !busy;
    sendMode.hidden = !busy;
    sendMode.textContent = t('当前正在执行：默认排队；点「打断」停止当前轮，有内容会立即发送');
    composerSend.classList.toggle('queue-mode', busy);
    composerSend.setAttribute('aria-label', t(busy ? '排队' : '发送'));
    queuePreview.hidden = queue.length === 0;
    queuePreview.replaceChildren(...queue.map(item => {
      const chip = node('button', { type: 'button', className: 'queue-chip', text: `${item.id} · ${item.text}`, attrs: { title: t('打开队列管理') } });
      chip.addEventListener('click', () => { queuePanel.hidden = false; queueToggle.setAttribute('aria-expanded', 'true'); });
      return chip;
    }));
    renderQueuePanel(session);
    renderMissionSection(session);
    void syncMobileMission(session?.id);
  }

  // ---- 上下文圆环与手动压缩（Spec §1.2 / §2.3，session-composer-context-ring-mobile）----
  // 可见性、着色分级与可压性全部由视图模型 buildContextRing 判定（调度会话恒不渲染），页面只渲染纯对象；
  // 无上报一律灰态 unknown + 「暂未上报」口径，绝不编造数字。
  const RING_CIRCUMFERENCE = 2 * Math.PI * 10; // r=10 圆周长，stroke-dasharray 按比例画弧
  const COMPACT_MODE_LABELS = Object.freeze({
    'plugin-fold': '插件折叠（billion-context）', native: '原生 /compact', unsupported: '不支持压缩',
  });
  let contextCompactBusy = false;
  let contextResultNote = '';
  let contextResultIsSuccess = false;

  function contextUsageLabel(ring) {
    return ring.percent === null
      ? t('暂无上下文用量上报')
      : t('已用 {0}{1} tokens（{2}%）', ring.usedText ?? '?', ring.windowText ? ` / ${ring.windowText}` : '', ring.percent);
  }

  function hideContextPopover() {
    contextPopover.hidden = true;
    contextRingBtn.setAttribute('aria-expanded', 'false');
    contextResultNote = '';
    contextResultIsSuccess = false;
    contextStatusText.hidden = true;
    contextStatusText.textContent = '';
  }

  function renderContextPopover(session) {
    const ring = smodel?.buildContextRing ? smodel.buildContextRing(session) : null;
    if (!ring || ring.visible !== true) { hideContextPopover(); contextRingBtn.hidden = true; return false; }
    const compact = ring.compact || {};
    contextUsageText.textContent = contextUsageLabel(ring);
    contextLevelText.textContent = t(ring.levelLabel);
    contextLevelText.setAttribute('data-level', ring.level);
    contextModeText.textContent = t('压缩模式：{0}{1}', t(COMPACT_MODE_LABELS[compact.mode] || '未确定'), compact.hint ? t('。{0}', t(compact.hint)) : '');
    contextCompactBtn.disabled = contextCompactBusy || compact.available !== true;
    contextCompactBtn.textContent = t(contextCompactBusy ? '压缩中…' : '手动压缩');
    const reason = contextCompactBusy ? '' : String(compact.disabledReason || '');
    contextHintText.textContent = reason ? t(reason) : '';
    contextHintText.hidden = !reason;
    contextStatusText.textContent = contextResultIsSuccess ? t('已触发压缩，用量将在下一轮刷新后更新') : contextResultNote;
    contextStatusText.hidden = !contextResultNote;
    return true;
  }

  function renderContextRing(session) {
    const ring = smodel?.buildContextRing ? smodel.buildContextRing(session) : null;
    if (!ring || ring.visible !== true) {
      // 调度会话 / 无会话：圆环与弹层都不出现（Spec §1.2 硬规则）。
      contextRingBtn.hidden = true;
      hideContextPopover();
      return;
    }
    contextRingBtn.hidden = false;
    contextRingBtn.setAttribute('data-level', ring.level);
    contextRingBtn.setAttribute('aria-label', t('上下文用量：{0}。按开展开详情与手动压缩', contextUsageLabel(ring)));
    const pct = typeof ring.percent === 'number' && ring.percent >= 0 && ring.percent <= 100 ? ring.percent : null;
    const arc = pct === null ? 0 : RING_CIRCUMFERENCE * pct / 100;
    ringArcEl.setAttribute('stroke-dasharray', `${arc.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`);
    if (!contextPopover.hidden) renderContextPopover(session); // 弹层已展开：随每轮轮询同步刷新
  }

  contextRingBtn.addEventListener('click', () => {
    if (!contextPopover.hidden) { hideContextPopover(); return; }
    contextResultNote = '';
    if (!renderContextPopover(state.session)) return;
    contextPopover.hidden = false;
    contextRingBtn.setAttribute('aria-expanded', 'true');
  });
  // 点击外部收起（捕获阶段先于圆环按钮自身 click；按钮与弹层内部的点击由 closest 放行）。
  document.addEventListener('click', event => {
    if (contextPopover.hidden) return;
    if (event.target?.closest?.('[data-context-ring], [data-context-popover]')) return;
    hideContextPopover();
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !contextPopover.hidden) hideContextPopover();
  });
  // 手动压缩：POST /api/mobile/sessions/:id/compact（write.compactSession），服务端按 compactMode
  // 分流原生 /compact 与插件折叠；忙态/关闭态/unsupported 时按钮禁用并给出原因（buildContextRing）。
  contextCompactBtn.addEventListener('click', () => {
    const session = state.session;
    const ring = smodel?.buildContextRing ? smodel.buildContextRing(session) : null;
    if (contextCompactBusy || ring?.compact?.available !== true) return;
    if (!write) { flashComposerNote(t('写通道尚未就绪，请稍后再试')); return; }
    contextCompactBusy = true;
    contextResultNote = '';
    contextResultIsSuccess = false;
    renderContextPopover(session);
    void write.compactSession(session.id).then(() => {
      contextCompactBusy = false;
      contextResultNote = '已触发压缩，用量将在下一轮刷新后更新';
      contextResultIsSuccess = true;
      flashComposerNote(t('已提交手动压缩'));
      void refreshDetail({ force: true });
      if (!contextPopover.hidden) renderContextPopover(state.session);
    }).catch(error => {
      contextCompactBusy = false;
      const message = String(error?.message || t('手动压缩失败，请重试'));
      contextResultNote = message;
      flashComposerNote(message);
      if (!contextPopover.hidden) renderContextPopover(state.session);
    });
  });

  // 运行状态行：忙时「正在运行 / 最近活动（工具调用带标题）/ 已运行时长」，空闲整行隐藏。
  // 只改文本与 hidden，不清空节点——整块重渲染消息不会把这一行摘掉（见 renderMessages）。
  function renderRunStatus(session) {
    const view = smodel?.buildRunStatus ? smodel.buildRunStatus(session) : null;
    if (!view || view.state !== 'busy') {
      runStatus.hidden = true;
      runStatus.setAttribute('data-run-status', 'idle');
      runStatusPill.textContent = '';
      runStatusActivity.hidden = true;
      runStatusActivity.textContent = '';
      runStatusActivity.classList.remove('sessions-run-tool');
      runStatusElapsed.hidden = true;
      runStatusElapsed.textContent = '';
      return;
    }
    runStatus.hidden = false;
    runStatus.setAttribute('data-run-status', 'busy');
    runStatusPill.textContent = t(view.label);
    // 活动与时长都缺失时只写「处理中…」，不显示「正在运行」字样（与网页 composerStatusText 同口径）
    const activity = view.activity || (view.elapsedLabel ? '' : t('处理中…'));
    runStatusActivity.hidden = !activity;
    runStatusActivity.textContent = activity;
    // 工具调用是独立交互：带标题的活动来自服务端 activity（正在调用工具：<标题>），单独标记。
    runStatusActivity.classList.toggle('sessions-run-tool', view.isToolCall === true);
    runStatusElapsed.hidden = !view.elapsedLabel;
    runStatusElapsed.textContent = view.elapsed ? t('已运行 {0}', view.elapsed) : '';
  }

  function translateQueuePanel(session) {
    const items = Array.isArray(session?.queue) ? session.queue : [];
    queueToggle.textContent = t('排队消息 {0}', items.length);
    const head = queuePanel.querySelector('.sessions-queue-head');
    if (!head) return;
    head.querySelector('strong').textContent = t('排队消息 · {0}', items.length);
    const clear = head.querySelector('.sessions-queue-clear');
    clear.textContent = t('清空队列');
    const first = head.querySelector('.sessions-queue-steer-first');
    first.textContent = t('立即引导');
    first.setAttribute('aria-label', items.length ? t('立即引导第一条排队消息') : t('立即引导（队列为空）'));
    first.title = items.length ? '' : t(QUEUE_EMPTY_HINT);
    const empty = queuePanel.querySelector('.sessions-queue-empty');
    if (empty) empty.textContent = t(QUEUE_EMPTY_HINT);
    queuePanel.querySelectorAll('.sessions-queue-item').forEach((row, index) => {
      row.querySelector('textarea').setAttribute('aria-label', t('编辑排队消息 {0}', index + 1));
      const [up, down, steer, remove] = row.querySelectorAll('.sessions-queue-actions button');
      up.textContent = t('上移');
      up.setAttribute('aria-label', t('上移排队消息 {0}', index + 1));
      down.textContent = t('下移');
      down.setAttribute('aria-label', t('下移排队消息 {0}', index + 1));
      steer.textContent = t('立即引导');
      remove.textContent = t('删除');
    });
    sendMode.textContent = t('当前正在执行：默认排队；点「打断」停止当前轮，有内容会立即发送');
    queuePreview.querySelectorAll('.queue-chip').forEach(chip => { chip.title = t('打开队列管理'); });
  }

  function renderQueuePanel(session) {
    const items = Array.isArray(session?.queue) ? session.queue : [];
    // design:composer-queue-edit-stable —— 正在编辑排队消息时不重建面板：详情轮询每轮都会走到这里，
    // 重建会销毁聚焦中的 textarea，软键盘随之收起、输入内容丢失（App 端 2026-12-03 实测无法编辑）。
    // 编辑结束（失焦）后下一轮再刷新。
    const editing = document.activeElement;
    if (editing && editing.classList?.contains('sessions-queue-input') && queuePanel.contains(editing)) { translateQueuePanel(session); return; }
    queuePanel.replaceChildren();
    const clear =node('button', { type: 'button', className: 'sessions-queue-clear', text: '清空队列', attrs: { disabled: items.length ? '' : 'disabled' } });
    clear.disabled = items.length === 0;
    clear.addEventListener('click', () => { void runQueueAction('clearQueued', null); });
    // design:composer-steer-now —— 队列头「立即引导」：引导第一条；队列为空时不可用并提示（设计稿 ② E，与网页同文案）。
    const steerFirst = node('button', { type: 'button', className: 'sessions-queue-steer sessions-queue-steer-first', text: '立即引导', attrs: { 'aria-label': items.length ? '立即引导第一条排队消息' : '立即引导（队列为空）' } });
    steerFirst.disabled = items.length === 0;
    if (!items.length) steerFirst.title = QUEUE_EMPTY_HINT;
    steerFirst.addEventListener('click', () => {
      if (!items.length) { showBanner(t(QUEUE_EMPTY_HINT)); return; }
      void runQueueAction('steerQueued', items[0]);
    });
    queuePanel.appendChild(node('div', { className: 'sessions-queue-head' }, [
      node('strong', { text: `排队消息 · ${items.length}` }), steerFirst, clear,
    ]));
    if (!items.length) {
      queuePanel.appendChild(node('p', { className: 'hint sessions-queue-empty', text: QUEUE_EMPTY_HINT }));
      translateQueuePanel(session);
      return;
    }
    items.forEach((item, index) => {
      const input = node('textarea', { className: 'sessions-queue-input', attrs: { rows: '2', 'aria-label': `编辑排队消息 ${index + 1}` } });
      input.value = item.text;
      input.addEventListener('change', () => { void runQueueAction('updateQueued', item, { text: input.value }); });
      const up = node('button', { type: 'button', text: '上移', attrs: { 'aria-label': `上移第 ${index + 1} 条` } });
      up.disabled = index === 0;
      up.addEventListener('click', () => { void runQueueAction('moveQueued', item, { direction: 'up' }); });
      const down = node('button', { type: 'button', text: '下移', attrs: { 'aria-label': `下移第 ${index + 1} 条` } });
      down.disabled = index === items.length - 1;
      down.addEventListener('click', () => { void runQueueAction('moveQueued', item, { direction: 'down' }); });
      const steer = node('button', { type: 'button', className: 'sessions-queue-steer', text: '立即引导' });
      steer.addEventListener('click', () => { void runQueueAction('steerQueued', item); });
      const remove = node('button', { type: 'button', text: '删除' });
      remove.addEventListener('click', () => { void runQueueAction('removeQueued', item); });
      queuePanel.appendChild(node('div', { className: 'sessions-queue-item', attrs: { 'data-queue-id': item.id } }, [
        input,
        node('div', { className: 'sessions-queue-actions' }, [up, down, steer, remove]),
      ]));
    });
    translateQueuePanel(session);
  }

  let pendingAttachments = [];
  function renderAttachments() {
    attachmentList.replaceChildren(...pendingAttachments.map((item, index) => {
      const chip = node('span', { className: 'sessions-attachment-chip' });
      if (item.type.startsWith('image/')) chip.appendChild(node('img', { className: 'sessions-attachment-image', attrs: { alt: t('预览 {0}', item.name), src: `data:${item.type};base64,${item.dataBase64}` } }));
      chip.appendChild(node('span', { text: `${item.name} · ${Math.ceil(item.size / 1024)}KB` }));
      const remove = node('button', { type: 'button', text: '✕', attrs: { 'aria-label': t('移除附件 {0}', item.name) } });
      remove.addEventListener('click', () => { pendingAttachments.splice(index, 1); renderAttachments(); });
      chip.appendChild(remove);
      return chip;
    }));
  }
  // design:composer-attach-multi —— 系统选择器一次多选、数量不设上限；单个 >5MB 只提示该文件，其余照常添加（与网页同口径）。
  attachmentInput.addEventListener('change', async () => {
    showBanner('');
    const files = [...(attachmentInput.files || [])];
    attachmentInput.value = '';
    const problems = await collectAttachmentFiles({ files, pending: pendingAttachments });
    renderAttachments();
    if (problems.length) showBanner(problems.join('；'));
  });
  attachBtn.addEventListener('click', () => { attachmentInput.click(); });

  async function refreshSessionState() {
    await load({ quiet: true });
    const current = (state.snapshot?.sessions || []).find(item => item.id === state.detailSessionId);
    if (!current) return;
    state.session = current;
    renderDetailMeta(current);
  }

  const steeringIds = new Set();
  async function runQueueAction(action, item, payload = {}) {
    if (!write || !state.detailSessionId) return;
    // 防连点：同一条的引导请求未回不再发，避免带旧 id 撞 404；其它队列操作不受影响
    if (action === 'steerQueued' && steeringIds.has(item.id)) return;
    if (action === 'steerQueued') steeringIds.add(item.id);
    try {
      showBanner('');
      const id = state.detailSessionId;
      let result;
      if (action === 'clearQueued') result = await write.clearQueued(id);
      else result = await write[action](id, item.id, payload);
      if (action === 'steerQueued' && result?.steered === 'queued') showBanner(t(STEER_QUEUED_HINT));
      await refreshSessionState();
    } catch (error) {
      showBanner(t('队列操作失败：{0}', error?.message || t('请重试')));
    } finally {
      if (action === 'steerQueued') steeringIds.delete(item.id);
    }
  }

  // 提示词默认折叠成一行（不再钉在顶部挤压转录区），点按展开/收起全文。
  function renderPrompt(session) {
    const promptText = String(session?.prompt || '').trim();
    if (!promptText) { detailPrompt.hidden = true; return; }
    detailPrompt.hidden = false;
    detailPrompt.classList.toggle('expanded', state.promptExpanded === true);
    detailPrompt.textContent = state.promptExpanded
      ? t('首轮提示词（点按收起）：\n{0}', promptText)
      : t('首轮提示词：{0}（点按展开全文）', `${promptText.slice(0, 60)}${promptText.length > 60 ? '…' : ''}`);
  }

  function mapMessages(session) {
    return Array.isArray(session?.messages)
      ? session.messages.map(message => ({
        role: message?.role === 'user' ? '主人' : '会话',
        text: String(message?.text ?? ''),
        at: String(message?.at ?? ''),
      }))
      : [];
  }

  // 详情打开期间轻轮询：会话有新输出时即时刷新，离开详情页即停。
  // 自适应：本轮进行中（busy/turnStartedAt/刚发送/等回复窗口 awaitingUntil）1 秒，空闲 5 秒，页面隐藏不轮询；每次触发后按最新状态重排。
  function composerView() {
    return smodel?.buildComposerView({ session: state.session, respondingSince: state.respondingSince, hidden: document.hidden === true });
  }
  function pollDelay() {
    const view = composerView();
    if (!view) return 5000;
    if (view.pollMs === null) return null; // 页面隐藏：暂停
    const current = (state.snapshot?.sessions || []).find(item => item.id === state.detailSessionId) || state.session;
    const waiting = state.awaitingUntil > Date.now() || (smodel ? smodel.isAwaitingReply(current) : false);
    return waiting ? Math.min(view.pollMs, 1000) : view.pollMs;
  }
  function isRespondingNow() {
    return Boolean(autogrow && autogrow.isResponding(state.respondingSince));
  }
  function startDetailPolling() {
    stopDetailPolling();
    const tick = () => {
      detailTimer = null;
      if (state.view !== 'detail' || !state.detailSessionId) return;
      const delay = pollDelay();
      const run = delay === null ? Promise.resolve() : refreshDetail();
      void run.finally(() => {
        if (state.view === 'detail' && state.detailSessionId && !detailTimer) detailTimer = setTimeout(tick, pollDelay() ?? 1000);
      });
    };
    detailTimer = setTimeout(tick, pollDelay() ?? 1000);
  }
  function stopDetailPolling() { if (detailTimer) { clearTimeout(detailTimer); detailTimer = null; } }
  // 回前台（visibilitychange / Capacitor resume / pageshow）：立即拉取并恢复轮询。
  // 强制接管在途闸——WebView 挂起期间发出的请求可能永远不返回，不能让它把后续刷新全部拦死；
  // startDetailPolling 先 stop 再排，定时器始终唯一；不碰草稿与输入框。
  attachForegroundResume({
    win: window, doc: document,
    onForeground: () => {
      if (state.view === 'detail' && state.detailSessionId) { startDetailPolling(); void refreshDetail({ force: true }); }
      // 停在列表时回前台同样重取：后台期间网页端关闭/新建的会话立即对齐，不必再下拉。
      else if (state.view === 'list' && !host.hidden) void load({ quiet: true });
    },
  });

  // 在途闸：上一拍没回来就不发下一拍，避免慢隧道下请求叠加、旧结果覆盖新结果；
  // 超过 staleMs 仍没回来视为挂死，允许接管（回前台时 force 直接接管，旧拍迟到的结果被丢弃）。
  const refreshGate = createInflightGate({ staleMs: 12000 });
  let refreshSeq = 0;
  async function refreshDetail({ force = false } = {}) {
    const token = refreshGate.begin({ force });
    if (token === null) return;
    const seq = ++refreshSeq;
    try {
      // 轻量刷新：只重读活跃会话（回复就在这里）。整页 load 要串行打 projects/state/sessions/archives
      // 四次隧道往返并重绘列表；列表在详情页被隐藏，回到列表时再按当前筛选重绘（见 showView）。
      if (reader && state.lastResult) {
        const result = await reader.refreshActive(state.lastResult, { kind: state.kind, query: state.query });
        if (seq !== refreshSeq) return; // 已被更新的一拍接管：丢弃迟到的旧结果，避免覆盖新数据
        state.lastResult = result;
        state.snapshot = result.snapshot;
        state.rawArchives = result.rawArchives;
        // 不直接采用 result.list：它没有全局项目筛选。返回列表时由 applyFilters 重建（见 showView）。
        state.listStale = true;
      } else await load({ quiet: true });
      const session = (state.snapshot?.sessions || []).find(item => item.id === state.detailSessionId);
      if (!session) return;
      if (mobileMissionUi.open) void syncMobileMission(session.id);
      // 会话内决策卡：待确认请求集合变化时才重绘（用 id 串比对，避免每次轮询重建按钮造成抖动）。
      const permissionKey = (session.pendingPermissions || []).map(item => item.id).join(',');
      const decisionKey = decisionKeyOf(decisionsFor(session.id));
      if (permissionKey !== state.permissionKey || decisionKey !== state.decisionKey) { state.permissionKey = permissionKey; state.decisionKey = decisionKey; state.session = session; renderDetailActions(); }
      if (smodel?.isAwaitingReply(session)) state.awaitingUntil = 0; // 服务端已确认在跑，交给状态判断
      let messages = mapMessages(session);
      const echo = [...state.messages].reverse().find(message => message.role === '主人' && !message.at);
      if (echo && !messages.some(message => message.text === echo.text)) messages = [...messages, echo];
      const liveBubble = smodel?.buildComposerView({ session }).stream;
      if (liveBubble) messages = [...messages, liveBubble];
      // 防吞（2026-11-25 真机：轮次结束瞬间流式文本整体消失）：新数据把流式气泡摘掉、
      // 而转录既没包含同文消息、也没新落定 agent 消息时，保留气泡到转录真正接住它为止——
      // 终态消息迟到一拍也不能让已流出的文字从界面上蒸发；新消息一落定气泡即离场，不残留。
      const prevLast = state.messages[state.messages.length - 1];
      // 仅当会话仍在等回复/运行时才替气泡兜底：打断/出错/cancelled 等终态不推 agent 消息，
      // 气泡必须随终态离场，否则永久残留、下一轮流式还会拼到它的尾巴上（review P2-1）。
      if (prevLast && prevLast.streaming && prevLast.text && smodel?.isAwaitingReply(session)) {
        const caught = messages.some(m => m.role === '会话' && m.text && (m.text === prevLast.text || m.text.includes(prevLast.text)));
        const prevAgentCount = state.messages.filter(m => m.role === '会话' && m.at).length;
        const nextAgentCount = messages.filter(m => m.role === '会话' && m.at).length;
        if (!caught && nextAgentCount <= prevAgentCount) messages = [...messages, prevLast];
      }
      if (JSON.stringify(messages) !== JSON.stringify(state.messages)) {
        // 跟随状态以更新瞬间的实测位置为准，不信任可能滞后的 state.follow：
        // 追新只滚底（用户在底部附近），用户上翻阅读时原样保持滚动位置。
        const followNow = !smodel || smodel.shouldFollowScroll(pageMetrics());
        state.follow = followNow;
        const keepScroll = followNow ? null : messageWindow.scrollTop;
        state.messages = messages;
        renderMessages();
        if (followNow) scrollToBottom();
        else messageWindow.scrollTop = keepScroll;
      }
      state.session = session;
      setDetailTitle(session.title || '会话');
      renderDetailMeta(session);
    } catch { /* 轮询静默失败，等下一轮 */ } finally { refreshGate.end(token); }
  }

  function renderQuestion({ forceReplaceId = null } = {}) {
    const existingCard = questionBox.querySelector?.('.sessions-question-card');
    const existingId = existingCard?.getAttribute?.('data-question-id') || '';
    const isAnsweredLocal = existingId && (
      (forceReplaceId !== null && String(forceReplaceId) === existingId)
      || Boolean(smodel?.isCardAnsweredLocal ? smodel.isCardAnsweredLocal(existingId) : smodel?.locallyAnsweredIds?.()?.includes?.(existingId))
    );
    const keepPinned = Boolean(existingCard && existingId && !isAnsweredLocal && hasQuestionLiveInteraction(existingCard));

    pendingStrip.hidden = true;
    if (!qmodel || !state.group || !state.group.questions.length) {
      if (keepPinned) {
        questionBox.hidden = false;
        for (const child of [...(questionBox.children || [])]) {
          if (child !== existingCard) child.remove ? child.remove() : questionBox.removeChild(child);
        }
        return;
      }
      questionBox.replaceChildren();
      // 普通会话不使用 Hub 问题卡片；没有真实问题时保持干净，不显示误导性的空问题提示。
      questionBox.hidden = true;
      return;
    }
    questionBox.hidden = false;
    const binding = qmodel.buildQuestionGroupBinding(state.group);
    const remaining = Math.max(0, binding.total - binding.answeredCount);
    pendingStrip.hidden = remaining === 0;
    if (remaining > 0) pendingStrip.textContent = t('还有 {0} 个问题待回答 · 立即定位', remaining);
    const track = node('div', { className: 'sessions-progress-track', attrs: { role: 'progressbar', 'aria-valuenow': binding.percent } });
    for (let i = 0; i < binding.total; i += 1) {
      track.appendChild(node('span', { className: i < binding.answeredCount ? 'done' : '' }));
    }
    const progressEl = node('div', { className: 'sessions-progress' }, [
      node('strong', { text: t('需要您的回答 · {0}/{1}', binding.answeredCount, binding.total) }),
      track,
    ]);

    let cardToMount = null;
    if (keepPinned) {
      cardToMount = existingCard;
      if (binding.active && String(binding.active.id) === existingId) {
        let errEl = existingCard.querySelector?.('[data-question-error]');
        if (binding.active.state === 'failed') {
          if (!errEl) {
            errEl = node('p', { className: 'status error', attrs: { 'data-question-error': '' } });
            const h3 = existingCard.querySelector?.('h3');
            if (h3?.after) h3.after(errEl);
            else existingCard.prepend(errEl);
          }
          errEl.textContent = binding.active.error || '提交失败，请重试';
        } else if (errEl) {
          errEl.remove?.();
        }
      }
    } else if (binding.active) {
      const active = binding.active;
      const card = node('div', {
        className: 'sessions-question-card',
        attrs: { 'data-question-id': String(active.id), 'data-card-id': String(active.id) },
      }, [
        node('span', { className: 'sessions-question-count', text: t('问题 {0} / {1} · {2}', binding.answeredCount + 1, binding.total, t(active.kindLabel)) }),
        node('h3', { text: active.prompt }),
      ]);
      if (active.state === 'failed') card.appendChild(node('p', { className: 'status error', attrs: { 'data-question-error': '' }, text: active.error || '提交失败，请重试' }));
      if (active.answerInput === 'choice') {
        const options = node('div', { className: 'sessions-options' });
        for (const option of active.options) {
          const button = node('button', {
            type: 'button', className: 'sessions-option', attrs: { 'aria-pressed': String(option === active.selected) }, text: option,
          });
          button.addEventListener('click', () => {
            state.group = qmodel.selectOption(state.group, active.id, option);
            ctx.hooks?.haptic?.tap?.();
            renderQuestion();
            saveContext();
          });
          options.appendChild(button);
        }
        card.appendChild(options);
      } else {
        const input = node('textarea', {
          className: 'sessions-question-input',
          attrs: { rows: '2', placeholder: t(active.answerInput === 'voice' ? '输入或口述回答，文字可编辑' : '输入回答…'), 'aria-label': t('问题回答') },
        });
        input.value = active.draft;
        input.addEventListener('compositionstart', () => { questionComposingSet.add(input); });
        input.addEventListener('compositionend', () => { questionComposingSet.delete(input); });
        input.addEventListener('input', () => {
          state.group = qmodel.setDraft(state.group, active.id, input.value);
          state.drafts.question = input.value;
          // 回答链路（fix4）：文字题渲染时草稿为空、按钮禁用；输入后必须同步解锁，
          // 否则文字决策卡永远提交不了，卡片一直挂在待答里「不消失」。
          const submitBtn = questionBox.querySelector('.sessions-question-submit');
          if (submitBtn) submitBtn.disabled = !String(input.value).trim();
          saveContext();
        });
        card.appendChild(input);
        grow(input);
        if (active.answerInput === 'voice') card.appendChild(node('p', { className: 'hint', text: t('语音仅转写为文字，确认后才会提交'), attrs: { 'data-question-label': '语音仅转写为文字，确认后才会提交' } }));
      }
      const submit = node('button', {
        type: 'button', className: 'primary sessions-question-submit', text: t('提交并继续'),
        attrs: active.canSubmit ? {} : { disabled: '' },
      });
      submit.addEventListener('click', () => { void submitQuestion(active); });
      card.appendChild(submit);
      cardToMount = card;
    } else {
      cardToMount = node('p', { className: 'hint', text: t('全部问题均已回答，内容已保留在会话中'), attrs: { 'data-question-label': '全部问题均已回答，内容已保留在会话中' } });
    }

    const answered = node('div', { className: 'sessions-answered' });
    for (const item of binding.answeredList) {
      const row = node('div', { className: 'sessions-answered-row' }, [
        node('strong', { text: item.prompt }),
        node('span', { className: 'sessions-answer', text: item.collapsed ? t('已回答（点开回看）') : item.answer, attrs: item.collapsed ? { 'data-question-label': '已回答（点开回看）' } : {} }),
      ]);
      const toggle = node('button', { type: 'button', text: t(item.collapsed ? '展开' : '折叠'), attrs: { 'data-question-label': item.collapsed ? '展开' : '折叠' } });
      toggle.addEventListener('click', () => {
        state.group = qmodel.toggleAnswered(state.group, item.id);
        renderQuestion();
        saveContext();
      });
      row.appendChild(toggle);
      answered.appendChild(row);
    }

    if (keepPinned && existingCard.parentElement === questionBox) {
      for (const child of [...(questionBox.children || [])]) {
        if (child !== existingCard) child.remove ? child.remove() : questionBox.removeChild(child);
      }
      questionBox.insertBefore(progressEl, existingCard);
      if (answered.childElementCount) questionBox.appendChild(answered);
    } else {
      questionBox.replaceChildren(progressEl, cardToMount, ...(answered.childElementCount ? [answered] : []));
    }
  }

  function translateQuestionLabels() {
    if (!qmodel || !state.group) return;
    const binding = qmodel.buildQuestionGroupBinding(state.group);
    const remaining = Math.max(0, binding.total - binding.answeredCount);
    if (remaining) pendingStrip.textContent = t('还有 {0} 个问题待回答 · 立即定位', remaining);
    const progress = questionBox.querySelector('.sessions-progress strong');
    if (progress) progress.textContent = t('需要您的回答 · {0}/{1}', binding.answeredCount, binding.total);
    const count = questionBox.querySelector('.sessions-question-count');
    if (count && binding.active) count.textContent = t('问题 {0} / {1} · {2}', binding.answeredCount + 1, binding.total, t(binding.active.kindLabel));
    const input = questionBox.querySelector('.sessions-question-input');
    if (input && binding.active) {
      input.placeholder = t(binding.active.answerInput === 'voice' ? '输入或口述回答，文字可编辑' : '输入回答…');
      input.setAttribute('aria-label', t('问题回答'));
    }
    const submit = questionBox.querySelector('.sessions-question-submit');
    if (submit) submit.textContent = t('提交并继续');
    questionBox.querySelectorAll('[data-question-label]').forEach(el => { el.textContent = t(el.dataset.questionLabel); });
  }

  async function submitQuestion(active) {
    if (!qmodel || !write || active.state === 'answered') return;
    const question = state.group.questions.find(item => item.id === active.id);
    const payload = qmodel.answerPayload(question, active.kind === 'choice' ? active.selected : undefined);
    if (active.kind !== 'choice' && !String(payload.text || '').trim()) return;
    const button = questionBox.querySelector('.sessions-question-submit');
    if (button) button.disabled = true;
    try {
      const answerResult = await write.answerCard(active.id, payload);
      const handledNotice = smodel?.buildCardAnsweredNotice?.(answerResult, active);
      cardNoticeEl.textContent = handledNotice ? handledNotice.text : '';
      cardNoticeEl.hidden = !handledNotice;
      // 回答链路闭环（fix4）：state.cards 是重建待回答组的唯一来源，回答成功后必须本地同步为已答，
      // 否则切到别的会话/重建分组时已答卡片又以未答形式复活。
      if (qmodel.markCardAnswered) state.cards = qmodel.markCardAnswered(state.cards, active.id, payload);
      // 回答成功：卡已在 Hub 结案，立即从会话卡组移除（不留「已回答」残留行）。
      state.group = smodel
        ? smodel.pruneQuestionGroup(state.group, state.group.questions.map(item => item.id).filter(id => String(id) !== String(active.id)))
        : qmodel.submitAnswer(state.group, active.id, active.kind === 'choice' ? active.selected : payload.text, { ok: true });
      ctx.hooks?.haptic?.success?.();
      ctx.hooks?.notify?.refresh?.({ force: true });
      renderQuestion({ forceReplaceId: active.id });
      saveContext();
      return;
    } catch (error) {
      state.group = qmodel.submitAnswer(state.group, active.id, null, { ok: false, error: error?.message || '提交失败，请重试' });
    }
    renderQuestion();
    saveContext();
  }

  // ---- 消息：虚拟列表 + 流式跟随 + 长按菜单 ----
  function bubbleContent(message) {
    const bubble = node('div', { className: 'sessions-bubble' });
    if (message.role === '主人' || !passphraseModel) { bubble.textContent = message.text || ''; return bubble; }
    for (const part of passphraseModel.splitCopyBlocks(message.text)) {
      if (part.type === 'copy-block') {
        const button = node('button', { className: 'copy-block-button', text: t('复制'), attrs: { type: 'button', 'aria-live': 'polite', 'data-i18n-message': '复制' } });
        const box = node('div', { className: 'copy-block' }, [
          node('div', { className: 'copy-block-bar' }, [node('span', { className: 'copy-block-language', text: part.language }), button]),
          node('pre', { text: part.text }),
        ]);
        let reset;
        button.addEventListener('click', async () => {
          const ok = await passphraseModel.copyReplyText(part.text);
          clearTimeout(reset);
          button.dataset.i18nMessage = ok ? '已复制' : '复制失败';
          button.textContent = t(button.dataset.i18nMessage);
          box.classList.toggle('copy-block-failed', !ok);
          reset = setTimeout(() => {
            button.dataset.i18nMessage = '复制';
            button.textContent = t('复制');
            box.classList.remove('copy-block-failed');
          }, 1200);
        });
        bubble.appendChild(box);
        continue;
      }
      for (const phrase of passphraseModel.splitPassphrases(part.text)) {
        if (phrase.type === 'text') { bubble.appendChild(document.createTextNode(phrase.text)); continue; }
        const wrap = node('span', { className: 'passphrase' }, [document.createTextNode(`「${phrase.value}」`)]);
        const button = node('button', { className: 'copy-phrase', text: t('复制'), attrs: { type: 'button', title: t('复制这句口令（不含引号）'), 'data-i18n-message': '复制' } });
        button.addEventListener('click', async () => {
          const ok = await copyText(phrase.value);
          button.dataset.i18nMessage = ok ? '已复制' : '复制失败';
          button.textContent = t(button.dataset.i18nMessage);
          setTimeout(() => { button.dataset.i18nMessage = '复制'; button.textContent = t('复制'); }, 1200);
        });
        wrap.appendChild(button);
        bubble.appendChild(wrap);
      }
    }
    return bubble;
  }

  function messageNode(message) {
    const gateKind = mobileMissionGateKind(message.text);
    const role = message.role || '会话';
    const roleNode = node('span', { className: 'sessions-role', text: role === '主人' || role === '会话' ? t(role) : role });
    if (role === '主人' || role === '会话') roleNode.dataset.i18nRole = role;
    const box = node('div', { className: `sessions-message${message.role === '主人' ? ' user' : ''}${gateKind ? ` sessions-gate-notice ${gateKind}` : ''}` }, [
      ...(gateKind ? [] : [roleNode]),
      bubbleContent(message),
    ]);
    if (gateKind) box.dataset.gateNotice = gateKind;
    if (message.at) box.appendChild(node('span', { className: 'sessions-time', text: message.at }));
    if (message.sendState === 'sending') box.appendChild(node('span', { className: 'sessions-time sessions-send-state', text: t('发送中…'), attrs: { 'data-i18n-message': '发送中…' } }));
    if (message.sendState === 'failed') {
      box.appendChild(node('span', { className: 'sessions-time sessions-send-state failed', text: t('发送失败'), attrs: { 'data-i18n-message': '发送失败' } }));
      box.appendChild(node('button', { type: 'button', className: 'sessions-retry', text: t('重试'), attrs: { 'data-local-id': message.localId, 'data-i18n-message': '重试' } }));
    }
    if (message.image) box.appendChild(Object.assign(node('img', { className: 'sessions-image', attrs: { alt: t('消息图片'), loading: 'lazy' } }), { src: message.image }));
    let timer = null;
    const show = event => showMenu(message.text || '', event.clientX || 40, event.clientY || 80);
    box.addEventListener('pointerdown', event => {
      timer = setTimeout(() => show(event), 500);
    });
    const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
    box.addEventListener('pointerup', clear);
    box.addEventListener('pointercancel', clear);
    box.addEventListener('pointerleave', clear);
    box.addEventListener('contextmenu', event => { event.preventDefault(); show(event); });
    return box;
  }

  function translateMessageLabels() {
    messageWindow.querySelectorAll('.copy-phrase').forEach(el => { el.title = t('复制这句口令（不含引号）'); });
    messageWindow.querySelectorAll('[data-i18n-role]').forEach(el => { el.textContent = t(el.dataset.i18nRole); });
    messageWindow.querySelectorAll('[data-i18n-message]').forEach(el => { el.textContent = t(el.dataset.i18nMessage); });
    messageWindow.querySelectorAll('.sessions-image').forEach(el => { el.alt = t('消息图片'); });
  }

  function renderMessages() {
    const total = state.messages.length;
    messageWindow.replaceChildren();
    if (!total) messageWindow.appendChild(node('p', { className: 'hint', text: t('暂无在线转录；可查看归档会话或等待新消息'), attrs: { 'data-i18n-message': '暂无在线转录；可查看归档会话或等待新消息' } }));
    else for (const message of state.messages) messageWindow.appendChild(messageNode(message));
    // 运行状态贴在消息流末尾（与网页「Agent 正在响应」同位置）：重渲染消息后仍保留。
    messageWindow.appendChild(runStatus);
    messageWindow.appendChild(questionBox);
    backBottom.hidden = state.follow;
  }

  // 整页滚动跟随：滚离底部时显示「回到底部」，停止跟随；回到底部恢复跟随。
  messageWindow.addEventListener('scroll', () => {
    if (state.view !== 'detail') return;
    if (smodel) state.follow = smodel.shouldFollowScroll(pageMetrics());
    backBottom.hidden = state.follow;
  }, { passive: true });
  backBottom.addEventListener('click', () => {
    state.follow = true;
    backBottom.hidden = true;
    scrollToBottom('smooth');
  });

  let streamFrames = [];
  let streamScheduled = false;
  function appendStream(text) {
    if (!text) return;
    const follow = !smodel || smodel.shouldFollowScroll(pageMetrics());
    streamFrames.push(String(text));
    if (streamScheduled) return;
    streamScheduled = true;
    requestAnimationFrame(() => {
      streamScheduled = false;
      const merged = smodel ? smodel.mergeStreamFrames(streamFrames.splice(0)) : streamFrames.splice(0).join('');
      if (!merged) return;
      const last = state.messages[state.messages.length - 1];
      if (last && last.role === '会话' && last.streaming) last.text += merged;
      else state.messages.push({ role: '会话', text: merged, at: '', streaming: true });
      state.follow = follow;
      renderMessages();
      if (follow) scrollToBottom();
    });
  }

  function showMenu(text, x, y) {
    state.menuText = String(text || '');
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;
    menu.hidden = false;
  }
  menuCopy.addEventListener('click', () => {
    const text = state.menuText;
    menu.hidden = true;
    if (!text) return;
    void copyText(text, document).then(ok => {
      if (ok) return;
      // 失败要给可见反馈：真机上 clipboard 静默失败曾让用户以为"复制了其实没有"。
      menuCopy.textContent = t('复制失败，请长按选择复制');
      setTimeout(() => { menuCopy.textContent = t('复制'); }, 2000);
    });
  });
  document.addEventListener('click', event => {
    if (!menu.hidden && !menu.contains(event.target)) menu.hidden = true;
  });

  composerInput.value = state.drafts.composer;
  const updateSend = () => { const disabled = !(autogrow ? autogrow.canSend(composerInput.value) : composerInput.value.trim().length > 0); composerSend.disabled = disabled; steerBtn.disabled = false; }; // 打断按钮仅在运行中显示，空输入=纯停止，恒可点
  updateSend();
  composerInput.addEventListener('input', () => { state.drafts.composer = composerInput.value; updateSend(); saveContext(); });
  composerInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      // 空输入回车=静默无操作，与发送按钮 disabled 同口径（canSend）：Android IME 在通知深链
      // 进会话、输入连接关闭/焦点恢复时会补发合成 Enter，不得因此弹「请先输入消息内容」错误横幅。
      const empty = autogrow ? !autogrow.canSend(composerInput.value) : !composerInput.value.trim();
      if (empty) return;
      void sendComposer(false);
    }
  });
  growLater(composerInput, { maxRows: 4 }); // 会话输入框上限约 4 行（与 COMPOSER_MAX_ROWS 一致）
  micBtn.addEventListener('click', () => { ctx.hooks?.attachVoice?.(composerInput); });
  newMic.addEventListener('click', () => { ctx.hooks?.attachVoice?.(newPrompt); });
  growLater(newPrompt);
  // 双不可用（无录音能力且无原生识别器）：隐藏所有麦克风，键盘输入不受影响。
  window.addEventListener('autoloop:voice-unavailable', () => { micBtn.hidden = true; newMic.hidden = true; });
  // 乐观上屏：点发送立即清空输入、插入「发送中」气泡并进入「Agent 正在响应」态（不等轮询）；
  // 失败的气泡保留原文与附件，点「重试」复用同一条（同一 localId），不会重复入账。
  const outbox = new Map(); // localId → { text, interrupt, attachments }
  let localSeq = 0;
  async function deliver(localId) {
    const entry = outbox.get(localId);
    if (!entry || !write || !state.session) return;
    const sid = state.session.id;
    state.messages = autogrow.settleMessage(state.messages, localId, 'sending');
    state.respondingSince = Date.now();
    renderMessages();
    startDetailPolling();
    try {
      await write.sendMessage(sid, { text: entry.text, interrupt: entry.interrupt, attachments: entry.attachments });
      outbox.delete(localId);
      state.messages = autogrow.settleMessage(state.messages, localId, 'sent');
      renderMessages();
      ctx.hooks?.haptic?.tap?.();
      // 发完不整页 load：按「等回复」快拍 15s，首拍 800ms 只读活跃会话（并入 pollDelay 的 waiting 判断，不另起定时器）。
      state.awaitingUntil = Date.now() + 15000;
      setTimeout(() => { if (state.view === 'detail') void refreshDetail(); }, 800);
    } catch (error) {
      state.respondingSince = 0;
      state.messages = autogrow.settleMessage(state.messages, localId, 'failed');
      renderMessages();
      showBanner(() => t('发送失败：{0}（原文已保留，点消息下方「重试」）', error?.message || t('请重试')));
    }
  }
  // design:composer-interrupt —— 与网页同一套（设计稿 ② G/H）：输入为空 = 纯停止（不上屏气泡）；
  // 有内容 = 停止当前轮并立即发送（走 sendComposer(true) 乐观上屏）。失败显示红色横幅，输入保留。
  async function stopOnly() {
    // 空文本打断=纯停止：不上屏气泡，直接以空 text + interrupt:true 请求；失败给可见 banner。
    const sid = state.session.id;
    try {
      await write.sendMessage(sid, { text: '', interrupt: true });
      showBanner('');
      flashComposerNote(t('已停止当前轮'));
      ctx.hooks?.haptic?.tap?.();
      state.awaitingUntil = 0;
      setTimeout(() => { if (state.view === 'detail') void refreshDetail(); }, 300);
    } catch (error) {
      showBanner(() => t('停止失败：{0}', error?.message || t('请重试')));
    }
  }
  function sendComposer(interrupt) {
    const text = composerInput.value.trim();
    if (!write || !state.session || !autogrow) { showBanner(() => t('发送失败：会话尚未就绪，请稍后重试')); return Promise.resolve(); }
    if (!text) {
      if (interrupt === true) return stopOnly();
      showBanner(() => t('请先输入消息内容'));
      return Promise.resolve();
    }
    const localId = `local-${Date.now()}-${++localSeq}`;
    // 打断带内容：服务端按 interrupt 只取文本，附件留在输入区不随打断丢失（与网页同口径）
    const steering = interrupt === true;
    outbox.set(localId, { text, interrupt, attachments: steering ? [] : pendingAttachments });
    state.messages.push(autogrow.optimisticMessage(text, localId));
    composerInput.value = '';
    composerInput.dispatchEvent(new Event('autoloop-autogrow'));
    state.drafts.composer = '';
    state.follow = true;
    if (!steering) pendingAttachments = [];
    renderAttachments();
    updateSend();
    saveContext();
    scrollToBottomSoon();
    return deliver(localId);
  }
  const scrollToBottomSoon = () => { renderMessages(); scrollToBottom(); };
  messageWindow.addEventListener('click', event => {
    const btn = event.target.closest?.('.sessions-retry');
    if (btn?.dataset.localId) void deliver(btn.dataset.localId);
  });
  composerSend.addEventListener('click', () => { void sendComposer(false); });
  steerBtn.addEventListener('click', () => { void sendComposer(true); });

  detailPrompt.addEventListener('click', () => {
    state.promptExpanded = state.promptExpanded !== true;
    renderPrompt(state.session);
    saveContext();
  });
  detailBack.addEventListener('click', () => { if (!sessionPlugins?.back()) goList(); });
  artifactsBtn.addEventListener('click', () => { ctx.hooks?.openSessionArtifacts?.(state.session?.id); });

  // ---- 归档只读与恢复 ----
  // shortcut: 移动端会话页最多缓存最近 32 条已打开归档转录, 超出按 FIFO 淘汰重取
  const archiveTranscriptCache = new Map();
  async function openArchive(record) {
    if (!reader) return;
    const seq = ++archiveOpenSeq;
    const id = record?.id;
    let resolved = record;
    let loadError = '';
    let notFound = false;
    if (id && !Array.isArray(record?.messages) && typeof reader.readArchive === 'function') {
      const cached = archiveTranscriptCache.get(id);
      const stamp = record?.updatedAt || record?.closedAt || '';
      if (cached && (!stamp || !cached.stamp || cached.stamp === stamp)) {
        resolved = { ...record, ...cached.session };
      } else {
        const loaded = await reader.readArchive(id);
        if (seq !== archiveOpenSeq) return;
        if (loaded?.session) {
          archiveTranscriptCache.delete(id);
          archiveTranscriptCache.set(id, { session: loaded.session, stamp: stamp || loaded.session.updatedAt || loaded.session.closedAt || '' });
          while (archiveTranscriptCache.size > 32) archiveTranscriptCache.delete(archiveTranscriptCache.keys().next().value);
          resolved = { ...record, ...loaded.session };
        } else {
          loadError = loaded?.error || '转录读取失败，请返回重试';
          notFound = Boolean(loaded?.notFound);
        }
      }
    }
    state.archiveRecord = notFound ? null : resolved;
    archiveDisplay = { resolved, loadError, notFound };
    const detail = renderArchiveContent(archiveDisplay);
    archiveRestore.hidden = Boolean(detail.empty);
    archiveResume.hidden = Boolean(detail.empty);
    archiveArtifacts.hidden = Boolean(detail.empty) || !resolved?.id;
    renderResumePlatform(resolved);
    showView('archive', { navId: record?.id });
    // 平台清单每次进入存档页刷新一次；读取失败保留「默认」，不阻断继续调度。
    if (write?.listPlatforms) void write.listPlatforms().then(list => { state.platforms = list; if (state.archiveRecord === resolved) renderResumePlatform(resolved); }).catch(() => {});
  }
  function renderArchiveContent({ resolved, loadError, notFound }) {
    const detail = reader.archiveDetail(notFound ? null : resolved);
    archiveBody.replaceChildren();
    if (detail.empty) archiveBody.appendChild(node('p', { className: 'hint', text: loadError || detail.reason || '会话存档不存在或数据缺失' }));
    else {
      const count = Array.isArray(resolved?.messages)
        ? detail.transcriptCount
        : (Number.isInteger(resolved?.transcriptCount) && resolved.transcriptCount >= 0 ? resolved.transcriptCount : detail.transcriptCount);
      archiveBody.appendChild(node('h2', { text: detail.projectLabel || '已归档会话' }));
      archiveBody.appendChild(node('p', { className: 'sessions-meta', text: [t(detail.endStatusLabel || '未知'), t('{0} 条转录', count), t('只读')].join(' · ') }));
      if (loadError) {
        archiveBody.appendChild(node('p', { className: 'status error', text: loadError }));
      } else {
        const box = node('div', { className: 'sessions-archive-transcript' });
        for (const message of detail.messages.items || []) {
          box.appendChild(node('p', { className: 'sessions-archive-line', text: `${t(message.role)}：${message.text}` }));
        }
        archiveBody.appendChild(box);
      }
    }
    return detail;
  }
  let archivePlatformSignature = '';
  function renderResumePlatform(record) {
    const previous = archivePlatform.value;
    const view = resumePlatformOptions(state.platforms, record?.kind);
    // 选项没变就不重建：重建会收起正在展开的下拉，导致选不中
    const signature = JSON.stringify(view.options.map(item => [item.id, item.label]));
    if (archivePlatformSignature !== signature) {
      archivePlatform.replaceChildren(...view.options.map(item => node('option', { text: item.label, attrs: { value: item.id } })));
      archivePlatformSignature = signature;
    }
    archivePlatform.disabled = view.disabled;
    archivePlatform.title = view.hint;
    archivePlatform.value = view.options.some(item => item.id === previous) ? previous : '';
  }
  archiveBack.addEventListener('click', goList);
  archiveArtifacts.addEventListener('click', () => { if (state.archiveRecord?.id) ctx.hooks?.openSessionArtifacts?.(state.archiveRecord.id); });
  archiveRestore.addEventListener('click', () => { void restoreArchive(state.archiveRecord, archiveRestore); });

  async function restoreArchive(record, button) {
    if (!write || !smodel || !record?.id) return;
    button.disabled = true;
    try {
      // design:resume-no-fallback：以下拉所选为准；失败只提示原因，不换平台、不回退旧平台。
      await requestResume(ctx.client, record.id, archivePlatform.disabled ? '' : archivePlatform.value);
      if (state.list?.archived?.items) {
        const next = smodel.applyRestoreResult(state.list.archived, record.id, { ok: true, newSessionId: '已创建新会话' });
        state.list.archived = next;
        renderList(state.list);
      }
      ctx.hooks?.haptic?.success?.();
      goList();
      await reload();
    } catch (error) {
      if (state.list?.archived?.items) {
        state.list.archived = smodel.applyRestoreResult(state.list.archived, record.id, { ok: false, error: error?.message || '恢复失败，原记录已保留' });
        renderList(state.list);
      }
      showBanner(() => t('恢复失败：{0}（原归档已保留）', error?.message || t('请重试')));
    } finally {
      button.disabled = false;
    }
  }

  // ---- 新建项目（app-project-create） ----
  const pc = { busy: false, retryName: null, retryMode: null, closeTimer: null, remoteEdited: false };
  const pcShow = (el, text) => { el.textContent = text || ''; el.hidden = !text; };
  const pcClearMessages = () => {
    pcShow(pcOk, ''); pcShow(pcErr, ''); pcShow(pcBusy, '');
    pcRemoteLink.hidden = true; pcRemoteLink.removeAttribute('href'); pcRemoteLink.textContent = '';
  };
  const pcRefresh = () => {
    const name = pcName.value.trim();
    const remoteName = pcRepoName.value.trim();
    const remoteOk = validRemoteRepoName(remoteName);
    const check = validateProjectName(name);
    const preview = previewProjectPaths(name);
    pcName.classList.toggle('invalid', name.length > 0 && !check.ok);
    pcName.setAttribute('aria-invalid', String(name.length > 0 && !check.ok));
    pcRepoName.classList.toggle('invalid', remoteName.length > 0 && !remoteOk);
    pcRepoName.setAttribute('aria-invalid', String(remoteName.length > 0 && !remoteOk));
    pcLocal.textContent = preview ? preview.localText : '';
    pcRemote.textContent = preview ? t('远端：{0}（{1}，origin + 首推）', `github.com/${PROJECT_REMOTE_OWNER}/${remoteName || t('请填写名称')}`, pcPublic.checked ? t('公开') : t('私有')) : '';
    pcLocal.hidden = pcRemote.hidden = !preview;
    pcHint.textContent = preview ? '' : check.message;
    pcHint.hidden = Boolean(preview);
    pcHint.classList.toggle('project-create-invalid', name.length > 0 && !check.ok);
    pcSubmit.disabled = pc.busy || !check.ok || !remoteOk;
    pcCancel.disabled = pc.busy;
    pcName.disabled = pc.busy;
    pcRepoName.disabled = pcPrivate.disabled = pcPublic.disabled = pc.busy || pc.retryMode === 'remote';
    pcAgents.disabled = pc.busy || Boolean(pc.retryName);
    pcDeploy.disabled = pc.busy || Boolean(pc.retryName);
    // 子选项依赖父选项：只有勾选 AGENTS.md 才显示「直接部署」，取消父选项时子选项复位。
    pcDeployBox.hidden = !pcAgents.checked;
    if (!pcAgents.checked) pcDeploy.checked = false;
    pcDeployHint.textContent = t(pcDeploy.checked ? AGENTS_OPTION_TEXT.deployOn : AGENTS_OPTION_TEXT.deployOff);
  };
  const openProjectCreate = () => {
    if (pc.closeTimer) { clearTimeout(pc.closeTimer); pc.closeTimer = null; }
    pc.busy = false; pc.retryName = null; pc.retryMode = null;
    pcName.value = ''; pcRepoName.value = ''; pc.remoteEdited = false; pcPrivate.checked = true; pcPublic.checked = false; pcAgents.checked = false; pcDeploy.checked = false;
    pcClearMessages();
    pcSheet.setAttribute('aria-label', t('新建项目'));
    pcName.placeholder = t('例如 my-new-tool');
    pcRepoName.placeholder = t('例如 my-project');
    pcSubmit.textContent = t('创建项目');
    pcMask.hidden = false; pcSheet.hidden = false;
    host.classList.add('project-create-open');
    pcRefresh();
    setTimeout(() => pcName.focus(), 0);
  };
  const closeProjectCreate = () => {
    if (pc.busy) return;
    if (pc.closeTimer) { clearTimeout(pc.closeTimer); pc.closeTimer = null; }
    pcMask.hidden = true; pcSheet.hidden = true;
    host.classList.remove('project-create-open');
    projectCreateBtn.focus?.();
  };
  // 成功后就地更新项目选择：并入列表、选中新项目；随后后台重读 /api/projects 对齐服务端（失败不影响已选中）。
  const adoptCreatedProject = project => {
    const item = { id: project.path, label: project.name || project.path };
    if (!state.projects.some(existing => existing.id === item.id)) state.projects = [...state.projects, item];
    state.activeProject = item.id;
    if (smodel) renderNewForm();
    void ctx.hooks?.projectFilter?.reload?.();
    void ctx.client.api('projects').then(result => {
      if (!Array.isArray(result?.projects)) return;
      const fresh = result.projects.map(entry => ({ id: entry.path, label: entry.name || entry.path })).filter(entry => entry.id);
      if (fresh.some(entry => entry.id === item.id)) { state.projects = fresh; if (smodel) renderNewForm(); }
    }).catch(() => {});
  };
  const openRemoteProjectManage = () => {
    if (typeof ctx.hooks?.projectFilter?.openManage === 'function') {
      ctx.hooks.projectFilter.openManage('list');
    }
  };
  // 管理项目入口统一在顶部，会话页不再挂监听。
  window.addEventListener('autoloop:projects-changed', () => {
    void ctx.client.api('projects').then(result => {
      if (!Array.isArray(result?.projects)) return;
      state.projects = result.projects.map(entry => ({ id: entry.path, label: entry.name || entry.path })).filter(entry => entry.id);
      if (state.activeProject && !state.projects.some(entry => entry.id === state.activeProject)) {
        state.activeProject = state.projects[0]?.id || '';
      }
      if (smodel) renderNewForm();
    }).catch(() => {});
  });
  const submitProjectCreate = async () => {
    if (pc.busy) return;
    const name = pcName.value.trim();
    const remoteName = pcRepoName.value.trim();
    const visibility = pcPublic.checked ? 'public' : 'private';
    if (!validateProjectName(name).ok || !validRemoteRepoName(remoteName)) { pcRefresh(); return; }
    const isRetry = pc.retryName === name;
    const retryWiring = isRetry && pc.retryMode === 'wiring';
    const retryRemote = isRetry && pc.retryMode !== 'wiring';
    pc.busy = true;
    pcClearMessages();
    pcShow(pcBusy, retryWiring
      ? t('正在补齐后台规则接线（零远端 Git 操作）…')
      : (retryRemote ? t('正在重试关联远端（创建远端 → 推送）…') : t('正在创建（本地 → 远端 → 推送）…')));
    pcRefresh();
    const outcome = await requestProjectCreate(ctx.client, {
      name,
      remoteName,
      visibility,
      retryRemote,
      retryWiring,
      agentsMd: pcAgents.checked,
      directDeploy: pcAgents.checked && pcDeploy.checked,
    });
    pc.busy = false;
    pcShow(pcBusy, '');
    if (outcome.status === 'success') {
      pc.retryName = null;
      pc.retryMode = null;
      adoptCreatedProject(outcome.project);
      ctx.hooks?.haptic?.success?.();
      pcShow(pcOk, retryWiring
        ? t('✓ 规则接线已补齐：{0} 已保留在项目列表并选中。', outcome.project.name)
        : t('✓ 创建成功：本地 + GitHub {0}远端就绪，{1} 已加入项目列表并选中。', visibility === 'public' ? t('公开') : t('私有'), outcome.project.name));
      if (outcome.remoteUrl && /^https:\/\/github\.com\//.test(outcome.remoteUrl)) {
        pcRemoteLink.href = outcome.remoteUrl;
        pcRemoteLink.textContent = outcome.remoteUrl.replace(/^https:\/\//, '');
        pcRemoteLink.hidden = false;
      }
      pcRefresh();
      pcSubmit.disabled = true;
      pc.closeTimer = setTimeout(() => { pc.closeTimer = null; closeProjectCreate(); }, 1500);
      return;
    }
    if (outcome.status === 'wiring-error') {
      if (outcome.project) adoptCreatedProject(outcome.project);
      if (outcome.remoteUrl && /^https:\/\/github\.com\//.test(outcome.remoteUrl)) {
        pcRemoteLink.href = outcome.remoteUrl;
        pcRemoteLink.textContent = outcome.remoteUrl.replace(/^https:\/\//, '');
        pcRemoteLink.hidden = false;
      }
      pc.retryName = outcome.retryable ? name : null;
      pc.retryMode = outcome.retryable ? 'wiring' : null;
      pcShow(pcErr, `✗ ${outcome.message}`);
      pcRefresh();
      if (outcome.retryable) pcSubmit.textContent = t('补齐规则接线');
      return;
    }
    if (outcome.status === 'remote-error') {
      // 本地已建好并保留：项目立即可选；再点同名提交只补远端，不重复建本地目录。
      if (outcome.project) adoptCreatedProject(outcome.project);
      pc.retryName = outcome.retryable ? name : null;
      pc.retryMode = outcome.retryable ? 'remote' : null;
      pcShow(pcErr, `✗ ${outcome.message}`);
      pcRefresh();
      if (outcome.retryable) pcSubmit.textContent = t('重试关联远端');
      return;
    }
    pcShow(pcErr, outcome.status === 'local-error' ? t('✗ 创建失败：{0}', outcome.message) : `✗ ${outcome.message}`);
    pcRefresh();
  };
  projectCreateBtn.addEventListener('click', openProjectCreate);
  pcCancel.addEventListener('click', closeProjectCreate);
  pcMask.addEventListener('click', closeProjectCreate);
  pcName.addEventListener('input', () => {
    // 名称改动即作废「重试关联 / 补齐规则接线」状态与旧提示，回到普通创建。
    if (pc.retryName && pcName.value.trim() !== pc.retryName) { pc.retryName = null; pc.retryMode = null; pcSubmit.textContent = t('创建项目'); }
    if (!pc.remoteEdited) pcRepoName.value = validRemoteRepoName(pcName.value.trim()) ? pcName.value.trim() : '';
    pcClearMessages();
    pcRefresh();
  });
  pcRepoName.addEventListener('input', () => { pc.remoteEdited = true; pcRefresh(); });
  pcPrivate.addEventListener('change', pcRefresh);
  pcPublic.addEventListener('change', pcRefresh);
  pcSheet.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing && event.target?.tagName !== 'BUTTON' && event.target?.tagName !== 'A') event.preventDefault(); });
  pcAgents.addEventListener('change', pcRefresh);
  pcDeploy.addEventListener('change', pcRefresh);
  pcSubmit.addEventListener('click', () => { void submitProjectCreate(); });

  // ---- 新建会话 ----
  // design:newsession-attach 草稿式待发附件：与提示词草稿一样在新建页保留，创建成功才清空。
  let pendingNewAttachments = [];
  function renderNewAttachments() {
    newAttachmentList.replaceChildren(...pendingNewAttachments.map((item, index) => {
      const chip = node('span', { className: 'sessions-attachment-chip' });
      if (item.type.startsWith('image/')) chip.appendChild(node('img', { className: 'sessions-attachment-image', attrs: { alt: t('预览 {0}', item.name), src: `data:${item.type};base64,${item.dataBase64}` } }));
      chip.appendChild(node('span', { text: `${item.name} · ${Math.ceil(item.size / 1024)}KB` }));
      const remove = node('button', { type: 'button', text: '✕', attrs: { 'aria-label': t('移除附件 {0}', item.name) } });
      remove.addEventListener('click', () => { pendingNewAttachments.splice(index, 1); renderNewAttachments(); });
      chip.appendChild(remove);
      return chip;
    }));
  }
  newAttachBtn.addEventListener('click', () => { newAttachmentInput.click(); });
  newAttachmentInput.addEventListener('change', async () => {
    showBanner('');
    const files = [...(newAttachmentInput.files || [])];
    newAttachmentInput.value = '';
    const problems = await collectAttachmentFiles({ files, pending: pendingNewAttachments });
    renderNewAttachments();
    if (problems.length) showBanner(problems.join('；'));
  });
  newProjects.addEventListener('change', () => { state.activeProject = newProjects.value; });
  newPlatform.addEventListener('change', () => { state.selectedPlatform = newPlatform.value; renderNewForm(); });
  newTier.addEventListener('change', () => { state.selectedTier = newTier.value; renderNewForm(); });
  // design:newsession-default-normal 类型默认普通会话：输入不请求首句分类，类型不随输入变化。
  // design:newsession-dispatch-preselect 用户未手动选类型时，命中调度口令特征把类型预选成调度会话（不自动创建、不自动发送）。
  newPrompt.addEventListener('input', () => {
    state.newPrompt = newPrompt.value;
    if (!state.kindPicked) {
      const hit = looksLikeDispatchPrompt(newPrompt.value);
      const next = hit ? 'scheduling' : null;
      if (next !== state.selectedKind) state.selectedKind = next;
    }
    renderNewForm();
  });

  function renderNewForm() {
    if (!smodel) return;
    const form = smodel.buildNewSessionForm({
      projects: state.projects, prompt: state.newPrompt,
      classification: null, selectedKind: state.selectedKind || 'normal',
      platforms: state.platforms, selectedPlatform: state.selectedPlatform,
    });
    newPlatform.replaceChildren(...form.platformOptions.map(item => {
      const platform = state.platforms.find(entry => entry.id === item.id);
      const base = platform ? `${platform.name || platform.id}${platform.defaultModel ? ` · ${platform.defaultModel}` : ''}` : item.label;
      const reason = platform?.unavailableReason ? t('（{0}）', platform.unavailableReason) : '';
      const label = !item.id ? t('默认平台') : platform?.availability === 'unknown' ? base + t(' · ⚠ 状态未知{0}，可试运行', reason) : base;
      return node('option', { text: label, attrs: { value: item.id } });
    }));
    newPlatform.value = form.selectedPlatform;
    const tierUi = resolveSessionTierControl({
      kind: form.selectedKind,
      platforms: state.platforms,
      selectedPlatform: form.selectedPlatform,
      selectedTier: state.selectedTier,
      // P2-1：平台留默认时按会话类型取管理后台默认平台（设计/普通各一份），不再一律认 isDefault。
      defaultPlatformId: defaultPlatformIdForKind(state.adminPlatformModels, form.selectedKind),
    });
    state.selectedTier = tierUi.selectedTier;
    newTier.replaceChildren(...tierUi.options.map(item => {
      const opt = node('option', { text: item.label, attrs: { value: item.id } });
      opt.disabled = item.disabled === true;
      return opt;
    }));
    newTier.disabled = tierUi.disabled;
    newTier.value = tierUi.selectedTier;
    newTierHint.textContent = tierUi.hint;
    newTierHint.hidden = !tierUi.hint;
    newProjects.replaceChildren(...(form.projectOptions.items.length
      ? form.projectOptions.items.map(item => {
        const option = node('option', { text: item.label, attrs: { value: item.id } });
        return option;
      })
      : [node('option', { text: t('暂无可选项目'), attrs: { value: '' } })]));
    if (state.activeProject) newProjects.value = state.activeProject;
    if (newPrompt.value !== form.prompt) newPrompt.value = form.prompt;
    // design:newsession-no-recommend 没有「· 推荐」后缀；是否改开设计会话由会话第一轮 agent 判断。
    newRecommend.textContent = !state.kindPicked && state.selectedKind === 'scheduling'
      ? t(DISPATCH_PRESELECT_HINT)
      : form.selectedKind !== 'normal' ? t('按你的选择创建{0}。', t(form.kindOptions.find(option => option.selected)?.label || '会话')) : t(NEW_SESSION_DEFAULT_HINT);
    const ordered = ['normal', 'design', 'scheduling'].map(id => form.kindOptions.find(option => option.id === id)).filter(Boolean);
    newKinds.replaceChildren(...ordered.map(option => {
      const chip = node('button', {
        type: 'button',
        className: `sessions-chip${option.selected ? ' active' : ''}`,
        text: t(option.label),
      });
      // design:newsession-manual-wins 手动点选的类型优先，按所选创建。
      chip.addEventListener('click', () => {
        state.selectedKind = option.id;
        state.kindPicked = true; // design:newsession-manual-wins 手动点选后不再自动改类型
        renderNewForm();
      });
      return chip;
    }));
    newSubmit.disabled = !form.canSubmit;
    regrow(); // 草稿被程序改写（如提交后清空）时同步回弹/长高
  }

  newSubmit.addEventListener('click', () => {
    void (async () => {
      if (!write) return;
      newSubmit.disabled = true;
      try {
        const chosenKind = state.selectedKind || 'normal';
        const chosenTier = chosenKind !== 'scheduling' && state.selectedTier ? state.selectedTier : undefined;
        const payload = {
          project: newProjects.value || state.activeProject,
          prompt: state.newPrompt,
          kind: chosenKind,
          platform: state.selectedPlatform || undefined,
          attachments: pendingNewAttachments,
        };
        if (chosenTier) await requestCreateSessionWithTier(ctx.client, { ...payload, tier: chosenTier });
        else await write.createSession(payload);
        ctx.hooks?.haptic?.success?.();
        state.newPrompt = '';
        state.selectedKind = null;
        state.kindPicked = false;
        state.selectedTier = '';
        pendingNewAttachments = [];
        renderNewAttachments();
        showView('list');
        await reload();
      } catch (error) {
        showBanner(() => t('创建失败：{0}', error?.message || t('请重试')));
      } finally {
        newSubmit.disabled = false;
      }
    })();
  });
  newView.querySelector('.sessions-back').addEventListener('click', goList);
  newButton.addEventListener('click', () => {
    // 草稿会保留（既有设计），所以重进新建页要按保留的文本重算预选，否则口令草稿会以普通会话提交。
    state.kindPicked = false;
    state.selectedKind = looksLikeDispatchPrompt(state.newPrompt) ? 'scheduling' : null;
    showView('new');
    renderNewForm();
    // 平台清单每次进入新建页刷新一次；读取失败保留「默认平台」，不阻断创建。
    if (write?.listPlatforms) void write.listPlatforms().then(list => { state.platforms = list; renderNewForm(); }).catch(() => {});
    // P2-1 分类型默认平台：与平台清单并行读管理后台配置，读到就重算档位；失败静默（沿用上次快照/旧口径），不阻断创建。
    void loadAdminPlatformModels(ctx.client).then(data => {
      if (!data) return;
      state.adminPlatformModels = data;
      renderNewForm();
    });
  });
  searchInput.addEventListener('input', event => {
    state.query = event.target.value;
    saveContext();
    applyFilters();
  });
  archivedToggle.addEventListener('click', () => {
    state.archivedExpanded = !state.archivedExpanded;
    if (state.list) renderList(state.list);
    saveContext();
  });

  // ---- 加载与生命周期 ----
  async function load({ quiet } = {}) {
    try {
      const [sessionModel, questionModel] = await modelPromise;
      passphraseModel = passphraseModel || await loadPassphraseModel().catch(() => null);
      if (!sessionModel || !questionModel) return;
      smodel = sessionModel;
      qmodel = questionModel;
      // 统一「卡已答」源订阅（2026-11-26 review g3a1 P2）：会话详情已打开时在别处（待办）
      // 办结的卡，登记瞬间就从当前卡组剔除并重渲染，不等整页重载——切回会话窗即已收起。
      smodel.onLocallyAnsweredChange?.(() => {
        if (state.view !== 'detail' || !state.session || !state.group) return;
        const pruned = smodel.pruneQuestionGroup(state.group,
          smodel.openCardsBySession(state.cards, state.session, qmodel?.cardsForSession).map(card => String(card.id)));
        if (pruned !== state.group) { state.group = pruned; renderQuestion(); saveContext(); }
      });
      reader = smodel.createSessionsReader({
        origin: ctx.client.origin,
        // 单请求 ≤8s：挂起的请求不再拖死首屏与在途闸；会话读取顺带取出决策卡（见 captureDecisions）。
        ...withDecisionCapture({ fetchImpl: fetchWithTimeout(null) }),
        getToken: () => ctx.client.tokenStore.get(),
        // 锁屏/解除授权后停止在途读取：壳状态翻转为不可展示主界面时，后续读取全部跳过。
        isActive: () => (typeof ctx.state?.canShowMain === 'function' ? ctx.state.canShowMain() : true),
      });
      write = smodel.createSessionsWrite(ctx.client, { translate: t });
      micBtn.hidden = !smodel.hasVoiceHook(ctx.hooks);
      micBtn.title = t(micBtn.hidden ? '当前未启用语音输入' : '语音输入');
      newMic.hidden = micBtn.hidden;
      newMic.title = micBtn.title;

      // 首屏三路读取同时发出（此前 projects → state → sessions/archives 串行，慢隧道下往返叠加）。
      // 会话列表只等 reader.load 就先渲染；projects/state 是旁路数据，到了再补，
      // 其中一路挂到超时也不拖住列表（审阅 P3-4：原先 Promise.all 让列表陪着等满 8s）。
      // 冷启动水合：还没有任何快照时先展示本地缓存的上次列表，隧道抖动期不再面对空白页。
      if (!state.snapshot && !lastGood) {
        const cached = readSessionsCache(cacheStorage, ctx.client.origin);
        if (cached) {
          lastGood = cached;
          state.snapshot = cached.snapshot;
          state.rawArchives = [];
          applyFilters();
          showConnBanner('正在连接控制台，先显示上次的列表…');
        }
      }
      const projectsP = ctx.client.api('projects').catch(() => null);
      const stateP = ctx.client.api('state').catch(() => null);
      const result = await reader.load({ kind: state.kind, query: state.query });
      // 活跃会话读取失败（sessions=null）但有最近成功数据：保留旧列表 + 如实横幅 + 自动重试，
      // 不整表变错误空态（不伪装成「暂无会话」，也不让列表凭空消失）。
      if (result.snapshot.sessions === null && lastGood) {
        state.snapshot = { ...lastGood.snapshot, sessionsError: result.snapshot.sessionsError };
        applyFilters();
        const at = formatCacheTime(lastGood.at);
        showConnBanner(`连接中断${at ? `，显示的是 ${at} 的列表` : '，显示上次的列表'}，会自动重试…`);
        scheduleLoadRetry();
        return;
      }
      // 无缓存可顶：按视图模型既有口径显示读取失败空态（不伪装成暂无会话），同样自动重试。
      if (result.snapshot.sessions === null) {
        state.lastResult = result;
        state.snapshot = result.snapshot;
        state.list = result.list;
        state.rawArchives = result.rawArchives;
        applyFilters();
        showConnBanner(`读取失败${result.snapshot.sessionsError ? `：${result.snapshot.sessionsError}` : ''}，会自动重试…`);
        scheduleLoadRetry();
        return;
      }
      state.lastResult = result;
      state.snapshot = result.snapshot;
      state.list = result.list;
      state.rawArchives = result.rawArchives;
      if (Array.isArray(result.snapshot.sessions)) {
        lastGood = { at: new Date().toISOString(), snapshot: result.snapshot };
        writeSessionsCache(cacheStorage, ctx.client.origin, result.snapshot);
        loadRetry.success();
        clearConnBanner();
      }
      applyFilters();
      if (!quiet) showBanner('');

      const projects = await projectsP;
      state.projects = Array.isArray(projects?.projects)
        ? projects.projects.map(item => ({ id: item.path, label: item.name || item.path })).filter(item => item.id)
        : [];
      const hubState = await stateP;
      state.cards = Array.isArray(hubState?.cards) ? hubState.cards : [];
      // 详情页打开时同步卡组：在「待我处理」或别的端已回答/结案的卡立即离开当前会话。
      if (hubState && smodel && qmodel && state.view === 'detail' && state.session && state.group) {
        const pruned = smodel.pruneQuestionGroup(state.group, smodel.openCardsBySession(state.cards, state.session, qmodel.cardsForSession).map(card => String(card.id)));
        if (pruned !== state.group) { state.group = pruned; renderQuestion(); saveContext(); }
      }
      // 待开会话（通知点开）要用卡片组装待回答组，等 state 到了再开。
      if (!quiet && typeof pendingOpener === 'function') void pendingOpener();
      ctx.hooks?.notify?.refresh?.();
    } catch (error) {
      if (lastGood) {
        state.snapshot = { ...lastGood.snapshot, sessionsError: String(error?.message || error || '读取失败') };
        applyFilters();
      }
      showConnBanner(`读取失败：${error?.message || error}，会自动重试…`);
      scheduleLoadRetry();
    }
  }
  reload = load;

  // 类型筛选与搜索在已缓存快照上本地即时过滤，不再每次点击都走网络（手机隧道往返数秒，反馈像没点上）。
  function applyFilters() {
    if (!state.snapshot || !smodel) return;
    const filter = ctx.hooks?.projectFilter?.current?.();
    let snapshot = state.snapshot;
    if (filter && !filter.isAll) {
      const matches = item => {
        const raw = String(item?.project || '').trim();
        return raw === filter.selectedId || raw === filter.selectedLabel || item?.projectLabel === filter.selectedId || item?.projectLabel === filter.selectedLabel;
      };
      snapshot = {
        ...snapshot,
        sessions: Array.isArray(snapshot.sessions) ? snapshot.sessions.filter(matches) : snapshot.sessions,
        archives: Array.isArray(snapshot.archives) ? snapshot.archives.filter(matches) : snapshot.archives,
      };
    }
    // 有关键词时：先取不带关键词的完整列表（既有视图模型只按标题/项目名过滤，会漏掉提示词与归档），
    // 再在其上做跨「进行中/已归档」的搜索；类型筛选取交集，项目筛选已在上面套用。
    state.list = smodel.buildSessionList(snapshot, { kind: state.kind, query: '' });
    state.search = searchSessionList({
      query: state.query, kind: state.kind,
      sessions: state.list.sessions.items, archives: state.list.archived.items, rawArchives: state.rawArchives,
    });
    renderList(state.list);
  }

  const main = document.getElementById('app-main');
  if (main && !main.hidden) void load();
  else if (main && typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      if (!main.hidden) { observer.disconnect(); void load(); }
    });
    observer.observe(main, { attributes: true, attributeFilter: ['hidden'] });
  }
  ctx.hooks?.projectFilter?.onChange?.(() => { applyFilters(); });
  window.addEventListener('online', () => { void load({ quiet: true }); });
  // 定时自动刷新与下拉刷新：只在当前 Tab 是会话且停在列表时整页重取（详情页有自己的 1~5 秒轮询）。
  // 自动刷新静默（失败不弹横幅，保留旧数据）；下拉是主人主动操作，失败照常提示。
  window.addEventListener('autoloop:tab-refresh', event => {
    const detail = event?.detail || {};
    if (detail.tab !== 'sessions' || host.hidden || state.view !== 'list') return;
    // 自动刷新会整表重建：左滑露出「关闭」/二次确认/手势进行中时跳过，下一拍再补，不打断主人的操作（主人下拉是主动刷新，不跳过）。
    if (detail.source === 'auto' && listInteractionBusy()) return;
    const running = load({ quiet: detail.source === 'auto' });
    if (typeof detail.track === 'function') detail.track(running);
  });
  window.addEventListener('pagehide', () => {
    stopDetailPolling();
    saveContext();
  });
  window.addEventListener('autoloop:view-popped', event => {
    if (event.detail?.type !== 'sessions') return;
    if (state.view === 'detail' && titleDialog.open) {
      titleDialog.close();
      syncNavStack('detail', state.detailSessionId);
      return;
    }
    if (state.view === 'detail' && sessionPlugins?.back()) {
      syncNavStack('detail', state.detailSessionId);
      return;
    }
    showView('list');
  });
  // 点击通知打开对应会话：事件可能早于首轮加载到达，所以加载完成后再取一次待开会话。
  async function openPendingSession() {
    const nmodel = await notifyPromise;
    const id = nmodel?.takePendingSession?.(window);
    if (!id) return;
    const permissionId = window.AutoloopPendingPermission;
    window.AutoloopPendingPermission = null;
    const find = () => (state.snapshot?.sessions || []).find(item => item.id === id);
    await load({ quiet: true });
    const target = find();
    if (target) {
      await openSession(target);
      if (permissionId) {
        const card = Array.from(detailActions.querySelectorAll('[data-permission]')).find(item => item.dataset.permission === permissionId);
        if (card) card.scrollIntoView({ block: 'center' });
        else showBanner(() => t('这条通知对应的权限请求已失效或已处理'));
      }
    }
    else { if (state.view !== 'list') showView('list'); showBanner(() => t('这条通知对应的会话已失效或已关闭')); }
  }
  pendingOpener = openPendingSession;
  window.addEventListener(OPEN_SESSION_EVENT_NAME, () => { void openPendingSession(); });
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(syncActiveSession).observe(host, { attributes: true, attributeFilter: ['hidden'] });
  }
  window.addEventListener('autoloop:sessions-stream', event => { appendStream(event.detail?.text); });
  window.addEventListener('autoloop:sessions-voice', event => {
    if (!qmodel || !state.group || !event.detail?.text || !bindingActiveId()) return;
    const targetId = bindingActiveId();
    state.group = qmodel.appendVoiceDraft(state.group, targetId, event.detail.text);
    const pinnedInput = questionBox.querySelector?.(`.sessions-question-card[data-question-id="${String(targetId)}"] .sessions-question-input`);
    if (pinnedInput) {
      const nextDraft = qmodel.buildQuestionGroupBinding(state.group).active?.draft ?? pinnedInput.value;
      pinnedInput.value = nextDraft;
      const submitBtn = questionBox.querySelector?.('.sessions-question-submit');
      if (submitBtn) submitBtn.disabled = !String(nextDraft).trim();
    }
    renderQuestion();
    saveContext();
  });
  function bindingActiveId() {
    if (!qmodel || !state.group) return null;
    return state.group.activeId;
  }
}
