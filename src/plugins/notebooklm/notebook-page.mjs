// Notebook 网页 DOM 自动化：集中管理第 7 节实测选择器与完成标志；不绕过登录、2FA 或验证码。
import path from 'node:path';
import { PolicyError, atomicWriteFile } from './policy.mjs';
import { makeSummary } from './jobs.mjs';

export const DEFAULT_BASE_URL = 'https://notebook.google.com';

// Studio 研究报告首版尚未在真实账号跑过生成闭环：未标定前拒绝硬套思维导图锚点，标定后只改这一处常量。
export const STUDIO_REPORT_ANCHORS = {
  calibrated: false,
  confirmButtonTexts: [],
  runningText: '',
  completedCardMarkers: [],
  expandButtonText: '',
};

export class NotebookPageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NotebookPageError';
    this.code = code;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function abortError() {
  const err = new Error('任务已取消');
  err.code = 'CANCELLED';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

async function pageEval(cdp, fn, arg = null, timeoutMs = 15000) {
  const expr = `(${fn.toString()})(${JSON.stringify(arg)})`;
  return cdp.evaluate(expr, { timeoutMs });
}

const sleepPage = ms => new Promise(resolve => setTimeout(resolve, ms));

async function poll(cdp, fn, arg, { timeoutMs = 30000, intervalMs = 500, signal, label = '页面状态' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      const val = await pageEval(cdp, fn, arg);
      if (val) return val;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new NotebookPageError('PAGE_STEP_TIMEOUT', `${label}超时（${Math.round(timeoutMs / 1000)} 秒）${lastError ? '：' + lastError.message : ''}`);
}

export async function inspectLogin(cdp) {
  return pageEval(cdp, () => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const pw = [...document.querySelectorAll('input[type="password"]')].some(visible);
    const captcha = [...document.querySelectorAll('iframe[src*="recaptcha"]')].some(el => visible(el) && /challenge|bframe/.test(el.src || ''));
    const href = location.href;
    return {
      url: href,
      onAccountsHost: location.hostname === 'accounts.google.com' || location.hostname === 'accounts.youtube.com',
      hasPassword: pw,
      hasCaptcha: captcha,
      hasNewNotebook: [...document.querySelectorAll('button, [role="button"]')].some(el => visible(el) && (el.innerText || '').includes('新建笔记本')),
      bodyHead: (document.body?.innerText || '').slice(0, 1200),
    };
  });
}

export async function assertLoggedIn(cdp) {
  const state = await inspectLogin(cdp);
  if (state.onAccountsHost || state.hasPassword || state.hasCaptcha) {
    throw new NotebookPageError('LOGIN_REQUIRED', '本机 Google 登录已失效或遇到人机验证，请在插件面板完成登录。');
  }
  return state;
}

function clickButtonFn({ text, exact = false, exclude = [] }) {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const items = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  const matched = items.filter(el => {
    const t = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    if (!t || exclude.some(x => t.includes(x))) return false;
    return exact ? t === text : t.includes(text);
  });
  matched.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
  const target = matched[0];
  if (!target) return { clicked: false };
  target.click();
  return { clicked: true, label: (target.innerText || target.textContent || '').trim().slice(0, 120) };
}

async function clickButton(cdp, text, { exact = false, exclude = [], optional = false, label = text } = {}) {
  const res = await pageEval(cdp, clickButtonFn, { text, exact, exclude });
  if (!res?.clicked && !optional) throw new NotebookPageError('BUTTON_NOT_FOUND', `找不到可点击按钮「${label}」`);
  return Boolean(res?.clicked);
}

const hasButtonFn = ({ text, exact }) => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  return [...document.querySelectorAll('button, [role="button"]')].some(el => {
    if (!visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const t = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    return exact ? t === text : t.includes(text);
  });
};

async function hasButton(cdp, text, { exact = false } = {}) {
  return Boolean(await pageEval(cdp, hasButtonFn, { text, exact }));
}

async function fillSelector(cdp, selectors, value) {
  return pageEval(cdp, ({ selectors, value }) => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    let el = null;
    for (const sel of selectors) {
      const found = [...document.querySelectorAll(sel)].find(item => visible(item)) || document.querySelector(sel);
      if (found) { el = found; break; }
    }
    if (!el) return false;
    el.focus();
    const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === value;
  }, { selectors, value });
}

