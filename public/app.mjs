import { openRuleForm } from './rule-form.mjs';
import { renderProjectCreatePreview, renderProjectManageBody, projectNameValid, renderSummary, renderAttention, renderEnvironment, renderTimers, renderRules, renderRuns, renderCards, formatCardAnswer, safeProjectForCard, designConfirmSessions, renderSourceAuditProgress, renderWorkSections, renderSessionItems, sessionItemStatus, renderSessionSearchResults, searchSessions, renderSessionCard, renderArchivedSessions, platformOptionLabel, renderArchivedEntries, renderProjectProgress, chainUsageText, renderSessionAttachmentChips, QUEUE_EMPTY_HINT, steerNotice, UPGRADE_TEXT, composerStatusText, renderComposerStatusLine } from './views.mjs';
import { projectName } from './format.mjs';
import { projectForRun, projectForCard, matchesProject, collectProjects, scopedTotals, scopedSpending, timersForProject, chainUsage, chainNodeExecutors } from './status-sections.mjs';
import { el, openInlinePrompt, renderDecisionCards, renderArtifactPanel, buildHarmonySessionTopbar, SESSION_ATTACHMENT_ACCEPT } from './views.mjs';
import { buildDagView, renderHarmonyDagStage } from './progress-view.mjs';
import { initDag } from './dag-app.mjs';
import { initAdmin } from './admin-platform-models.mjs';
import { initDevices } from './device.mjs';
import { mountUpdateCheck, handoffPrompt, pickConsoleProject, mountHubUpdateCheck, hubHandoffPrompt } from './update-check.mjs';
import { stableReplace, hasLiveInteraction } from './dom-stable.mjs';
import { looksLikeDispatchPrompt, DISPATCH_PRESELECT_HINT } from './dispatch-prompt.mjs';
import { initSessionPlugins } from './session-plugins.mjs';
import { refreshArchiveView } from './archive-view.mjs';
import { renderMarkdown } from './markdown-view.mjs';
const isMacDevice = location.protocol === 'nomoto:' && location.hostname === 'console';
const state = { snapshot: null, rules: [], sessions: [], projects: [], excludedProjects: [], view: 'overview', loading: false, projectFilter: '', skipPinOnce: null, queueEditing: null, artifactsPanel: null, sessionTab: 'scheduling', selectedSession: '', sessionQuery: '', collapsedSessions: {}, archivedOpen: false, archivedView: '', sessionPlatforms: [], resumePlatformChoice: {}, sessionDrafts: {}, projectsRoot: '', createdProjects: [], pendingMessages: {}, attachments: {}, sourceAudits: { active: [], pendingCards: [], history: [] }, harmonyOuterPane: 'list', harmonyOuterPview: 'plugin', harmonySubpaneMode: 'none', harmonySelectedDagRun: '', harmonyDagArchiveOpen: false, harmonySessionMetaOpen: {} };
const harmonyDagState = { runs: [], detailsById: new Map() };
const isHarmonyShell = () => document.documentElement.dataset.shell === 'harmony';
if (new URLSearchParams(location.search).get('shell') === 'harmony') {
  document.documentElement.dataset.shell = 'harmony';
}
// Pura X Max 窗口折叠态（600vp 阈值）：兼容真机 vp 视口与 1264×1848 外屏 / 2584×1828 & 1828×2584 内屏物理像素仿真
function computeHarmonyFoldMode() {
  const w = window.innerWidth || document.documentElement.clientWidth || 0;
  const h = window.innerHeight || document.documentElement.clientHeight || 0;
  const dpr = window.devicePixelRatio || 1;
  const vpWidth = (dpr < 2 && Math.max(w, h) >= 1800 && Math.min(w, h) >= 1200) ? (w / 3.04) : w;
  return vpWidth < 600 ? 'outer' : 'inner';
}
function setHarmonyOuterPane(pane) {
  state.harmonyOuterPane = pane === 'detail' ? 'detail' : 'list';
  const viewEl = document.getElementById('view-sessions');
  if (viewEl) viewEl.dataset.outerSessionPane = state.harmonyOuterPane;
}
// shortcut: 浏览器内存最多缓存最近 32 条已打开归档转录, 超出按 FIFO 淘汰重取
const archivedTranscriptCache = new Map();
const archivedTranscriptInflight = new Map();
const designDispatchUi = new Map();
const sourceAuditSelections = new Map();
let archivedViewSeq = 0;
function clearArchivedView() { archivedViewSeq += 1; state.archivedView = ''; }
const $ = id => document.getElementById(id);
const sidebar = $('session-sidebar');
const sidebarToggle = $('session-sidebar-toggle');
const sidebarRail = $('session-sidebar-rail');
const sidebarPreference = 'autoloop:session-sidebar-collapsed';
function setSidebarCollapsed(collapsed, focus = false) {
  sidebar.closest('.session-layout').classList.toggle('is-sidebar-collapsed', collapsed);
  sidebar.hidden = collapsed;
  sidebarRail.hidden = !collapsed;
  for (const button of [sidebarToggle, sidebarRail]) button.setAttribute('aria-expanded', String(!collapsed));
  if (focus) {
    (collapsed ? sidebarRail : sidebarToggle).focus();
    try { localStorage.setItem(sidebarPreference, String(collapsed)); } catch { /* 存储不可用，保留本页状态 */ }
  }
}
try { setSidebarCollapsed(localStorage.getItem(sidebarPreference) === 'true'); } catch { /* 存储不可用，沿用默认展开 */ }
sidebarToggle.addEventListener('click', () => setSidebarCollapsed(true, true));
sidebarRail.addEventListener('click', () => setSidebarCollapsed(false, true));
// 非键控列表统一走稳定替换：容器内有选区/聚焦输入/指针按下时冻结本轮，
// 交互结束后下一轮轮询自动补齐（键控列表见下方 replaceKeyedPreserving）
function replace(id, nodes) { stableReplace(id, nodes); }
let noticeError = false;
let actionErrorAt = 0;
let currentNoticeText = '';
function setNoticeDom(text, isError = false) {
  currentNoticeText = String(text || '');
  const box = $('notice');
  let span = $('notice-text');
  if (!span || !box.querySelector('[data-action="dismiss-notice"]')) {
    span = el('span');
    span.id = 'notice-text';
    const dismiss = el('button', 'notice-dismiss', '×');
    dismiss.type = 'button';
    dismiss.dataset.action = 'dismiss-notice';
    dismiss.setAttribute('aria-label', '关闭报错');
    dismiss.title = '关闭报错';
    box.replaceChildren(span, dismiss);
  }
  span.textContent = currentNoticeText;
  box.classList.toggle('error', Boolean(isError && currentNoticeText));
  box.hidden = !currentNoticeText;
}
function showNotice(text) { noticeError = false; actionErrorAt = 0; setNoticeDom(text, false); }
function showErrorNotice(text) { setNoticeDom(text, false); noticeError = true; }
function showActionError(text) { noticeError = false; actionErrorAt = Date.now(); setNoticeDom(text, true); }
let toastTimer;
function showToast(text) { const box = $('toast'); box.textContent = text; box.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { box.hidden = true; }, 2800); }
function setConnection(online, text) { const node = $('connection'); node.className = `connection ${online ? 'online' : 'offline'}`; node.replaceChildren(el('span', 'dot'), document.createTextNode(text)); }
let lastRefreshErrorKey = '';
function reportRefreshFailure(message, { connected = false, hasData = false } = {}) {
  if (!hasData) {
    replace('summary', [el('div', 'empty', '暂时无法读取控制台数据，请检查自有域名是否指向控制台服务，或点击右上角「刷新」重试。')]);
  }
  const key = `${connected ? 'delayed' : hasData ? 'stale' : 'offline'}:${message}`;
  if (key === lastRefreshErrorKey) return;
  lastRefreshErrorKey = key;
  setConnection(connected, connected ? '数据更新延迟' : (hasData ? '数据更新延迟' : '连接失败'));
  showErrorNotice(`无法更新：${message}${hasData ? '（已保留上次内容）' : ''}`);
}
export const API_GET_TIMEOUT_MS = 10000;
export const API_WRITE_TIMEOUT_MS = 30000;
export const SESSION_POLL_TIMEOUT_MS = 8000;
export const INFLIGHT_STALE_MS = 12000;
export const MANUAL_REFRESH_TIMEOUT_MS = 10000;
const MANUAL_REFRESH_RELOAD_KEY = 'autoloop:manual-refresh-reloaded';
// 消费上一次手动刷新失败触发的整页重载标记：页面加载后的首次/后台自动刷新绝不再触发自动 reload，防止断网或 Mac 客户端无限循环。
try { if (sessionStorage.getItem(MANUAL_REFRESH_RELOAD_KEY)) sessionStorage.removeItem(MANUAL_REFRESH_RELOAD_KEY); } catch { /* 存储不可用时仅靠内存守卫 */ }
function createInflightGate({ staleMs = INFLIGHT_STALE_MS, now = () => Date.now() } = {}) {
  let holder = null;
  let since = 0;
  return {
    begin({ force = false } = {}) {
      if (holder !== null && !force && now() - since < staleMs) return null;
      holder = Symbol('inflight');
      since = now();
      return holder;
    },
    end(token) { if (token !== null && holder === token) holder = null; },
  };
}
export async function api(path, options = {}) {
  if (typeof path === 'string' && /^\/api\/(?:state|project-usage)(?:\?|$)/.test(path)) {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZone) path += `${path.includes('?') ? '&' : '?'}timeZone=${encodeURIComponent(timeZone)}`;
  }
  const { timeoutMs: customTimeout, onStale, ...fetchOptions } = options;
  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const timeoutMs = Number.isFinite(customTimeout) && customTimeout > 0
    ? customTimeout
    : (method === 'GET' ? API_GET_TIMEOUT_MS : API_WRITE_TIMEOUT_MS);
  const controller = new AbortController();
  const signal = fetchOptions.signal ? AbortSignal.any([fetchOptions.signal, controller.signal]) : controller.signal;
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('请求超时，请稍后重试'), { name: 'TimeoutError', code: 'REQUEST_TIMEOUT' }));
    }, timeoutMs);
    timer?.unref?.();
  });
  timedOut.catch(() => {});
  try {
    const response = await Promise.race([
      fetch(path, { ...fetchOptions, signal, headers: { ...(fetchOptions.body ? { 'content-type': 'application/json', 'x-console-request': '1' } : {}), ...fetchOptions.headers } }),
      timedOut,
    ]);
    const rawText = await Promise.race([response.text(), timedOut]);
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      const contentType = String(response.headers?.get('content-type') || '');
      const trimmed = String(rawText || '').trimStart();
      const isHtml = /text\/html/i.test(contentType) || /^<!doctype\s+html[\s>]|^<html[\s>]/i.test(trimmed);
      const error = new Error(isHtml
        ? `接口 ${path} 返回了网页（HTML）而非数据，请检查自有域名是否指向控制台服务`
        : `接口 ${path} 返回的数据不是有效 JSON，请检查服务状态`);
      error.code = isHtml ? 'NON_JSON_HTML_RESPONSE' : 'INVALID_JSON_RESPONSE';
      error.status = response.status;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(data.error || `请求失败（${response.status}）`);
      error.status = response.status;
      if (data.code) error.code = data.code;
      if (data.designHandoff) error.designHandoff = data.designHandoff;
      if (data.idempotent) error.idempotent = true;
      if (data.alreadyAnswered) error.alreadyAnswered = true;
      if (data.conflict) error.conflict = data.conflict; // 同项目同类型已有会话：界面据此给出继续/替换
      if (data.active) error.active = data.active;
      if (data.requiresConfirm) error.requiresConfirm = true;
      if (data.project) error.project = data.project;
      if (data.kind) { error.kind = data.kind; error.code = data.code; error.retryable = data.retryable === true; error.project = data.project || null; if (data.remote !== undefined) error.remote = data.remote; } // 新建项目：本地/远端/接线分类与重试入口
      throw error;
    }
    if (onStale && response.headers?.get('x-nomoto-state-stale') === '1') onStale();
    return data;
  } finally {
    clearTimeout(timer);
  }
}
let refreshPromise = null;
let sessionRefreshPromise = null;
const fullRefreshGate = createInflightGate({ staleMs: INFLIGHT_STALE_MS });
const sessionPollGate = createInflightGate({ staleMs: INFLIGHT_STALE_MS });
let fullRefreshSeq = 0;
let sessionPollSeq = 0;
const cardFeedback = new Map(); // cardId -> { status: 'submitting' | 'answered' | 'pending', answer, error, epoch }
let cardFeedbackEpoch = 0;
const sourceAuditDesignGates = new Map(); // auditId -> { handoff, creating: false, error: '' }

function normalizeDesignHandoff(raw, audit = null, fallbackId = '') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const auditChainId = String(src.auditChainId || audit?.id || fallbackId || '').trim();
  const project = String(src.project || audit?.project || '').trim();
  const items = Array.isArray(src.items)
    ? src.items.map(item => ({
      title: String(item?.title || '界面优化项').trim(),
      files: Array.isArray(item?.files) ? item.files.map(f => String(f || '').trim()).filter(Boolean) : [],
    })).filter(item => item.title || item.files.length)
    : [];
  const files = Array.isArray(src.files)
    ? src.files.map(f => String(f || '').trim()).filter(Boolean)
    : [...new Set(items.flatMap(item => item.files))];
  const prompt = typeof src.prompt === 'string' && src.prompt.trim() ? src.prompt.trim() : '';
  return { project, auditChainId, items, files, prompt };
}

function buildDesignGatePrompt(handoff) {
  if (handoff?.prompt) return handoff.prompt;
  const chainId = handoff?.auditChainId || '本次体检';
  const items = Array.isArray(handoff?.items) ? handoff.items : [];
  const files = Array.isArray(handoff?.files) ? handoff.files : [];
  const lines = items.map(item => `- ${item.title}${item.files?.length ? `（${item.files.join('、')}）` : ''}`);
  return [
    `请为源码优化体检 ${chainId} 中涉及界面的优化项出设计基线并请我确认：`,
    ...(lines.length ? lines : [`- 界面优化项（${files.join('、') || '界面文件'}）`]),
    '确认后回到体检卡片再次批准，不用重做体检。',
  ].join('\n');
}

