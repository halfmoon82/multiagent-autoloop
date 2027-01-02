// Notebook 网页 DOM 自动化：集中管理第 7 节实测选择器与完成标志；不绕过登录、2FA 或验证码。
import path from 'node:path';
import { PolicyError, atomicWriteFile } from './policy.mjs';
import { makeSummary } from './jobs.mjs';

export const DEFAULT_BASE_URL = 'https://notebook.google.com';

// Studio 研究报告首版尚未在真实账号跑过生成闭环：未标定前拒绝硬套思维导图锚点，标定后只改这一处常量。
export const STUDIO_REPORT_ANCHORS = {
  // 2026-12-26 在真实 Google AI Pro 账号专用测试本上完成 1 次最小样本标定（仅一次生成，非硬猜）。
  calibrated: true,
  calibratedAt: '2026-12-26T04:30:00.000Z',
  dialogTitle: '创建报告',
  confirmButtonTexts: ['立即生成'],
  cardSelector: 'artifact-library-item',
  titleSelector: '.artifact-title',
  cardReadySubstrings: ['个来源'],
  openButtonSelector: 'button.artifact-stretched-button',
  viewerSelector: '.artifact-viewer-container-dialog',
  viewerBodySelector: 'main.document-stream',
  viewerCloseSelector: '.artifact-viewer-container-dialog button[aria-label="关闭"]',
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

// 以 CDP 参数传递不可信页面文本，避免 JSON.stringify 拼接进 JS 代码字符串造成代码构造风险。
async function callPageFnWithArgs(cdp, functionDeclaration, args = [], timeoutMs = 10000) {
  const globalObj = await cdp.send('Runtime.evaluate', { expression: 'globalThis' }, { timeoutMs });
  const objectId = globalObj?.result?.objectId;
  if (!objectId) throw new Error('无法获取页面执行上下文');
  const res = await cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration,
    arguments: args.map(value => ({ value: value === undefined ? null : value })),
    returnByValue: true,
    awaitPromise: true,
  }, { timeoutMs });
  if (res?.exceptionDetails) {
    throw new Error(String(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本异常').slice(0, 300));
  }
  return res?.result?.value;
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
      hasNewNotebook: [...document.querySelectorAll('button, [role="button"]')].some(el => visible(el) && /新建笔记本|创建笔记本/.test(el.innerText || '')),
      landingSignIn: [...document.querySelectorAll('a, button')].some(el => visible(el) && /登录 Gemini Notebook/.test(el.innerText || '')) || ((document.body?.innerText || '').includes('您的研究与思考好帮手') && [...document.querySelectorAll('a, button')].some(el => visible(el) && (el.innerText || '').trim() === '登录')),
      bodyHead: (document.body?.innerText || '').slice(0, 12000),
    };
  });
}

export async function assertLoggedIn(cdp) {
  const state = await inspectLogin(cdp);
  if (state.onAccountsHost || state.hasPassword || state.hasCaptcha || state.landingSignIn) {
    throw new NotebookPageError('LOGIN_REQUIRED', '本机 Google 登录已失效或遇到人机验证，请在插件面板完成登录。');
  }
  return state;
}

function clickButtonFn({ text, exact = false, exclude = [] }) {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const cleanOf = el => { const c = el.cloneNode(true); c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove()); return (c.innerText || '').trim().replace(/\s+/g, ' '); };
  const items = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  const matched = items.filter(el => {
    const t = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    const clean = cleanOf(el);
    if (!t || exclude.some(x => t.includes(x))) return false;
    return exact ? (t === text || clean === text) : (t.includes(text) || clean.includes(text));
  });
  matched.sort((a, b) => cleanOf(a).length - cleanOf(b).length);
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
    const c = el.cloneNode(true);
    c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove());
    const clean = (c.innerText || '').trim().replace(/\s+/g, ' ');
    return exact ? (t === text || clean === text) : (t.includes(text) || clean.includes(text));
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

const sourceCountExpr = `(() => { const s = document.querySelectorAll('.single-source-container'); if (s.length) return s.length; const l = document.querySelectorAll('.source-list-item'); if (l.length) return l.length; return document.querySelectorAll('[data-source-id]').length; })()`;

async function currentSourceCount(cdp) {
  return pageEval(cdp, () => {
    const s = document.querySelectorAll('.single-source-container');
    if (s.length) return s.length;
    const l = document.querySelectorAll('.source-list-item');
    if (l.length) return l.length;
    return document.querySelectorAll('[data-source-id]').length;
  });
}

async function waitNotebookUrl(cdp, timeoutMs = 30000, signal) {
  const found = await poll(cdp, () => {
    if (!/\/notebook\/[0-9a-z-]+/i.test(location.pathname)) return null;
    return location.href;
  }, null, { timeoutMs, intervalMs: 400, signal, label: '新建笔记本页面打开' });
  return found;
}

