// NotebookLM 研究助手 MCP stdio 服务入口：stdout 只写协议帧，研究任务全部秒回 jobId 异步执行。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  CAPABILITIES,
  PolicyError,
  loadSettings,
  requireCapability,
  requireConsent,
  resolveDataDir,
  saveSettings,
  assertSafeSourceInput,
  assertNotebookUrl,
} from './policy.mjs';
import { JobStore, JobWorker, toJobStatus, toPanelJob } from './jobs.mjs';
import { NotebookBrowserManager } from './browser-manager.mjs';
import { CdpSession, listTargets } from './cdp-client.mjs';
import { STUDIO_REPORT_ANCHORS, createPageJobRunner, inspectLogin } from './notebook-page.mjs';

export const PANEL_URI = 'ui://notebooklm/panel';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_TEXT_JSON = 12000;
const INTERNAL_DELIVERY_TOOLS = new Set(['notebooklm_claim_deliverables', 'notebooklm_confirm_delivery']);

// 套餐页面只显示当前档位徽标：Pro 显示 PRO、Ultra 显示 ULTRA，两者都代表付费权益已生效。
export function hasPaidPlanBadge(text) {
  return /\b(?:pro|ultra)\b/i.test(String(text || ''));
}

const appUi = visibility => ({ ui: { resourceUri: PANEL_URI, visibility } });

const textProp = { type: 'string' };
const TOOLS = [
  {
    name: 'notebooklm_panel_state',
    description: '读取 NotebookLM 插件面板状态：知情同意、登录状态、5 个能力开关与最近任务列表。',
    inputSchema: { type: 'object', properties: {} },
    _meta: appUi(['app']),
  },
  {
    name: 'notebooklm_set_consent',
    description: '保存或撤销风险知情同意。agree=true 必须同时 acknowledged=true；撤销会关闭全部能力开关并取消未完成任务。',
    inputSchema: { type: 'object', properties: { agree: { type: 'boolean' }, acknowledged: { type: 'boolean' } }, required: ['agree'] },
    _meta: appUi(['app']),
  },
  {
    name: 'notebooklm_set_capability',
    description: '单独开启/关闭 5 项研究能力之一（只写插件私有 settings.json，不改 plugins.json）。开启前必须已同意风险。',
    inputSchema: {
      type: 'object',
      properties: { capability: { type: 'string', enum: CAPABILITIES }, enabled: { type: 'boolean' } },
      required: ['capability', 'enabled'],
    },
    _meta: appUi(['app']),
  },
  {
    name: 'notebooklm_open_login',
    description: '在本机弹出插件专用的可见 Chrome 窗口并打开 NotebookLM，由用户亲自登录 Google（插件不读取密码）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: appUi(['app', 'model']),
  },
  {
    name: 'notebooklm_check_login',
    description: '在插件专用浏览器里做轻量登录态检测；登录恢复 ok 后会自动继续被暂停的后台队列。',
    inputSchema: { type: 'object', properties: {} },
    _meta: appUi(['app', 'model']),
  },
  {
    name: 'notebooklm_clear_local_login',
    description: '关闭插件专用浏览器并清空其本机 profile（Cookie）。必须 confirm:true 才会执行。',
    inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'] },
    _meta: appUi(['app']),
  },
  {
    name: 'notebooklm_source_qa',
    description: '多来源导入与引用问答（sourceQa 能力）：支持网页/YouTube 链接、粘贴文字、白名单后缀本机文件，后台完成后自动回传发起会话。若返回 CAPABILITY_DISABLED 或 CONSENT_REQUIRED 请勿重试。',
    inputSchema: {
      type: 'object',
      properties: {
        notebookUrl: { type: 'string', description: '可选已有笔记本 https://notebook.google.com/notebook/... 链接；不传则新建专用笔记本' },
        sources: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['url', 'youtube', 'text', 'file'] }, value: { type: 'string' } }, required: ['type', 'value'] } },
        question: { type: 'string' },
        autoSummary: { type: 'boolean' },
        originSessionId: { type: 'string' },
      },
      required: ['question'],
    },
    _meta: appUi(['model']),
  },
  {
    name: 'notebooklm_fast_research',
    description: 'Fast Research 自动找公开资料入库并总结（fastResearch 能力），后台执行并自动回传结果。收到 CAPABILITY_DISABLED 不要重试。',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string' }, notebookUrl: { type: 'string' }, question: { type: 'string' }, originSessionId: { type: 'string' } },
      required: ['topic'],
    },
    _meta: appUi(['model']),
  },
  {
    name: 'notebooklm_deep_research',
    description: 'Deep Research 后台深度长研究报告（deepResearch 能力，可能耗时十几分钟），提交后立即返回 jobId，完成后自动回传发起会话。收到 CAPABILITY_DISABLED 不要重试。',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string' }, deliver: { type: 'boolean' }, originSessionId: { type: 'string' } },
      required: ['topic'],
    },
    _meta: appUi(['model']),
  },
  {
    name: 'notebooklm_studio_artifact',
    description: 'Studio 思维导图或研究报告（分别检查 studioMindmap / studioReport 开关），针对已有 notebookUrl 后台生成并回传结果。收到 CAPABILITY_DISABLED 不要重试。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['studioMindmap', 'studioReport'] },
        notebookUrl: { type: 'string' },
        topicHint: { type: 'string' },
        originSessionId: { type: 'string' },
      },
      required: ['kind', 'notebookUrl'],
    },
    _meta: appUi(['model']),
  },
  {
    name: 'notebooklm_job_status',
    description: '按 jobId 秒查任务状态与摘要（仅用户主动要求查进度时使用，不要循环空转轮询）。',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    _meta: appUi(['model']),
  },
  {
    name: 'notebooklm_poll_updates',
    description: '查看已完成但尚未回传的任务摘要（只读，不修改投递状态）。',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
    _meta: appUi(['app']),
  },
  {
    name: 'notebooklm_claim_deliverables',
    description: '内部投递桥专用：原子认领待投递任务并写入 deliveryClaimId。',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
    _meta: appUi(['model']),
  },
  {
    name: 'notebooklm_confirm_delivery',
    description: '内部投递桥专用：确认投递成功（写 deliveredAt 去重）、会话不可用或释放认领重试。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' }, claimId: { type: 'string' }, outcome: { type: 'string', enum: ['delivered', 'session_unavailable', 'retry'] } },
      required: ['jobId', 'claimId', 'outcome'],
    },
    _meta: appUi(['model']),
  },
];