function decorateSourceAuditDesignGates(cardNodes, pendingAudits = []) {
  const liveIds = new Set((pendingAudits || []).map(item => String(item?.id || '')).filter(Boolean));
  for (const key of sourceAuditDesignGates.keys()) {
    if (!liveIds.has(String(key))) sourceAuditDesignGates.delete(key);
  }
  for (const card of cardNodes) {
    const chainId = card?.dataset?.sourceAuditCard;
    if (!chainId) continue;
    const gate = sourceAuditDesignGates.get(chainId);
    if (!gate) continue;
    const box = el('div', 'source-audit-design-gate');
    box.dataset.designGate = chainId;
    box.dataset.designGateState = gate.creating ? 'creating' : gate.error ? 'create-failed' : 'gate-blocked';
    box.style.cssText = 'background:#fff7e6;border:1px solid #f0c36d;border-radius:8px;padding:10px 12px;margin-top:10px;color:#222;word-break:break-word;overflow-wrap:anywhere;';
    const heading = el('strong', '', '这次优化要改界面，需要先确认设计样稿');
    heading.style.cssText = 'color:#8a5a00;display:block;';
    box.append(heading);
    const files = gate.handoff?.files || [];
    if (files.length) {
      const filesEl = el('div', 'row-meta', `涉及界面文件：${files.join('、')}`);
      filesEl.dataset.designGateFiles = '';
      filesEl.style.cssText = 'font-size:12px;color:#555;margin:6px 0 10px;';
      box.append(filesEl);
    }
    const actions = el('div', 'actions');
    actions.style.marginTop = '8px';
    const createBtn = el('button', 'button primary', gate.creating ? '正在创建设计会话…' : '创建设计会话');
    createBtn.type = 'button';
    createBtn.dataset.action = 'source-audit-design-session';
    createBtn.dataset.id = chainId;
    createBtn.disabled = Boolean(gate.creating);
    if (gate.creating) createBtn.style.opacity = '0.6';
    const dismissBtn = el('button', 'button secondary', '暂不改动');
    dismissBtn.type = 'button';
    dismissBtn.dataset.action = 'source-audit-dismiss';
    dismissBtn.dataset.id = chainId;
    dismissBtn.disabled = Boolean(gate.creating);
    actions.append(createBtn, dismissBtn);
    box.append(actions);
    if (gate.error) {
      const errEl = el('div', '', `设计会话没建成：${gate.error}`);
      errEl.dataset.designGateError = '';
      errEl.style.cssText = 'color:#b00020;font-size:12px;margin-top:6px;';
      box.append(errEl);
    }
    card.append(box);
  }
}
const decisionSubmissions = new Set();
const decisionReceipts = new Map();
let decisionReceiptEpoch = 0;
let dagRefreshPromise = null;
let lastRefreshAt = 0;
function refreshDagTracked(options) {
  if (!dagRefreshPromise) {
    dagRefreshPromise = Promise.resolve(dag.refreshDag(options)).finally(() => { dagRefreshPromise = null; });
  }
  return dagRefreshPromise;
}
function applyIncomingSessions(incoming) {
  const list = Array.isArray(incoming) ? incoming : (Array.isArray(incoming?.sessions) ? incoming.sessions : []);
  const activeSessionIds = new Set(list.map(item => String(item?.id || '')));
  for (const key of [...decisionReceipts.keys()]) {
    const [sid] = key.split('|');
    if (!activeSessionIds.has(sid)) decisionReceipts.delete(key);
  }
  state.sessions = list.map(raw => {
    const session = { ...raw };
    if (session.decisions) {
      session.decisions = session.decisions.map(decision => {
        const key = `${session.id}|${decision.id}`;
        const receipt = decisionReceipts.get(key);
        if (decision.status !== 'pending') {
          if (receipt) decisionReceipts.delete(key);
          return decision;
        }
        return receipt?.chosen || decision;
      });
    }
    return session;
  });
}
function renderSessionsStandalone() {
  const focus = captureFocus();
  const draftMessages = Object.fromEntries([...document.querySelectorAll('form[data-action="session-message"]')].map(form => [form.dataset.id, form.elements.message.value]));
  const draftDecisions = Object.fromEntries([...document.querySelectorAll('form[data-action="decision-other"]')].map(form => [form.dataset.id, form.elements.answer.value]));
  const chatScrolls = Object.fromEntries([...document.querySelectorAll('.session-card, .run-card.archived')].map(card => { const key = card.dataset.session || card.dataset.archive; if (!key) return null; const log = card.querySelector('.chat-log'); if (!log || !log.offsetHeight) return null; return [key, { top: log.scrollTop, atBottom: log.scrollHeight - log.scrollTop - log.clientHeight < 40 }]; }).filter(Boolean));
  const scoped = state.projectFilter
    ? (state.sessions || []).filter(session => matchesProject(session.project, state.projectFilter, state.projects))
    : (state.sessions || []);
  renderSessionsChrome(scoped);
  document.querySelectorAll('form[data-action="session-message"]').forEach(form => { if (draftMessages[form.dataset.id] !== undefined && form.elements.message.value !== draftMessages[form.dataset.id]) { form.elements.message.value = draftMessages[form.dataset.id]; autoGrow(form.elements.message); } });
  document.querySelectorAll('form[data-action="decision-other"]').forEach(form => { if (draftDecisions[form.dataset.id] !== undefined) form.elements.answer.value = draftDecisions[form.dataset.id]; });
  document.querySelectorAll('.session-card, .run-card.archived').forEach(card => {
    const log = card.querySelector('.chat-log'); if (!log || !log.offsetHeight) return;
    const previous = chatScrolls[card.dataset.session || card.dataset.archive];
    if (!previous || previous.atBottom) { log.scrollTop = log.scrollHeight; return; }
    log.scrollTop = Math.min(previous.top, Math.max(log.scrollHeight - log.clientHeight, 0));
  });
  const sessionCount = state.sessions.length;
  $('session-nav-count').textContent = String(sessionCount);
  $('session-nav-count').hidden = !sessionCount;
  restoreFocus(focus);
}
export function refreshSessions({ force = false, throwOnError = false, timeoutMs = SESSION_POLL_TIMEOUT_MS, id = null } = {}) {
  const token = sessionPollGate.begin({ force });
  if (!token) return sessionRefreshPromise || Promise.resolve();
  const seq = ++sessionPollSeq;
  const task = (async () => {
    try {
      const sessions = await api(id ? `/api/scheduling-sessions?id=${encodeURIComponent(id)}` : '/api/scheduling-sessions', { timeoutMs });
      if (seq !== sessionPollSeq || manualReloadScheduled) return; // 已被更新一拍接管或正在整页重载：丢弃迟到结果，防止倒退覆盖
      if (id) {
        const list = Array.isArray(sessions) ? sessions : sessions?.sessions;
        if (!Array.isArray(list)) return false;
        const updated = list.find(item => item.id === id);
        applyIncomingSessions(state.sessions.flatMap(item => item.id === id ? (updated ? [updated] : []) : [item]));
      } else {
        applyIncomingSessions(sessions);
      }
      if (state.snapshot) render();
      else renderSessionsStandalone();
      return true;
    } catch (error) {
      if (throwOnError && seq === sessionPollSeq) throw error;
      /* 会话轻刷单次失败不打断界面，由下一拍或全量刷新兜底 */
      return false;
    }
    finally {
      sessionPollGate.end(token);
      if (sessionRefreshPromise === task) sessionRefreshPromise = null;
    }
  })();
  sessionRefreshPromise = task;
  return task;
}
export function refresh(options = {}) {
  const opts = options && typeof options === 'object' && !('preventDefault' in options) ? options : { force: true, clearError: Boolean(options && 'preventDefault' in options) };
  const { background = false, force = !background, clearError = false, throwOnError = false, skipDag = false, timeoutMs } = opts;
  const macAuto = isMacDevice && background;
  const view = state.view;
  const progress = view === 'overview' || view === 'dag' || view === 'authorize';
  const reqOpts = Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {};
  const sessionsThrow = Boolean(throwOnError && state.view === 'sessions');
  const sessionsTask = macAuto && view === 'sessions' ? Promise.resolve() : refreshSessions({
    force,
    throwOnError: sessionsThrow,
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs: Math.min(SESSION_POLL_TIMEOUT_MS, timeoutMs) } : {}),
  });
  sessionsTask.catch(() => {});
  const token = fullRefreshGate.begin({ force });
  if (!token) return refreshPromise || sessionsTask;
  const seq = ++fullRefreshSeq;
  const refreshStartedAt = Date.now();
  const cardEpochAtStart = cardFeedbackEpoch;
  const decisionEpochAtStart = decisionReceiptEpoch;
  state.loading = true;
  const task = (async () => {
    try {
      let staleState = false;
      const due = (enabled, route) => !macAuto || enabled ? api(route, reqOpts) : Promise.resolve(undefined);
      const settleCore = promise => Promise.resolve(promise).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
      const [stateRes, rulesRes, projectsRes, serial, archives, detourData, projectUsage, delegatedData, sourceAuditData] = await Promise.all([
        settleCore((!macAuto || view !== 'sessions' || !state.snapshot)
          ? api('/api/state', { ...reqOpts, onStale: () => { staleState = true; } }) : undefined),
        settleCore(api('/api/rules', reqOpts)),
        settleCore(api('/api/projects', reqOpts)),
        due(progress, '/api/serial-progress').catch(() => null),
        due(view === 'sessions' && state.archivedOpen, '/api/session-archives?summary=1').catch(() => null),
        due(progress || view === 'admin', '/api/detours').catch(() => null),
        due(progress && Boolean(state.projectFilter), '/api/project-usage').catch(() => null),
        isMacDevice ? undefined : api('/api/delegated-cards', reqOpts).catch(() => ({ cards: [] })),
        due(progress || view === 'cards', '/api/source-audits').catch(() => null),
      ]);
      if (sessionsThrow) await sessionsTask;
      else if (!macAuto) await sessionsTask.catch(() => {});
      if (seq !== fullRefreshSeq || manualReloadScheduled) return;
      const snapshot = stateRes.value;
      const ruleData = rulesRes.value;
      const projectData = projectsRes.value;
      const coreError = (stateRes.ok ? null : stateRes.error) || (rulesRes.ok ? null : rulesRes.error) || (projectsRes.ok ? null : projectsRes.error);
      if (sourceAuditData) state.sourceAudits = { active: sourceAuditData.active || [], pendingCards: sourceAuditData.pendingCards || [], history: sourceAuditData.history || [] };
      if (delegatedData) state.delegatedCards = [...(delegatedData.cards || []), ...(delegatedData.failed || [])];
      // 加载失败保留最后成功数据，不把未知当完成（设计基线状态契约）
      if (projectUsage) state.projectUsage = projectUsage.projects || [];
      if (projectUsage !== undefined) state.projectUsageFailed = !projectUsage;
      if (serial !== undefined) state.serialFailed = !serial;
      if (serial) state.serial = serial;
      else if (!state.serial) state.serial = { chains: [] };
      if (archives) state.archived = archives.sessions || [];
      if (Array.isArray(snapshot?.cards)) {
        snapshot.cards = snapshot.cards.map(card => {
          const fb = cardFeedback.get(String(card?.id));
          if (fb?.status === 'answered' && card?.state === 'open' && cardEpochAtStart < fb.epoch) {
            return { ...card, state: 'decided', answer: fb.answer };
          }
          if (card?.state === 'decided' && fb?.status === 'pending') cardFeedback.delete(String(card.id));
          if (card?.state === 'closed') cardFeedback.delete(String(card.id));
          return card;
        });
        const activeIds = new Set(snapshot.cards.filter(c => ['open', 'decided'].includes(c?.state)).map(c => String(c.id)));
        for (const [cid, fb] of cardFeedback) {
          if (fb.status === 'answered' && cardEpochAtStart >= fb.epoch && !activeIds.has(cid)) cardFeedback.delete(cid);
        }
      }
      if (detourData) state.detours = detourData.detours || [];
      if (ruleData) {
        state.models = ruleData.models || {};
        state.rules = ruleData.rules || [];
        state.agents = ruleData.agents || [];
        state.sources = ruleData.sources || [];
      }
      if (projectData) {
        state.projects = labelProjects(projectData.projects || []);
        state.excludedProjects = Array.isArray(projectData.excludedProjects) ? projectData.excludedProjects : [];
        state.projectsRoot = projectData.projectsRoot || state.projectsRoot;
      }
      if (snapshot && (!staleState || !state.snapshot)) state.snapshot = snapshot;
      if (state.snapshot) state.snapshot.models = state.models;
      if (coreError) {
        const connected = isMacDevice && (Boolean(state.snapshot) || await sessionsTask.catch(() => false));
        render();
        reportRefreshFailure(coreError.message, { connected, hasData: Boolean(state.snapshot) });
        if (throwOnError) throw coreError;
        return;
      }
      lastRefreshErrorKey = '';
      lastRefreshAt = Date.now();
      if (snapshot || !macAuto) {
        const delayed = staleState || (macAuto && [serial, archives, detourData, projectUsage, sourceAuditData].includes(null));
        setConnection(true, delayed ? '数据更新延迟' : '已连接');
      }
      if (noticeError || clearError || (actionErrorAt > 0 && (!background || refreshStartedAt >= actionErrorAt + 2500))) {
        clearNotifyFallbackNotice();
        showNotice('');
      }
      for (const [key, receipt] of decisionReceipts) {
        if (decisionEpochAtStart >= receipt.epoch) decisionReceipts.delete(key);
      }
      const dagVisibleView = state.view === 'overview' || state.view === 'dag' || (isHarmonyShell() && state.harmonySubpaneMode === 'progress');
      render(); if (!skipDag && (!background || dagVisibleView)) void refreshDagTracked();
    } catch (error) {
      const connected = isMacDevice && (Boolean(state.snapshot) || await sessionsTask.catch(() => false));
      if (seq === fullRefreshSeq && !manualReloadScheduled) {
        reportRefreshFailure(error.message, { connected, hasData: Boolean(state.snapshot) });
      }
      if (throwOnError) throw error;
    } finally {
      fullRefreshGate.end(token);
      if (refreshPromise === task) { state.loading = false; refreshPromise = null; }
    }
  })();
  refreshPromise = task;
  return task;
}
function projectView() {
  const filter = state.projectFilter;
  if (!filter) return { snapshot: state.snapshot, rules: state.rules, sessions: state.sessions };
  const matches = value => matchesProject(value, filter, state.projects);
  return {
    snapshot: {
      ...state.snapshot,
      runs: (state.snapshot.runs || []).filter(run => matches(projectForRun(run, state.rules))),
      cards: (state.snapshot.cards || []).filter(card => matches(safeProjectForCard(card, state.rules))),
    },
    rules: state.rules.filter(rule => matches(rule.cwd)),
    sessions: state.sessions.filter(session => matches(session.project)),
  };
}

function labelProjects(projects) {
  const counts = new Map();
  for (const project of projects) counts.set(project.name, (counts.get(project.name) || 0) + 1);
  return projects.map(project => ({ ...project, label: counts.get(project.name) > 1 ? `${project.name} · ${project.path.slice(0, project.path.lastIndexOf('/'))}` : project.name }));
}

function syncProjectFilter() {
  const manageCount = $('manage-projects-count');
  if (manageCount) manageCount.textContent = state.projects.length ? `（${state.projects.length}）` : '';
  const select = $('project-filter');
  if (hasLiveInteraction(select)) return; // 下拉展开或聚焦时不动选项，避免打断选择
  const cleanPath = value => String(value || '').trim().replace(/\/+$/, '');
  const excludedSet = new Set((state.excludedProjects || []).map(cleanPath));
  const byPath = new Map();
  for (const project of state.projects) {
    byPath.set(cleanPath(project.path), project);
    for (const alias of project.aliases || []) byPath.set(cleanPath(alias), project);
  }
  const legacy = collectProjects({ rules: state.rules, runs: state.snapshot.runs || [], cards: state.snapshot.cards || [], sessions: state.sessions });
  for (const value of [...legacy, ...state.createdProjects]) {
    const projectPath = cleanPath(value);
    if (projectPath.startsWith('/') && !excludedSet.has(projectPath) && !byPath.has(projectPath)) {
      byPath.set(projectPath, { path: projectPath, name: projectName(projectPath), label: projectName(projectPath) });
    }
  }
  const uniqueProjects = [...new Set(byPath.values())];
  const counts = new Map();
  for (const project of uniqueProjects) counts.set(project.name, (counts.get(project.name) || 0) + 1);
  const projects = uniqueProjects.map(project => ({ ...project, label: counts.get(project.name) > 1 && !project.label?.includes(' · ') ? `${project.name} · ${project.path.slice(0, project.path.lastIndexOf('/'))}` : project.label || project.name }));
  if (state.projectFilter && !byPath.has(state.projectFilter)) state.projectFilter = '';
  const entries = [['', '全部项目', ''], ...projects.map(project => [project.path, project.label, project.path])];
  select.replaceChildren(...entries.map(([value, label, title]) => {
    const option = el('option', '', label); option.value = value; if (title && title !== label) option.title = title; return option;
  }));
  select.value = state.projectFilter;
  $('clear-project-filter').hidden = !state.projectFilter;
  const projectSelect = $('new-session-project');
  const projectsKey = state.projects.map(project => `${project.label || project.name}${project.path}`).join('|');
  if (projectsKey !== state.projectsKey) {
    // 守卫通过前不写 projectsKey：写后再 return 会把这次重建永久跳过（直到项目列表再变化）
    if (hasLiveInteraction(projectSelect)) return; // 下拉展开或聚焦时不动选项，避免打断选择
    state.projectsKey = projectsKey;
    const previousProject = projectSelect.value;
    projectSelect.replaceChildren(...[['', state.projects.length ? '选择被调度的项目' : '未发现 Git 项目（配置项目根目录）'], ...state.projects.map(project => [project.path, project.label || project.name])].map(([value, label]) => { const option = el('option', '', label); option.value = value; if (value) option.title = value; return option; }));
    if (state.projects.some(project => project.path === previousProject)) projectSelect.value = previousProject;
  }
}

// 后台刷新每 2 秒重建列表；输入框持有焦点或正在输入法组词时，整棵替换 DOM 会打断组词。
// 与 React 稳定 key 同理：在替换点直接检查 document.activeElement，对其所在卡片钉住旧节点
// （内容暂停更新到失焦或提交为止），其余卡片照常重建。
// 注意：钉住 ≠ 复用。replaceChildren 会把子节点先全部摘除再插入，同一节点也会经历
// remove+insert，输入法组词照样被杀（2026-11-15 实测验证）。所以这里做原地键控更新：
// 钉住节点全程留在 DOM 里，只增删、移动它的兄弟节点。
let pressedTarget = null;
document.addEventListener('pointerdown', event => { pressedTarget = event.target; }, true);
// 松开后延一拍兜底清除（覆盖没有 click 的情况，如拖出按钮再松开）
const releasePressed = () => { setTimeout(() => { pressedTarget = null; }, 0); };
document.addEventListener('pointerup', releasePressed, true);
document.addEventListener('pointercancel', releasePressed, true);
// click 一旦派发，按下的按钮已命中，无需再钉住；必须在各 click 处理器同步 render 之前清掉，
// 否则发送/打断后的乐观上屏被「按住」判定冻结（setTimeout 兜底只管没有 click 的情况）。
document.addEventListener('click', () => { pressedTarget = null; }, true);
function replaceKeyedPreserving(containerId, freshNodes, keyAttr, skipKey) {
  const list = $(containerId);
  const active = document.activeElement;
  let pinned = null;
  // 只有输入框里真有内容（草稿或输入法组词中）才值得钉住；空输入框重建无损失。
  // 否则发送后输入框已清空、焦点仍在，卡片会被无限期冻结，刚发出的消息永远不呈现
  // （2026-11-15 事故：回车发送后消息"消失"，必须点按钮让输入框失焦才刷新）。
  // design:composer-queue-edit-stable —— 正在编辑排队消息时（即便已清空）同样钉住：刷新不得销毁聚焦中的编辑框（与 App 一致）。
  const editingQueue = active?.classList?.contains('queue-editor');
  // 聚焦中的下拉框（如恢复会话的平台选择）也钉住：重建会把展开的原生下拉收起，导致选不中。
  if (active?.tagName === 'SELECT' && list.contains(active)) {
    const card = active.closest(`[data-${keyAttr}]`);
    if (card && freshNodes.some(node => node.dataset?.[keyAttr] === card.dataset[keyAttr])) pinned = card;
  }
  const composerGrace = Boolean(active && ['INPUT', 'TEXTAREA'].includes(active.tagName) && Date.now() < composerGraceUntil);
  // 手机空输入框也保留原节点：重建后 focus 会重新唤起用户刚收起的软键盘。
  const focusedComposer = (isHarmonyShell() || window.matchMedia('(pointer: coarse)').matches)
    && containerId === 'session-workspace-body' && active?.matches?.('form[data-action="session-message"] textarea')
    && active.closest('[data-ws]')?.dataset.ws !== skipKey;
  if (!pinned && active && (active.value || active.isComposing || editingQueue || composerGrace || focusedComposer) && ['INPUT', 'TEXTAREA'].includes(active.tagName) && list.contains(active)) {
    const card = active.closest(`[data-${keyAttr}]`);
    if (card && card.dataset[keyAttr] === skipKey) {
      // 提交后本轮：跳过更新，让新消息/新状态立即呈现
      return;
    }
    if (card) {
      const key = card.dataset[keyAttr];
      // 卡片在新数据集中仍存在才钉住；已消失（远程关闭/已结案）则照常替换，避免列表持续冻结过期内容
      if (freshNodes.some(node => node.dataset?.[keyAttr] === key)) pinned = card;
    }
    // 聚焦元素在容器内但不在任何卡片里：pinned 保持 null，照常替换（与旧语义一致）
  }
  // 进行中的文本选区同样钉住卡片：否则 2s 重建 DOM 把选区打散，聊天框文字无法精确选定复制。
  // 优先级：草稿/组词钉住 > 选区钉住（A 卡有草稿时 B 卡的选区会被重建打散，属可接受取舍）
  if (!pinned) {
    const selection = document.getSelection?.();
    const anchor = selection && !selection.isCollapsed ? selection.anchorNode : null;
    if (anchor && list.contains(anchor)) {
      const host = anchor.nodeType === 1 ? anchor : anchor.parentElement;
      const card = host?.closest?.(`[data-${keyAttr}]`);
      if (card) {
        const key = card.dataset[keyAttr];
        if (key !== skipKey && freshNodes.some(node => node.dataset?.[keyAttr] === key)) pinned = card;
      }
    }
  }
  // 按下未松开（鼠标/手指）时同样钉住：重建会把按下的按钮换成新节点，click 不触发（决策卡「选这个」点不中）。
  if (!pinned && pressedTarget && list.contains(pressedTarget)) {
    const card = pressedTarget.closest?.(`[data-${keyAttr}]`);
    if (card && card.dataset[keyAttr] !== skipKey && freshNodes.some(node => node.dataset?.[keyAttr] === card.dataset[keyAttr])) pinned = card;
  }
  // 页内展开输入条（[data-inline-prompt]）存在时同样钉住所在卡片，避免 2s 轮询在输入或失焦期间拆除展开条
  if (!pinned) {
    const inlinePrompt = list.querySelector?.('[data-inline-prompt]');
    const card = inlinePrompt?.closest?.(`[data-${keyAttr}]`);
    if (card && card.dataset[keyAttr] !== skipKey && freshNodes.some(node => node.dataset?.[keyAttr] === card.dataset[keyAttr])) pinned = card;
  }
  // 鸿蒙双屏连续性：会话工作区存在未发草稿或决策卡输入时，跨 Tab 与动态折叠态切换（2584→1264→440）期间后台轮询同样钉住卡片不销毁重建
  if (!pinned && isHarmonyShell() && containerId === 'session-workspace-body') {
    const draftField = [...list.querySelectorAll('form[data-action="session-message"] textarea, form[data-action="decision-other"] textarea')]
      .find(field => Boolean(field.value));
    const card = draftField?.closest?.(`[data-${keyAttr}]`);
    if (card && card.dataset[keyAttr] !== skipKey && freshNodes.some(node => node.dataset?.[keyAttr] === card.dataset[keyAttr])) pinned = card;
  }
  if (!pinned) { list.replaceChildren(...freshNodes); return; }
  const pinnedKey = pinned.dataset[keyAttr];
  const ordered = freshNodes.map(node => node.dataset?.[keyAttr] === pinnedKey ? pinned : node);
  const wanted = new Set(ordered);
  // 只摘除真正消失的旧卡片；钉住卡片绝不摘除（摘除即打断输入法组词）
  for (const child of [...list.children]) if (child !== pinned && !wanted.has(child)) child.remove();
  // 自尾向头按目标顺序插入其余节点；insertBefore 只触碰钉住卡片的兄弟节点，不移动钉住卡片本身。
  // 钉住卡片因此可能短暂偏离 API 顺序，失焦或提交后下一轮即恢复正常排序。
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i] === pinned) continue;
    list.insertBefore(ordered[i], list.children[i] ?? null);
  }
}

// 慢请求期间后台刷新（2s 周期）可能已重建卡片，事件处理器捕获的 form/input 引用可能已脱离文档；
// 写操作前按 data-action + data-id 重新查询当前 live 节点（2026-11-15 真机事故：打断退回写到死节点上）
function liveFormInput(action, id, name) {
  const form = document.querySelector(`form[data-action="${action}"][data-id="${CSS.escape(String(id))}"]`);
  return form?.elements?.[name] ?? null;
}
function captureFocus() {
  const active = document.activeElement;
  if (!active || !['INPUT', 'TEXTAREA'].includes(active.tagName) || !active.name || !active.form?.dataset?.action) return null;
  return { action: active.form.dataset.action, id: active.form.dataset.id || '', name: active.name, start: active.selectionStart ?? null, end: active.selectionEnd ?? null, element: active };
}
function restoreFocus(info) {
  if (!info) return;
  const form = [...document.querySelectorAll(`form[data-action="${info.action}"]`)].find(item => (item.dataset.id || '') === info.id);
  const input = form?.elements?.[info.name];
  if (!input) return;
  if (input === info.element) return;
  if (isHarmonyShell() || window.matchMedia('(pointer: coarse)').matches) return;
  input.focus({ preventScroll: true });
  if (info.start !== null && typeof input.setSelectionRange === 'function') { try { input.setSelectionRange(info.start, info.end); } catch { /* 非文本控件 */ } }
}