export async function openNotebook(cdp, { notebookUrl = null, title = '', autoTitle = '', baseUrl = DEFAULT_BASE_URL, signal } = {}) {
  const targetUrl = notebookUrl || `${baseUrl.replace(/\/$/, '')}/`;
  await cdp.navigate(targetUrl);
  if (!notebookUrl) {
    // 真实 Google 首页 Angular 渲染常需 3–8 秒：轮询等「新建笔记本」可点击，期间检测登录墙。
    const deadline = Date.now() + 40000;
    let clicked = false;
    let landingReloads = 0;
    let lastLandingSignIn = false;
    while (Date.now() < deadline && !clicked) {
      throwIfAborted(signal);
      const st = await inspectLogin(cdp).catch(() => null);
      lastLandingSignIn = Boolean(st?.landingSignIn);
      if (st && (st.onAccountsHost || st.hasPassword || st.hasCaptcha)) {
        throw new NotebookPageError('LOGIN_REQUIRED', '本机 Google 登录已失效，请在本机浏览器确认登录状态。');
      }
      if (st?.landingSignIn) {
        // 兼容偶发 Cookie 水合延迟允许重载 1 次；重载后仍是落地登录页立即判登录失效，避免空耗 40 秒误报按钮缺失。
        if (landingReloads < 1) {
          landingReloads += 1;
          await sleep(1800);
          try { await cdp.navigate(targetUrl); } catch { /* 下轮重试 */ }
          await sleep(900);
          continue;
        }
        throw new NotebookPageError('LOGIN_REQUIRED', '本机 Google 登录已失效或未登录，请在插件面板完成登录后重试。');
      }
      clicked = await clickButton(cdp, '新建笔记本', { optional: true }).catch(() => false) || await clickButton(cdp, '创建笔记本', { optional: true }).catch(() => false);
      if (!clicked) await sleep(700);
    }
    if (!clicked && lastLandingSignIn) throw new NotebookPageError('LOGIN_REQUIRED', '本机 Google 登录已失效或未登录，请在插件面板完成登录后重试。');
    if (!clicked) throw new NotebookPageError('BUTTON_NOT_FOUND', '等待 40 秒仍未在已登录首页出现新建笔记本入口');
    await waitNotebookUrl(cdp, 30000, signal);
  } else {
    await poll(cdp, () => {
      const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
      if (location.hostname === 'accounts.google.com' || [...document.querySelectorAll('input[type="password"]')].some(vis)) return true;
      const landingSignIn = [...document.querySelectorAll('a, button')].some(el => vis(el) && /登录 Gemini Notebook/.test(el.innerText || ''))
        || ((document.body?.innerText || '').includes('您的研究与思考好帮手') && [...document.querySelectorAll('a, button')].some(el => vis(el) && (el.innerText || '').trim() === '登录'));
      if (landingSignIn) return true;
      return Boolean(document.querySelector('input.title-input') || document.querySelector('textarea.query-box-input'));
    }, null, { timeoutMs: 30000, intervalMs: 600, signal, label: '已有笔记本页面加载' });
    await assertLoggedIn(cdp);
  }
  // 复用已有 notebookUrl 时默认不改原标题；只有新建笔记本（autoTitle）或显式 title 才重命名。
  const renameTo = String(title || '').trim() || (!notebookUrl ? String(autoTitle || '').trim() : '');
  if (renameTo) {
    const renamed = await renameNotebook(cdp, renameTo);
    if (!renamed) throw new NotebookPageError('RENAME_FAILED', '笔记本重命名未生效（未找到 input.title-input）');
  }
  return { notebookUrl: await pageEval(cdp, () => location.href) };
}

export async function renameNotebook(cdp, title) {
  // 跳转 /notebook/<uuid> 早于 Angular 标题组件挂载，轮询等 input.title-input 出现。
  const ready = await poll(cdp, () => {
    const el = document.querySelector('input.title-input');
    return Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  }, null, { timeoutMs: 25000, intervalMs: 500, label: '笔记本标题输入框挂载' }).catch(() => false);
  if (!ready) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const filled = await fillSelector(cdp, ['input.title-input'], title);
    if (!filled) { await sleep(800); continue; }
    await pageEval(cdp, () => {
      const input = document.querySelector('input.title-input');
      if (input) {
        input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        input.blur();
      }
      return true;
    });
    await sleep(1500);
    const ok = await pageEval(cdp, expected => {
      const input = document.querySelector('input.title-input');
      return Boolean(input && input.value === expected);
    }, title);
    if (ok) return true;
    await sleep(1000);
  }
  return false;
}

const cleanLabel = el => {
  const clone = el.cloneNode(true);
  clone.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove());
  return (clone.innerText || '').trim().replace(/\s+/g, ' ');
};

const scopedSourceButtonFn = ({ text, exact = false }) => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const labelOf = el => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove());
    return (clone.innerText || '').trim().replace(/\s+/g, ' ');
  };
  const allBtns = [...document.querySelectorAll('button, [role="button"]')].filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  const dialogs = [...document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')].filter(el => visible(el) && el.querySelector('textarea, .source-action-button, input[type="file"]'));
  const dialog = dialogs[dialogs.length - 1] || null;
  const tiles = allBtns.filter(el => el.classList.contains('source-action-button'));
  let pool = allBtns;
  if (text === '插入') pool = dialog ? [...dialog.querySelectorAll('button')] : allBtns;
  else if (dialog) pool = [...dialog.querySelectorAll('button, [role="button"]')];
  else if (tiles.length && (text === '网站' || text === '复制的文字')) pool = tiles;
  const uniq = [...new Set(pool)];
  const matched = uniq.filter(el => {
    const clean = labelOf(el);
    const raw = (el.innerText || '').trim();
    return exact ? (clean === text || raw === text) : (clean.includes(text) || raw.includes(text));
  }).sort((a, b) => labelOf(a).length - labelOf(b).length);
  if (!matched[0]) return { clicked: false };
  matched[0].click();
  return { clicked: true };
};

async function clickSourceButton(cdp, text, { exact = false, optional = false } = {}) {
  const res = await pageEval(cdp, scopedSourceButtonFn, { text, exact });
  if (!res?.clicked && !optional) throw new NotebookPageError('BUTTON_NOT_FOUND', `来源面板内找不到按钮「${text}」`);
  return Boolean(res?.clicked);
}