const setTextareaValue = fillSelector;

async function currentSourceCount(cdp) {
  return pageEval(cdp, () => {
    const items = document.querySelectorAll('.source-list-item');
    if (items.length) return items.length;
    const alt = document.querySelectorAll('[data-source-id]');
    return alt.length;
  });
}

async function waitNotebookUrl(cdp, timeoutMs = 30000, signal) {
  const found = await poll(cdp, () => {
    if (!/\/notebook\/[0-9a-z-]+/i.test(location.pathname)) return null;
    return location.href;
  }, null, { timeoutMs, intervalMs: 400, signal, label: '新建笔记本页面打开' });
  return found;
}

export async function openNotebook(cdp, { notebookUrl = null, title = '', baseUrl = DEFAULT_BASE_URL, signal } = {}) {
  const targetUrl = notebookUrl || `${baseUrl.replace(/\/$/, '')}/`;
  await cdp.navigate(targetUrl);
  await sleep(900);
  await assertLoggedIn(cdp);
  if (!notebookUrl) {
    await clickButton(cdp, '新建笔记本', { label: '新建笔记本' });
    await waitNotebookUrl(cdp, 30000, signal);
  }
  if (title) {
    const renamed = await renameNotebook(cdp, title);
    if (!renamed) throw new NotebookPageError('RENAME_FAILED', '笔记本重命名未生效（未找到 input.title-input）');
  }
  return { notebookUrl: await pageEval(cdp, () => location.href) };
}

export async function renameNotebook(cdp, title) {
  const filled = await fillSelector(cdp, ['input.title-input'], title);
  if (!filled) return false;
  await pageEval(cdp, () => {
    const input = document.querySelector('input.title-input');
    if (input) {
      input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
      input.blur();
    }
    return true;
  });
  await sleep(800);
  return Boolean(await pageEval(cdp, expected => {
    const input = document.querySelector('input.title-input');
    return Boolean(input && input.value === expected);
  }, title));
}

export async function ensureSourcePanel(cdp) {
  if (await hasButton(cdp, '复制的文字')) return;
  await clickButton(cdp, '添加来源', { label: '添加来源' });
  await poll(cdp, hasButtonFn, { text: '复制的文字', exact: false }, { timeoutMs: 10000, intervalMs: 300, label: '来源选项展开' });
}

export async function addSource(cdp, source, { signal, sourceTimeoutMs = 40000 } = {}) {
  throwIfAborted(signal);
  await ensureSourcePanel(cdp);
  const before = await currentSourceCount(cdp);
  if (source.type === 'text') {
    await clickButton(cdp, '复制的文字');
    await poll(cdp, sel => Boolean(document.querySelector(sel)), 'textarea[aria-label="粘贴的文字"]', { timeoutMs: 10000, label: '粘贴文字输入框' });
    await setTextareaValue(cdp, ['textarea[aria-label="粘贴的文字"]'], source.value);
    await clickButton(cdp, '插入', { exact: true });
  } else if (source.type === 'url' || source.type === 'youtube') {
    await clickButton(cdp, '网站');
    await poll(cdp, () => Boolean(document.querySelector('textarea[aria-label="输入网址"]')), null, { timeoutMs: 10000, label: '网址输入框' });
    await setTextareaValue(cdp, ['textarea[aria-label="输入网址"]'], source.value);
    await clickButton(cdp, '插入', { exact: true });
  } else if (source.type === 'file') {
    let { result } = await cdp.send('DOM.getDocument', { depth: 1 });
    let q = await cdp.send('DOM.querySelector', { nodeId: result.root.nodeId, selector: 'input[type="file"]' });
    if (!q.nodeId) {
      await clickButton(cdp, '上传', { optional: true });
      await sleep(300);
      ({ result } = await cdp.send('DOM.getDocument', { depth: 1 }));
      q = await cdp.send('DOM.querySelector', { nodeId: result.root.nodeId, selector: 'input[type="file"]' });
    }
    if (!q.nodeId) throw new NotebookPageError('FILE_INPUT_NOT_FOUND', '未找到文件上传 input[type=file]');
    await cdp.send('DOM.setFileInputFiles', { files: [source.value], nodeId: q.nodeId });
    await sleep(500);
    await clickButton(cdp, '插入', { exact: true, optional: true });
  } else {
    throw new NotebookPageError('INVALID_SOURCE', `未知来源类型：${source.type}`);
  }
  await poll(cdp, asyncBefore => document.querySelectorAll('.source-list-item').length > asyncBefore || document.querySelectorAll('[data-source-id]').length > asyncBefore, before, { timeoutMs: sourceTimeoutMs, intervalMs: 600, signal, label: '来源导入' });
  return currentSourceCount(cdp);
}