const SESSION_MODEL_TOOL_NAMES = new Set(
  TOOLS.filter(t => !INTERNAL_DELIVERY_TOOLS.has(t.name) && t._meta?.ui?.visibility?.includes('model')).map(t => t.name),
);

function boundTextJson(data) {
  const full = JSON.stringify(data);
  if (full.length <= MAX_TEXT_JSON) return full;
  const slim = JSON.parse(full);
  if (Array.isArray(slim.jobs)) slim.jobs = slim.jobs.map(j => ({ ...j, summaryText: j.summaryText ? String(j.summaryText).slice(0, 300) : null }));
  if (slim.summaryText) slim.summaryText = String(slim.summaryText).slice(0, 6000);
  const next = JSON.stringify(slim);
  return next.length <= MAX_TEXT_JSON ? next : next.slice(0, MAX_TEXT_JSON);
}

function okResult(data) {
  return {
    content: [{ type: 'text', text: boundTextJson(data) }],
    structuredContent: data,
  };
}

function errorResult(code, message, extra = {}) {
  const data = { ok: false, errorCode: code, message: String(message || code), ...extra };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: true };
}

function cleanTitle(text, fallback) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
}

function assertShortText(value, field, max = 6000) {
  const text = String(value || '').trim();
  if (!text) throw new PolicyError('INVALID_INPUT', `${field} 不能为空。`);
  if (text.length > max) throw new PolicyError('INVALID_INPUT', `${field} 不能超过 ${max} 字符。`);
  return text;
}