function render() {
  if (!state.snapshot) return;
  const focus = captureFocus();
  const view = projectView();
  const draftAnswers = Object.fromEntries([...document.querySelectorAll('form[data-action="answer-text"]')].map(form => [form.dataset.id, form.elements.answer.value]));
  const draftMessages = Object.fromEntries([...document.querySelectorAll('form[data-action="session-message"]')].map(form => [form.dataset.id, form.elements.message.value]));
  const draftDecisions = Object.fromEntries([...document.querySelectorAll('form[data-action="decision-other"]')].map(form => [form.dataset.id, form.elements.answer.value]));
  // 隐藏视图（display:none）的 scrollHeight/clientHeight 全为 0，会把 atBottom 误判为真并把 scrollTop 清零——跳过不采
  const chatScrolls = Object.fromEntries([...document.querySelectorAll('.session-card, .run-card.archived')].map(card => { const key = card.dataset.session || card.dataset.archive; if (!key) return null; const log = card.querySelector('.chat-log'); if (!log || !log.offsetHeight) return null; return [key, { top: log.scrollTop, atBottom: log.scrollHeight - log.scrollTop - log.clientHeight < 40 }]; }).filter(Boolean));
  const filter = state.projectFilter;
  const scoped = scopedTotals(view.snapshot, view.rules, filter);
  const projectUsage = filter && state.projectUsage?.find(item => matchesProject(item.project, filter));
  const projectToday = projectUsage?.today;
  if (scoped && Number.isInteger(projectUsage?.doneToday)) scoped.doneToday = projectUsage.doneToday;
  const spending = projectToday?.billing ? projectToday : scopedSpending(view.snapshot, view.rules, filter);
  const summarySnapshot = scoped ? { ...view.snapshot, totals: scoped, spending: { today: spending } } : state.snapshot;
  replace('summary', renderSummary(summarySnapshot));
  // 总览项目进度：#progress-list 只放串行链；同一活跃 DAG run 的唯一渲染入口是下方 #dag-overview-list
  // （renderDagOverview，信息更全：真实执行 Agent/模型 + 右上角「查看运行详情 →」），不再重复渲染 DAG 行（2026-11-30 主人定）。
  // 聚合 DAG 进度用于判断空态，也在旧设备网关缺少详情接口时交给 DAG 卡片使用。
  const scopedChains = (state.serial?.chains || []).filter(chain => matchesProject(chain.project, filter));
  const activeDagCount = (state.serial?.dagRuns || []).filter(run => matchesProject(run.project, filter)).length;
  const scopedAudits = {
    active: (state.sourceAudits?.active || []).filter(item => matchesProject(item.project, filter, state.projects)),
    pendingCards: (state.sourceAudits?.pendingCards || []).filter(item => matchesProject(item.project, filter, state.projects)),
    history: (state.sourceAudits?.history || []).filter(item => matchesProject(item.project, filter, state.projects)),
  };
  replace('source-audit-progress', renderSourceAuditProgress(scopedAudits));
  const chainRows = renderProjectProgress({ chains: scopedChains, sessions: view.sessions, rules: view.rules, snapshot: view.snapshot, loadError: !!state.serialFailed, projectUsage: state.projectUsage || [], usageLoadError: !!state.projectUsageFailed, agentNames: agentNameMap(), agentAdapters: agentAdapterMap() });
  replace('progress-list', !scopedChains.length && (activeDagCount || scopedAudits.active.length) ? [] : chainRows);
  const progressState = $('progress-state');
  const progressStateText = state.serialFailed ? '加载失败：节点进度读取失败，已保留最后成功数据，请点击顶部“刷新”重试。'
    : !state.serial ? '加载中：正在读取节点进度…' : '';
  progressState.textContent = progressStateText;
  progressState.hidden = !progressStateText;
  progressState.className = `state-banner ${state.serialFailed ? 'error' : 'loading'}`;
  const work = renderWorkSections(view.snapshot, view.rules, agentNameMap(), state.detours || [], state.delegatedCards || []);
  replace('running-list', work.running); replace('retrying-list', work.retrying); replace('done-list', work.doneToday); replace('attention-list', work.attention); replace('environment-list', renderEnvironment(state.snapshot)); replace('timer-list', renderTimers({ ...state.snapshot, timers: timersForProject(state.snapshot.timers || [], state.rules, filter) }));
  const cardNodes = renderCards(view.snapshot, view.rules, view.sessions, scopedAudits, cardFeedback, sourceAuditSelections);
  decorateSourceAuditDesignGates(cardNodes, state.sourceAudits?.pendingCards || []);
  replace('rules-list', renderRules(view.snapshot, view.rules, state.models)); renderSessionsChrome(view.sessions); replace('runs-list', renderRuns(view.snapshot, view.rules)); replaceKeyedPreserving('cards-list', cardNodes, 'card', state.skipPinOnce); state.skipPinOnce = null;
  syncProjectFilter();
  document.querySelectorAll('form[data-action="answer-text"]').forEach(form => { if (draftAnswers[form.dataset.id] !== undefined && form.elements.answer.value !== draftAnswers[form.dataset.id]) { form.elements.answer.value = draftAnswers[form.dataset.id]; autoGrow(form.elements.answer); } });
  document.querySelectorAll('form[data-action="session-message"]').forEach(form => { if (draftMessages[form.dataset.id] !== undefined && form.elements.message.value !== draftMessages[form.dataset.id]) { form.elements.message.value = draftMessages[form.dataset.id]; autoGrow(form.elements.message); } });
  document.querySelectorAll('form[data-action="decision-other"]').forEach(form => { if (draftDecisions[form.dataset.id] !== undefined) form.elements.answer.value = draftDecisions[form.dataset.id]; });
  document.querySelectorAll('.session-card, .run-card.archived').forEach(card => {
    const log = card.querySelector('.chat-log'); if (!log || !log.offsetHeight) return; // 隐藏视图不写 scrollTop（scrollHeight 为 0，写了就回到开头）
    const previous = chatScrolls[card.dataset.session || card.dataset.archive];
    if (!previous || previous.atBottom) { log.scrollTop = log.scrollHeight; return; }
    log.scrollTop = Math.min(previous.top, Math.max(log.scrollHeight - log.clientHeight, 0));
  });
  const openHubCards = (state.snapshot.cards || []).filter(card => card.state === 'open' && cardFeedback.get(String(card.id))?.status !== 'answered').length;
  const count = openHubCards + designConfirmSessions(state.sessions).filter(session => session.designConfirm.status !== 'confirmed').length + (state.sourceAudits?.pendingCards?.length || 0); $('card-count').textContent = String(count); $('card-count').hidden = !count;
  const sessionCount = state.sessions.length; $('session-nav-count').textContent = String(sessionCount); $('session-nav-count').hidden = !sessionCount;
  syncHarmonyDagSurfaces();
  syncHarmonySessionSubpane();
  restoreFocus(focus);
}
// 会话管理屏（设计基线 screen-design）：左侧类型 tab + 会话条目 + 默认折叠的已归档与历史；
function rememberArchivedTranscript(id, entry) {
  archivedTranscriptCache.delete(id);
  archivedTranscriptCache.set(id, entry);
  while (archivedTranscriptCache.size > 32) archivedTranscriptCache.delete(archivedTranscriptCache.keys().next().value);
}
function ensureArchivedTranscript(id) {
  const key = String(id || '').trim();
  if (!key) return Promise.resolve(null);
  const summary = (state.archived || []).find(item => item.id === key);
  if (summary && Array.isArray(summary.messages)) return Promise.resolve(summary);
  const cached = archivedTranscriptCache.get(key);
  if (cached?.session && (!summary?.updatedAt || !cached.updatedAt || cached.updatedAt === summary.updatedAt)) {
    return Promise.resolve(cached.session);
  }
  const existing = archivedTranscriptInflight.get(key);
  if (existing) return existing;
  const task = api(`/api/session-archives?id=${encodeURIComponent(key)}`)
    .then(data => {
      const latestStamp = ((state.archived || []).find(item => item.id === key) || summary)?.updatedAt || '';
      if (data?.session && Array.isArray(data.session.messages)) {
        rememberArchivedTranscript(key, { session: data.session, updatedAt: latestStamp || data.session.updatedAt || '' });
        return data.session;
      }
      rememberArchivedTranscript(key, { transcriptError: '会话存档不存在或数据缺失', updatedAt: latestStamp });
      return null;
    })
    .catch(error => {
      const latestStamp = ((state.archived || []).find(item => item.id === key) || summary)?.updatedAt || '';
      rememberArchivedTranscript(key, { transcriptError: error?.message || '无法加载转录', updatedAt: latestStamp });
      return null;
    })
    .finally(() => { archivedTranscriptInflight.delete(key); });
  archivedTranscriptInflight.set(key, task);
  return task;
}
function resolveArchivedRecord(summary) {
  if (!summary) return null;
  if (Array.isArray(summary.messages)) return summary;
  const cached = archivedTranscriptCache.get(summary.id);
  const stampFresh = !summary.updatedAt || !cached?.updatedAt || cached.updatedAt === summary.updatedAt;
  if (cached?.session && stampFresh) return { ...summary, ...cached.session };
  if (cached?.transcriptError && stampFresh) return { ...summary, transcriptError: cached.transcriptError };
  void ensureArchivedTranscript(summary.id).then(() => { if (state.archivedView === summary.id) render(); });
  return summary;
}
// 右侧工作区放选中的会话卡（沿用 Codex App 会话布局）或归档只读视图。工作区按 data-ws 键控替换，钉住输入中的卡片。
function renderSessionsChrome(sessions) {
  const attention = sessions.filter(session => session.busy || session.pendingPermissions?.length
    || session.decisions?.some(decision => decision.status === 'pending')
    || (session.designConfirm && session.designConfirm.status !== 'confirmed')).length;
  const badge = $('session-sidebar-count');
  badge.textContent = String(attention);
  badge.hidden = attention === 0;
  sidebarRail.setAttribute('aria-label', attention ? `展开会话管理栏，${attention} 个运行中或待确认会话` : '展开会话管理栏');
  const byKind = { normal: [], scheduling: [], design: [] };
  for (const session of sessions) { const kind = session.kind || 'scheduling'; (byKind[kind] ||= []).push(session); }
  for (const [kind, list] of Object.entries(byKind)) {
    const count = document.querySelector(`[data-kind-count="${kind}"]`); if (count) count.textContent = String(list.length);
    const tab = document.querySelector(`.session-kind-tabs [data-kind="${kind}"]`);
    if (tab) { const active = kind === state.sessionTab; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', active ? 'true' : 'false'); }
  }
  const tabList = byKind[state.sessionTab] || [];
  // 有关键词时跨类型搜索「进行中」与「已归档」两组（不受当前 tab 限制）；清空关键词恢复当前 tab 列表。
  const archivedAll = (state.archived || []).filter(item => matchesProject(item.project, state.projectFilter, state.projects));
  const search = searchSessions({ query: state.sessionQuery, active: sessions, archived: archivedAll });
  const visibleList = search ? search.active.map(hit => hit.session) : tabList;
  const forceItems = state.renderedSessionTab !== state.sessionTab;
  state.renderedSessionTab = state.sessionTab;
  stableReplace('session-items', search ? renderSessionSearchResults(search) : renderSessionItems(tabList, { collapsed: state.collapsedSessions || {} }), { force: forceItems });
  const activeId = state.selectedSession || visibleList[0]?.id || '';
  const bySessionId = new Map(sessions.map(item => [String(item.id), item]));
  for (const item of document.querySelectorAll('#session-items .session-item')) {
    const isActive = item.dataset.session ? item.dataset.session === activeId : Boolean(state.archivedView && item.dataset.archive === state.archivedView);
    item.classList.toggle('active', isActive);
    const live = item.dataset.session ? bySessionId.get(item.dataset.session) : null;
    if (live) {
      const st = sessionItemStatus(live);
      item.dataset.status = live.status || '';
      item.classList.toggle('is-busy', st.busy);
      const tag = item.querySelector('[data-session-status]');
      if (tag) {
        const cls = `status${st.kind ? ` ${st.kind}` : ''}`;
        if (tag.className !== cls) tag.className = cls;
        if (tag.textContent !== st.label) tag.textContent = st.label;
      }
    }
  }
  const archived = archivedAll;
  $('archived-count').textContent = String(archived.length);
  $('archived-toggle').setAttribute('aria-expanded', state.archivedOpen ? 'true' : 'false');
  $('archived-entries').hidden = !state.archivedOpen;
  replace('archived-entries', renderArchivedEntries(archived, state.projects));
  // 显式打开过归档视图时优先展示（只读），否则跟随选中会话；都没有则空态引导
  const archive = resolveArchivedRecord(archived.find(item => item.id === state.archivedView) || null);
  const selected = tabList.find(session => session.id === state.selectedSession) || tabList[0] || null;
  let workspaceNodes;
  if (archive) {
    workspaceNodes = renderArchivedSessions([archive], state.projects, state.sessionPlatforms, state.resumePlatformChoice, state.artifactsPanel);
  } else if (selected) {
    const pluginPaneEl = document.getElementById('session-plugin-pane');
    const harmonyUi = isHarmonyShell() ? {
      subpaneMode: state.harmonySubpaneMode,
      metaOpen: Boolean(state.harmonySessionMetaOpen[selected.id]),
      pluginOpen: Boolean(pluginPaneEl && !pluginPaneEl.hidden),
      artifactsCount: state.artifactsPanel?.sessionId === selected.id ? state.artifactsPanel.files.length : null,
    } : null;
    const inlineArtifacts = isHarmonyShell() && document.documentElement.dataset.foldMode === 'inner' ? null : state.artifactsPanel;
    const card = renderSessionCard(selected, { queueEditing: state.queueEditing, artifactsPanel: inlineArtifacts, draft: state.sessionDrafts[selected.id] || '', pending: state.pendingMessages[selected.id] || [], attachments: state.attachments[selected.id] || [], dispatchState: designDispatchUi.get(selected.id) || null, harmonyUi });
    sessionPlugins.attachComposerButton(card, selected);
    workspaceNodes = [card];
  } else {
    workspaceNodes = [el('div', 'workspace-empty', '从左侧选择一个会话，或输入首轮提示词新建会话。')];
  }
  replaceKeyedPreserving('session-workspace-body', workspaceNodes, 'ws', state.skipPinOnce ? `s:${state.skipPinOnce}` : null);
  if (selected && !archive) {
    const liveCard = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(selected.id)}"]`);
    if (liveCard && workspaceNodes[0] && liveCard !== workspaceNodes[0]) {
      const liveBar = liveCard.querySelector('.session-action-bar');
      const freshBar = workspaceNodes[0].querySelector('.session-action-bar');
      if (liveBar && freshBar && liveBar.innerHTML !== freshBar.innerHTML) liveBar.replaceWith(freshBar);
      const liveBanner = liveCard.querySelector('[data-dispatch-banner]');
      const freshBanner = workspaceNodes[0].querySelector('[data-dispatch-banner]');
      if (liveBanner && freshBanner) {
        if (liveBanner.outerHTML !== freshBanner.outerHTML) liveBanner.replaceWith(freshBanner);
      } else if (freshBanner) {
        const anchor = liveCard.querySelector('.session-action-bar');
        if (anchor) anchor.after(freshBanner);
      } else if (liveBanner) {
        liveBanner.remove();
      }
      const liveLog = liveCard.querySelector('.chat-log');
      const freshLog = workspaceNodes[0].querySelector('.chat-log');
      const sel = document.getSelection?.();
      const selectingLog = Boolean(sel && !sel.isCollapsed && sel.anchorNode && liveLog?.contains(sel.anchorNode));
      if (liveLog && freshLog && !selectingLog && liveLog.innerHTML !== freshLog.innerHTML) {
        const hasBox = Boolean(liveLog.offsetHeight);
        const prevTop = liveLog.scrollTop;
        const atBottom = !hasBox || liveLog.scrollHeight - prevTop - liveLog.clientHeight < 40;
        liveLog.replaceChildren(...freshLog.childNodes);
        // 阅读历史（不在底部）时恢复滚动锚点，防止局部替换子节点后被浏览器/ArkWeb 重排回顶部
        if (hasBox) liveLog.scrollTop = atBottom ? liveLog.scrollHeight : Math.min(prevTop, Math.max(liveLog.scrollHeight - liveLog.clientHeight, 0));
      }
    }
    syncComposerStatusLine(selected);
    for (const decisionCard of $('session-workspace-body').querySelectorAll('.decision-card.pending[data-decision]')) {
      if (decisionSubmissions.has(`${selected.id}|${decisionCard.dataset.decision}`)) setDecisionBusy(decisionCard, true);
    }
  }
  sessionPlugins.syncWorkspace();
  syncHarmonySessionSubpane();
}
// design:composer-status-line —— 状态行只剩一行变化的小字（最近活动 + 已运行时长），无胶囊无圆点；空闲整行隐藏。
// 卡片被输入草稿/排队编辑钉住时不重建，这里就地只改这一行文字，输入与编辑不受打扰。
function syncComposerStatusLine(session) {
  const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(session.id)}"]`);
  if (!card) return;
  const topBadge = card.querySelector('.run-top > .status');
  if (topBadge) {
    const label = session.statusText || session.status || '未知';
    const kind = session.status === 'error' ? 'bad' : session.status === 'idle' ? 'good' : '';
    const cls = `status${kind ? ` ${kind}` : ''}`;
    if (topBadge.className !== cls) topBadge.className = cls;
    if (topBadge.textContent !== label) topBadge.textContent = label;
  }
  const text = ['closing', 'closed'].includes(session.status) ? '' : composerStatusText(session);
  let line = card.querySelector('.composer-status-line');
  if (!text) { line?.remove(); return; }
  if (!line) {
    line = renderComposerStatusLine(text);
    const log = card.querySelector('.chat-log');
    if (log) log.after(line); else card.append(line);
    return;
  }
  const visible = line.querySelector('.composer-status-text');
  if (visible && visible.textContent !== text) visible.textContent = text;
}