async function selectResearchMode(cdp, modeLabel) {
  // 模式按钮文本含 Fast Research 或 Deep Research（下拉菜单项用 role=menuitem/option 优先区分）。
  const state = await pageEval(cdp, label => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el));
    const toggles = btns.filter(el => /Fast Research|Deep Research/.test(el.innerText || ''));
    if (toggles.some(el => (el.innerText || '').includes(label) && (label === 'Deep Research' || !(el.innerText || '').includes('Deep Research')))) return 'already';
    const toggle = toggles.find(el => (el.innerText || '').includes('Research'));
    if (!toggle) return 'missing';
    toggle.click();
    return 'opened';
  }, modeLabel);
  if (state === 'already') return;
  if (state === 'missing') throw new NotebookPageError('MODE_SELECTOR_NOT_FOUND', '未找到来源面板的 Research 模式下拉按钮');
  await sleep(400);
  const picked = await pageEval(cdp, label => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const roles = [...document.querySelectorAll('[role="menuitem"], [role="option"]')].filter(el => visible(el) && (el.innerText || '').includes(label));
    if (roles.length) { roles[0].click(); return true; }
    const items = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el) && (el.innerText || '').trim().includes(label) && (el.innerText || '').length < 80);
    if (!items.length) return false;
    items.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    items[0].click();
    return true;
  }, modeLabel);
  if (!picked) throw new NotebookPageError('MODE_OPTION_NOT_FOUND', `下拉菜单中未找到「${modeLabel}」`);
  await sleep(400);
}

export async function runFastResearch(cdp, topic, { signal, researchTimeoutMs = 90000, sourceTimeoutMs = 40000 } = {}) {
  throwIfAborted(signal);
  await ensureSourcePanel(cdp);
  await selectResearchMode(cdp, 'Fast Research');
  const ok = await setTextareaValue(cdp, ['textarea[aria-label="基于输入的查询发现来源"]'], topic);
  if (!ok) throw new NotebookPageError('RESEARCH_INPUT_MISSING', '未找到「基于输入的查询发现来源」输入框');
  const before = await currentSourceCount(cdp);
  await clickButton(cdp, 'arrow_forward');
  await poll(cdp, hasButtonFn, { text: '导入', exact: true }, { timeoutMs: researchTimeoutMs, intervalMs: 1000, signal, label: 'Fast Research 搜索结果' });
  await clickButton(cdp, '导入', { exact: true });
  await poll(cdp, countBefore => document.querySelectorAll('.source-list-item').length > countBefore, before, { timeoutMs: sourceTimeoutMs, intervalMs: 800, signal, label: 'Fast Research 导入来源' });
  return { imported: true, sourceCount: await currentSourceCount(cdp) };
}

const extractAnswerFn = () => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const bodyText = document.body?.innerText || '';
  const ready = bodyText.includes('回复已就绪') || [...document.querySelectorAll('button, [role="button"]')].some(el => visible(el) && (el.innerText || '').trim() === '保存到笔记');
  if (!ready) return null;
  const selectors = ['.to-user-message-inner', '.model-response-text', '[class*="model-response"]', '[class*="answer-content"]', '.message-text-content'];
  const candidates = [];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (!visible(el)) continue;
      const t = (el.innerText || '').trim();
      if (t.length >= 20 && !t.includes('回复已就绪')) candidates.push({ len: t.length, t, order: candidates.length });
    }
  }
  candidates.sort((a, b) => a.order - b.order);
  if (candidates.length) return { answer: candidates[candidates.length - 1].t, citationCount: document.querySelectorAll('button[aria-label*="引用"], [class*="citation"]').length };
  const saveBtns = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el) && (el.innerText || '').trim() === '保存到笔记');
  const last = saveBtns[saveBtns.length - 1];
  if (!last) return { answer: bodyText.slice(-4000), citationCount: 0 };
  let node = last;
  for (let i = 0; i < 5 && node.parentElement; i++) {
    node = node.parentElement;
    const t = (node.innerText || '').trim();
    if (t.length >= 60 && t.length < 50000) return { answer: t.replace(/\n?保存到笔记$/, ''), citationCount: document.querySelectorAll('button[aria-label*="引用"], [class*="citation"]').length };
  }
  return { answer: bodyText.slice(-4000), citationCount: 0 };
};