const sourceTilesVisibleFn = () => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  return [...document.querySelectorAll('button.source-action-button, button')].some(el => {
    if (!visible(el)) return false;
    if (el.classList.contains('source-action-button')) return true;
    const c = el.cloneNode(true);
    c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove());
    return (c.innerText || '').trim() === '复制的文字';
  });
};

// 窄屏/小视口下 NotebookLM 折叠为顶部 Sources / 对话 / Studio 三标签且默认停在「对话」；存在未激活目标标签时先切换。
export async function ensurePanelTab(cdp, labels) {
  const switched = await pageEval(cdp, tabLabels => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const clean = el => {
      const c = el.cloneNode(true);
      c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove());
      return (c.innerText || '').trim().replace(/\s+/g, ' ');
    };
    const tabs = [...document.querySelectorAll('button[role="tab"], [role="tab"]')].filter(visible);
    const target = tabs.find(el => tabLabels.includes(clean(el)));
    if (!target || target.getAttribute('aria-selected') === 'true') return false;
    target.click();
    return true;
  }, labels);
  if (switched) await sleep(500);
  return Boolean(switched);
}

export async function ensureSourcePanel(cdp) {
  await ensurePanelTab(cdp, ['Sources', '来源']);
  if (await pageEval(cdp, sourceTilesVisibleFn)) return;
  const clickedAdd = await pageEval(cdp, () => {
    const el = document.querySelector('button[aria-label="添加来源"], .add-source-button');
    if (el && !el.disabled) { el.click(); return true; }
    return false;
  });
  if (!clickedAdd) await clickButton(cdp, '添加来源');
  await poll(cdp, sourceTilesVisibleFn, null, { timeoutMs: 15000, intervalMs: 400, label: '来源选项展开' });
}

export async function addSource(cdp, source, { signal, sourceTimeoutMs = 40000 } = {}) {
  throwIfAborted(signal);
  await ensureSourcePanel(cdp);
  const before = await currentSourceCount(cdp);
  return addSourceInner(cdp, source, { signal, before, sourceTimeoutMs });
}

async function addSourceInner(cdp, source, { signal, before, sourceTimeoutMs }) {
  const waitMore = async label => {
    const deadline = Date.now() + sourceTimeoutMs;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (await currentSourceCount(cdp) > before) return;
      await sleep(600);
    }
    throw new NotebookPageError('PAGE_STEP_TIMEOUT', `${label}：来源列表条数未增加（当前 ${await currentSourceCount(cdp)}，预期 > ${before}）`);
  };
  if (source.type === 'text') {
    await clickSourceButton(cdp, '复制的文字');
    await poll(cdp, sel => Boolean(document.querySelector(sel)), 'textarea[aria-label="粘贴的文字"]', { timeoutMs: 15000, label: '粘贴文字输入框' });
    await setTextareaValue(cdp, ['textarea[aria-label="粘贴的文字"]'], source.value);
    await clickSourceButton(cdp, '插入', { exact: true });
    await waitMore('粘贴文字导入');
  } else if (source.type === 'url' || source.type === 'youtube') {
    await clickSourceButton(cdp, '网站');
    await poll(cdp, () => Boolean(document.querySelector('textarea[aria-label="输入网址"]')), null, { timeoutMs: 15000, label: '网址输入框' });
    await setTextareaValue(cdp, ['textarea[aria-label="输入网址"]'], source.value);
    await clickSourceButton(cdp, '插入', { exact: true });
    await waitMore('URL 导入');
  } else if (source.type === 'file') {
    await cdp.send('DOM.enable');
    let { root } = await cdp.send('DOM.getDocument', { depth: 1, pierce: true });
    let q = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
    if (!q.nodeId) {
      await clickButton(cdp, '上传', { optional: true });
      await sleep(300);
      ({ root } = await cdp.send('DOM.getDocument', { depth: 1, pierce: true }));
      q = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
    }
    if (!q.nodeId) throw new NotebookPageError('FILE_INPUT_NOT_FOUND', '未找到文件上传 input[type=file]');
    await cdp.send('DOM.setFileInputFiles', { files: [source.value], nodeId: q.nodeId });
    await sleep(500);
    await clickSourceButton(cdp, '插入', { exact: true, optional: true });
    await waitMore('文件导入');
  } else {
    throw new NotebookPageError('INVALID_SOURCE', `未知来源类型：${source.type}`);
  }
  return currentSourceCount(cdp);
}

export async function closeSourceDialogIfOpen(cdp) {
  await pageEval(cdp, () => {
    const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const dlg = [...document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')].filter(vis).pop();
    if (!dlg || !dlg.querySelector('button.source-action-button, .source-action-button')) return false;
    const closeBtn = [...dlg.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || '') === '关闭' || (b.innerText || '').includes('close'));
    if (closeBtn) closeBtn.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
    return true;
  });
  await sleep(600);
}

export async function closeSourceDialogForResearch(cdp) {
  await pageEval(cdp, () => {
    const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    for (const dlg of [...document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')].filter(vis)) {
      if (dlg.querySelector('.source-action-button') || (dlg.innerText || '').includes('拖放文件即可上传')) {
        const closeBtn = [...dlg.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || '') === '关闭' || (b.innerText || '').includes('close'));
        if (closeBtn) closeBtn.click();
        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
      }
    }
    return true;
  });
  await sleep(700);
}

const scopeTextareaSel = 'textarea[aria-label="基于输入的查询发现来源"]';