export function createNotebooklmService({
  dataDir = resolveDataDir(),
  browserManager = null,
  runner = null,
  baseUrl = 'https://notebook.google.com',
  pageTimeouts = {},
  checkLoginRunner = null,
  env = process.env,
  maxQueue = 20,
  now = () => Date.now(),
} = {}) {
  const store = new JobStore(dataDir, { maxQueue, now });
  store.recoverInterrupted();
  let worker = null;
  const browser = browserManager || new NotebookBrowserManager(dataDir, {
    attachUrl: env.NOTEBOOKLM_ATTACH_URL || null,
    headlessTasks: env.NOTEBOOKLM_HEADFUL !== '1',
    isBusy: () => { store.recoverInterrupted(); return Boolean(worker?.running) || store.queueStats().queued > 0 || store.queueStats().running > 0; },
  });
  const pageRunner = runner || createPageJobRunner(browser, { baseUrl, timeouts: pageTimeouts, onNotebookUrl: (jobId, url) => store.update(jobId, { notebookUrl: url }) });

  worker = new JobWorker(store, {
    runJob: pageRunner,
    pollMs: pageTimeouts.workerPollMs || 2000,
    now,
    checkAllowed: job => {
      const settings = loadSettings(dataDir);
      try { requireCapability(settings, job.capability); return true; } catch (error) { return { code: error.code, message: error.message }; }
    },
    onLoginRequired: () => {
      const s = loadSettings(dataDir);
      s.loginStatus = 'login_required';
      saveSettings(dataDir, s);
    },
  });
  worker.setLoginPausedCheck(() => loadSettings(dataDir).loginStatus === 'login_required');
  // 进程启动后若已有未完成任务（且未因登录暂停），交由后台队列继续。
  worker.wake();

  const isSessionChild = Boolean(String(env.NOTEBOOKLM_SESSION_ID || '').trim());

  function resolveOrigin(args) {
    // 宿主按会话注入的环境变量优先，防止模型伪造或串投其他会话。
    const bound = String(env.NOTEBOOKLM_SESSION_ID || '').trim();
    return bound || String(args?.originSessionId || '').trim();
  }

  function enqueueModelJob({ capability, title, originSessionId, params }) {
    requireConsent(loadSettings(dataDir));
    // studio_artifact 的 capability 就是开关名；此处逐一校验对应开关。
    const settings = loadSettings(dataDir);
    requireCapability(settings, capability);
    const job = store.enqueue({ capability, originSessionId, title, params });
    setImmediate(() => worker.wake());
    return {
      ok: true,
      jobId: job.jobId,
      status: 'queued',
      notebookUrl: params.notebookUrl || null,
      message: '已加入本机后台队列，完成后会自动发回本会话；中途无需反复查询。请向用户简短说明后结束本轮，不要循环调用 job_status。',
    };
  }

  const defaultCheckLogin = async () => {
    // 优先只读附着已打开的 Notebook 页面标签（百毫秒级返回，不新开标签、不关用户页面）。
    if (browser.attachUrl) {
      try {
        const targets = await listTargets(Number(new URL(browser.attachUrl).port));

        const existing = targets.find(t => t.type === 'page' && /^https:\/\/notebook\.google\.com\//.test(t.url || '') && t.webSocketDebuggerUrl);
        if (existing) {
          const cdp = await CdpSession.connect(existing.webSocketDebuggerUrl, { timeoutMs: 1500 });
          try {
            const st = await inspectLogin(cdp);
            if (st.onAccountsHost || st.hasPassword || st.hasCaptcha || st.landingSignIn) return { loginStatus: 'login_required', pro: false, message: '登录已失效，请在浏览器处理。' };
            if (st.hasNewNotebook || /\/notebook\//.test(new URL(st.url).pathname)) {
              const pro = await cdp.evaluate(`document.body.innerText.slice(0, 3000)`).then(hasPaidPlanBadge).catch(() => false);
              return { loginStatus: 'ok', pro, message: '已连接本机已登录的 Google 账号（复用现有页面核验）。' };
            }
          } finally { cdp.close(); }
        }
      } catch { /* 落到常规打开页检查 */ }
    }
    const page = await browser.openPage(`${baseUrl.replace(/\/$/, '')}/`, { background: true });
    try {
      let state = null;
      const deadline = Date.now() + 1800;
      while (Date.now() < deadline) {
        state = await inspectLogin(page.cdp);
        if (state.onAccountsHost || state.hasPassword || state.hasCaptcha || state.landingSignIn || state.hasNewNotebook) break;
        await new Promise(r => setTimeout(r, 250));
      }
      if (state && (state.onAccountsHost || state.hasPassword || state.hasCaptcha || state.landingSignIn)) {
        return { loginStatus: 'login_required', pro: false, message: '未登录或登录已过期，请点「打开本机登录窗口」亲自登录。' };
      }
      if (state?.hasNewNotebook) {
        return { loginStatus: 'ok', pro: hasPaidPlanBadge(state.bodyHead), message: '已连接本机 Google 账号。' };
      }
      return { loginStatus: 'unknown', pro: false, message: '页面已打开但暂未确认账号头像，请稍后再点「重新检测登录」。' };
    } finally {
      await page.close();
    }
  };

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    if (isSessionChild && !SESSION_MODEL_TOOL_NAMES.has(name)) {
      return errorResult('TOOL_NOT_ALLOWED_IN_SESSION', '该工具仅供控制台插件面板或内部投递桥使用，模型会话不可调用。');
    }
    try {
      switch (name) {
        case 'notebooklm_panel_state': {
          store.recoverInterrupted();
          const s = loadSettings(dataDir);
          const qs = store.queueStats();
          return okResult({
            ok: true,
            consentGiven: s.consentGiven,
            consentAt: s.consentAt,
            consentVersion: s.consentVersion,
            loginStatus: s.loginStatus,
            loginPro: Boolean(s.loginPro),
            capabilities: s.capabilities,
            queueStats: { ...qs, paused: s.loginStatus === 'login_required' },
            jobs: store.list({ limit: 20 }).map(toPanelJob),
          });
        }
        case 'notebooklm_set_consent': {
          const s = loadSettings(dataDir);
          if (args.agree === true) {
            if (args.acknowledged !== true) return errorResult('ACKNOWLEDGEMENT_REQUIRED', '勾选并确认「我已阅读并理解上述风险」后才能保存同意。');
            s.consentGiven = true;
            s.consentAt = new Date(now()).toISOString();
            saveSettings(dataDir, s);
            worker.wake();
            return okResult({ ok: true, consentGiven: true, capabilities: s.capabilities, message: '已保存知情同意，可按需开启能力开关。' });
          }
          s.consentGiven = false;
          s.consentAt = null;
          s.capabilities = Object.fromEntries(CAPABILITIES.map(key => [key, false]));
          saveSettings(dataDir, s);
          store.cancelByPolicy(null, '因撤销风险同意已取消');
          return okResult({ ok: true, consentGiven: false, capabilities: s.capabilities, message: '已撤销知情同意，5 项能力已全部关闭，未完成任务已取消。' });
        }
        case 'notebooklm_set_capability': {
          const cap = String(args.capability || '');
          if (!CAPABILITIES.includes(cap)) return errorResult('INVALID_CAPABILITY', `未知能力：${cap}`);
          const s = loadSettings(dataDir);
          const enabled = args.enabled === true;
          if (enabled && !s.consentGiven) return errorResult('CONSENT_REQUIRED', '请先勾选并保存风险知情同意，再开启能力开关。');
          s.capabilities[cap] = enabled;
          saveSettings(dataDir, s);
          if (!enabled) store.cancelByPolicy(cap);
          else worker.wake();
          return okResult({ ok: true, capability: cap, enabled, consentGiven: s.consentGiven, capabilities: s.capabilities, message: enabled ? '能力已开启（仅写入私有配置，未改动插件列表配置）。' : '能力已关闭，对应模型工具与排队任务将被拒绝/取消。' });
        }
        case 'notebooklm_open_login': {
          try {
            const launching = browser.openLoginWindow().catch(error => ({ error }));
            const info = await Promise.race([
              launching,
              new Promise(resolve => setTimeout(() => resolve({ backgroundStarting: true }), 800)),
            ]);
            if (info?.error) throw info.error;
            const attachMsg = info?.attached ? `已连接本机正在运行的专用浏览器（调试端口 ${info.port}），无需重新打开登录窗口或重复登录。` : (info?.backgroundStarting ? '专用登录浏览器正在后台拉起，窗口出现后请你亲自完成 Google 登录。' : '已在本机打开专用浏览器登录窗口，请你亲自完成 Google 登录（含 2FA/人机验证）后，回到面板点「重新检测登录」。');
            return okResult({ ok: true, loginStatus: loadSettings(dataDir).loginStatus, pid: info?.pid || null, attached: Boolean(info?.attached), starting: Boolean(info?.backgroundStarting || info?.starting), message: attachMsg });
          } catch (error) {
            return errorResult(error.code || 'OPEN_LOGIN_FAILED', error.message);
          }
        }
        case 'notebooklm_check_login': {
          const s = loadSettings(dataDir);
          try {
            const check = checkLoginRunner || defaultCheckLogin;
            const outcome = await Promise.race([
              Promise.resolve().then(() => check()),
              new Promise(resolve => setTimeout(() => resolve({ loginStatus: null, timedOut: true }), 2200)),
            ]);
            if (!outcome || outcome.loginStatus === null) {
              return okResult({ ok: true, loginStatus: s.loginStatus, timedOut: true, message: '网络响应较慢，本次检测超时，请稍后重试。' });
            }
            s.loginStatus = outcome.loginStatus;
            s.loginPro = outcome.loginStatus === 'ok' && Boolean(outcome.pro);
            saveSettings(dataDir, s);
            if (outcome.loginStatus === 'ok') worker.wake();
            return okResult({ ok: true, loginStatus: outcome.loginStatus, pro: Boolean(outcome.pro), message: outcome.message });
          } catch (error) {
            return errorResult(error.code || 'CHECK_LOGIN_FAILED', error.message);
          }
        }
        case 'notebooklm_clear_local_login': {
          if (args.confirm !== true) return errorResult('CONFIRM_REQUIRED', '清除本机登录数据需要 confirm:true 确认。');
          await browser.clearLocalLogin();
          const s = loadSettings(dataDir);
          s.loginStatus = 'unknown';
          s.loginPro = false;
          saveSettings(dataDir, s);
          return okResult({ ok: true, loginStatus: 'unknown', message: '已关闭专用浏览器并清除本机 Cookie 目录，任务历史记录保留。' });
        }
        case 'notebooklm_source_qa': {
          const question = assertShortText(args.question, 'question');
          const notebookUrl = assertNotebookUrl(args.notebookUrl);
          const sources = Array.isArray(args.sources) ? args.sources.map(assertSafeSourceInput) : [];
          const data = enqueueModelJob({
            capability: 'sourceQa',
            title: cleanTitle(question, '来源问答'),
            originSessionId: resolveOrigin(args),
            params: { notebookUrl, sources, question, autoSummary: args.autoSummary === true },
          });
          return okResult(data);
        }
        case 'notebooklm_fast_research': {
          const topic = assertShortText(args.topic, 'topic');
          const notebookUrl = assertNotebookUrl(args.notebookUrl);
          const data = enqueueModelJob({
            capability: 'fastResearch',
            title: cleanTitle(topic, 'Fast Research'),
            originSessionId: resolveOrigin(args),
            params: { topic, notebookUrl, question: args.question ? assertShortText(args.question, 'question') : '' },
          });
          return okResult(data);
        }
        case 'notebooklm_deep_research': {
          const topic = assertShortText(args.topic, 'topic');
          const data = enqueueModelJob({
            capability: 'deepResearch',
            title: cleanTitle(topic, 'Deep Research'),
            originSessionId: resolveOrigin(args),
            params: { topic, deliver: args.deliver !== false },
          });
          return okResult(data);
        }
        case 'notebooklm_studio_artifact': {
          const kind = String(args.kind || '');
          if (!['studioMindmap', 'studioReport'].includes(kind)) return errorResult('INVALID_INPUT', 'kind 只能是 studioMindmap 或 studioReport。');
          const notebookUrl = assertNotebookUrl(args.notebookUrl);
          if (!notebookUrl) throw new PolicyError('INVALID_NOTEBOOK_URL', 'Studio 生成需要提供已有笔记本 notebookUrl。');
          const liveSettings = loadSettings(dataDir);
          // 先查用户开关再查标定状态：用户关开关时必须如实报 CAPABILITY_DISABLED。
          requireCapability(liveSettings, kind);
          if (kind === 'studioReport' && !STUDIO_REPORT_ANCHORS.calibrated) {
            return errorResult('STUDIO_REPORT_CALIBRATION_REQUIRED', 'Studio 研究报告尚未完成首次真实页面小样本标定，不会盲猜按钮与完成标志；请改用 Fast Research 或思维导图，或授权完成一次标定后再用。');
          }
          const data = enqueueModelJob({
            capability: kind,
            title: cleanTitle(`${kind === 'studioMindmap' ? 'Studio 思维导图' : 'Studio 研究报告'}${args.topicHint ? ' · ' + args.topicHint : ''}`, kind),
            originSessionId: resolveOrigin(args),
            params: { kind, notebookUrl, topicHint: String(args.topicHint || '').slice(0, 200) },
          });
          return okResult(data);
        }
        case 'notebooklm_job_status': {
          store.recoverInterrupted();
          const job = store.get(String(args.jobId || ''));
          if (!job) return errorResult('JOB_NOT_FOUND', '未找到该任务编号。');
          return okResult({ ok: true, ...toJobStatus(job) });
        }
        case 'notebooklm_poll_updates': {
          const limit = Math.max(1, Math.min(20, Number(args.limit) || 5));
          const items = store.list({ limit: null })
            .filter(j => j.status === 'succeeded' && j.deliver !== false && !j.deliveredAt)
            .slice(0, limit)
            .map(toPanelJob);
          return okResult({ ok: true, jobs: items });
        }
        case 'notebooklm_claim_deliverables': {
          const limit = Math.max(1, Math.min(20, Number(args.limit) || 5));
          const jobs = store.claimDeliverables({ limit }).map(j => ({
            jobId: j.jobId,
            deliveryClaimId: j.deliveryClaimId,
            deliveryAttempts: Number(j.deliveryAttempts || 0),
            status: j.status,
            errorCode: j.errorCode || null,
            errorMessage: j.errorMessage || null,
            originSessionId: j.originSessionId,
            title: j.title,
            kind: j.kind,
            capability: j.capability,
            summaryText: j.summaryText || '',
            reportPath: j.reportPath,
            notebookUrl: j.notebookUrl,
            createdAt: j.createdAt,
            finishedAt: j.finishedAt,
            durationMs: j.startedAt && j.finishedAt ? Math.max(0, Date.parse(j.finishedAt) - Date.parse(j.startedAt)) : null,
          }));
          return okResult({ ok: true, jobs });
        }
        case 'notebooklm_confirm_delivery': {
          const updated = store.confirmDelivery({ jobId: String(args.jobId || ''), claimId: String(args.claimId || ''), outcome: String(args.outcome || '') });
          if (!updated) return errorResult('JOB_NOT_FOUND', '未找到该任务。');
          return okResult({ ok: true, jobId: updated.jobId, deliveryState: updated.deliveryState, deliveredAt: updated.deliveredAt || null });
        }
        default:
          return errorResult('UNKNOWN_TOOL', `未知工具：${name}`);
      }
    } catch (error) {
      if (error instanceof PolicyError) return errorResult(error.code, error.message);
      return errorResult(error?.code || 'TOOL_ERROR', error?.message || '工具调用失败');
    }
  }

  async function handleRpc(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;
    if (msg.id === undefined || msg.id === null) return null; // 通知不回包
    const reply = result => ({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'notebooklm-research-assistant', version: '1.0.0' },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: isSessionChild ? TOOLS.filter(t => SESSION_MODEL_TOOL_NAMES.has(t.name)) : TOOLS });
      case 'resources/list':
        return reply({ resources: [{ uri: PANEL_URI, name: 'NotebookLM 研究助手面板', mimeType: 'text/html;profile=mcp-app' }] });
      case 'resources/read': {
        if (msg.params?.uri !== PANEL_URI) {
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `未知资源：${msg.params?.uri || ''}` } };
        }
        const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8');
        return reply({ contents: [{ uri: PANEL_URI, mimeType: 'text/html;profile=mcp-app', text: html }] });
      }
      case 'tools/call':
        return reply(await callTool(String(msg.params?.name || ''), msg.params?.arguments || {}));
      default:
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `不支持的方法：${msg.method}` } };
    }
  }

  return {
    dataDir,
    store,
    worker,
    browser,
    callTool,
    handleRpc,
    async dispose() {
      await worker.stop();
      await browser.stop();
    },
  };
}