export async function askQuestion(cdp, question, { signal, answerTimeoutMs = 120000 } = {}) {
  throwIfAborted(signal);
  const prev = await pageEval(cdp, extractAnswerFn).catch(() => null);
  const filled = await setTextareaValue(cdp, ['textarea.query-box-input', 'textarea[aria-label="查询框"]'], question);
  if (!filled) throw new NotebookPageError('QUERY_BOX_MISSING', '未找到 Notebook 查询输入框 textarea.query-box-input');
  // 与原生 setter 填值同一路径派发回车 keydown（Angular keydown.enter 监听可直接捕获，且不依赖系统 IME 状态）。
  await pageEval(cdp, () => {
    const el = document.querySelector('textarea.query-box-input') || document.querySelector('textarea[aria-label="查询框"]');
    if (!el) return false;
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    return true;
  });
  await sleep(400);
  // 把取答案函数本体一并内联进页面表达式，避免跨进程序列化引用不到闭包函数。
  const prevAnswer = prev?.answer || null;
  const deadline = Date.now() + answerTimeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      const got = await cdp.evaluate(`(() => { const got = (${extractAnswerFn.toString()})(); const prev = ${JSON.stringify(prevAnswer)}; return got && (!prev || got.answer !== prev) ? got : null; })()`, { timeoutMs: 10000 });
      if (got) return got;
    } catch (error) { lastErr = error; }
    await sleep(800);
  }
  throw new NotebookPageError('PAGE_STEP_TIMEOUT', `Notebook 带引用回复超时（${Math.round(answerTimeoutMs / 1000)} 秒）${lastErr ? '：' + lastErr.message : ''}`);
}

const deepCompletedFn = () => {
  const text = document.body?.innerText || '';
  if (!text.includes('Deep Research 深度研究已完成！')) return null;
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const expand = [...document.querySelectorAll('button, [role="button"]')].find(el => visible(el) && (el.innerText || '').includes('expand_content') && !(el.innerText || '').includes('删除'));
  if (!expand) return { ready: true, expanded: false };
  expand.click();
  return { ready: true, expanded: true };
};

const extractDeepReportFn = () => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const candidates = [];
  for (const sel of ['[role="dialog"]', '[class*="report"]', '[class*="source-discovery"]', 'main', 'body']) {
    for (const el of document.querySelectorAll(sel)) {
      if (!visible(el)) continue;
      const t = (el.innerText || '').trim();
      if (t.includes('Deep Research 深度研究已完成！') && t.length > 500) candidates.push({ t, area: sel === 'body' ? 1 : 0 });
    }
  }
  candidates.sort((a, b) => (a.area - b.area) || (b.t.length - a.t.length));
  if (!candidates.length) return null;
  return candidates[0].t.length > 120000 ? candidates[0].t.slice(0, 120000) : candidates[0].t;
};