export async function selectResearchModeInPanel(cdp, modeLabel, { timeoutMs = 15000, intervalMs = 500, menuTimeoutMs = 3000, signal } = {}) {
  // 新建笔记本跳转后 Angular 常晚于标题挂载来源面板：即使桌面三栏无需切 tab，也要轮询等按钮出现。
  const deadline = Date.now() + timeoutMs;
  const menuIntervalMs = Math.min(200, Math.max(5, intervalMs));
  let openedAttempts = 0;
  do {
    throwIfAborted(signal);
    await ensurePanelTab(cdp, ['Sources', '来源']);
    const state = await pageEval(cdp, ({ label }) => {
      const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
      const clean = el => { const c = el.cloneNode(true); c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove()); return (c.innerText || '').trim().replace(/\s+/g, ' '); };
      const scope = document.querySelector('.source-panel') || document;
      const toggles = [...scope.querySelectorAll('button')].filter(el => visible(el) && el.getAttribute('role') !== 'menuitem' && /^(Fast Research|Deep Research)/.test(clean(el)));
      if (toggles.some(el => clean(el) === label || clean(el).startsWith(label + ' '))) return 'already';
      const toggle = toggles.find(el => clean(el).startsWith('Fast Research') || clean(el).startsWith('Deep Research')) || toggles[0];
      if (!toggle) return 'missing';
      toggle.click();
      return 'opened';
    }, { label: modeLabel });
    if (state === 'already') return true;
    if (state === 'missing') {
      if (Date.now() >= deadline) break;
      await sleep(intervalMs);
      continue;
    }
    openedAttempts += 1;
    // 等菜单弹层挂载并校验切换生效，避免固定等待过短导致重复点击把刚打开的菜单关掉。
    const menuDeadline = Date.now() + menuTimeoutMs;
    let picked = false;
    do {
      throwIfAborted(signal);
      picked = await pageEval(cdp, label => {
        const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
        const opts = [...document.querySelectorAll('[role="menuitem"], [role="option"], button.mat-mdc-menu-item')].filter(el => visible(el) && (el.innerText || '').includes(label));
        if (!opts.length) return false;
        opts[0].click();
        return true;
      }, modeLabel);
      if (picked || Date.now() >= menuDeadline) break;
      await sleep(menuIntervalMs);
    } while (Date.now() < menuDeadline);
    if (picked) {
      const verifyDeadline = Date.now() + menuTimeoutMs;
      do {
        throwIfAborted(signal);
        const nowOk = await pageEval(cdp, label => {
          const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
          const clean = el => { const c = el.cloneNode(true); c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove()); return (c.innerText || '').trim().replace(/\s+/g, ' '); };
          const scope = document.querySelector('.source-panel') || document;
          return [...scope.querySelectorAll('button')].some(el => visible(el) && el.getAttribute('role') !== 'menuitem' && clean(el).startsWith(label));
        }, modeLabel);
        if (nowOk) return true;
        if (Date.now() >= verifyDeadline) break;
        await sleep(menuIntervalMs);
      } while (Date.now() < verifyDeadline);
    }
    if (openedAttempts >= 3) {
      throw new NotebookPageError('MODE_OPTION_NOT_FOUND', `切换 ${modeLabel} 模式失败`);
    }
    if (Date.now() < deadline) await sleep(intervalMs);
  } while (Date.now() < deadline);
  if (openedAttempts > 0) throw new NotebookPageError('MODE_OPTION_NOT_FOUND', `切换 ${modeLabel} 模式失败`);
  throw new NotebookPageError('MODE_SELECTOR_NOT_FOUND', '未找到来源面板的 Research 模式下拉按钮');
}

const setScopedResearchQuery = (cdp, topic) => pageEval(cdp, ({ sel, value }) => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const scope = document.querySelector('.source-panel') || document;
  const list = [...scope.querySelectorAll(sel)].filter(visible);
  const el = list[0] || document.querySelector(sel);
  if (!el) return false;
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (setter) setter.call(el, value); else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value === value;
}, { sel: scopeTextareaSel, value: topic });

const clickScopedSubmit = cdp => pageEval(cdp, () => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const scope = document.querySelector('.source-panel') || document;
  const btns = [...scope.querySelectorAll('button, [role="button"]')].filter(el => visible(el) && !el.disabled && (el.innerText || '').includes('arrow_forward'));
  if (!btns.length) return false;
  btns[0].click();
  return true;
}, null);

export async function waitSourcesIndexed(cdp, { timeoutMs = 60000, signal } = {}) {
  // 来源索引未完成前提问会得到“0 个来源”：轮询来源区可见加载转圈，连续两次（间隔 1.5s）无转圈才算稳定。
  const deadline = Date.now() + timeoutMs;
  let quietSince = 0;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const spinning = await pageEval(cdp, () => {
      const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
      const scope = document.querySelector('.source-panel') || document;
      const spins = [...scope.querySelectorAll('mat-spinner, mat-progress-spinner, [class*="loading-spinner"]')].filter(vis);
      const bodyHint = /正在索引来源|正在处理来源|正在导入来源/.test(document.body?.innerText || '');
      return spins.length > 0 || bodyHint;
    }).catch(() => false);
    if (!spinning) {
      if (!quietSince) quietSince = Date.now();
      if (Date.now() - quietSince >= 1500) return true;
    } else quietSince = 0;
    await sleep(1500);
  }
  return false;
}