export async function runStdioServer({ env = process.env } = {}) {
  const dataDir = resolveDataDir(env);
  const service = createNotebooklmService({ dataDir, env });
  let shuttingDown = false;
  const shutdown = code => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { service.worker.stopSync(); } catch {}
    try { service.browser.killSync(); } catch {}
    process.exit(code);
  };
  process.stdin.setEncoding('utf8');
  let buffer = '';
  let chain = Promise.resolve();
  process.stdin.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 8 * 1024 * 1024) {
      buffer = '';
      process.stderr.write('[notebooklm] stdin buffer overflow\n');
      return;
    }
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      chain = chain.then(async () => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        const response = await service.handleRpc(msg);
        if (response) process.stdout.write(JSON.stringify(response) + '\n');
      }).catch(error => {
        process.stderr.write(`[notebooklm] rpc error: ${String(error?.code || error?.name || 'error')}\n`);
      });
    }
  });
  process.stdin.on('end', () => { shutdown(0); });
  process.stdin.on('close', () => { shutdown(0); });
  process.on('SIGTERM', () => { shutdown(0); });
  process.on('SIGINT', () => { shutdown(0); });
  // 宿主直接 SIGKILL 来不及清理时，浏览器不驻留普通 /tmp，仅保留在本插件私有 profile；正常退出路径均会回收。
  return service;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStdioServer();
}