export async function runDeepResearch(cdp, topic, { signal, deepTimeoutMs = 45 * 60 * 1000, reloadMs = 60_000, pollMs = 15000, progressNote = null } = {}) {
  throwIfAborted(signal);
  await ensureSourcePanel(cdp);
  await selectResearchMode(cdp, 'Deep Research');
  const ok = await setTextareaValue(cdp, ['textarea[aria-label="基于输入的查询发现来源"]'], topic);
  if (!ok) throw new NotebookPageError('RESEARCH_INPUT_MISSING', '未找到 Deep Research 搜索输入框');
  await clickButton(cdp, 'arrow_forward');
  const startedAt = Date.now();
  const deadline = startedAt + deepTimeoutMs;
  let lastReload = Date.now();
  let lastProgressAt = 0;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await assertLoggedIn(cdp);
    const state = await pageEval(cdp, deepCompletedFn);
    if (state?.ready) {
      await sleep(1500);
      const report = await poll(cdp, extractDeepReportFn, null, { timeoutMs: 60000, intervalMs: 1500, signal, label: 'Deep Research 报告展开读取' });
      return { report, durationMs: Date.now() - startedAt };
    }
    const bodySnippet = await pageEval(cdp, () => (document.body?.innerText || '').match(/正在规划[^\n]*|正在研究网站[^\n]*/g)?.slice(0, 3) || []);
    if (progressNote && Date.now() - lastProgressAt > 45000) {
      lastProgressAt = Date.now();
      progressNote(bodySnippet.join('；') || '正在检索与研究');
    }
    if (reloadMs > 0 && Date.now() - lastReload >= reloadMs) {
      lastReload = Date.now();
      try { await cdp.send('Page.reload', { ignoreCache: false }, { timeoutMs: 8000 }); await sleep(2000); } catch { /* 下轮重试 */ }
    }
    await sleep(pollMs);
  }
  throw new NotebookPageError('DEEP_RESEARCH_TIMEOUT', 'Deep Research 等待超过上限，后台任务可能仍在 Notebook 网页中运行，可打开原笔记本查看。');
}

export async function runStudioMindmap(cdp, { signal, mindmapTimeoutMs = 20 * 60 * 1000, pollMs = 15000 } = {}) {
  throwIfAborted(signal);
  await clickButton(cdp, '思维导图');
  await poll(cdp, hasButtonFn, { text: '立即生成', exact: true }, { timeoutMs: 15000, intervalMs: 400, signal, label: '思维导图生成弹层' });
  await clickButton(cdp, '立即生成', { exact: true });
  await clickButton(cdp, '以后再说', { optional: true });
  const startedAt = Date.now();
  const card = await poll(cdp, () => {
    const bodyText = document.body?.innerText || '';
    if (bodyText.includes('正在生成思维导图')) return null;
    const nodes = [...document.querySelectorAll('svg text, [class*="mindmap"] [class*="node"], [class*="mind-map"] text')]
      .map(el => (el.textContent || '').trim()).filter(Boolean);
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const candidates = [...document.querySelectorAll('[class*="card"], [class*="studio"] li, [class*="artifact"]')]
      .filter(el => visible(el) && (/未读|\d+\s*个来源\s*·/.test(el.innerText || '')) && (el.innerText || '').length < 600)
      .map(el => (el.innerText || '').trim());
    if (!candidates.length && nodes.length < 3) return null;
    return { cardText: candidates[0] || '', nodes: [...new Set(nodes)].slice(0, 120) };
  }, null, { timeoutMs: mindmapTimeoutMs, intervalMs: pollMs, signal, label: 'Studio 思维导图完成卡片' });
  const summary = [
    card.cardText ? `Studio 思维导图已生成：${card.cardText.replace(/\s+/g, ' ')}` : 'Studio 思维导图已生成。',
    card.nodes.length ? `核心节点：${card.nodes.slice(0, 30).join(' / ')}` : '',
  ].filter(Boolean).join('\n');
  return { summaryText: summary, markdown: `# Studio 思维导图\n\n${summary}\n\n## 导图节点\n\n${card.nodes.map(n => `- ${n}`).join('\n')}`, durationMs: Date.now() - startedAt };
}