export async function runFastResearch(cdp, topic, { signal, researchTimeoutMs = 90000, sourceTimeoutMs = 40000 } = {}) {
  throwIfAborted(signal);
  await closeSourceDialogForResearch(cdp);
  await selectResearchModeInPanel(cdp, 'Fast Research', { signal });
  const ok = await setScopedResearchQuery(cdp, topic);
  if (!ok) throw new NotebookPageError('RESEARCH_INPUT_MISSING', '未找到「基于输入的查询发现来源」输入框');
  const before = await currentSourceCount(cdp);
  if (!(await clickScopedSubmit(cdp))) throw new NotebookPageError('BUTTON_NOT_FOUND', '来源面板内找不到 arrow_forward 提交按钮');
  await poll(cdp, hasButtonFn, { text: '导入', exact: true }, { timeoutMs: researchTimeoutMs, intervalMs: 1000, signal, label: 'Fast Research 搜索结果' });
  await clickButton(cdp, '导入', { exact: true });
  const deadline = Date.now() + sourceTimeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    if (await currentSourceCount(cdp) > before) break;
    await sleep(800);
  }
  if (await currentSourceCount(cdp) <= before) throw new NotebookPageError('PAGE_STEP_TIMEOUT', 'Fast Research 导入后来源列表条数未增加');
  await waitSourcesIndexed(cdp, { timeoutMs: 60000, signal });
  return { imported: true, sourceCount: await currentSourceCount(cdp) };
}

const askQuestionPollFn = (prevArg) => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const cleanText = el => {
    if (!el) return '';
    const c = el.cloneNode(true);
    c.querySelectorAll('mat-card-actions, [class*="action-bar"], mat-icon, .material-icons, svg').forEach(x => x.remove());
    c.querySelectorAll('button.citation-marker').forEach(bm => {
      const label = (bm.textContent || '').trim();
      if (!bm.parentNode) return;
      if (label) bm.parentNode.replaceChild(document.createTextNode('[' + label + ']'), bm);
      else bm.remove();
    });
    c.querySelectorAll('button').forEach(b => { if (/保存到笔记|复制摘要/.test(b.innerText || '')) b.remove(); });
    return (c.innerText || '').trim().replace(/^Thoughts\s*(?:expand_more\s*)?/i, '').replace(/^expand_more\s*/i, '').trim();
  };
  const saveCount = [...document.querySelectorAll('button')].filter(b => (b.innerText || '').includes('保存到笔记')).length;
  const answerNodes = [...document.querySelectorAll('.to-user-message-card-content')].filter(visible);
  let answer = null;
  let ownSaveBtn = false;
  if (answerNodes.length) {
    const last = answerNodes[answerNodes.length - 1];
    answer = cleanText(last);
    ownSaveBtn = [...last.querySelectorAll('button')].some(b => (b.innerText || '').includes('保存到笔记'));
  } else {
    // 模拟页或无 mat-card 回退：最后一个非初始摘要的回答块
    const fallback = [...document.querySelectorAll('.to-user-message-inner, .model-response-text, [class*="answer-content"], .message-text-content')].filter(visible);
    const last = fallback[fallback.length - 1];
    if (last) {
      answer = cleanText(last);
      const scope = last.parentElement && last.parentElement.querySelectorAll('.to-user-message-inner').length <= 1 ? last.parentElement : last;
      ownSaveBtn = [...scope.querySelectorAll('button')].some(b => (b.innerText || '').includes('保存到笔记'));
    }
  }
  if (!answer || answer.length < 10) return null;
  const prevAnswer = prevArg?.prevAnswer || null;
  if (prevAnswer && answer === prevAnswer) return null;
  // 追问场景：旧回答的「保存到笔记」按钮或旧「回复已就绪」字样仍在，必须等本轮新保存按钮出现（或计数增加）。
  const baseline = prevArg?.baseline || null;
  const ready = baseline ? (saveCount > baseline.prevSaveCount || ownSaveBtn) : (ownSaveBtn || saveCount > 0);
  if (!ready) return null;
  return { answer, citationCount: document.querySelectorAll('button.citation-marker, [class*="citation"]').length, saveCount };
};

export async function readLatestAnswer(cdp, prevAnswer = null, { prevSaveCount = null } = {}) {
  const baseline = Number.isInteger(prevSaveCount) ? { prevSaveCount } : null;
  return pageEval(cdp, askQuestionPollFn, { prevAnswer, baseline }, 10000);
}

export async function askQuestion(cdp, question, { signal, answerTimeoutMs = 120000, stableMs = 2000 } = {}) {
  throwIfAborted(signal);
  await ensurePanelTab(cdp, ['对话', 'Chat']);
  const prev = await pageEval(cdp, askQuestionPollFn, { prevAnswer: null, baseline: null }).catch(() => null);
  const prevAnswer = prev?.answer || null;
  const prevSaveCount = await pageEval(cdp, () => [...document.querySelectorAll('button')].filter(b => (b.innerText || '').includes('保存到笔记')).length).catch(() => 0);
  const filled = await poll(cdp, q => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const el = document.querySelector('textarea.query-box-input') || document.querySelector('textarea[aria-label="查询框"]');
    if (!el || !visible(el)) return false;
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(el, q); else el.value = q;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === q;
  }, question, { timeoutMs: 30000, intervalMs: 500, signal, label: '查询输入框就绪并填入' });
  if (!filled) throw new NotebookPageError('QUERY_BOX_MISSING', '查询输入框填入失败');
  await pageEval(cdp, () => {
    const el = document.querySelector('textarea.query-box-input') || document.querySelector('textarea[aria-label="查询框"]');
    if (!el) return false;
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    return true;
  });
  await sleep(600);
  const deadline = Date.now() + answerTimeoutMs;
  let lastCandidate = null;
  let stableSince = 0;
  let lastErr = null;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      const got = await readLatestAnswer(cdp, prevAnswer, { prevSaveCount });
      if (got) {
        if (got.answer !== lastCandidate) {
          lastCandidate = got.answer;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= stableMs) {
          return got;
        }
      }
    } catch (error) { lastErr = error; }
    await sleep(800);
  }
  throw new NotebookPageError('PAGE_STEP_TIMEOUT', `Notebook 带引用回复超时（${Math.round(answerTimeoutMs / 1000)} 秒）${lastErr ? '：' + lastErr.message : ''}`);
}