let devices;
let dag;
let lastDagListError = null;
let lastAdminLoadError = null;
let lastUpdateCheckError = null;
let lastDevicesLoadError = null;
const dagApi = async (path, options) => {
  const isGet = !options?.method || String(options.method).toUpperCase() === 'GET';
  try {
    const res = await api(path, options);
    if (path === '/api/dag-runs') {
      lastDagListError = null;
      if (isGet && Array.isArray(res?.runs)) {
        harmonyDagState.runs = res.runs;
        const live = new Set(res.runs.map(r => r.runId));
        for (const k of [...harmonyDagState.detailsById.keys()]) if (!live.has(k)) harmonyDagState.detailsById.delete(k);
        queueMicrotask(() => syncHarmonyDagSurfaces());
      }
    } else if (isGet && /^\/api\/dag-runs\/[^/]+$/.test(path) && res?.run?.runId) {
      harmonyDagState.detailsById.set(res.run.runId, res);
      queueMicrotask(() => syncHarmonyDagSurfaces());
    }
    return res;
  } catch (error) {
    if (path === '/api/dag-runs') lastDagListError = error;
    throw error;
  }
};
const adminApi = async (path, options) => {
  const isPlatformGet = path === '/api/admin/platform-models' && (!options?.method || String(options.method).toUpperCase() === 'GET');
  try {
    const res = await api(path, options);
    if (isPlatformGet) lastAdminLoadError = null;
    return res;
  } catch (error) {
    if (isPlatformGet) lastAdminLoadError = error;
    throw error;
  }
};
const updateApi = async (path, options) => {
  try { return await api(path, options); }
  catch (error) { lastUpdateCheckError = error; throw error; }
};
const devicesApi = async (path, options) => {
  const isListGet = path === '/api/devices' && (!options?.method || String(options.method).toUpperCase() === 'GET');
  try {
    const res = await api(path, options);
    if (isListGet) lastDevicesLoadError = null;
    return res;
  } catch (error) {
    if (isListGet) lastDevicesLoadError = error;
    throw error;
  }
};
function showView(name) {
  const prevView = state.view;
  state.view = name;
  if (name === 'admin' && !admin.loaded()) admin.load();
  if (name === 'sessions') sessionPlugins.load();
  document.querySelectorAll('.view').forEach(view => { view.hidden = view.id !== `view-${name}`; });
  if (name === 'devices' && devices) devices.onShow();
  if (name === 'dag') dag?.ensureSelectedDetail?.();
  if (isMacDevice && name !== prevView) {
    if (name === 'sessions') void refreshSessions();
    else void refresh({ background: true });
  }
  if ((name === 'overview' || name === 'dag') && prevView !== 'overview' && prevView !== 'dag' && prevView !== 'authorize' && state.snapshot) {
    void refreshDagTracked();
  }
  // 回到某个视图时把可见聊天框停到最新消息（隐藏期间的刷新不碰滚动位置，见 render 里的 offsetHeight 守卫）
  requestAnimationFrame(() => { document.querySelectorAll(`#view-${name} .chat-log`).forEach(log => { log.scrollTop = log.scrollHeight; }); });
  document.querySelectorAll('.nav-item').forEach(item => { const active = item.dataset.view === name; item.classList.toggle('active', active); if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current'); });
}
const HARMONY_DAG_TERMINAL = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);
function buildHarmonyDagModel() {
  const filter = state.projectFilter;
  const runs = (harmonyDagState.runs || []).filter(run => matchesProject(run.project, filter, state.projects));
  const activeViews = [];
  const archivedItems = [];
  for (const run of runs) {
    if (!HARMONY_DAG_TERMINAL.has(run?.status)) {
      const detail = harmonyDagState.detailsById.get(run.runId) || { run };
      activeViews.push(buildDagView(detail));
    } else {
      archivedItems.push({
        runId: run.runId,
        projectTitle: projectName(run.project || ''),
        planTitle: run.planId || run.runId,
        statusLabel: run.status === 'done' ? '已完成' : '已归档',
        statusKind: run.status === 'done' ? 'good' : '',
      });
    }
  }
  if (!activeViews.some(v => v.id === state.harmonySelectedDagRun)) {
    state.harmonySelectedDagRun = activeViews[0]?.id || '';
  }
  return { activeViews, archivedItems };
}
function syncHarmonyDagSurfaces({ force = false } = {}) {
  const stage = $('harmony-dag-stage');
  const navCount = $('dag-nav-count');
  if (!isHarmonyShell()) {
    if (stage) { stage.hidden = true; stage.replaceChildren(); }
    if (navCount) navCount.hidden = true;
    return;
  }
  const { activeViews, archivedItems } = buildHarmonyDagModel();
  if (navCount) {
    navCount.textContent = String(activeViews.length);
    navCount.hidden = !activeViews.length;
  }
  if (stage) {
    stage.hidden = false;
    const node = renderHarmonyDagStage(activeViews, archivedItems, {
      selectedRunId: state.harmonySelectedDagRun,
      archiveOpen: state.harmonyDagArchiveOpen,
      onSelectRun: runId => {
        state.harmonySelectedDagRun = runId;
        syncHarmonyDagSurfaces({ force: true });
        if (state.harmonySubpaneMode === 'progress') syncHarmonySessionSubpane({ force: true });
      },
      onToggleArchive: () => {
        state.harmonyDagArchiveOpen = !state.harmonyDagArchiveOpen;
        syncHarmonyDagSurfaces({ force: true });
      },
    });
    stableReplace(stage, [node], { force });
  }
}
function ensureHarmonySubpaneHost() {
  const workspace = $('session-workspace');
  if (!workspace) return null;
  let seg = $('harmony-outer-segbar');
  if (!seg) {
    seg = el('div', 'harmony-outer-segbar');
    seg.id = 'harmony-outer-segbar';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '会话页面切换');
    seg.hidden = true;
    for (const [mode, label] of [['chat', '对话'], ['plugin', '插件']]) {
      const btn = el('button', 'harmony-seg-btn', label);
      btn.type = 'button';
      btn.dataset.action = 'harmony-outer-pview';
      btn.dataset.id = mode;
      seg.append(btn);
    }
    workspace.prepend(seg);
  }
  let sub = $('harmony-session-subpane');
  if (!sub) {
    sub = el('aside', 'harmony-session-subpane');
    sub.id = 'harmony-session-subpane';
    sub.setAttribute('aria-label', '会话右侧副栏');
    sub.hidden = true;
    workspace.append(sub);
  }
  return sub;
}
function syncHarmonyTopbarButtons() {
  const selected = activeWorkspaceSession();
  const card = selected ? document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(selected.id)}"]`) : null;
  if (!card) return;
  const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
  const subMode = pluginOpen ? 'none' : state.harmonySubpaneMode;
  const metaOpen = Boolean(state.harmonySessionMetaOpen[selected.id]);
  const infoBtn = card.querySelector('[data-action="harmony-session-info"]');
  if (infoBtn) { infoBtn.classList.toggle('active', metaOpen); infoBtn.setAttribute('aria-expanded', metaOpen ? 'true' : 'false'); }
  const artOpen = (document.documentElement.dataset.foldMode === 'inner' ? subMode === 'artifacts' : state.artifactsPanel?.sessionId === selected.id);
  const artBtn = card.querySelector('[data-action="harmony-toggle-artifacts"]');
  if (artBtn) {
    artBtn.classList.toggle('active', artOpen);
    artBtn.setAttribute('aria-expanded', artOpen ? 'true' : 'false');
    if (state.artifactsPanel?.sessionId === selected.id && state.artifactsPanel.files.length > 0) {
      artBtn.textContent = `📄 ${state.artifactsPanel.files.length}`;
    }
  }
  const plugBtn = card.querySelector('[data-action="harmony-toggle-plugins"]');
  if (plugBtn) { plugBtn.classList.toggle('active', pluginOpen); plugBtn.setAttribute('aria-expanded', pluginOpen ? 'true' : 'false'); }
  const progBtn = card.querySelector('[data-harmony-progress-toggle]');
  if (progBtn) { progBtn.classList.toggle('active', subMode === 'progress'); progBtn.setAttribute('aria-expanded', subMode === 'progress' ? 'true' : 'false'); }
}
function syncHarmonySessionSubpane({ force = false } = {}) {
  const workspace = $('session-workspace');
  const sub = ensureHarmonySubpaneHost();
  if (!workspace || !sub) return;
  const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
  if (pluginOpen && state.harmonySubpaneMode !== 'none') state.harmonySubpaneMode = 'none';
  const isOuter = isHarmonyShell() && document.documentElement.dataset.foldMode === 'outer';
  const seg = $('harmony-outer-segbar');
  if (seg) {
    seg.hidden = !(isOuter && pluginOpen);
    workspace.dataset.outerPview = pluginOpen ? (state.harmonyOuterPview || 'plugin') : 'chat';
    seg.querySelectorAll('[data-action="harmony-outer-pview"]').forEach(btn => {
      const active = btn.dataset.id === workspace.dataset.outerPview;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  } else {
    delete workspace.dataset.outerPview;
  }
  const showInnerSub = isHarmonyShell()
    && document.documentElement.dataset.foldMode === 'inner'
    && !pluginOpen
    && (state.harmonySubpaneMode === 'progress' || state.harmonySubpaneMode === 'artifacts');
  workspace.classList.toggle('has-harmony-subpane', showInnerSub);
  sub.hidden = !showInnerSub;
  syncHarmonyTopbarButtons();
  if (!showInnerSub) { sub.replaceChildren(); return; }
  const head = el('div', 'harmony-subpane-head');
  const titleText = state.harmonySubpaneMode === 'progress' ? '项目任务进度' : '产物';
  const closeBtn = el('button', 'harmony-ws-btn', '×');
  closeBtn.type = 'button';
  closeBtn.dataset.action = 'harmony-close-subpane';
  closeBtn.setAttribute('aria-label', '收起');
  head.append(el('strong', 'harmony-subpane-title', titleText), closeBtn);
  const body = el('div', 'harmony-subpane-body');
  if (state.harmonySubpaneMode === 'progress') {
    const { activeViews } = buildHarmonyDagModel();
    body.append(renderHarmonyDagStage(activeViews, [], {
      selectedRunId: state.harmonySelectedDagRun,
      compact: true,
      onSelectRun: runId => {
        state.harmonySelectedDagRun = runId;
        syncHarmonySessionSubpane({ force: true });
        syncHarmonyDagSurfaces({ force: true });
      },
    }));
    const grid = el('div', 'harmony-work-mini-grid');
    const totals = state.snapshot?.totals || {};
    const spend = state.snapshot?.spending?.today;
    const spendText = typeof spend?.cost === 'number' && spend.cost > 0 ? `今日费用 $${spend.cost.toFixed(2)}` : `共 ${totals.doneToday || 0} 轮`;
    const groups = [
      ['正在运行', totals.running || 0, (state.snapshot?.runs || []).find(r => r.state === 'claimed')?.rule || '暂无进行中项'],
      ['等待重试', totals.retrying || 0, (state.snapshot?.runs || []).find(r => r.state === 'queued' && r.attempts > 0)?.summary || '暂无'],
      ['今日完成', totals.doneToday || 0, spendText],
      ['待调度处理', totals.unknown || 0, (state.detours || []).length ? `绕行 ${state.detours.length} 条` : '暂无'],
    ];
    for (const [label, cnt, note] of groups) {
      const box = el('div', 'harmony-work-mini-card');
      box.append(el('strong', '', `${label} (${cnt})`), el('span', '', note));
      grid.append(box);
    }
    body.append(grid);
  } else if (state.harmonySubpaneMode === 'artifacts') {
    const selected = activeWorkspaceSession();
    if (selected && state.artifactsPanel?.sessionId === selected.id) {
      body.append(renderArtifactPanel(selected.id, state.artifactsPanel));
    } else {
      body.append(el('p', 'row-meta', '正在读取会话产物…'));
    }
  }
  stableReplace(sub, [head, body], { force });
}
function syncHarmonyShell() {
  const harmony = isHarmonyShell();
  const dagNav = document.querySelector('.navigation [data-view="dag"]');
  if (dagNav) {
    dagNav.hidden = !harmony;
    dagNav.classList.toggle('nav-item', harmony);
    if (!harmony) { dagNav.classList.remove('active'); dagNav.removeAttribute('aria-current'); }
  }
  if (harmony) {
    // 鸿蒙端全界面隐藏并禁用自建 .voice-mic，统一由系统输入法提供语音
    document.querySelectorAll('.voice-mic').forEach(btn => { btn.hidden = true; btn.disabled = true; });
    const fold = computeHarmonyFoldMode();
    if (document.documentElement.getAttribute('data-fold-mode') !== fold) {
      document.documentElement.setAttribute('data-fold-mode', fold);
    }
    const sessionsView = $('view-sessions');
    if (sessionsView && !sessionsView.dataset.outerSessionPane) {
      sessionsView.dataset.outerSessionPane = state.harmonyOuterPane;
    }
    if (fold === 'inner' && document.querySelector('#session-workspace-body .session-card')) {
      setHarmonyOuterPane('detail');
    }
  } else if (document.documentElement.hasAttribute('data-fold-mode')) {
    document.documentElement.removeAttribute('data-fold-mode');
  }
  syncHarmonyDagSurfaces();
  syncHarmonySessionSubpane();
}
syncHarmonyShell();
window.addEventListener('resize', () => syncHarmonyShell());
// 鸿蒙外屏：底部导航是 fixed。键盘压矮视口后它会盖住输入框，所以文本框聚焦时收起它，失焦后恢复。
const isHarmonyTextField = el => !!el && el.matches?.('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), [contenteditable=""], [contenteditable="true"]');
document.addEventListener('focusin', event => {
  if (!isHarmonyShell() || !isHarmonyTextField(event.target)) return;
  document.documentElement.setAttribute('data-keyboard-open', '1');
  // 键盘动画结束后视口才稳定，再把输入框滚进可视区。
  setTimeout(() => { if (document.activeElement === event.target) event.target.scrollIntoView?.({ block: 'center' }); }, 300);
});
document.addEventListener('focusout', () => {
  setTimeout(() => {
    if (!isHarmonyTextField(document.activeElement)) document.documentElement.removeAttribute('data-keyboard-open');
  }, 50);
});
new MutationObserver(() => syncHarmonyShell()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-shell'] });
document.querySelectorAll('.navigation [data-view]').forEach(item => item.addEventListener('click', () => showView(item.dataset.view)));
dag = initDag({ api: dagApi, notify: showNotice, showView, getProjects: () => state.projects,
  getDagProgress: () => state.serial?.dagRuns || [],
  // DAG 卡片的项目计数/用量行与串行链同源：直接复用总览本轮已拉取的数据，不另发请求
  getOverviewContext: () => (state.snapshot ? { rules: state.rules || [], snapshot: state.snapshot, projectUsage: state.projectUsage || [], usageLoadError: !!state.projectUsageFailed } : null) });
const admin = initAdmin({ api: adminApi, toast: showToast });
function activeWorkspaceSession() {
  if (state.archivedView) return null;
  const scoped = state.projectFilter
    ? (state.sessions || []).filter(session => matchesProject(session.project, state.projectFilter, state.projects))
    : (state.sessions || []);
  const tabList = scoped.filter(session => (session.kind || 'scheduling') === state.sessionTab);
  return tabList.find(session => session.id === state.selectedSession) || tabList[0] || null;
}
const sessionPlugins = initSessionPlugins({
  api,
  deviceMode: isMacDevice || isHarmonyShell(),
  toast: showToast,
  notify: showActionError,
  getSelectedSession: activeWorkspaceSession,
  onPluginMessage: text => {
    const selected = activeWorkspaceSession();
    if (!selected) return false;
    const input = liveFormInput('session-message', selected.id, 'message');
    const prev = input ? input.value : (state.sessionDrafts[selected.id] || '');
    const next = prev.trim() ? `${prev.trimEnd()}\n${text}` : text;
    state.sessionDrafts[selected.id] = next;
    if (input) {
      input.value = next;
      autoGrow(input);
    }
    return true;
  },
});
// 管理后台分区切换：平台与模型 / 运行环境（运行环境由 render 随快照刷新，这里只切显隐）
document.querySelectorAll('.admin-subnav a[data-admin-pane]').forEach(link => link.addEventListener('click', event => {
  event.preventDefault();
  document.querySelectorAll('.admin-subnav a[data-admin-pane]').forEach(item => {
    const active = item === link;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
    $(item.dataset.adminPane).hidden = !active;
  });
}));
// 软件更新：「交给会话处理」预选本控制台仓库项目 + 普通会话，预填 GitHub 地址与更新命令；不自动创建。
const hubUpdateCheck = mountHubUpdateCheck({ api: updateApi, host: $('hub-update-result'), button: $('hub-update-check'), badge: $('hub-update-badge'),
  onHandoff: info => openNewSession({ kind: 'normal', prompt: hubHandoffPrompt(info) }) });
const updateCheck = mountUpdateCheck({
  api: updateApi, host: $('update-result'), button: $('update-check'), badge: $('update-badge'),
  onHandoff: info => openNewSession({ project: pickConsoleProject(state.projects, info.repoPath), kind: 'normal', prompt: handoffPrompt(info) }),
});
if (isMacDevice) {
  document.querySelector('[data-go="devices"]')?.remove();
  $('view-devices')?.remove();
} else {
  devices = initDevices({ api: devicesApi, notify: showNotice, showView });
}
document.querySelectorAll('[data-go]').forEach(item => item.addEventListener('click', () => showView(item.dataset.go)));
async function perform(action, id, body = {}) {
  const paths = { resolve: `/api/cards/${id}/resolve`, run: `/api/rules/${encodeURIComponent(id)}/run`, pause: `/api/rules/${encodeURIComponent(id)}/pause`, resume: `/api/rules/${encodeURIComponent(id)}/resume`, cancel: `/api/runs/${id}/cancel`, 'close-session': `/api/scheduling-sessions/${encodeURIComponent(id)}/close` };
  if (!paths[action]) throw new Error('不支持的操作');
  await api(paths[action], { method: 'POST', body: JSON.stringify(body) }); showNotice('操作已完成，正在刷新状态。'); await refresh();
}
// 答复卡片后的反馈：告诉用户调度会话是否已被通知，避免「提交了却没下文」。
function wakeNotice(result) {
  const wake = result?.schedulingWake;
  if (wake === 'sent') return '回答已提交，已通知调度会话继续处理，结论会出现在会话里。';
  if (wake === 'no-session') return '回答已提交，但这张卡片没有对应的调度会话，后续由事件链自行继续。';
  if (wake === 'failed') return '回答已提交，但通知调度会话失败，请在会话里手动说一声。';
  return '回答已提交，任务将继续。';
}
// Agent id → 显示名：正在运行列表与串行节点执行者共用同一口径。
function agentNameMap() { return Object.fromEntries((state.agents || []).map(agent => [agent.id, agent.name]).filter(([, name]) => name)); }
// Agent id → 对接程序（use）：判断该通道结构上产不产得出用量。
function agentAdapterMap() { return Object.fromEntries((state.agents || []).map(agent => [agent.id, agent.adapter]).filter(([, adapter]) => adapter)); }
// #75：串行链节点点击 → 与 DAG 节点同构的运行详情视图（由 DAG 控制器统一承载）。
document.addEventListener('click', event => {
  const hit = event.target.closest('[data-serial-node]');
  if (!hit || !hit.closest('#view-overview')) return;
  const chain = (state.serial?.chains || []).find(item => item.sourceFile === hit.dataset.serialRun);
  if (!chain) return;
  const usage = chainUsageText(chainUsage(chain, state.rules, state.snapshot?.lines || [], state.serial?.chains || []));
  const executors = chainNodeExecutors(chain, state.rules, state.snapshot?.runs || [], state.serial?.chains || [], state.models || {}, agentNameMap(), agentAdapterMap());
  dag.openSerialDetail(chain, hit.dataset.serialNode, usage, executors);
});
function setDecisionBusy(card, busy) {
  if (!card) return;
  card.setAttribute('aria-busy', String(busy));
  card.querySelectorAll('button').forEach(button => { button.disabled = busy; });
}

async function submitDecision(sessionId, decisionId, option, { other = false } = {}) {
  const key = `${sessionId}|${decisionId}`;
  if (!option || decisionSubmissions.has(key)) return;
  const findCard = () => document.querySelector(
    `#session-workspace-body [data-session="${CSS.escape(sessionId)}"] .decision-card.pending[data-decision="${CSS.escape(decisionId)}"]`,
  );
  decisionSubmissions.add(key);
  setDecisionBusy(findCard(), true);
  try {
    const result = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/decisions/${encodeURIComponent(decisionId)}`, {
      method: 'POST', body: JSON.stringify({ option, ...(other ? { other: true } : {}) }),
    });
    const chosen = result.decisions?.find(decision => decision.id === decisionId && decision.status === 'chosen' && decision.chosen);
    if (chosen) {
      const session = state.sessions.find(item => item.id === sessionId);
      if (session?.decisions) session.decisions = session.decisions.map(decision => decision.id === decisionId ? chosen : decision);
      decisionReceipts.set(key, { chosen, epoch: ++decisionReceiptEpoch });
      findCard()?.replaceWith(...renderDecisionCards({ id: sessionId, decisions: [chosen] }));
    }
    showNotice(other ? '已记录想法，已告知设计会话。' : `已选定「${option}」，已告知设计会话。`);
    void refresh();
  } catch (error) {
    showActionError(error.message);
  } finally {
    decisionSubmissions.delete(key);
    setDecisionBusy(findCard(), false);
  }
}

async function submitCardAnswer(cardId, payload, answerLabel) {
  const key = String(cardId);
  const existing = (state.snapshot?.cards || []).find(item => String(item.id) === key);
  const fb = cardFeedback.get(key);
  if (fb?.status === 'submitting' || fb?.status === 'answered' || (existing && existing.state !== 'open')) {
    showToast('这张卡已经回答过了');
    return;
  }
  cardFeedback.set(key, { status: 'submitting', answer: answerLabel, error: '', epoch: ++cardFeedbackEpoch });
  state.skipPinOnce = key;
  render();
  try {
    const answered = await api(`/api/cards/${encodeURIComponent(key)}/answer`, { method: 'POST', body: JSON.stringify(payload) });
    const liveInput = liveFormInput('answer-text', key, 'answer');
    if (payload.text !== undefined && liveInput && liveInput.value === payload.text) {
      liveInput.value = '';
      autoGrow(liveInput);
    }
    if (answered?.alreadyAnswered || answered?.idempotent) {
      const mergedAns = formatCardAnswer({ ...(existing || {}), ...answered });
      const finalAns = mergedAns !== '—' ? mergedAns : answerLabel;
      cardFeedback.set(key, { status: 'answered', answer: finalAns, error: '', epoch: ++cardFeedbackEpoch });
      if (existing) existing.state = answered.state || 'decided';
      state.skipPinOnce = key;
      render();
      showToast('这张卡已经回答过了');
      void refresh({ force: true });
      return;
    }
    cardFeedback.set(key, { status: 'answered', answer: answerLabel, error: '', epoch: ++cardFeedbackEpoch });
    if (existing) {
      existing.state = 'decided';
      existing.answer = answerLabel;
      if (payload.choice !== undefined) existing.choice = payload.choice;
    }
    state.skipPinOnce = key;
    render();
    showNotice(wakeNotice(answered));
    void refresh({ force: true });
  } catch (error) {
    if (cardFeedback.get(key)?.status === 'answered' || existing?.state === 'decided') return;
    if (error?.idempotent || error?.alreadyAnswered || error?.status === 409) {
      const mergedAns = formatCardAnswer(existing);
      cardFeedback.set(key, { status: 'answered', answer: mergedAns !== '—' ? mergedAns : answerLabel, error: '', epoch: ++cardFeedbackEpoch });
      if (existing) existing.state = 'decided';
      state.skipPinOnce = key;
      render();
      showToast('这张卡已经回答过了');
      void refresh({ force: true });
      return;
    }
    cardFeedback.set(key, { status: 'pending', answer: '', error: `提交失败 · ${error.message}`, epoch: ++cardFeedbackEpoch });
    state.skipPinOnce = key;
    render();
    showActionError(error.message);
  }
}

document.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]'); if (!button) return;
  const { action, id } = button.dataset;
  if (action === 'dismiss-notice') { clearNotifyFallbackNotice(); showNotice(''); return; }
  if (action === 'answer-choice') {
    const split = id.lastIndexOf(':');
    const cardId = id.slice(0, split);
    const choice = Number(id.slice(split + 1));
    const card = (state.snapshot?.cards || []).find(item => String(item.id) === String(cardId));
    const label = String(card?.options?.[choice] ?? button.textContent ?? `选项 ${choice}`).trim();
    await submitCardAnswer(cardId, { choice }, label);
    return;
  }
  try {
    button.disabled = true;
    if (action === 'run' && !confirm(`立即运行“${id}”？这会启动对应 Agent，并可能消耗模型额度。`)) return;
    if (action === 'cancel' && !confirm(`确定停止第 ${id} 轮？`)) return;
    if (action === 'close-session' && !confirm(`关闭调度会话“${id}”？`)) return;
    if (action === 'edit') { const rule = state.rules.find(item => item.name === id); openRuleForm({ rule, agents: state.agents, sources: state.sources, projects: state.projects, api, onSaved: refresh }); return; }
    if (action === 'session-permission') { const [sessionId, requestId, choice] = id.split('|'); await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`, { method: 'POST', body: JSON.stringify({ choice }) }); showNotice(choice === 'allow' ? '已允许这一次。' : choice === 'always' ? '已始终允许，本会话内同类请求不再询问。' : '已拒绝。'); await refresh(); return; }
    // design:confirm-by-click 网页点设计稿确认卡：id = 会话|设计稿摘要；摘要随卡片带回，设计稿已更新则服务端拒绝并提示重新确认。
    if (action === 'design-confirm' || action === 'design-revise') {
      const [sessionId, digest] = id.split('|');
      let note = '';
      if (action === 'design-revise') {
        button.disabled = false;
        const host = button.closest('.design-confirm-card, .decision-card, .session-card, article') || button.parentElement;
        const inputNote = await openInlinePrompt(host, {
          kind: 'design-revise',
          label: '修改意见（提交后发回设计会话，旧确认作废）',
          placeholder: '请写明需要调整的页面或交互细节…',
          allowEmpty: false,
          confirmText: '发送修改意见',
        });
        if (!inputNote) return;
        note = inputNote;
        button.disabled = true;
      }
      const result = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/design-confirm`, { method: 'POST', body: JSON.stringify({ action: action === 'design-confirm' ? 'confirm' : 'revise', digest, note }) });
      showNotice(action === 'design-confirm' ? '已确认设计稿。' : result.notified === false ? '已记录修改意见，但设计会话暂时没收到，请在会话里再说一遍。' : '已把修改意见发给设计会话，旧确认已作废。'); await refresh(); return;
    }
    // design:decision-pick-option 网页点决策卡：id = 会话|决策编号|选项（选项名可能含 |，取前两段之后的全部）。
    if (action === 'pick-decision') {
      const [sessionId, decisionId, ...rest] = id.split('|'); const option = rest.join('|');
      await submitDecision(sessionId, decisionId, option); return;
    }
    // design:upgrade-open-design / design:upgrade-stay 网页点「建议改开设计会话」卡：id = 会话|design 或 stay。
    // 失败（含 409）由 showActionError 如实显示原因；服务端同时把原因记在卡上，刷新后卡仍可再选。
    if (action === 'session-upgrade') {
      const [sessionId, choice] = id.split('|');
      let result;
      try { result = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/upgrade`, { method: 'POST', body: JSON.stringify({ choice }) }); }
      catch (error) { await refresh(); throw error; }
      if (choice === 'design' && result.session) {
        showNotice(result.originClosed ? UPGRADE_TEXT.closed : result.closePending ? UPGRADE_TEXT.closePending : `已新建设计会话，并带上了本会话的摘要。本会话没能自动关闭（${result.closeError || '原因未知'}），可以手动关闭。`);
        state.sessionTab = 'design'; state.selectedSession = result.session.id; clearArchivedView();
      } else showNotice(UPGRADE_TEXT.choseStay);
      await refresh(); return;
    }
    if (action === 'delegate-card') {
      const result = await api(`/api/cards/${encodeURIComponent(id)}/delegate`, { method: 'POST', body: JSON.stringify({}) });
      showNotice(result?.idempotent ? '这张卡已经退回过调度，未重复派发。' : '已退回调度处理，原卡已结案。');
      await refresh();
      return;
    }
    if (action === 'queue-steer-first') {
      // design:composer-steer-now —— 队列头「立即引导」：引导第一条排队消息；队列为空时按钮禁用，并就地提示（与 App 同文案）
      const first = (state.sessions || []).find(session => session.id === id)?.queued?.[0];
      if (!first) { showNotice(QUEUE_EMPTY_HINT); return; }
      const steered = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(first.id)}/steer`, { method: 'POST', body: JSON.stringify({}) });
      showNotice(steerNotice(steered));
      await refresh();
      return;
    }
    if (action === 'queue-steer' || action === 'queue-delete') {
      // 队列消息管理（与 Codex 输入体验一致）：立即引导 = 把这条注入当前轮（原生 steering），agent 马上看到；
      // 删除 = 从队列移除这条，剩余队列保持顺序
      const split = id.lastIndexOf(':');
      const sessionId = id.slice(0, split); const itemId = id.slice(split + 1);
      if (action === 'queue-steer') {
        const steered = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}/steer`, { method: 'POST', body: JSON.stringify({}) });
        showNotice(steerNotice(steered));
      } else {
        await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`, { method: 'DELETE', body: JSON.stringify({}) });
        showNotice('已删除队列消息。');
      }
      await refresh();
      return;
    }
    if (action === 'select-session') { clearArchivedView(); state.selectedSession = id; if (button.dataset.kind) state.sessionTab = button.dataset.kind; setHarmonyOuterPane('detail'); render(); return; }
    if (action === 'harmony-back-sessions') { setHarmonyOuterPane('list'); return; }
    if (action === 'harmony-session-info') {
      state.harmonySessionMetaOpen[id] = !state.harmonySessionMetaOpen[id];
      const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(String(id))}"]`);
      card?.querySelectorAll('.run-top, .rule-meta').forEach(node => node.classList.toggle('harmony-meta-hidden', !state.harmonySessionMetaOpen[id]));
      syncHarmonyTopbarButtons();
      return;
    }
    if (action === 'harmony-close-subpane') {
      state.harmonySubpaneMode = 'none';
      syncHarmonySessionSubpane({ force: true });
      return;
    }
    if (action === 'harmony-toggle-progress') {
      if (state.harmonySubpaneMode === 'progress') {
        state.harmonySubpaneMode = 'none';
      } else {
        const pluginPane = $('session-plugin-pane');
        if (pluginPane && !pluginPane.hidden) document.querySelector('#session-workspace-body .session-plugin-trigger')?.click();
        state.harmonySubpaneMode = 'progress';
        if (!harmonyDagState.runs.length) void refreshDagTracked();
      }
      syncHarmonySessionSubpane({ force: true });
      return;
    }
    if (action === 'harmony-outer-pview') {
      state.harmonyOuterPview = id === 'chat' ? 'chat' : 'plugin';
      syncHarmonySessionSubpane();
      return;
    }
    if (action === 'harmony-toggle-plugins') {
      state.harmonySubpaneMode = 'none';
      state.harmonyOuterPview = 'plugin';
      syncHarmonySessionSubpane({ force: true });
      const trigger = document.querySelector('#session-workspace-body .session-plugin-trigger') || $('session-plugins-entry');
      trigger?.click();
      syncHarmonySessionSubpane();
      return;
    }
    if (action === 'harmony-toggle-artifacts') {
      const innerMode = isHarmonyShell() && document.documentElement.dataset.foldMode === 'inner';
      if (innerMode) {
        if (state.harmonySubpaneMode === 'artifacts') {
          state.harmonySubpaneMode = 'none';
          syncHarmonySessionSubpane({ force: true });
          return;
        }
        const pluginPane = $('session-plugin-pane');
        if (pluginPane && !pluginPane.hidden) document.querySelector('#session-workspace-body .session-plugin-trigger')?.click();
        const data = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/artifacts`);
        state.artifactsPanel = { sessionId: id, files: data.files || [] };
        state.harmonySubpaneMode = 'artifacts';
        syncHarmonySessionSubpane({ force: true });
        return;
      }
      const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(String(id))}"]`);
      const existing = card?.querySelector('.artifact-panel');
      if (existing) {
        existing.remove();
        if (state.artifactsPanel?.sessionId === id) state.artifactsPanel = null;
        syncHarmonyTopbarButtons();
        return;
      }
      const data = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/artifacts`);
      state.artifactsPanel = { sessionId: id, files: data.files || [] };
      if (card) {
        const panel = renderArtifactPanel(id, state.artifactsPanel);
        const anchor = card.querySelector('.actions');
        if (anchor) anchor.before(panel); else card.append(panel);
      } else {
        render();
      }
      syncHarmonyTopbarButtons();
      return;
    }
    if (action === 'session-attach') { openAttachmentPicker(id); return; }
    if (action === 'session-attachment-remove') {
      const split = id.lastIndexOf(':');
      const sessionId = id.slice(0, split); const index = Number(id.slice(split + 1));
      const items = state.attachments[sessionId] || [];
      if (items[index]) { items.splice(index, 1); refreshSessionAttachmentChips(sessionId); }
      return;
    }
    if (action === 'retry-send') {
      // 失败气泡的重试：复用 outbox 同一条（原文 + 附件 + 同一 localId），不重复入账
      const split = id.lastIndexOf(':');
      void deliverSessionMessage(id.slice(split + 1));
      return;
    }
    if (action === 'collapse-session') { state.collapsedSessions[id] = !state.collapsedSessions[id]; render(); return; }
    if (action === 'archive-session') {
      if (!confirm('归档这条会话？转录会保留在“已归档与历史”，可只读查看或继续。')) return;
      await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/close`, { method: 'POST', body: JSON.stringify({}) });
      showToast('会话已归档，转录保留在“已归档与历史”。');
      if (state.selectedSession === id) state.selectedSession = '';
      delete state.collapsedSessions[id];
      await refresh();
      return;
    }
    if (action === 'view-archive') { const seq = ++archivedViewSeq; archivedTranscriptCache.delete(id); await Promise.all([!state.sessionPlatforms.length ? loadSessionPlatforms() : null, ensureArchivedTranscript(id)]); if (seq !== archivedViewSeq) return; state.archivedView = id; state.selectedSession = ''; setHarmonyOuterPane('detail'); render(); return; }
    if (action === 'design-challenge') {
      const targetSess = state.sessions.find(item => item.id === id) || null;
      const digest = targetSess?.designChallenge?.digest || undefined;
      const started = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/design-challenge`, {
        method: 'POST',
        body: JSON.stringify(digest ? { digest } : {}),
      });
      showToast(`已启动 100 倍只读设计挑战（${started.chain?.id?.slice(0, 12) || '进行中'}），完成后将按双轨自动回传本会话。`);
      await refresh();
      return;
    }
    if (action === 'source-audit-approve' || action === 'source-audit-dismiss') {
      const op = action === 'source-audit-approve' ? 'approve' : 'dismiss';
      const cardEl = document.querySelector(`.source-audit-approval-card[data-source-audit-card="${CSS.escape(String(id))}"]`);
      const checkboxes = cardEl ? [...cardEl.querySelectorAll('input[data-audit-finding-checkbox]')] : [];
      const selectedFindingIds = checkboxes.length
        ? checkboxes.filter(cb => cb.checked).map(cb => cb.value)
        : (sourceAuditSelections.has(String(id)) ? [...sourceAuditSelections.get(String(id))] : undefined);
      try {
        const payload = op === 'approve' && selectedFindingIds !== undefined
          ? { action: op, selectedFindingIds }
          : { action: op };
        const decided = await api(`/api/source-audits/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify(payload) });
        sourceAuditDesignGates.delete(id);
        sourceAuditSelections.delete(String(id));
        showNotice(op === 'approve'
          ? `已批准所选跃迁项并自动创建优化 DAG（${decided.dagRun?.runId || decided.dagRun?.planId || '已启动'}）。`
          : '已归档体检报告，未改动代码。');
        await refresh();
        return;
      } catch (error) {
        if (op === 'approve' && error?.code === 'DESIGN_BASELINE_MISSING') {
          const audit = (state.sourceAudits?.pendingCards || []).find(item => String(item?.id) === String(id)) || null;
          sourceAuditDesignGates.set(id, { handoff: normalizeDesignHandoff(error.designHandoff, audit, id), creating: false, error: '' });
          render();
          return;
        }
        if (op === 'approve') { sourceAuditDesignGates.delete(id); render(); }
        throw error;
      }
    }
    if (action === 'source-audit-design-session') {
      const gate = sourceAuditDesignGates.get(id);
      if (!gate || gate.creating) return;
      gate.creating = true;
      gate.error = '';
      render();
      try {
        const project = String(gate.handoff?.project || '').trim();
        if (!project) throw new Error('未识别体检所属项目，请刷新后重试');
        const prompt = buildDesignGatePrompt(gate.handoff);
        const session = await api('/api/scheduling-sessions', {
          method: 'POST',
          body: JSON.stringify({ project, kind: 'design', prompt }),
        });
        sourceAuditDesignGates.delete(id);
        showToast('设计会话已创建并进入设计会话列表。');
        state.projectFilter = session.project || '';
        state.sessionTab = session.kind || 'design';
        state.selectedSession = session.id;
        clearArchivedView();
        state.sessionQuery = '';
        if ($('session-search')) $('session-search').value = '';
        showView('sessions');
        await refresh();
      } catch (error) {
        gate.creating = false;
        gate.error = error?.message || '创建失败，请重试';
        render();
      }
      return;
    }
    if (action === 'approve-plan') {
      if (!confirm('确认计划已定稿？放行后该设计会话将退出 Plan Mode 并获得本仓库工作区写权限，立即落盘计划文档并登记 GitHub 事项（AGENTS.md §10）。')) return;
      const released = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/approve-plan`, { method: 'POST', body: JSON.stringify({}) });
      designDispatchUi.delete(id);
      showToast(`会话 ${released.id.slice(0, 8)} 已放行：退出 Plan Mode，可落盘与登记。`);
      await refresh();
      return;
    }
    if (action === 'dispatch-plan') {
      const prevUi = designDispatchUi.get(id) || {};
      if (prevUi.dispatching) return;
      const selectEl = document.querySelector(`.session-card[data-session="${CSS.escape(String(id))}"] select[data-dispatch-plan-select]`);
      const targetSess = state.sessions.find(item => item.id === id) || null;
      const chosenPlanId = selectEl?.value || prevUi.selectedPlanId || targetSess?.designDispatch?.planId || null;
      designDispatchUi.set(id, { ...prevUi, selectedPlanId: chosenPlanId, dispatching: true, error: '' });
      render();
      try {
        const result = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/dispatch-plan`, {
          method: 'POST',
          body: JSON.stringify(chosenPlanId ? { planId: chosenPlanId } : {}),
        });
        const target = state.sessions.find(item => item.id === id);
        if (target && result.designDispatch) target.designDispatch = result.designDispatch;
        if (result.deliveryPending || result.ok === false) {
          designDispatchUi.set(id, { selectedPlanId: chosenPlanId, dispatching: false, error: '' });
          showToast(`DAG 已建链（${result.runId || '在途'}），启动通知待补投，点击「补投调度会话」即可一键恢复。`);
          await refresh();
          return;
        }
        designDispatchUi.delete(id);
        showToast(result.idempotent
          ? `该计划已派发给调度会话「${result.targetSessionTitle || result.targetSessionId?.slice(0, 8) || '调度'}」${result.runId ? `（${result.runId}）` : ''}。`
          : `计划已交给调度会话「${result.targetSessionTitle || result.targetSessionId?.slice(0, 8) || '调度'}」${result.runId ? `（${result.runId}）` : ''}。`);
        await refresh();
      } catch (error) {
        designDispatchUi.set(id, { selectedPlanId: chosenPlanId, dispatching: false, error: error?.message || '派发失败，请稍后重试' });
        render();
      }
      return;
    }
    if (action === 'open-dispatched-session') {
      let target = state.sessions.find(item => item.id === id) || null;
      if (!target) {
        await refresh();
        target = state.sessions.find(item => item.id === id) || null;
      }
      if (target) {
        state.projectFilter = target.project || '';
        state.sessionTab = target.kind || 'scheduling';
        state.selectedSession = target.id;
        clearArchivedView();
        state.sessionQuery = '';
        if ($('session-search')) $('session-search').value = '';
        showView('sessions');
        render();
      } else {
        showToast('未找到对应的进行中调度会话，可能已归档。');
      }
      return;
    }
    if (action === 'design-authorize') { showView('authorize'); return; }
    if (action === 'continue-session') {
      if (!confirm('继续调度将新建会话、注入该存档最近 10 轮转录，并启动 Codex 消耗模型额度。继续？')) return;
      // design:resume-platform-dropdown / design:resume-no-fallback：以下拉所选为准；分档未开启或平台握手失败时服务端报错，这里只提示，不换平台。
      // 选择存在 state（change 事件写入），不读 DOM：轮询重建的下拉可能已被冲回默认。
      const platform = state.resumePlatformChoice[id] || undefined;
      const resumed = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/continue`, { method: 'POST', body: JSON.stringify({ platform }) });
      showNotice(`会话 ${resumed.id.slice(0, 8)} 已从存档继续。`);
      state.projectFilter = resumed.project || '';
      state.sessionTab = resumed.kind || 'scheduling'; state.selectedSession = resumed.id; clearArchivedView();
      await refresh();
      return;
    }
    if (action === 'interrupt-session') {
      // design:composer-interrupt —— 与 App 同一套（设计稿 ② G/H）：输入为空 = 纯停止（不上屏、不动队列）；
      // 有内容 = 停止当前轮并立即发送（乐观上屏）。失败显示红色提示，草稿保留。
      const text = (liveFormInput('session-message', id, 'message')?.value || '').trim();
      if (text) { sendSessionMessage(id, text, { interrupt: true }); return; }
      await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ text: '', interrupt: true }) });
      await refresh();
      showNotice('已停止当前轮');
      return;
    }
    if (action === 'queue-edit') { const split = id.lastIndexOf(':'); state.queueEditing = { sessionId: id.slice(0, split), itemId: id.slice(split + 1) }; render(); return; }
    if (action === 'queue-cancel') { state.queueEditing = null; render(); return; }
    if (action === 'queue-save') {
      const split = id.lastIndexOf(':'); const sessionId = id.slice(0, split); const itemId = id.slice(split + 1);
      const editor = button.closest('.queue-item')?.querySelector('.queue-editor');
      await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}`, { method: 'PUT', body: JSON.stringify({ text: editor?.value ?? '' }) });
      state.queueEditing = null;
      editor?.blur(); // 焦点离开编辑器，避免钉住旧编辑态 DOM，让本轮刷新重建为芯片
      showNotice('已保存排队消息修改。');
      await refresh();
      return;
    }
    if (action === 'queue-move') {
      const dSplit = id.lastIndexOf(':'); const direction = id.slice(dSplit + 1); const rest = id.slice(0, dSplit);
      const split = rest.lastIndexOf(':'); const sessionId = rest.slice(0, split); const itemId = rest.slice(split + 1);
      await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(itemId)}/move`, { method: 'POST', body: JSON.stringify({ direction }) });
      await refresh();
      return;
    }
    if (action === 'artifact-list') {
      if (state.artifactsPanel?.sessionId === id) { state.artifactsPanel = null; render(); return; }
      const data = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/artifacts`);
      state.artifactsPanel = { sessionId: id, files: data.files || [] };
      render();
      return;
    }
    if (action === 'artifact-view') {
      const filePath = button.dataset.path || '';
      const dialog = $('artifact-dialog');
      const body = $('artifact-body');
      body.replaceChildren();
      $('artifact-dialog-download').dataset.id = id;
      $('artifact-dialog-download').dataset.path = filePath;
      const ext = (/\.([a-z0-9]+)$/i.exec(filePath) || [])[1]?.toLowerCase() || '';
      if (/\.html?$/i.test(filePath)) {
        // HTML 产物：A+ 沙箱展示——专用预览路由放宽 CSP 放行内联脚本（设计稿交互需要），
        // iframe sandbox="allow-scripts" 保持不透明源：脚本可运行、预览内跳转可用，
        // 产物脚本读不到控制台 cookie/存储/父页面（2026-11-24 用户定）。
        const file = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`);
        $('artifact-title').textContent = file.name;
        const frame = el('iframe', 'artifact-frame');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.src = `/api/scheduling-sessions/${encodeURIComponent(id)}/preview?path=${encodeURIComponent(filePath)}`;
        body.append(frame);
      } else if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
        // 图片：同源内联流打开，和 App 端「在线查看」同一能力；点击仍可走对话框里的下载。
        $('artifact-title').textContent = filePath.split('/').pop();
        const img = el('img', 'artifact-image');
        img.src = `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}&inline=1`;
        img.alt = '产物图片预览';
        body.append(img);
      } else if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) {
        // 视频产物：同源内联流 + 原生播放器；不自动全屏、不抢焦点，播完可重播。
        $('artifact-title').textContent = filePath.split('/').pop();
        const video = el('video', 'artifact-video');
        video.controls = true; video.autoplay = true; video.loop = true; video.playsInline = true;
        video.src = `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}&inline=1`;
        body.append(video);
      } else if (ext === 'pdf') {
        // PDF：交给浏览器原生阅读器（同源内联流），不额外引入查看器依赖。
        $('artifact-title').textContent = filePath.split('/').pop();
        const frame = el('iframe', 'artifact-frame');
        frame.src = `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}&inline=1`;
        body.append(frame);
      } else {
        const file = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`);
        $('artifact-title').textContent = file.name;
        body.append(renderMarkdown(file.content));
      }
      dialog.showModal();
      return;
    }
    if (action === 'artifact-download') {
      const filePath = button.dataset.path || '';
      const task = button.dataset.task || '';
      const url = task
        ? `/api/archive/download?taskId=${encodeURIComponent(task)}&path=${encodeURIComponent(filePath)}`
        : `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}`;
      const check = await fetch(url, { method: 'HEAD' });
      if (!check.ok) throw new Error('产物不存在、无法读取或超过下载上限');
      const link = el('a');
      link.href = url;
      // 鸿蒙 ArkWeb 会吞掉 nomoto:// 下带 download 属性的点击；改用普通导航，由外层 onLoadIntercept 转原生保存。
      if (typeof document === 'undefined' || document.documentElement?.dataset?.shell !== 'harmony') {
        link.download = '';
      }
      document.body.append(link);
      link.click();
      link.remove();
      return;
    }
    if (action === 'artifact-close') { $('artifact-dialog').close(); return; }
    if (action === 'queue-clear') {
      if (!confirm('清空队列中的全部消息？')) return;
      await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/queue/clear`, { method: 'POST', body: JSON.stringify({}) });
      showNotice('队列已清空。');
      await refresh();
      return;
    }
    let body = {};
    if (['pause', 'resolve'].includes(action)) {
      button.disabled = false;
      const host = button.closest('.decision-card, .rule-card, article, .list-row') || button.parentElement;
      const reason = await openInlinePrompt(host, action === 'pause'
        ? {
          kind: 'pause',
          label: '暂停原因（可留空）',
          placeholder: '例如：维护窗口期间暂停 30 分钟',
          allowEmpty: true,
          confirmText: '确认暂停',
        }
        : {
          kind: 'resolve',
          label: '结案说明（可留空）',
          placeholder: '例如：已在现场手动处理完成，无需继续跟进',
          allowEmpty: true,
          confirmText: '确认结案',
        });
      if (reason === null) return;
      button.disabled = true;
      body = { reason };
    }
    await perform(action, id, body);
  } catch (error) { showActionError(error.message); } finally { button.disabled = false; }
});
// 极简 Markdown 渲染：标题/列表/代码块/引用/链接/粗斜体/行内代码，全部走 textContent，无 HTML 注入面
// 输入体验与 Codex 对齐：Alt 或 Shift+回车在输入框内换行，其余 Enter 直接发送（输入法组词中的回车除外）。
// 只处理 textarea 自身的回车：焦点在表单内按钮上时保持原生语义（Enter=click，打断还是打断）。
document.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.target.tagName !== 'TEXTAREA' || event.isComposing) return;
  if (event.target.classList?.contains('queue-editor')) {
    // 行内编辑队列消息（对齐 Codex queue_edit）：Enter 保存，Alt/Shift+Enter 手动插换行
    // （Chrome 不会为 Alt+Enter 插换行，与主输入框同走 insertNewline）
    if (event.altKey || event.shiftKey) { event.preventDefault(); insertNewline(event.target); return; }
    event.preventDefault();
    event.target.closest('.queue-item')?.querySelector('button[data-action="queue-save"]')?.click();
    return;
  }
  const form = event.target.closest?.('form[data-action="answer-text"], form[data-action="session-message"]');
  if (!form) return;
  event.preventDefault();
  // Chrome 不会为 Alt/Shift+Enter 插入换行，需手动在光标处插入
  if (event.altKey || event.shiftKey) { insertNewline(event.target); return; }
  // 空输入回车 = 静默无操作（与发送按钮同口径）：Android IME 会在焦点恢复时补发合成 Enter，
  // 不得因此发起空请求或弹错；非空校验在服务端。
  if (form.dataset.action === 'session-message' && !event.target.value.trim()) return;
  if (typeof form.requestSubmit === 'function') form.requestSubmit();
  else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
});
function insertNewline(node) {
  const start = node.selectionStart ?? node.value.length;
  const end = node.selectionEnd ?? node.value.length;
  node.value = `${node.value.slice(0, start)}\n${node.value.slice(end)}`;
  node.selectionStart = node.selectionEnd = start + 1;
  node.dispatchEvent(new Event('input', { bubbles: true })); // 让 autoGrow 跟上
}
function autoGrow(node) {
  if (!node || node.tagName !== 'TEXTAREA') return;
  const cap = Number(node.dataset.autogrowMax) || 132; // 队列编辑器可经 data-autogrow-max 提高上限
  node.style.height = 'auto';
  node.style.height = `${Math.min(node.scrollHeight, cap)}px`;
}
// 手机端软键盘保护：用户点按或按键会话输入框后的 2.5s 内不重建卡片，避免刚点开或删空时软键盘被收起；
// 停止操作后自动解除钉住，不影响 busy 状态与打断按钮刷新。
for (const evt of ['pointerdown', 'compositionstart']) {
  document.addEventListener(evt, event => {
    if (event.target?.matches?.('form[data-action="session-message"] textarea, form[data-action="decision-other"] textarea')) {
      composerGraceUntil = Date.now() + 2500;
    }
  }, true);
}
document.addEventListener('input', event => {
  if (event.target?.dataset?.autogrow !== undefined) autoGrow(event.target);
  // 排队消息编辑草稿进 state：失焦后卡片照常重建，编辑框按草稿恢复，不丢已改内容
  if (event.target?.classList?.contains('queue-editor') && state.queueEditing) state.queueEditing.draft = event.target.value;
  const messageForm = event.target.closest?.('form[data-action="session-message"]');
  if (messageForm) {
    state.sessionDrafts[messageForm.dataset.id] = event.target.value; // 切换会话后草稿仍保留
  }
});
document.addEventListener('submit', async event => {
  const decisionForm = event.target.closest('form[data-action="decision-other"]');
  if (decisionForm) {
    event.preventDefault();
    const [sessionId, decisionId] = decisionForm.dataset.id.split('|');
    await submitDecision(sessionId, decisionId, decisionForm.elements.answer.value.trim(), { other: true });
    return;
  }
  const answerForm = event.target.closest('form[data-action="answer-text"]');
  if (answerForm) {
    event.preventDefault();
    const input = answerForm.elements.answer;
    const cardId = answerForm.dataset.id;
    const answerText = input.value;
    if (!answerText.trim()) return;
    await submitCardAnswer(cardId, { text: answerText }, answerText.trim());
    return;
  }
  const chatForm = event.target.closest('form[data-action="session-message"]');
  if (!chatForm) return;
  event.preventDefault();
  const input = chatForm.elements.message;
  const sessionId = chatForm.dataset.id;
  const text = input.value.trim();
  if (!text) return; // 空输入静默无操作（不发请求、不弹错），非空校验在服务端
  sendSessionMessage(sessionId, text);
});
// 乐观上屏（对齐 App composer-ux）：点发送立即清空输入、插入「发送中」气泡，不等回包——
// 等待回包期间输入框原文仍在，用户以为没发出而再点一次（2026-12-02 两起网页重复发送事故）。
// 失败回滚为「发送失败」气泡并保留原文与附件，点「重试」复用同一条（同一 localId，不重复入账）。
const sendOutbox = new Map(); // localId → { sessionId, text, attachments, interrupt }
let composerGraceUntil = 0; // 用户最近点按/按键会话输入框的时间宽限：空草稿也短暂钉住，防手机端 2s 轮询收起软键盘
let sendSeq = 0;
function sendSessionMessage(sessionId, text, { interrupt = false } = {}) {
  // 打断带内容 = 停止当前轮并立即发送：服务端按 interrupt 只取文本（附件留在输入区，不随打断丢失）
  const attachments = interrupt ? [] : state.attachments[sessionId] || [];
  const localId = `local-${Date.now()}-${++sendSeq}`;
  sendOutbox.set(localId, { sessionId, text, attachments, interrupt });
  (state.pendingMessages[sessionId] ||= []).push({ localId, text, sendState: 'sending' });
  const input = liveFormInput('session-message', sessionId, 'message');
  if (input) { composerGraceUntil = 0; input.value = ''; } // 先清空再渲染：清除宽限标记，避免发送后卡片冻结（2026-11-15 钉住语义）
  delete state.sessionDrafts[sessionId];
  if (!interrupt) state.attachments[sessionId] = [];
  state.skipPinOnce = sessionId;
  render(); // 立即呈现「发送中」气泡，不等回包也不等轮询
  const liveInput = liveFormInput('session-message', sessionId, 'message');
  if (liveInput) { autoGrow(liveInput); liveInput.focus({ preventScroll: true }); }
  void deliverSessionMessage(localId);
}
async function deliverSessionMessage(localId) {
  const entry = sendOutbox.get(localId);
  if (!entry) return;
  const { sessionId, text, attachments, interrupt } = entry;
  const item = (state.pendingMessages[sessionId] || []).find(pending => pending.localId === localId);
  if (item && item.sendState !== 'sending') { item.sendState = 'sending'; render(); }
  try {
    const result = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/messages`, { method: 'POST', body: JSON.stringify({ text, ...(attachments.length ? { attachments } : {}), ...(interrupt ? { interrupt: true } : {}) }) });
    sendOutbox.delete(localId);
    state.pendingMessages[sessionId] = (state.pendingMessages[sessionId] || []).filter(pending => pending.localId !== localId);
    if (!state.pendingMessages[sessionId].length) delete state.pendingMessages[sessionId];
    state.skipPinOnce = sessionId;
    const queued = result.queuedCount || 0;
    await refresh();
    showNotice(interrupt ? '已停止当前轮并立即发送。' : queued ? `已排队，本轮结束后自动跟进（队列 ${queued} 条）。` : '已发送。');
  }
  catch (error) {
    if (item) item.sendState = 'failed';
    render();
    showActionError(`发送失败：${error.message}（原文已保留，点气泡下「重试」可重发）`);
  }
}
// 系统文件选择器开着的几秒里，页面每秒轮询会重建会话卡片：卡片里的 <input type=file> 被换掉，
// 用户点「打开」后 change 事件落在已脱离页面的旧控件上，附件不出现。
// 因此点击时改用挂在 body 下、不随卡片重建的常驻控件；目标会话记在 data-id，change 处理仍按 data-id 取会话。
function openAttachmentPicker(sessionId) {
  const template = document.querySelector(`input.session-attachment-input[data-id="${CSS.escape(sessionId)}"]`);
  let picker = document.getElementById('session-attachment-picker');
  if (!picker) {
    picker = el('input', 'session-attachment-input');
    picker.id = 'session-attachment-picker';
    picker.type = 'file';
    picker.hidden = true;
    picker.setAttribute('aria-hidden', 'true');
    document.body.append(picker);
  }
  picker.multiple = true;
  picker.accept = template?.accept || '';
  picker.dataset.id = sessionId;
  picker.value = '';
  picker.click();
}
function readAttachment(file) {
  // 与 App composer 同协议：dataURL → dataBase64（服务端 session-attachments.mjs 为唯一校验权威）
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取附件 ${file.name}`));
    reader.onload = () => resolve({ name: file.name, type: file.type || 'application/octet-stream', size: file.size, dataBase64: String(reader.result).split(',')[1] || '' });
    reader.readAsDataURL(file);
  });
}
// 附件芯片命令式刷新：卡片被草稿/选区钉住时 2s 刷新不会重建它，选完文件必须就地呈现（2026-11-15 钉住语义）。
// 新建会话弹窗复用同一套附件状态与校验，键为 NEW_SESSION_KEY。
const NEW_SESSION_KEY = 'new-session';
function refreshSessionAttachmentChips(sessionId) {
  const container = sessionId === NEW_SESSION_KEY ? $('new-session-attachments') : document.querySelector(`.session-card[data-session="${CSS.escape(sessionId)}"] .session-attachments`);
  if (!container) return;
  container.replaceChildren(...renderSessionAttachmentChips(sessionId, state.attachments[sessionId] || []));
}
document.addEventListener('change', async event => {
  // design:resume-platform-dropdown：记下存档卡的平台改选，轮询重建时据此恢复，继续调度以此为准。
  const resumeSelect = event.target instanceof HTMLSelectElement && event.target.dataset.resumePlatform ? event.target : null;
  if (resumeSelect) { state.resumePlatformChoice[resumeSelect.dataset.resumePlatform] = resumeSelect.value; return; }
  const dispatchPlanSelect = event.target instanceof HTMLSelectElement && event.target.dataset.dispatchPlanSelect ? event.target : null;
  if (dispatchPlanSelect) {
    const sid = dispatchPlanSelect.dataset.dispatchPlanSelect;
    const prev = designDispatchUi.get(sid) || {};
    designDispatchUi.set(sid, { ...prev, selectedPlanId: dispatchPlanSelect.value });
    render();
    return;
  }
  const auditCheckbox = event.target instanceof HTMLInputElement && event.target.dataset.auditFindingCheckbox ? event.target : null;
  if (auditCheckbox) {
    const auditId = String(auditCheckbox.dataset.auditId || '');
    const cardEl = auditCheckbox.closest('.source-audit-approval-card');
    if (auditId && cardEl) {
      const checkedSet = new Set(
        [...cardEl.querySelectorAll('input[data-audit-finding-checkbox]:checked')].map(cb => cb.value),
      );
      sourceAuditSelections.set(auditId, checkedSet);
    }
    return;
  }
  const input = event.target instanceof HTMLInputElement && event.target.classList.contains('session-attachment-input') ? event.target : null;
  if (!input) return;
  const sessionId = input.dataset.id || '';
  // design:composer-attach-multi —— 系统选择器一次多选、数量不设上限；单个 >5MB 只提示该文件，其余照常添加（与 App 同口径）。
  const files = [...(input.files || [])];
  input.value = '';
  const current = state.attachments[sessionId] || [];
  const problems = [];
  let total = current.reduce((sum, item) => sum + (item.size || 0), 0);
  for (const file of files) {
    if (file.size > 5 * 1024 * 1024) { problems.push(`${file.name} 超过 5MB，未添加；其他附件不受影响`); continue; }
    // 合计上限与服务端 MAX_ATTACHMENT_TOTAL_BYTES 同口径（30MB）：只跳过让合计越界的这个文件。
    if (total + file.size > 30 * 1024 * 1024) { problems.push(`${file.name} 加入后附件合计超过 30MB，未添加；其他附件不受影响`); continue; }
    try { current.push(await readAttachment(file)); total += file.size; }
    catch (error) { problems.push(`${error.message || `无法读取附件 ${file.name}`}，未添加；其他附件不受影响`); }
  }
  state.attachments[sessionId] = current;
  refreshSessionAttachmentChips(sessionId);
  if (problems.length) showActionError(problems.join('；'));
});
$('new-rule').addEventListener('click', () => openRuleForm({ agents: state.agents, sources: state.sources, projects: state.projects, api, onSaved: refresh }));
$('authorize-back').addEventListener('click', () => showView('sessions'));
$('archived-toggle').addEventListener('click', () => {
  state.archivedOpen = !state.archivedOpen;
  render();
  if (isMacDevice && state.archivedOpen) void refresh({ background: true });
});
document.querySelectorAll('.session-kind-tabs [data-kind]').forEach(tab => tab.addEventListener('click', () => { state.sessionTab = tab.dataset.kind; state.selectedSession = ''; state.sessionQuery = ''; $('session-search').value = ''; render(); }));
$('session-search').addEventListener('input', event => { state.sessionQuery = event.target.value; render(); });

// 新建会话对话框（设计稿 ① new-session-page）：打开 → 输入首轮提示词 → 手动选类型（默认普通会话）→ 确认门 → 创建反馈。
// 确认前不创建会话、不发送任何首轮；确认后一次调用按确认的 kind 创建并随首轮发送。
// design:newsession-default-normal 类型默认普通会话，不再请求首句分类，类型不随输入变化。
// design:newsession-no-recommend 没有「· 推荐」后缀；是否改开设计会话由会话第一轮 agent 判断（见「建议改开设计会话」卡）。
// design:newsession-manual-wins 手动点选的类型优先于一切自动判断，按所选创建。
const KIND_NAMES = { normal: '普通会话', scheduling: '调度会话', design: '设计会话' };
const CLASS_META = {
  normal: { icon: '○', title: '普通会话', reason: '单次问答、分析或普通开发，不需要调度协调或 PRD 引导。', contract: '普通会话：直接创建于项目工作区，不组装额外提示词。' },
  scheduling: { icon: '↻', title: '调度会话', reason: '意图是读取状态、诊断失败或恢复规则，沿用现有调度协议。', contract: '调度会话：保留现有调度提示词与 Hub 状态工具，负责协调、自愈和最小升级。' },
  design: { icon: '▣', title: '设计会话', reason: '涉及跨模块新能力或产品取舍，需要先形成 PRD、Spec 与 DAG。', contract: '设计会话：原生 Plan Mode + read-only；内嵌 PRD 引导（五话题/设计稿门），落盘契约强制 UI 计划带 design 块。' },
};
const newSessionDialog = $('new-session-dialog');
newSessionDialog.querySelector('.session-attachment-input').accept = SESSION_ATTACHMENT_ACCEPT;
const overrideButtons = [...document.querySelectorAll('[data-type-override]')];
// 两端同一套文案（设计稿 ①）：默认态提示升级由会话内建议；手动选了别的类型就按所选创建。
const NEW_SESSION_DEFAULT_HINT = '默认普通会话。需要从完整 PRD 开始的大项目，会话里会建议你改开设计会话。';
const NEW_SESSION_MANUAL_HINT = '按你的选择创建{kind}。';
let typeOverride = 'normal';
let typePicked = false; // 主人是否手动点过类型（预填入口视同手动）
let dispatchPreselected = false; // 口令识别预选（手动点选后不再自动改）

function selectType(kind, picked) {
  typeOverride = CLASS_META[kind] ? kind : 'normal';
  typePicked = picked;
  overrideButtons.forEach(button => { const active = button.dataset.typeOverride === typeOverride; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
}
function paintClassification() {
  const text = $('new-session-request').value.trim();
  $('create-session').disabled = !text;
  const meta = CLASS_META[typeOverride];
  $('classification-icon').textContent = meta.icon;
  $('classification-title').textContent = typePicked ? `${meta.title} · 手动指定` : meta.title;
  // design:newsession-dispatch-preselect 命中调度口令时预选调度会话并给一行说明；手动选择优先。
  $('classification-reason').textContent = typePicked && typeOverride !== 'normal'
    ? NEW_SESSION_MANUAL_HINT.replace('{kind}', meta.title)
    : dispatchPreselected && typeOverride === 'scheduling' ? DISPATCH_PRESELECT_HINT : NEW_SESSION_DEFAULT_HINT;
  $('classification-contract').textContent = meta.contract;
}
// 会话平台选择：来自 /api/session-platforms（可写的 Codex / Claude Code / WorkBuddy 等）；留空 = 管理后台设置的默认平台。
async function loadSessionPlatforms() {
  const select = $('new-session-platform');
  const previous = select.value;
  try {
    const { platforms = [] } = await api('/api/session-platforms');
    state.sessionPlatforms = platforms;
    select.replaceChildren(new Option('默认（管理后台设置）', ''), ...platforms.map(item => new Option(platformOptionLabel(item), item.id)));
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
  } catch { /* 平台清单暂不可用：保留「默认」，不阻断创建 */ }
}
// prefill：{ project, kind, prompt }；用于「交给会话处理」等入口。只预填，不创建：必须由用户点「创建会话」。
function openNewSession(prefill = null) {
  if (prefill instanceof Event) prefill = null;
  loadSessionPlatforms();
  showView('sessions');
  if (!$('new-session-project').options.length) { showNotice('未发现可用项目，请先配置 AUTOLOOP_PROJECT_ROOTS。'); return; }
  selectType('normal', false);
  dispatchPreselected = false;
  $('new-session-request').value = '';
  if (prefill?.project) { const select = $('new-session-project'); if ([...select.options].some(option => option.value === prefill.project)) select.value = prefill.project; }
  if (prefill?.kind) selectType(prefill.kind, true);
  if (prefill?.prompt) $('new-session-request').value = prefill.prompt;
  state.attachments[NEW_SESSION_KEY] = [];
  refreshSessionAttachmentChips(NEW_SESSION_KEY);
  clearDialogFeedback();
  paintClassification();
  newSessionDialog.showModal();
  $('new-session-request').focus();
}
function closeNewSession() { newSessionDialog.close(); }

// 对话框是模态窗，页面顶部的提示条会被遮住：对话框里的一切错误与冲突都显示在对话框内。
let pendingConflict = null; // { sessionId, kind, project }
function clearDialogFeedback() {
  pendingConflict = null;
  $('new-session-error').hidden = true; $('new-session-error').textContent = '';
  $('new-session-conflict').hidden = true;
}
function showDialogError(text) {
  $('new-session-conflict').hidden = true; pendingConflict = null;
  const box = $('new-session-error'); box.textContent = text; box.hidden = !text;
}
function showDialogConflict(conflict) {
  pendingConflict = conflict;
  $('new-session-error').hidden = true;
  const name = KIND_NAMES[conflict.kind] || '会话';
  $('new-session-conflict-text').textContent = `项目 ${projectName(conflict.project)} 已有一个进行中的${name}（${String(conflict.sessionId).slice(0, 8)}）。同一项目同时只开一个${name}，避免两个会话重复派活、互相打架。你可以继续旧会话（上下文都在），或者关闭旧会话后新建（旧会话进历史区，之后仍可查看或继续）。`;
  $('new-session-conflict').hidden = false;
}
// 本地先查一次（与服务端同口径：同项目 + 同类型），在弹「会消耗额度」确认框之前就说明冲突。
function localConflict(project, kind) {
  if (!kind) return null;
  const found = (state.sessions || []).find(session => session.project === project && (session.kind || 'scheduling') === kind && !['closing', 'closed'].includes(session.status));
  return found ? { sessionId: found.id, kind, project } : null;
}
async function createFromDialog() {
  const project = $('new-session-project').value.trim();
  const prompt = $('new-session-request').value.trim();
  const kind = typeOverride;
  const platform = $('new-session-platform').value || undefined;
  const attachments = state.attachments[NEW_SESSION_KEY] || [];
  const session = await api('/api/scheduling-sessions', { method: 'POST', body: JSON.stringify({ project, prompt, kind, platform, ...(attachments.length ? { attachments } : {}) }) });
  state.attachments[NEW_SESSION_KEY] = [];
  showToast(`${KIND_NAMES[session.kind] || '会话'}已创建并进入${KIND_NAMES[session.kind] || '会话'}列表。`);
  state.projectFilter = session.project || '';
  state.sessionTab = session.kind || 'scheduling'; state.selectedSession = session.id; clearArchivedView(); state.sessionQuery = '';
  setHarmonyOuterPane('detail');
  $('session-search').value = '';
  closeNewSession();
  await refresh();
}
$('overview-new-session').addEventListener('click', () => openNewSession());
$('session-new').addEventListener('click', () => openNewSession());
newSessionDialog.querySelectorAll('.js-close-new-session').forEach(button => button.addEventListener('click', closeNewSession));
overrideButtons.forEach(button => button.addEventListener('click', () => {
  selectType(button.dataset.typeOverride, true);
  paintClassification();
}));
// 输入不改用户已点的类型；仅在用户未手动选择时，按调度口令特征把类型预选成调度会话（不自动创建、不自动发送）。
$('new-session-request').addEventListener('input', () => {
  if (!typePicked) {
    const hit = looksLikeDispatchPrompt($('new-session-request').value);
    if (hit !== dispatchPreselected) { dispatchPreselected = hit; selectType(hit ? 'scheduling' : 'normal', false); }
  }
  paintClassification();
});
$('create-session').addEventListener('click', async event => {
  const button = event.currentTarget;
  const project = $('new-session-project').value.trim();
  const prompt = $('new-session-request').value.trim();
  if (!project) { showDialogError('请先从列表选择项目工作区。'); return; }
  if (!prompt) { showDialogError('请先输入首轮提示词。'); return; }
  // 确认门：按所选类型（默认普通会话）；确认后创建会话并随首轮一次性发送。
  const kind = typeOverride;
  const conflict = localConflict(project, kind);
  if (conflict) { showDialogConflict(conflict); return; }
  if (!confirm(`为项目 ${projectName(project)} 开启${KIND_NAMES[kind] || '会话'}并发送首轮？这会启动 ${$('new-session-platform').selectedOptions[0]?.value ? $('new-session-platform').selectedOptions[0].textContent.split(' · ')[0] : '所选平台'}，并可能消耗模型额度。`)) return;
  button.disabled = true;
  try { await createFromDialog(); }
  catch (error) { if (error.conflict) showDialogConflict(error.conflict); else showDialogError(error.message); }
  finally { button.disabled = false; }
});
// 继续旧会话：关掉对话框，打开那个会话，把刚写的内容放进它的输入框（不丢输入、不自动发送）。
$('conflict-continue').addEventListener('click', async () => {
  if (!pendingConflict) return;
  const { sessionId, kind, project } = pendingConflict;
  const draft = $('new-session-request').value.trim();
  const carried = state.attachments[NEW_SESSION_KEY] || [];
  state.attachments[NEW_SESSION_KEY] = [];
  closeNewSession();
  state.projectFilter = project || ''; state.sessionTab = kind || 'scheduling'; state.selectedSession = sessionId; clearArchivedView(); state.sessionQuery = '';
  $('session-search').value = '';
  // 附件同草稿一样随到旧会话输入框（追加在其已有附件后），不自动发送；须在 refresh 渲染前放好。
  if (carried.length) state.attachments[sessionId] = [...(state.attachments[sessionId] || []), ...carried];
  showView('sessions');
  await refresh();
  refreshSessionAttachmentChips(sessionId);
  const input = document.querySelector(`form[data-action="session-message"][data-id="${CSS.escape(sessionId)}"] [name="message"]`);
  // 旧会话输入框里可能已有没发出的草稿：不覆盖，把刚写的内容追加在后面，两份都保留。
  if (input && draft) { input.value = input.value.trim() ? `${input.value.trimEnd()}\n\n${draft}` : draft; autoGrow(input); input.focus(); }
  showToast(carried.length ? '已切到旧会话，刚才写的内容和附件放进了输入框，确认后点发送。' : '已切到旧会话，刚才写的内容放进了输入框，确认后点发送。');
});
// 关闭旧会话并新建：先确认（会话进历史区，可恢复），关闭成功后再走正常创建与额度确认。
$('conflict-replace').addEventListener('click', async event => {
  if (!pendingConflict) return;
  const { sessionId, kind, project } = pendingConflict;
  if (!confirm(`关闭旧${KIND_NAMES[kind] || '会话'}（${String(sessionId).slice(0, 8)}）后新建？旧会话会进入历史区，之后仍可查看或继续。新会话会启动 Codex，并可能消耗模型额度。`)) return;
  const button = event.currentTarget; button.disabled = true;
  let closed = false;
  try {
    await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/close`, { method: 'POST', body: JSON.stringify({}) });
    closed = true;
    state.sessions = (state.sessions || []).filter(session => session.id !== sessionId);
    pendingConflict = null; $('new-session-conflict').hidden = true;
    if (project && $('new-session-project').value !== project) $('new-session-project').value = project;
    await createFromDialog();
  } catch (error) {
    if (error.conflict) showDialogConflict(error.conflict);
    // 关闭已成功、新建失败：明说旧会话已关，免得以为两边都没动。
    else showDialogError(closed ? `旧会话已关闭（可在会话管理的历史区继续），但新会话没建成：${error.message}` : error.message);
  }
  finally { button.disabled = false; }
});
// 总览常驻入口：无论当前有没有运行中的 DAG，都能进入执行授权页新建 DAG，或免会话启动后台源码优化体检。
$('overview-dag-new').addEventListener('click', () => showView('authorize'));
const sourceAuditDialog = $('source-audit-dialog');
const sourceAuditProject = $('source-audit-project');
const sourceAuditNote = $('source-audit-note');
const sourceAuditError = $('source-audit-error');
const sourceAuditSubmit = $('source-audit-submit');
function openSourceAuditModal() {
  const projects = state.projects || [];
  sourceAuditProject.replaceChildren();
  if (!projects.length) {
    const emptyOpt = el('option', '', '未发现可用的 Git 项目');
    emptyOpt.value = '';
    sourceAuditProject.append(emptyOpt);
  } else {
    for (const p of projects) {
      const opt = el('option', '', p.label || p.name || p.path);
      opt.value = p.path;
      sourceAuditProject.append(opt);
    }
    const preferred = state.projectFilter && projects.some(p => p.path === state.projectFilter) ? state.projectFilter : projects[0].path;
    sourceAuditProject.value = preferred;
  }
  sourceAuditNote.value = '';
  sourceAuditError.hidden = true;
  sourceAuditError.textContent = '';
  sourceAuditSubmit.disabled = !projects.length;
  sourceAuditDialog.showModal();
}
$('overview-source-audit').addEventListener('click', openSourceAuditModal);
sourceAuditDialog.querySelectorAll('.js-close-source-audit').forEach(btn => btn.addEventListener('click', () => sourceAuditDialog.close()));
sourceAuditSubmit.addEventListener('click', async () => {
  const project = sourceAuditProject.value;
  if (!project) return;
  const directions = [...sourceAuditDialog.querySelectorAll('input[name="audit-direction"]:checked')].map(input => input.value);
  const note = sourceAuditNote.value.trim();
  sourceAuditSubmit.disabled = true;
  sourceAuditError.hidden = true;
  try {
    await api('/api/source-audits', { method: 'POST', body: JSON.stringify({ project, directions, note }) });
    sourceAuditDialog.close();
    showToast('已启动后台源码优化体检，进度将直接显示在「项目任务进度」。');
    await refresh();
  } catch (error) {
    sourceAuditError.textContent = error.message || '启动后台体检失败';
    sourceAuditError.hidden = false;
    if (error.code === 'SOURCE_AUDIT_START_UNCERTAIN') await refresh();
  } finally {
    sourceAuditSubmit.disabled = !sourceAuditProject.value;
  }
});
// 输入、项目或类型一变，之前的冲突/错误就过时了。
$('new-session-request').addEventListener('input', clearDialogFeedback);
$('new-session-project').addEventListener('change', clearDialogFeedback);
overrideButtons.forEach(button => button.addEventListener('click', clearDialogFeedback));
// ---- 新建项目（页头「＋」）----
const projectCreateDialog = $('project-create-dialog');
const projectCreateName = $('project-create-name');
const projectCreateRemote = $('project-create-remote-name');
const projectCreateVisibility = [...document.querySelectorAll('input[name="project-create-visibility"]')];
const validRemoteName = value => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value.length <= 100;
let projectCreateRemoteEdited = false;
const projectCreateSubmit = $('project-create-submit');
const projectCreateRetry = $('project-create-retry');
let projectCreateBusy = false;
let projectCreateRetryMode = null;
function createPathPreview() { // pathPreview：名称变化时实时刷新「将创建」的本地路径与远端地址
  const name = projectCreateName.value.trim();
  projectCreateName.classList.toggle('invalid', name.length > 0 && !projectNameValid(name));
  projectCreateSubmit.disabled = projectCreateBusy || !projectNameValid(name) || !validRemoteName(projectCreateRemote.value.trim());
  $('project-create-preview').replaceChildren(renderProjectCreatePreview(name, state.projectsRoot, projectCreateRemote.value.trim(), projectCreateVisibility.find(input => input.checked)?.value));
}
const agentsCheck = $('project-create-agents');
const deployCheck = $('project-create-deploy');
function paintAgentsOptions() { // 子选项依赖父选项：只有勾选 AGENTS.md 才显示「直接部署」，取消父选项时子选项复位
  $('project-create-deploy-box').hidden = !agentsCheck.checked;
  if (!agentsCheck.checked) deployCheck.checked = false;
  $('project-create-deploy-hint').textContent = deployCheck.checked
    ? '开启：AGENTS.md 写明「验证绿后可直接部署；部署后须跑冒烟并保留回滚路径」。'
    : '关闭：AGENTS.md 写明「部署前须主人批准」。';
}
agentsCheck.addEventListener('change', paintAgentsOptions);
deployCheck.addEventListener('change', paintAgentsOptions);
function resetProjectCreateFeedback() {
  $('project-create-ok').hidden = true; $('project-create-error').hidden = true; projectCreateRetry.hidden = true;
}
function setProjectCreateBusy(busy) {
  projectCreateBusy = busy; $('project-create-busy').hidden = !busy; projectCreateRetry.disabled = busy; projectCreateName.disabled = busy; projectCreateRemote.disabled = busy || projectCreateRetryMode === 'remote'; projectCreateVisibility.forEach(input => { input.disabled = busy || projectCreateRetryMode === 'remote'; }); agentsCheck.disabled = busy; deployCheck.disabled = busy; createPathPreview();
}
function openProjectCreate() {
  projectCreateRetryMode = null; projectCreateRetry.textContent = '重试关联远端';
  projectCreateName.value = ''; projectCreateRemote.value = ''; projectCreateRemoteEdited = false; projectCreateVisibility[0].checked = true; agentsCheck.checked = false; deployCheck.checked = false; paintAgentsOptions(); resetProjectCreateFeedback(); setProjectCreateBusy(false);
  projectCreateDialog.showModal(); projectCreateName.focus();
}
async function submitProjectCreate(retryMode) {
  const name = projectCreateName.value.trim();
  const remoteName = projectCreateRemote.value.trim();
  const visibility = projectCreateVisibility.find(input => input.checked)?.value || 'private';
  if (projectCreateBusy || !projectNameValid(name) || !validRemoteName(remoteName)) return;
  const isWiringRetry = retryMode === 'wiring';
  const isRemoteRetry = retryMode === 'remote' || retryMode === true;
  $('project-create-busy').textContent = isWiringRetry
    ? '正在补齐后台规则接线（零远端 Git 操作）…'
    : (isRemoteRetry ? '正在重试关联远端（创建远端 → 推送）…' : '正在创建（本地 → 远端 → 推送）…');
  resetProjectCreateFeedback(); setProjectCreateBusy(true);
  try {
    const payload = isWiringRetry
      ? { name, retryWiring: true }
      : (isRemoteRetry
        ? { name, remoteName, visibility, retryRemote: true }
        : { name, remoteName, visibility, agentsMd: agentsCheck.checked, directDeploy: agentsCheck.checked && deployCheck.checked });
    const result = await api('/api/projects', { method: 'POST', body: JSON.stringify(payload) });
    projectCreateRetryMode = null;
    const created = result.project;
    state.excludedProjects = (state.excludedProjects || []).filter(p => p !== created.path);
    if (!state.createdProjects.includes(created.path)) state.createdProjects.push(created.path);
    state.projectFilter = created.path;
    const ok = $('project-create-ok');
    ok.textContent = isWiringRetry
      ? `✓ 规则接线已补齐：${created.name} 已保留在项目列表中并自动选中，可直接新建调度会话。`
      : `✓ 创建成功：本地仓库 + GitHub ${visibility === 'public' ? '公开' : '私有'}远端已就绪，${created.name} 已加入项目列表并自动选中，可直接新建调度会话。`;
    if (result.remote?.url) { ok.append(document.createTextNode(' 远端：')); const link = el('a', '', result.remote.url); link.href = result.remote.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; ok.append(link); }
    ok.hidden = false;
    render(); refresh();
    showToast(isWiringRetry ? `项目 ${created.name} 规则接线已补齐` : `项目 ${created.name} 已创建并选中`);
    setTimeout(() => { if (projectCreateDialog.open && !projectCreateBusy) projectCreateDialog.close(); }, 1500);
  } catch (error) {
    const box = $('project-create-error');
    box.textContent = `✗ ${error.message}`; box.dataset.kind = error.kind || 'request'; box.hidden = false;
    if (error.kind === 'wiring' && error.retryable) {
      projectCreateRetryMode = 'wiring';
      projectCreateRetry.textContent = '补齐规则接线';
      projectCreateRetry.hidden = false;
      if (error.project?.path) {
        state.excludedProjects = (state.excludedProjects || []).filter(p => p !== error.project.path);
        if (!state.createdProjects.includes(error.project.path)) state.createdProjects.push(error.project.path);
        state.projectFilter = error.project.path;
      }
      render(); refresh();
    } else if (error.kind === 'remote' && error.retryable) {
      projectCreateRetryMode = 'remote';
      projectCreateRetry.textContent = '重试关联远端';
      projectCreateRetry.hidden = false;
      if (error.project?.path && !state.createdProjects.includes(error.project.path)) state.createdProjects.push(error.project.path);
      refresh();
    }
  } finally { setProjectCreateBusy(false); }
}
$('new-project-entry').addEventListener('click', openProjectCreate);
projectCreateDialog.querySelectorAll('.js-close-project-create').forEach(button => button.addEventListener('click', () => projectCreateDialog.close()));