export async function studioReport(cdp, { signal, notebookUrl, baseUrl = DEFAULT_BASE_URL, anchors = STUDIO_REPORT_ANCHORS, reportTimeoutMs = 15 * 60 * 1000 } = {}) {
  if (!anchors?.calibrated) {
    throw new PolicyError('STUDIO_REPORT_CALIBRATION_REQUIRED', 'Studio 研究报告尚未完成首次真实页面小样本标定，插件不会盲猜生成按钮或完成标志；标定完成后该能力即可自动执行（也可先用 Fast Research 或思维导图）。');
  }
  throwIfAborted(signal);
  // 标记运行前已存在的弹层，避免读取报告正文时误抓页面上残留的旧对话/旧报告弹窗。
  await pageEval(cdp, () => {
    for (const el of document.querySelectorAll('[role="dialog"]')) el.setAttribute('data-nb-prior-dialog', '1');
    return true;
  });
  await clickButton(cdp, '报告');
  await sleep(800);
  const confirmClicked = await pageEval(cdp, texts => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    for (const text of texts) {
      const btn = [...document.querySelectorAll('button, [role="button"]')].find(el => visible(el) && !el.disabled && (el.innerText || '').trim() === text);
      if (btn) { btn.click(); return text; }
    }
    return null;
  }, anchors.confirmButtonTexts);
  if (!confirmClicked) throw new NotebookPageError('REPORT_CONFIRM_MISSING', '未找到标定过的 Studio 报告生成确认按钮');
  await clickButton(cdp, '以后再说', { optional: true });
  const startedAt = Date.now();
  const result = await poll(cdp, cfg => {
    const bodyText = document.body?.innerText || '';
    if (cfg.runningText && bodyText.includes(cfg.runningText)) return null;
    if (!cfg.completedCardMarkers.every(marker => bodyText.includes(marker))) return null;
    return true;
  }, { runningText: anchors.runningText, completedCardMarkers: anchors.completedCardMarkers }, { timeoutMs: reportTimeoutMs, intervalMs: 15000, signal, label: 'Studio 研究报告完成卡片' });
  void result;
  if (anchors.expandButtonText) await clickButton(cdp, anchors.expandButtonText, { optional: true });
  await sleep(1000);
  const report = await pageEval(cdp, () => {
    const nodes = [...document.querySelectorAll('[class*="report-content"], [role="dialog"]')].filter(el => !el.hasAttribute('data-nb-prior-dialog'));
    const items = nodes.map(el => ({ t: (el.innerText || '').trim(), priority: (el.className || '').toString().includes('report-content') ? 0 : 1 }))
      .filter(x => x.t.length > 200).sort((a, b) => (a.priority - b.priority) || (b.t.length - a.t.length));
    return items[0]?.t || '';
  });
  if (!report) throw new NotebookPageError('REPORT_TEXT_MISSING', '已检测到报告完成标志，但未能读取报告正文');
  return { summaryText: makeSummary(report), markdown: report, notebookUrl, durationMs: Date.now() - startedAt, baseUrl };
}