const deepCompletedFn = () => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  const completedBox = [...document.querySelectorAll('.source-discovery-completed-container')].some(el => visible(el) && (el.innerText || '').includes('已完成'));
  if (!completedBox && !(document.body?.innerText || '').includes('Deep Research 深度研究已完成！')) return null;
  const expand = [...document.querySelectorAll('button')].find(el => visible(el) && (el.innerText || '').includes('expand_content'));
  if (!expand) return { ready: true, expanded: false };
  for (const d of document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')) d.setAttribute('data-nb-prior-dialog', '1');
  expand.click();
  return { ready: true, expanded: true };
};

const extractDeepReportFn = () => {
  const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
  // 实测真实正文容器（LABS-TAILWIND-DOC-VIEWER.deep-research-report-text），无导航与按钮杂项
  const direct = [...document.querySelectorAll('.deep-research-report-text')].filter(visible).map(el => (el.innerText || '').trim()).filter(t => t.length > 300).sort((a, b) => b.length - a.length);
  if (direct[0]) return direct[0].slice(0, 120000);
  // 回退：新增报告弹层/正文容器（排除展开前已存在弹层），剥离按钮与图标文本，不回落整页 body
  const clean = el => { const c = el.cloneNode(true); c.querySelectorAll('button, mat-icon, .material-icons, svg, nav').forEach(x => x.remove()); return (c.innerText || '').trim(); };
  const fallback = [...document.querySelectorAll('.deep-research-report-container, [role="dialog"], [class*="report-content"], [class*="report-viewer"]')]
    .filter(el => visible(el) && !el.hasAttribute('data-nb-prior-dialog'))
    .map(el => ({ t: clean(el), pri: el.getAttribute('role') === 'dialog' || (el.className || '').toString().includes('report-content') ? 0 : 1 }))
    .filter(x => x.t.length > 200)
    .sort((a, b) => (a.pri - b.pri) || (b.t.length - a.t.length));
  return fallback[0] ? fallback[0].t.slice(0, 120000) : null;
};

export async function runDeepResearch(cdp, topic, { signal, deepTimeoutMs = 45 * 60 * 1000, reloadMs = 60_000, pollMs = 15000, progressNote = null } = {}) {
  throwIfAborted(signal);
  await closeSourceDialogForResearch(cdp);
  await selectResearchModeInPanel(cdp, 'Deep Research', { signal });
  const ok = await setScopedResearchQuery(cdp, topic);
  if (!ok) throw new NotebookPageError('RESEARCH_INPUT_MISSING', '未找到 Deep Research 搜索输入框');
  if (!(await clickScopedSubmit(cdp))) throw new NotebookPageError('BUTTON_NOT_FOUND', '来源面板内找不到 Deep Research 提交按钮');
  const startedAt = Date.now();
  const deadline = startedAt + deepTimeoutMs;
  let lastReload = Date.now();
  let lastProgressAt = 0;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await assertLoggedIn(cdp);
    const state = await pageEval(cdp, deepCompletedFn);
    if (state?.ready) {
      // 展开前先关掉可能挡路的来源上传弹窗
      await closeSourceDialogForResearch(cdp).catch(() => {});
      await sleep(1000);
      const report = await poll(cdp, extractDeepReportFn, null, { timeoutMs: 60000, intervalMs: 1500, signal, label: 'Deep Research 报告正文读取' });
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

export async function clickStudioTile(cdp, label) {
  await ensurePanelTab(cdp, ['Studio']);
  const viaTile = await pageEval(cdp, tileLabel => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const clean = el => { const c = el.cloneNode(true); c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove()); return (c.innerText || '').trim().replace(/\s+/g, ' '); };
    const tiles = [...document.querySelectorAll('.create-artifact-button-container')].filter(el => visible(el) && clean(el) === tileLabel);
    if (!tiles.length) return false;
    tiles[0].click();
    return true;
  }, label);
  if (!viaTile) await clickButton(cdp, label);
}