// ---- 项目显式登记表管理（顶栏「管理项目」· #1064）----
const MAX_PROJECT_IMPORT_BATCH = 200;
const projectManageDialog = $('project-manage-dialog');
const projectManageBody = $('project-manage-body');
const projectManageState = {
  mode: 'list',
  loading: false,
  busy: false,
  authExpired: false,
  error: '',
  notice: '',
  truncated: false,
  scanStats: null,
  candidates: [],
  registered: [],
  selectedKeys: new Set(),
  wiringFailedMap: new Map(),
  confirmRemove: null,
};

function paintProjectManage() {
  if (!projectManageBody) return;
  const sub = $('project-manage-subtitle');
  if (sub) {
    sub.textContent = isMacDevice
      ? '按远程安全口径：点「扫描本地项目」多选主机未纳入仓库后「一键导入 NoMoTo」，或将已有项目移出列表（不提供任意路径输入框，移出不删主机文件与仓库）。'
      : '仅展示已纳入的工作区项目。点「扫描本地项目」多选未纳入的本地 Git 工作区后「一键导入 NoMoTo」；「移出列表」只取消登记，绝不删除本地文件、Git 仓库或远端。';
  }
  projectManageBody.replaceChildren(renderProjectManageBody(projectManageState, { deviceMode: isMacDevice }));
}