// 供经主人授权后的真实页面小样本标定调用：只点开配置弹层并读取按钮文案，不点击生成确认。
export async function probeStudioReportDialog(cdp, { notebookUrl, baseUrl = DEFAULT_BASE_URL } = {}) {
  await openNotebook(cdp, { notebookUrl, baseUrl });
  await clickButton(cdp, '报告');
  await sleep(1500);
  return pageEval(cdp, () => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const buttons = [...document.querySelectorAll('button, [role="button"]')]
      .filter(el => visible(el) && (el.innerText || '').trim())
      .map(el => ({ text: (el.innerText || '').trim().slice(0, 120), disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') }));
    const dialogs = [...document.querySelectorAll('[role="dialog"], [class*="panel"]')]
      .filter(visible).map(el => (el.innerText || '').trim()).filter(t => t.length > 20 && t.length < 4000);
    return { url: location.href, buttons: buttons.slice(-40), dialogs: dialogs.slice(0, 5), bodyTail: (document.body?.innerText || '').slice(-3000) };
  });
}

export function createPageJobRunner(browserManager, { baseUrl = DEFAULT_BASE_URL, timeouts = {}, studioReportAnchors = STUDIO_REPORT_ANCHORS } = {}) {
  const t = {
    sourceIndexMs: 3000,
    sourceTimeoutMs: 40000,
    answerTimeoutMs: 120000,
    researchTimeoutMs: 90000,
    deepTimeoutMs: 45 * 60 * 1000,
    deepReloadMs: 60000,
    mindmapTimeoutMs: 20 * 60 * 1000,
    longPollMs: 15000,
    ...timeouts,
  };

  return async function runNotebookJob(job, { signal } = {}) {
    const page = await browserManager.openPage('about:blank', { background: true });
    const { cdp } = page;
    try {
      const capability = job.capability;
      const p = job.params || {};
      if (capability === 'studioMindmap' || capability === 'studioReport') {
        await openNotebook(cdp, { notebookUrl: p.notebookUrl, baseUrl, signal });
        await assertLoggedIn(cdp);
        const notebookUrl = await pageEval(cdp, () => location.href);
        if (capability === 'studioMindmap') {
          const r = await runStudioMindmap(cdp, { signal, mindmapTimeoutMs: t.mindmapTimeoutMs, pollMs: t.longPollMs });
          return { ...r, summaryText: `${r.summaryText}\n\n原笔记本：${notebookUrl}`, notebookUrl };
        }
        const r = await studioReport(cdp, { signal, notebookUrl, baseUrl, anchors: studioReportAnchors, reportTimeoutMs: t.mindmapTimeoutMs });
        return { ...r, notebookUrl };
      }

      const title = p.title || (p.topic ? p.topic.slice(0, 40) : '') || (p.question ? p.question.slice(0, 30) : '');
      const opened = await openNotebook(cdp, { notebookUrl: p.notebookUrl || null, title, baseUrl, signal });
      const notebookUrl = opened.notebookUrl;

      if (capability === 'sourceQa') {
        for (const source of p.sources || []) {
          throwIfAborted(signal);
          await addSource(cdp, source, { signal, sourceTimeoutMs: t.sourceTimeoutMs });
          if (t.sourceIndexMs > 0) await sleep(t.sourceIndexMs);
        }
        const question = p.question || '请基于全部来源整理带引用的中文核心要点。';
        const { answer, citationCount } = await askQuestion(cdp, question, { signal, answerTimeoutMs: t.answerTimeoutMs });
        const markdown = `# ${title || 'NotebookLM 来源问答'}\n\n${answer}\n\n---\n引用来源标记数：${citationCount}\n原笔记本：${notebookUrl}\n`;
        return { summaryText: `${makeSummary(answer, 3200)}\n\n原笔记本：${notebookUrl}`, markdown, notebookUrl };
      }

      if (capability === 'fastResearch') {
        const topic = String(p.topic || '').trim();
        await runFastResearch(cdp, topic, { signal, researchTimeoutMs: t.researchTimeoutMs, sourceTimeoutMs: t.sourceTimeoutMs });
        if (t.sourceIndexMs > 0) await sleep(t.sourceIndexMs);
        const question = p.question || `请基于刚导入的资料，针对「${topic}」整理 5–8 条带引用的中文重点结论。`;
        const { answer } = await askQuestion(cdp, question, { signal, answerTimeoutMs: t.answerTimeoutMs });
        const markdown = `# Fast Research：${topic}\n\n${answer}\n\n---\n原笔记本：${notebookUrl}\n`;
        return { summaryText: `${makeSummary(answer, 3200)}\n\n原笔记本：${notebookUrl}`, markdown, notebookUrl };
      }

      if (capability === 'deepResearch') {
        const topic = String(p.topic || '').trim();
        const { report } = await runDeepResearch(cdp, topic, { signal, deepTimeoutMs: t.deepTimeoutMs, reloadMs: t.deepReloadMs, pollMs: t.longPollMs });
        const headings = report.split('\n').filter(line => /^#{1,4}\s|^[一二三四五六七八九十]+[、.]/.test(line.trim())).slice(0, 20);
        const summary = headings.length
          ? `${topic}（深度研究报告要点目录）：\n${headings.join('\n')}\n\n${report.slice(0, 2200)}`
          : report;
        const markdown = `# Deep Research：${topic}\n\n${report}\n\n---\n原笔记本：${notebookUrl}\n`;
        return { summaryText: `${makeSummary(summary, 3400)}\n\n原笔记本：${notebookUrl}`, markdown, notebookUrl };
      }

      throw new NotebookPageError('UNKNOWN_CAPABILITY', `不支持的任务能力：${capability}`);
    } catch (error) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 4000 });
        if (shot?.data) {
          atomicWriteFile(path.join(browserManager.dataDir, 'jobs', `${job.jobId}-error.png`), Buffer.from(shot.data, 'base64'), 0o600);
        }
      } catch { /* 截图失败不掩盖原始错误 */ }
      throw error;
    } finally {
      await page.close();
    }
  };
}