export async function runStudioMindmap(cdp, { signal, mindmapTimeoutMs = 20 * 60 * 1000, pollMs = 15000 } = {}) {
  throwIfAborted(signal);
  await clickButton(cdp, '以后再说', { optional: true });
  const readCards = () => pageEval(cdp, () => {
    const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    return [...document.querySelectorAll('artifact-library-item')].filter(vis).map(el => {
      const c = el.cloneNode(true);
      c.querySelectorAll('mat-icon, .material-icons, svg, button').forEach(x => x.remove());
      return { title: (el.querySelector('.artifact-title')?.textContent || '').trim(), text: (c.innerText || '').trim().replace(/\s+/g, ' ') };
    });
  }).catch(() => []);
  const beforeTitles = (await readCards()).filter(c => c.text.includes('思维导图')).map(c => c.title);

  await clickStudioTile(cdp, '思维导图');
  await poll(cdp, hasButtonFn, { text: '立即生成', exact: true }, { timeoutMs: 20000, intervalMs: 500, signal, label: '思维导图生成弹层' });
  await pageEval(cdp, () => {
    const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const dlgs = [...document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')].filter(d => vis(d) && (d.innerText || '').includes('立即生成'));
    const scope = dlgs[dlgs.length - 1] || document;
    const btn = [...scope.querySelectorAll('button')].filter(b => vis(b) && !b.disabled).find(b => (b.innerText || '').trim() === '立即生成');
    if (btn) btn.click();
    return true;
  });
  await clickButton(cdp, '以后再说', { optional: true });

  const startedAt = Date.now();
  const deadline = startedAt + mindmapTimeoutMs;
  let card = null;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await assertLoggedIn(cdp);
    const running = await pageEval(cdp, () => (document.body?.innerText || '').includes('正在生成思维导图')).catch(() => false);
    if (!running) {
      const items = await readCards();
      const realHit = items.find(c => c.text.includes('思维导图') && c.text.includes('个来源') && (!c.title || !beforeTitles.includes(c.title)));
      const fallbackHit = !items.length ? await pageEval(cdp, () => {
        const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
        const el = [...document.querySelectorAll('[class*="card"]')].filter(e => vis(e) && /思维导图|导图/.test(e.innerText || '') && /未读/.test(e.innerText || ''))[0];
        return el ? { title: (el.querySelector('strong')?.textContent || el.innerText || '').trim().slice(0, 60), text: (el.innerText || '').trim().replace(/\s+/g, ' ') } : null;
      }, null).catch(() => null) : null;
      if (realHit || fallbackHit) { card = realHit || fallbackHit; break; }
    }
    await sleep(pollMs);
  }
  if (!card) throw new NotebookPageError('PAGE_STEP_TIMEOUT', 'Studio 思维导图等待完成卡片超时，可在原笔记本 Studio 区稍后查看。');
  const nodes = await pageEval(cdp, () => [...new Set([...document.querySelectorAll('svg text')].map(el => (el.textContent || '').trim()).filter(Boolean))].slice(0, 40)).catch(() => []);
  const summary = `Studio 思维导图已生成：《${card.title || '思维导图'}》${card.text ? '（' + card.text.slice(0, 140) + '）' : ''}${nodes.length ? '\n核心节点：' + nodes.slice(0, 25).join(' / ') : ''}`;
  return { summaryText: summary, markdown: `# Studio 思维导图：${card.title || '思维导图'}\n\n${summary}\n\n可在原笔记本右侧 Studio 面板中查看完整可交互导图。`, durationMs: Date.now() - startedAt };
}

export async function openAndExtractStudioReport(cdp, { anchors = STUDIO_REPORT_ANCHORS, targetTitle = '', signal } = {}) {
  // 已打开查看器时直接读正文；否则按标题或最新卡片点击真实的覆盖按钮打开。
  const hasBody = await pageEval(cdp, sel => { const el = document.querySelector(sel); return Boolean(el && el.innerText && el.innerText.trim().length > 200); }, anchors.viewerBodySelector).catch(() => false);
  if (!hasBody) {
    const clicked = await pageEval(cdp, cfg => {
      const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
      const cards = [...document.querySelectorAll(cfg.cardSelector)].filter(vis);
      let card = null;
      if (cfg.targetTitle) card = cards.find(c => (c.querySelector(cfg.titleSelector)?.textContent || '').trim() === cfg.targetTitle) || null;
      card = card || cards[0] || null;
      const btn = card?.querySelector(cfg.openButtonSelector) || card?.querySelector('button');
      if (!btn) return false;
      btn.click();
      return true;
    }, { ...anchors, targetTitle });
    if (!clicked) throw new NotebookPageError('REPORT_CARD_OPEN_FAILED', '未找到可点击的 Studio 报告卡片打开按钮');
  }
  const body = await poll(cdp, sel => {
    const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const el = document.querySelector(sel);
    if (!el || !vis(el)) return null;
    const t = (el.innerText || '').trim();
    return t.length > 200 ? t : null;
  }, anchors.viewerBodySelector, { timeoutMs: 30000, intervalMs: 800, signal, label: 'Studio 报告正文视图加载' });
  // 读完关闭查看器，避免遮挡下一次 Studio 操作
  await pageEval(cdp, sel => { document.querySelector(sel)?.click(); return true; }, anchors.viewerCloseSelector).catch(() => {});
  return body;
}