async function loadProjectManageData({ keepSelection = false } = {}) {
  projectManageState.loading = true;
  projectManageState.error = '';
  paintProjectManage();
  try {
    const query = projectManageState.mode === 'candidates' ? '' : '?scan=0';
    const data = await api(`/api/projects/candidates${query}`);
    projectManageState.authExpired = false;
    projectManageState.truncated = Boolean(data?.truncated);
    projectManageState.scanStats = data?.scanStats || null;
    projectManageState.candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    projectManageState.registered = Array.isArray(data?.registered)
      ? data.registered
      : state.projects.map(p => ({ name: p.name, path: p.path, source: p.source || 'migrated', activeDagRuns: 0, activeSessions: 0 }));
    if (!keepSelection) {
      projectManageState.selectedKeys = new Set();
    } else {
      const validKeys = new Set(projectManageState.candidates.filter(c => !c.alreadyRegistered).map(c => c.candidateKey));
      projectManageState.selectedKeys = new Set([...projectManageState.selectedKeys].filter(k => validKeys.has(k)));
    }
  } catch (error) {
    if (isMacDevice && error?.status === 401) {
      projectManageState.authExpired = true;
      projectManageState.error = '设备授权已失效，请重新绑定或解锁控制台后再试。';
    } else {
      projectManageState.error = error?.message || '读取项目候选列表失败';
    }
    if (!projectManageState.registered.length) {
      projectManageState.registered = state.projects.map(p => ({ name: p.name, path: p.path, source: p.source || 'migrated', activeDagRuns: 0, activeSessions: 0 }));
    }
  } finally {
    projectManageState.loading = false;
    paintProjectManage();
  }
}

function openProjectManage(initialMode = 'list') {
  if (!projectManageDialog) return;
  projectManageState.mode = initialMode;
  projectManageState.error = '';
  projectManageState.notice = '';
  projectManageState.confirmRemove = null;
  projectManageState.selectedKeys = new Set();
  projectManageState.registered = state.projects.map(p => ({ name: p.name, path: p.path, source: p.source || 'migrated', activeDagRuns: 0, activeSessions: 0 }));
  paintProjectManage();
  if (!projectManageDialog.open) projectManageDialog.showModal();
  void loadProjectManageData();
}

async function submitImportProjectCandidates() {
  const keys = [...projectManageState.selectedKeys].slice(0, MAX_PROJECT_IMPORT_BATCH);
  if (!keys.length || projectManageState.busy || projectManageState.authExpired) return;
  projectManageState.busy = true;
  projectManageState.error = '';
  projectManageState.notice = '';
  paintProjectManage();
  try {
    const result = await api('/api/projects/import-candidates', {
      method: 'POST',
      body: JSON.stringify({ candidateKeys: keys }),
    });
    const addedList = Array.isArray(result?.added) ? result.added : [];
    const addedCount = addedList.length || keys.length;
    const wiringFailed = Array.isArray(result?.wiringFailed) ? result.wiringFailed : [];
    for (const item of addedList) {
      const p = item.path || item.id;
      state.excludedProjects = (state.excludedProjects || []).filter(x => x !== p);
      projectManageState.wiringFailedMap.delete(p);
    }
    for (const wf of wiringFailed) {
      if (wf?.id) projectManageState.wiringFailedMap.set(wf.id, wf.reason || '后台规则待补接线');
    }
    projectManageState.selectedKeys = new Set();
    projectManageState.mode = 'list';
    await refresh();
    await loadProjectManageData();
    if (wiringFailed.length) {
      const failedNames = wiringFailed.map(w => `「${w.name || w.id}」`).join('、');
      projectManageState.error = `已导入 ${addedCount} 个项目（均已保留在列表中）；其中 ${failedNames} 规则接线未完成（${wiringFailed[0].reason}），可点「补齐规则接线」单独重试。`;
      projectManageState.notice = '';
    } else {
      projectManageState.notice = `✓ 已将 ${addedCount} 个本地项目一键导入 NoMoTo，并配齐后台规则。`;
    }
    showToast(`已导入 ${addedCount} 个项目`);
  } catch (error) {
    if (isMacDevice && error?.status === 401) {
      projectManageState.authExpired = true;
      projectManageState.error = '设备授权已失效，请重新绑定或解锁控制台后再试。';
    } else {
      projectManageState.error = `✗ ${error?.message || '导入项目失败'}`;
    }
  } finally {
    projectManageState.busy = false;
    paintProjectManage();
  }
}