export async function studioReport(cdp, { signal, notebookUrl, baseUrl = DEFAULT_BASE_URL, anchors = STUDIO_REPORT_ANCHORS, reportTimeoutMs = 15 * 60 * 1000, pollMs = 10000 } = {}) {
  if (!anchors?.calibrated) {
    throw new PolicyError('STUDIO_REPORT_CALIBRATION_REQUIRED', 'Studio 研究报告尚未完成首次真实页面小样本标定，不会盲猜生成按钮或完成标志。');
  }
  throwIfAborted(signal);
  await clickButton(cdp, '以后再说', { optional: true });
  await pageEval(cdp, () => {
    for (const el of document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')) el.setAttribute('data-nb-prior-dialog', '1');
    return true;
  });
  const readCards = () => cdp.evaluate(`(() => {
    const vis = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    return [...document.querySelectorAll(${JSON.stringify(anchors.cardSelector)})].filter(vis).map(el => ({
      title: (el.querySelector(${JSON.stringify(anchors.titleSelector)})?.textContent || '').trim(),
      text: (el.innerText || '').trim(),
    }));
  })()`);
  const beforeCards = await readCards().catch(() => []);
  const beforeTitles = beforeCards.map(c => c.title).filter(Boolean);
  const beforeCount = beforeCards.length;

  const entryDeadline = Date.now() + 25000;
  let entryOk = false;
  while (Date.now() < entryDeadline && !entryOk) {
    throwIfAborted(signal);
    await clickStudioTile(cdp, '报告').then(() => { entryOk = true; }).catch(() => {});
    if (!entryOk) await sleep(800);
  }
  if (!entryOk) throw new NotebookPageError('BUTTON_NOT_FOUND', '找不到 Studio 区「报告」入口');
  await sleep(1000);
  const confirmClicked = await pageEval(cdp, cfg => {
    const visible = el => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
    const clean = el => { const c = el.cloneNode(true); c.querySelectorAll('mat-icon, .material-icons, svg').forEach(x => x.remove()); return (c.innerText || '').trim().replace(/\s+/g, ' '); };
    const allDlgs = [...document.querySelectorAll('mat-mdc-dialog-container, [role="dialog"]')].filter(visible);
    const titled = cfg.dialogTitle ? allDlgs.filter(d => (d.innerText || '').includes(cfg.dialogTitle)) : allDlgs;
    const matchingDlgs = titled.filter(d => cfg.confirmButtonTexts.some(text => (d.innerText || '').includes(text)));
    const scopeBtns = matchingDlgs.length ? matchingDlgs.flatMap(d => [...d.querySelectorAll('button, [role="button"]')]) : [...document.querySelectorAll('button, [role="button"]')];
    for (const text of cfg.confirmButtonTexts) {
      const btn = scopeBtns.filter(b => visible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true').find(b => clean(b) === text || (b.innerText || '').trim() === text);
      if (btn) { btn.click(); return text; }
    }
    return null;
  }, { confirmButtonTexts: anchors.confirmButtonTexts, dialogTitle: anchors.dialogTitle || '' });
  if (!confirmClicked) throw new NotebookPageError('REPORT_CONFIRM_MISSING', '未找到标定过的 Studio 报告生成确认按钮');
  await clickButton(cdp, '以后再说', { optional: true });

  const startedAt = Date.now();
  const readySubstrings = anchors.cardReadySubstrings || [];
  const deadline = startedAt + reportTimeoutMs;
  let targetTitle = '';
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await assertLoggedIn(cdp);
    const cards = await readCards().catch(() => []);
    // 优先新标题卡片，其次卡片总数增加时库顶第一张（Notebook Studio 新产物置顶）
    const freshByTitle = cards.find(c => c.title && !beforeTitles.includes(c.title) && readySubstrings.every(m => c.text.includes(m)));
    const grownFirst = !freshByTitle && cards.length > beforeCount && cards[0] && readySubstrings.every(m => cards[0].text.includes(m)) ? cards[0] : null;
    const hit = freshByTitle || grownFirst;
    if (hit) { targetTitle = hit.title; break; }
    await sleep(pollMs);
  }
  if (!targetTitle) throw new NotebookPageError('PAGE_STEP_TIMEOUT', `Studio 研究报告等待超过上限（${Math.round(reportTimeoutMs / 1000)} 秒），可稍后打开原笔记本查看。`);
  const report = await openAndExtractStudioReport(cdp, { anchors, targetTitle, signal });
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

export function createPageJobRunner(browserManager, { baseUrl = DEFAULT_BASE_URL, timeouts = {}, studioReportAnchors = STUDIO_REPORT_ANCHORS, onNotebookUrl = null } = {}) {
  const t = {
    sourceIndexMs: 6000,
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
        if (onNotebookUrl) { try { onNotebookUrl(job.jobId, notebookUrl); } catch { /* 忽略回填失败 */ } }
        if (capability === 'studioMindmap') {
          const r = await runStudioMindmap(cdp, { signal, mindmapTimeoutMs: t.mindmapTimeoutMs, pollMs: t.longPollMs });
          return { ...r, summaryText: `${r.summaryText}\n\n原笔记本：${notebookUrl}`, notebookUrl };
        }
        const r = await studioReport(cdp, { signal, notebookUrl, baseUrl, anchors: studioReportAnchors, reportTimeoutMs: t.mindmapTimeoutMs });
        return { ...r, notebookUrl };
      }

      const derivedTitle = (p.topic ? p.topic.slice(0, 40) : '') || (p.question ? p.question.slice(0, 30) : '');
      const explicitTitle = p.title ? String(p.title) : '';
      const headingTitle = explicitTitle || derivedTitle;
      const opened = await openNotebook(cdp, { notebookUrl: p.notebookUrl || null, title: explicitTitle, autoTitle: derivedTitle, baseUrl, signal });
      const notebookUrl = opened.notebookUrl;
      if (onNotebookUrl) { try { onNotebookUrl(job.jobId, notebookUrl); } catch { /* 忽略回填失败 */ } }

      if (capability === 'sourceQa') {
        for (const source of p.sources || []) {
          throwIfAborted(signal);
          await addSource(cdp, source, { signal, sourceTimeoutMs: t.sourceTimeoutMs });
          if (t.sourceIndexMs > 0) await sleep(t.sourceIndexMs);
        }
        const question = p.question || '请基于全部来源整理带引用的中文核心要点。';
        const { answer, citationCount } = await askQuestion(cdp, question, { signal, answerTimeoutMs: t.answerTimeoutMs });
        const markdown = `# ${headingTitle || 'NotebookLM 来源问答'}\n\n${answer}\n\n---\n引用来源标记数：${citationCount}\n原笔记本：${notebookUrl}\n`;
        return { summaryText: `${makeSummary(answer, 3200)}\n\n原笔记本：${notebookUrl}`, markdown, notebookUrl };
      }

      if (capability === 'fastResearch') {
        const topic = String(p.topic || '').trim();
        await runFastResearch(cdp, topic, { signal, researchTimeoutMs: t.researchTimeoutMs, sourceTimeoutMs: t.sourceTimeoutMs });
        await waitSourcesIndexed(cdp, { timeoutMs: 45000, signal });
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