async function submitRetryProjectWiring(projectId, projectName) {
  if (!projectId || projectManageState.busy || projectManageState.authExpired) return;
  projectManageState.busy = true;
  projectManageState.error = '';
  projectManageState.notice = '';
  paintProjectManage();
  try {
    await api('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ project: projectId, name: projectName || '', retryWiring: true }),
    });
    projectManageState.wiringFailedMap.delete(projectId);
    await refresh();
    await loadProjectManageData();
    projectManageState.notice = `✓ 「${projectName || projectId}」后台任务派发与独立审阅规则已补齐！`;
    showToast(`已补齐 ${projectName || '项目'} 规则接线`);
  } catch (error) {
    if (isMacDevice && error?.status === 401) {
      projectManageState.authExpired = true;
      projectManageState.error = '设备授权已失效，请重新绑定或解锁控制台后再试。';
    } else {
      const reason = error?.message || '补齐规则接线失败';
      projectManageState.wiringFailedMap.set(projectId, reason);
      projectManageState.error = `✗ ${reason}`;
    }
  } finally {
    projectManageState.busy = false;
    paintProjectManage();
  }
}

async function submitConfirmRemoveProject() {
  const target = projectManageState.confirmRemove;
  if (!target || projectManageState.busy || projectManageState.authExpired) return;
  const projectId = target.path || target.id;
  const hasActive = Number(target.activeDagRuns) > 0 || Number(target.activeSessions) > 0;
  projectManageState.busy = true;
  projectManageState.error = '';
  projectManageState.notice = '';
  paintProjectManage();
  try {
    await api('/api/projects/remove', {
      method: 'POST',
      body: JSON.stringify({ project: projectId, ...(hasActive ? { confirmActive: true } : {}) }),
    });
    state.createdProjects = state.createdProjects.filter(p => p !== projectId);
    projectManageState.wiringFailedMap.delete(projectId);
    if (!state.excludedProjects.includes(projectId)) state.excludedProjects.push(projectId);
    if (state.projectFilter === projectId) state.projectFilter = '';
    projectManageState.confirmRemove = null;
    projectManageState.notice = `✓ 已将「${target.name}」移出项目列表（本地文件与仓库均未改动，随时可重新加回）。`;
    await refresh();
    await loadProjectManageData();
    showToast(`已将 ${target.name} 移出列表`);
  } catch (error) {
    if (error?.status === 409 && error?.active) {
      projectManageState.confirmRemove = {
        ...target,
        activeDagRuns: Number(error.active.activeDagRuns) || 0,
        activeSessions: Number(error.active.activeSessions) || 0,
      };
    } else if (isMacDevice && error?.status === 401) {
      projectManageState.authExpired = true;
      projectManageState.error = '设备授权已失效，请重新绑定或解锁控制台后再试。';
    } else {
      projectManageState.error = `✗ ${error?.message || '移出项目失败'}`;
    }
  } finally {
    projectManageState.busy = false;
    paintProjectManage();
  }
}

$('manage-projects-entry')?.addEventListener('click', () => openProjectManage('list'));
projectManageDialog?.querySelectorAll('.js-close-project-manage').forEach(btn => btn.addEventListener('click', () => projectManageDialog.close()));
projectManageBody?.addEventListener('change', event => {
  const input = event.target;
  if (input?.tagName === 'INPUT' && input.type === 'checkbox' && input.dataset.candidateKey) {
    if (input.checked) {
      if (projectManageState.selectedKeys.size >= MAX_PROJECT_IMPORT_BATCH) {
        input.checked = false;
        projectManageState.notice = `单批最多导入 ${MAX_PROJECT_IMPORT_BATCH} 个项目。`;
      } else {
        projectManageState.selectedKeys.add(input.dataset.candidateKey);
      }
    } else {
      projectManageState.selectedKeys.delete(input.dataset.candidateKey);
    }
    paintProjectManage();
  }
});
projectManageBody?.addEventListener('click', event => {
  const btn = event.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  if (action === 'pm-open-candidates') {
    projectManageState.mode = 'candidates';
    projectManageState.confirmRemove = null;
    projectManageState.notice = '';
    projectManageState.error = '';
    void loadProjectManageData({ keepSelection: true });
    return;
  }
  if (action === 'pm-select-all') {
    const unregistered = projectManageState.candidates.filter(c => !c.alreadyRegistered);
    projectManageState.selectedKeys = new Set(unregistered.slice(0, MAX_PROJECT_IMPORT_BATCH).map(c => c.candidateKey));
    projectManageState.notice = unregistered.length > MAX_PROJECT_IMPORT_BATCH
      ? `单批最多导入 ${MAX_PROJECT_IMPORT_BATCH} 个项目，已自动勾选前 ${MAX_PROJECT_IMPORT_BATCH} 个。`
      : '';
    paintProjectManage();
    return;
  }
  if (action === 'pm-clear-all') {
    projectManageState.selectedKeys = new Set();
    projectManageState.notice = '';
    paintProjectManage();
    return;
  }
  if (action === 'pm-retry-wiring') {
    void submitRetryProjectWiring(btn.dataset.project, btn.dataset.projectName);
    return;
  }
  if (action === 'pm-rescan') {
    projectManageState.notice = '';
    projectManageState.error = '';
    void loadProjectManageData({ keepSelection: true });
    return;
  }
  if (action === 'pm-back-list') {
    projectManageState.mode = 'list';
    projectManageState.error = '';
    paintProjectManage();
    return;
  }
  if (action === 'pm-open-create') {
    projectManageDialog.close();
    openProjectCreate();
    return;
  }
  if (action === 'pm-import-selected') {
    void submitImportProjectCandidates();
    return;
  }
  if (action === 'pm-ask-remove') {
    const projectId = btn.dataset.project;
    const found = projectManageState.registered.find(p => (p.path || p.id) === projectId)
      || state.projects.find(p => p.path === projectId);
    if (found) {
      projectManageState.notice = '';
      projectManageState.error = '';
      projectManageState.confirmRemove = {
        name: found.name || projectName(projectId),
        path: found.path || found.id || projectId,
        activeDagRuns: Number(found.activeDagRuns) || 0,
        activeSessions: Number(found.activeSessions) || 0,
      };
      paintProjectManage();
    }
    return;
  }
  if (action === 'pm-cancel-remove') {
    projectManageState.confirmRemove = null;
    paintProjectManage();
    return;
  }
  if (action === 'pm-confirm-remove') {
    void submitConfirmRemoveProject();
  }
});
projectCreateName.addEventListener('input', () => { projectCreateRetryMode = null; if (!projectCreateRemoteEdited) projectCreateRemote.value = validRemoteName(projectCreateName.value.trim()) ? projectCreateName.value.trim() : ''; resetProjectCreateFeedback(); setProjectCreateBusy(false); });
projectCreateRemote.addEventListener('input', () => { projectCreateRemoteEdited = true; createPathPreview(); });
projectCreateVisibility.forEach(input => input.addEventListener('change', createPathPreview));
projectCreateDialog.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) event.preventDefault(); });
projectCreateSubmit.addEventListener('click', () => submitProjectCreate(false));
projectCreateRetry.addEventListener('click', () => submitProjectCreate(projectCreateRetryMode || 'remote'));
$('project-filter').addEventListener('change', event => { state.projectFilter = event.target.value; render(); });
$('clear-project-filter').addEventListener('click', () => { state.projectFilter = ''; render(); });
let manualRefreshing = false;
let manualReloadScheduled = false;
function formatRefreshTime(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function setRefreshButtonBusy(busy) {
  const button = $('refresh');
  if (!button) return;
  button.disabled = busy;
  if (busy) {
    button.setAttribute('aria-busy', 'true');
    button.textContent = '刷新中…';
  } else {
    button.removeAttribute('aria-busy');
    button.textContent = '刷新';
  }
}
async function forceRefreshDag() {
  if (dagRefreshPromise) await dagRefreshPromise.catch(() => {});
  lastDagListError = null;
  await refreshDagTracked({ forceDetail: state.view === 'dag' });
}
async function refreshCurrentView() {
  if (state.view === 'overview') {
    refreshArchiveView();
    await forceRefreshDag();
    return;
  }
  if (state.view === 'dag') {
    await forceRefreshDag();
    if (lastDagListError) throw lastDagListError;
    return;
  }
  if (state.view === 'admin') {
    if (!$('admin-platform-models')?.hidden) {
      lastAdminLoadError = null;
      await admin.load();
      if (lastAdminLoadError) throw lastAdminLoadError;
    } else if (!$('admin-updates')?.hidden) {
      lastUpdateCheckError = null;
      await Promise.all([updateCheck?.run(), hubUpdateCheck?.run()]);
      if (lastUpdateCheckError) throw lastUpdateCheckError;
    } else if (!$('admin-environment')?.hidden) {
      $('session-limit-retry')?.click();
    }
    return;
  }
  if (state.view === 'sessions') {
    await sessionPlugins.load({ silent: true });
    return;
  }
  if (state.view === 'devices') {
    if (!isMacDevice && devices) {
      lastDevicesLoadError = null;
      await devices.onShow();
      if (lastDevicesLoadError) throw lastDevicesLoadError;
    }
    return;
  }
  if (state.view === 'authorize') {
    if ($('authorize-project')?.value && $('authorize-plan')?.value.trim()) {
      $('authorize-load')?.click();
    }
    return;
  }
  void refreshDagTracked();
}
export async function manualRefresh({ timeoutMs = MANUAL_REFRESH_TIMEOUT_MS, reload = () => location.reload() } = {}) {
  if (manualRefreshing || manualReloadScheduled) return false;
  manualRefreshing = true;
  setRefreshButtonBusy(true);
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('刷新超时'), { name: 'TimeoutError', code: 'MANUAL_REFRESH_TIMEOUT' }));
    }, timeoutMs);
    timer?.unref?.();
  });
  deadline.catch(() => {});
  try {
    await Promise.race([
      (async () => {
        await refresh({ force: true, clearError: true, throwOnError: true, skipDag: true, timeoutMs });
        await refreshCurrentView();
      })(),
      deadline,
    ]);
    clearTimeout(timer);
    setRefreshButtonBusy(false);
    manualRefreshing = false;
    showToast(`已刷新 ${formatRefreshTime()}`);
    return true;
  } catch (error) {
    clearTimeout(timer);
    const reason = error?.message || '请求失败';
    showActionError(`刷新失败：${reason}；正在重新加载页面…`);
    if (!manualReloadScheduled) {
      manualReloadScheduled = true;
      try { sessionStorage.setItem(MANUAL_REFRESH_RELOAD_KEY, String(Date.now())); } catch { /* 隐私模式忽略 */ }
      setTimeout(() => { reload(); }, 80);
    }
    return false;
  }
}
$('refresh').addEventListener('click', () => { void manualRefresh(); });

// 通知点击直达路由：支持非激活会话类型（normal / design vs 默认 scheduling）、冷开标签首轮快照等待，
// 以及目标会话/卡片已不存在时安全落回总览并展示降级提示。
let notifyRouteSeq = 0;
let notifyFallbackNotice = '';
function clearNotifyFallbackNotice() {
  if (!notifyFallbackNotice) return;
  if (currentNoticeText === notifyFallbackNotice) showNotice('');
  notifyFallbackNotice = '';
}
function showNotifyFallbackNotice(text) {
  notifyFallbackNotice = text;
  showNotice(text);
}
function tryApplyLoadedNotificationRoute(view, route = {}, { afterRefresh = false } = {}) {
  if (view === 'sessions') {
    if (!route.sessionId) {
      if (['normal', 'scheduling', 'design'].includes(route.sessionType)) state.sessionTab = route.sessionType;
      clearArchivedView();
      showView('sessions');
      render();
      return { found: true, located: true, fallback: false, view: 'sessions' };
    }
    const target = (state.sessions || []).find(item => String(item?.id) === String(route.sessionId));
    if (!target) {
      return { found: false, reason: '该通知对应的会话已结束或不存在，已返回总览。' };
    }
    if (route.permissionId && !afterRefresh) {
      const hasPerm = (target.pendingPermissions || []).some(item => String(item?.id) === String(route.permissionId));
      if (!hasPerm) return { found: false, needsRefresh: true };
    }
    const kind = ['normal', 'scheduling', 'design'].includes(target.kind)
      ? target.kind
      : (['normal', 'scheduling', 'design'].includes(route.sessionType) ? route.sessionType : 'scheduling');
    if (state.projectFilter && !matchesProject(target.project, state.projectFilter, state.projects)) {
      state.projectFilter = '';
    }
    state.sessionTab = kind;
    state.selectedSession = target.id;
    clearArchivedView();
    state.sessionQuery = '';
    if ($('session-search')) $('session-search').value = '';
    if (route.permissionId && document.activeElement && !document.activeElement.isComposing) {
      document.activeElement.blur?.();
    }
    showView('sessions');
    render();
    const sid = CSS.escape(String(target.id));
    document.querySelector(`#session-items .session-item[data-session="${sid}"]`)?.scrollIntoView?.({ block: 'nearest' });
    if (route.permissionId) {
      const pid = CSS.escape(String(route.permissionId));
      const permEl = document.querySelector(`#session-workspace-body .session-card[data-session="${sid}"] .permission-card[data-permission="${pid}"]`);
      if (permEl) permEl.scrollIntoView?.({ block: 'nearest' });
      else showNotice('该待允许操作已处理，已为您打开对应会话。');
    }
    return { found: true, located: true, fallback: false, view: 'sessions', sessionId: target.id, sessionType: kind };
  }

  if (view === 'cards') {
    if (!route.cardId) {
      showView('cards');
      render();
      return { found: true, located: true, fallback: false, view: 'cards' };
    }
    const cidRaw = String(route.cardId);
    const hubCard = (state.snapshot?.cards || []).find(c => ['open', 'decided'].includes(c?.state) && String(c?.id) === cidRaw);
    const designSession = designConfirmSessions(state.sessions || []).find(s => `design-${s.id}` === cidRaw);
    const auditCard = (state.sourceAudits?.pendingCards || []).find(a => String(a?.id) === cidRaw || `audit-${a?.id}` === cidRaw);
    if (!hubCard && !designSession && !auditCard) {
      return { found: false, reason: '该通知对应的待处理事项已处理或不存在，已返回总览。' };
    }
    const cardProject = hubCard ? safeProjectForCard(hubCard, state.rules) : (designSession?.project || auditCard?.project || '');
    if (state.projectFilter && cardProject && !matchesProject(cardProject, state.projectFilter, state.projects)) {
      state.projectFilter = '';
    }
    showView('cards');
    render();
    const resolvedCardId = auditCard ? `audit-${auditCard.id}` : cidRaw;
    document.querySelector(`#cards-list .decision-card[data-card="${CSS.escape(resolvedCardId)}"]`)?.scrollIntoView?.({ block: 'nearest' });
    return { found: true, located: true, fallback: false, view: 'cards', cardId: resolvedCardId };
  }

  if (!route.runId) {
    showView('overview');
    return { found: true, located: true, fallback: false, view: 'overview' };
  }
  if (dagRefreshPromise && !afterRefresh) {
    return { found: false, needsDagRefresh: true };
  }
  const rid = CSS.escape(String(route.runId));
  const overviewRunEl = document.querySelector(`#view-overview [data-dag-run="${rid}"]`);
  if (overviewRunEl) {
    showView('overview');
    const nodeEl = route.nodeId
      ? document.querySelector(`#view-overview [data-dag-run="${rid}"][data-dag-node="${CSS.escape(String(route.nodeId))}"]`)
      : null;
    (nodeEl || overviewRunEl)?.scrollIntoView?.({ block: 'nearest' });
    return { found: true, located: true, fallback: false, view: 'overview', runId: route.runId };
  }
  if (dag?.openRun?.(route.runId, route.nodeId)) {
    return { found: true, located: true, fallback: false, view: state.view, runId: route.runId };
  }
  const openBtn = document.querySelector(`[data-dag-open="${rid}"]`);
  if (openBtn) {
    openBtn.click();
    if (route.nodeId) {
      document.querySelector(`#view-dag [data-dag-node="${CSS.escape(String(route.nodeId))}"]`)?.click?.();
    }
    return { found: true, located: true, fallback: false, view: state.view, runId: route.runId };
  }
  return { found: false, reason: '该通知对应的任务记录已归档或不存在，已返回总览。' };
}

window.__nomotoRouteNotification = ({ view, route } = {}) => {
  const seq = ++notifyRouteSeq;
  if (state.snapshot) {
    const immediate = tryApplyLoadedNotificationRoute(view, route, { afterRefresh: false });
    if (immediate.found) {
      clearNotifyFallbackNotice();
      if (!refreshPromise && Date.now() - lastRefreshAt > 1000) void refresh();
      return immediate;
    }
  }
  const hadSnapshotBefore = Boolean(state.snapshot);
  const promise = (async () => {
    if (refreshPromise) {
      await refreshPromise;
      if (seq !== notifyRouteSeq) return { view: state.view, superseded: true };
      if (hadSnapshotBefore && state.snapshot) {
        if (view === 'overview' && route?.runId && dagRefreshPromise) await dagRefreshPromise;
        if (seq !== notifyRouteSeq) return { view: state.view, superseded: true };
        const afterInFlight = tryApplyLoadedNotificationRoute(view, route, { afterRefresh: false });
        if (afterInFlight.found) {
          clearNotifyFallbackNotice();
          return afterInFlight;
        }
        await refresh();
      }
    } else {
      await refresh();
    }
    if (seq !== notifyRouteSeq) return { view: state.view, superseded: true };
    if (!state.snapshot) {
      showView('overview');
      return { located: false, fallback: true, view: 'overview', offline: true };
    }
    if (view === 'overview' && route?.runId) {
      if (dagRefreshPromise) await dagRefreshPromise;
      else await refreshDagTracked();
      if (seq !== notifyRouteSeq) return { view: state.view, superseded: true };
    }
    const retried = tryApplyLoadedNotificationRoute(view, route, { afterRefresh: true });
    if (retried.found) {
      clearNotifyFallbackNotice();
      return retried;
    }
    showView('overview');
    showNotifyFallbackNotice(retried.reason || '该通知对应的目标已不存在，已返回总览。');
    return { located: false, fallback: true, view: 'overview', reason: retried.reason };
  })();
  return { view, pending: true, promise };
};

// 本地每秒原地跳动当前运行中会话「已运行 mm:ss」（不靠网络往返）；
// 活跃会话走独立轻量轮询 GET /api/scheduling-sessions，全站重接口每 2 秒独立后台刷新。
let pollTick = 0;
setInterval(() => {
  if (document.hidden || manualReloadScheduled) return;
  pollTick += 1;
  const selected = activeWorkspaceSession();
  if (selected && (selected.turnStartedAt || selected.busy)) {
    syncComposerStatusLine(selected);
  }
  if (isMacDevice) {
    if (pollTick % 5 === 0) {
      if (state.view === 'sessions') void refreshSessions();
      void refresh({ background: true });
    } else if (state.view === 'sessions' && selected && (selected.turnStartedAt || selected.busy)) {
      void refreshSessions({ id: selected.id });
    }
    return;
  }
  const inFlight = (state.sessions || []).some(session => session.turnStartedAt || session.busy);
  if (inFlight || state.view === 'sessions' || pollTick % 2 === 0) {
    void refreshSessions();
  }
  if (pollTick % 2 === 0) {
    void refresh({ background: true });
  }
}, 1000);
sessionPlugins.load();
refresh({ background: isMacDevice });
