// 网页控制台双语守门：
// 1) public/*.mjs 中含中文的字面量必须接入 t()（或位于 i18nTable(...) 文案表内、或行内注明 i18n-key / i18n-ignore）；
// 2) 所有接入的文案键在英文词典里都有译文，译文不含中文、占位符一致；
// 3) index.html 的静态中文文案都有译文（运行时由 translateDom 切换）；
// 4) 模块顶层不调用 t()（否则切换语言后文案不会更新）；
// 5) 默认中文且逐字不变，语言选择持久化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { scanLiterals, CJK, HAN, lineOf, isTranslatedCall } from './i18n-literals.mjs';
import { literalFingerprint } from './i18n-scope-baseline.mjs';

const publicDir = new URL('../public/', import.meta.url);
const read = name => readFileSync(new URL(name, publicDir), 'utf8');
const moduleFiles = readdirSync(publicDir).filter(name => name.endsWith('.mjs') && !name.startsWith('i18n'));
const { EN } = await import('../public/i18n-en.mjs');
const cook = raw => new Function(`return ${raw};`)();
const scopeBaseline = JSON.parse(readFileSync(new URL('./fixtures/i18n-scope-baseline.json', import.meta.url), 'utf8'));
const scopeFingerprints = new Set(scopeBaseline.map(entry => entry.fingerprint));

test('i18n：范围外基线只匹配原文件中未变更的具体字面量', () => {
  const src = "const a = '中文'; const b = '英文';";
  const literal = scanLiterals(src)[0];
  const original = literalFingerprint('harmony-session.mjs', src, literal);
  assert.notEqual(original, literalFingerprint('views.mjs', src, literal));
  assert.notEqual(original, literalFingerprint('harmony-session.mjs', src.replace('中文', '修改'), literal));
  assert.notEqual(original, literalFingerprint('harmony-session.mjs', src.replace('const a', 'const c'), literal));
  assert.equal(scopeFingerprints.size, scopeBaseline.length);
});

test('i18n：英文词典不含重复键', () => {
  const src = readFileSync(new URL('../mobile/src/core/i18n-en.mjs', import.meta.url), 'utf8');
  const keys = scanLiterals(src).filter(lit => lit.kind === 'string' && /^\s*:/.test(src.slice(lit.end))).map(lit => lit.value);
  assert.deepEqual(keys.filter((key, index) => keys.indexOf(key) !== index), []);
});

test('i18n：移动端控制台列表状态文案都有英文译文', () => {
  const missing = [];
  const checked = [];
  for (const name of ['app.mjs', 'pages/settings.mjs']) {
    const src = readFileSync(new URL(`../mobile/app/www/${name}`, import.meta.url), 'utf8');
    for (const lit of scanLiterals(src)) {
      if (lit.kind !== 'string' || !/(?:currentHint|otherHint)\s*[:=]\s*$/.test(src.slice(Math.max(0, lit.start - 60), lit.start))) continue;
      checked.push(lit.value);
      if (!Object.hasOwn(EN, lit.value)) missing.push(`${name}:${lineOf(src, lit.start)} ${lit.value}`);
    }
  }
  assert.ok(checked.includes('当前 · 连不上'));
  assert.deepEqual(missing, []);
});

test('i18n：移动端绑定状态文案都有英文译文', () => {
  const src = readFileSync(new URL('../mobile/app/www/app.mjs', import.meta.url), 'utf8');
  const keys = scanLiterals(src).filter(lit => lit.kind === 'string' && /\bfixedBindMessage\(\s*$/.test(src.slice(Math.max(0, lit.start - 32), lit.start))).map(lit => lit.value);
  assert.ok(keys.includes('请输入 6 位对位码'));
  assert.deepEqual(keys.filter(key => !Object.hasOwn(EN, key)), []);
});

test('i18n：移动端下拉刷新标签都有英文译文', () => {
  const src = readFileSync(new URL('../mobile/app/www/app.mjs', import.meta.url), 'utf8');
  const table = src.match(/const PULL_REFRESH_TAB_LABELS = Object\.freeze\(\{([\s\S]*?)\}\)/)?.[1];
  assert.ok(table);
  const keys = scanLiterals(table).filter(lit => lit.kind === 'string' && CJK.test(lit.value)).map(lit => lit.value);
  assert.ok(keys.includes('总览'));
  assert.deepEqual(keys.filter(key => !Object.hasOwn(EN, key)), []);
});

test('i18n：移动端扫码状态文案都有英文译文', async () => {
  const { SCAN_MESSAGES } = await import('../mobile/app/www/scan.mjs');
  const { NATIVE_SCAN_MESSAGES } = await import('../mobile/app/www/native-scan.mjs');
  const messages = [...Object.values(SCAN_MESSAGES), ...Object.values(NATIVE_SCAN_MESSAGES)];
  assert.ok(messages.length > 0);
  assert.deepEqual(messages.filter(message => !Object.hasOwn(EN, message)), []);
});

function tableRanges(src) {
  const ranges = [];
  const lits = scanLiterals(src);
  const inLiteral = pos => lits.some(l => pos >= l.start && pos < l.end);
  for (const match of src.matchAll(/\bi18nTable\(/g)) {
    if (inLiteral(match.index) || /function\s+$/.test(src.slice(Math.max(0, match.index - 10), match.index))) continue;
    let depth = 0; let k = match.index + 'i18nTable'.length;
    for (; k < src.length; k++) {
      const lit = lits.find(l => l.start === k);
      if (lit) { k = lit.end - 1; continue; }
      if (src[k] === '(') depth++;
      else if (src[k] === ')') { depth--; if (!depth) break; }
    }
    ranges.push([match.index, k]);
  }
  return ranges;
}

function collect(overrides = new Map()) {
  const violations = []; const keys = new Map(); const matchedScope = new Set();
  for (const file of moduleFiles) {
    const src = overrides.get(file) ?? read(file);
    const lines = src.split('\n');
    const ranges = tableRanges(src);
    for (const lit of scanLiterals(src)) {
      const text = lit.kind === 'string' ? lit.value : lit.quasis.map(q => q.text).join('');
      if (!CJK.test(text)) continue;
      const line = lineOf(src, lit.start);
      const where = `${file}:${line}`;
      const marker = /\/\/\s*i18n-(key|ignore)\b/.exec(lines[line - 1]) || /\/\/\s*i18n-(key|ignore)\b/.exec(lines[line - 2] || '');
      if (marker?.[1] === 'ignore') continue;
      const fingerprint = literalFingerprint(file, src, lit);
      if (scopeFingerprints.has(fingerprint)) { matchedScope.add(fingerprint); continue; }
      if (lit.kind === 'template') { violations.push(`${where} 模板字面量含中文，应改为 t('… {0} …', 参数)`); continue; }
      const value = cook(src.slice(lit.start, lit.end));
      if (isTranslatedCall(src, lit) || marker || ranges.some(([s, e]) => lit.start > s && lit.end < e)) keys.set(value, where);
      else violations.push(`${where} 未接入双语：${src.slice(lit.start, lit.end).slice(0, 60)}`);
    }
  }
  return { violations, keys, matchedScope };
}

test('i18n：共享文件的新文案和范围外文本变更仍被守门发现', () => {
  const name = 'harmony-dag.mjs';
  const src = read(name);
  const changed = src.replace("'‹ 返回 DAG'", "'‹ 返回任务'") + "\nconst webNew = '网页新增文案';\n";
  assert.notEqual(changed, src);
  const { violations } = collect(new Map([[name, changed]]));
  assert.ok(violations.some(entry => entry.includes('‹ 返回任务')));
  assert.ok(violations.some(entry => entry.includes('网页新增文案')));
});

test('i18n：public 模块里含中文的界面字面量都接入了 t() / i18nTable', () => {
  const { violations, matchedScope } = collect();
  assert.deepEqual(violations, []);
  assert.equal(matchedScope.size, scopeFingerprints.size, '范围外基线含未使用的条目，须核对并删除');
});

test('i18n：每个文案键都有英文译文，译文不含中文且占位符一致', () => {
  const { keys } = collect();
  const missing = [...keys].filter(([key]) => !Object.hasOwn(EN, key)).map(([key, where]) => `${where} ${key}`);
  assert.deepEqual(missing, [], '缺英文译文');
  const bad = [];
  const holders = text => [...text.matchAll(/\{(\d+|kind)\}/g)].map(m => m[0]).sort().join(',');
  for (const [zh, en] of Object.entries(EN)) {
    if (typeof en !== 'string' || !en.trim() && zh.trim()) bad.push(`${zh} → 空译文`);
    else if (HAN.test(en)) bad.push(`${zh} → 译文含中文：${en}`);
    else if (holders(zh) !== holders(en)) bad.push(`${zh} → 占位符不一致：${en}`);
  }
  assert.deepEqual(bad, []);
});

test('i18n：桌面与移动端已接入的文案键都有英文译文', () => {
  const missing = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      if (entry.isDirectory()) { visit(file); continue; }
      if (!entry.name.endsWith('.mjs')) continue;
      const src = readFileSync(file, 'utf8');
      for (const lit of scanLiterals(src)) {
        if (lit.kind !== 'string' || !isTranslatedCall(src, lit)) continue;
        const value = cook(src.slice(lit.start, lit.end));
        if (!Object.hasOwn(EN, value)) missing.push(`${file.pathname}:${lineOf(src, lit.start)} ${value}`);
      }
    }
  }
  visit(new URL('../desktop/src/', import.meta.url));
  visit(new URL('../mobile/app/www/', import.meta.url));
  assert.deepEqual(missing, []);
});

test('i18n：移动端核心页面的动态文案键都有英文译文', () => {
  const src = readFileSync(new URL('../mobile/app/www/pages/core.mjs', import.meta.url), 'utf8');
  const keys = scanLiterals(src)
    .filter(lit => lit.kind === 'string' && /\blocalizedCoreText\(\s*$/.test(src.slice(Math.max(0, lit.start - 40), lit.start)))
    .map(lit => lit.value);
  assert.ok(keys.length >= 8);
  assert.deepEqual(keys.filter(key => !Object.hasOwn(EN, key)), []);
});

test('i18n：移动端费用格式化文案键都有英文译文', () => {
  const missing = [];
  for (const name of ['billing.mjs', 'pages.mjs']) {
    const src = readFileSync(new URL(`../mobile/src/core/${name}`, import.meta.url), 'utf8');
    for (const lit of scanLiterals(src)) {
      if (lit.kind !== 'string' || !/\btranslate\(\s*$/.test(src.slice(Math.max(0, lit.start - 30), lit.start))) continue;
      if (!Object.hasOwn(EN, lit.value)) missing.push(`${name}: ${lit.value}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('i18n：移动端会话写通道的本地文案键都有英文译文', () => {
  const src = readFileSync(new URL('../mobile/src/features/sessions/browser.mjs', import.meta.url), 'utf8');
  const keys = scanLiterals(src)
    .filter(lit => lit.kind === 'string' && /\btranslate\(\s*$/.test(src.slice(Math.max(0, lit.start - 30), lit.start)))
    .map(lit => lit.value);
  assert.ok(keys.length >= 4);
  assert.deepEqual(keys.filter(key => !Object.hasOwn(EN, key)), []);
});

test('i18n：桌面预加载层的绑定提示都有英文译文', () => {
  const src = readFileSync(new URL('../desktop/src/preload.mjs', import.meta.url), 'utf8');
  const missing = [];
  let checked = 0;
  for (const lit of scanLiterals(src)) {
    if (lit.kind !== 'string') continue;
    const prefix = src.slice(Math.max(0, lit.start - 120), lit.start);
    if (!/setLocalizedLine\(\s*[\w.]+\s*,\s*$/.test(prefix)) continue;
    checked += 1;
    const key = cook(src.slice(lit.start, lit.end));
    if (!Object.hasOwn(EN, key)) missing.push(key);
  }
  assert.ok(checked > 0);
  assert.deepEqual(missing, []);
});

function htmlInterfaceTexts(html) {
  const texts = new Set();
  const tokens = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<[^>]*>|[^<]+/gi;
  for (const match of html.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith('<!--') || match[1]) continue;
    if (token.startsWith('<')) {
      for (const [, value] of token.matchAll(/\s(?:placeholder|title|aria-label|alt)="([^"]*)"/g)) {
        if (HAN.test(value)) texts.add(value.trim());
      }
    } else if (HAN.test(token)) texts.add(token.trim());
  }
  return texts;
}

test('i18n：HTML 文案扫描排除注释和脚本但保留文本与属性', () => {
  const html = '<!-- 隐藏注释 --><script>const x = "脚本文字";</script><div title="标题">内容</div>';
  assert.deepEqual([...htmlInterfaceTexts(html)].sort(), ['内容', '标题']);
});

test('i18n：移动端 DAG 固定状态、空态与节点详情哨兵均有英文译文', async () => {
  const dagPage = await import('../mobile/app/www/pages/dag.mjs');
  const { buildDagRingView, RING_MISSING_REASON, RING_NO_TASKS_REASON, RING_ONLY_ARCHIVED_REASON } = await import('../mobile/src/features/dag-ring/index.mjs');
  const allFixed = [
    ...dagPage.DAG_FIXED_STATUS_LABELS,
    ...dagPage.DAG_FIXED_EMPTY_REASONS,
    ...dagPage.DAG_FIXED_AGENT_SENTINELS,
    ...dagPage.DAG_FIXED_MODEL_SENTINELS,
    ...dagPage.DAG_FIXED_USAGE_SENTINELS,
    ...dagPage.DAG_FIXED_GATE_TEXTS,
  ];
  assert.deepEqual(allFixed.filter(key => !Object.hasOwn(EN, key)), []);
  const archivedOnly = buildDagRingView({
    available: { 'dag-runs': true },
    errors: {},
    dagRuns: [{ runId: 'r1', project: '/p', planId: 'plan', status: 'done', mobileSummary: { runId: 'r1', project: '/p', planId: 'plan', status: 'done', ring: { ring: { percent: 100 }, summary: {}, waves: [], nodes: [] } } }],
  });
  for (const reason of [RING_MISSING_REASON, RING_NO_TASKS_REASON, RING_ONLY_ARCHIVED_REASON, archivedOnly.rings.reason]) {
    assert.ok(dagPage.DAG_FIXED_EMPTY_REASONS.includes(reason), `missing empty reason: ${reason}`);
  }
  const i18n = await import('../mobile/src/core/i18n.mjs');
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    i18n.setLang('en');
    assert.equal(dagPage.localizeDagNodeAgent('待派发'), 'Pending dispatch');
    assert.equal(dagPage.localizeDagNodeAgent('codex'), 'codex');
    assert.equal(dagPage.localizeDagNodeModel('模型待选择'), 'Model pending');
    assert.equal(dagPage.localizeDagNodeModel('GPT 5 Codex（实采）'), 'GPT 5 Codex (observed)');
    assert.equal(dagPage.localizeDagNodeSummary('产出契约：Example output'), 'Output contract: Example output');
    assert.equal(dagPage.localizeDagNodeSummary('暂无任务摘要'), 'No task summary yet');
    assert.equal(dagPage.localizeDagNodeSummary('阻塞：用户自定义阻塞'), 'Blocked: 用户自定义阻塞');
    assert.equal(dagPage.localizeDagNodeSummary('等待人工决策：开发中'), 'Awaiting manual decision: 开发中');
    assert.equal(
      dagPage.localizeDagNodeSummary('调度处理中：连续返工达上限已暂停（待项目调度会话整理审阅意见并换打法续跑）｜警示：越界：foo.js；设计证据：missing'),
      'Scheduling in progress: Paused after hitting the consecutive rework limit (pending project scheduling session review and a new approach) | Warning: Out of scope: foo.js; Design evidence: missing',
    );
    assert.equal(dagPage.localizeDagNodeSummary('等待到期（已约自动复活 2027-01-10）：用户原因'), 'Waiting until due (auto-revive scheduled 2027-01-10) : 用户原因');
    assert.equal(dagPage.localizeDagNodeSummary('用户自定义摘要'), '用户自定义摘要');
  } finally {
    i18n.setLang('zh');
    globalThis.localStorage = previous;
  }
});

test('i18n：三端静态 HTML 的中文文案都有英文译文', () => {
  const files = [
    ['public/index.html', read('index.html')],
    ['mobile/app/www/index.html', readFileSync(new URL('../mobile/app/www/index.html', import.meta.url), 'utf8')],
    ['desktop/src/shell.html', readFileSync(new URL('../desktop/src/shell.html', import.meta.url), 'utf8')],
  ];
  const missing = [];
  for (const [name, html] of files) {
    const texts = htmlInterfaceTexts(html);
    texts.delete('中文'); texts.delete('界面语言 / Language');
    for (const text of texts) if (!Object.hasOwn(EN, text)) missing.push(`${name}: ${text}`);
  }
  assert.deepEqual(missing, []);
});

test('i18n：顶栏有语言切换控件（中文 / English）', () => {
  const html = read('index.html');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /id="lang-switch"[^>]*role="group"/);
  assert.match(header, /data-lang="zh"[^>]*>中文<\/button>/);
  assert.match(header, /data-lang="en"[^>]*>EN<\/button>/);
});

test('i18n：模块顶层不调用 t()（切换语言后文案须能更新）', async () => {
  const { i18nTrace } = await import('../public/i18n.mjs');
  i18nTrace.calls = [];
  const offenders = [];
  const nodeSafe = ['admin-platform-models', 'archive-view', 'dag-authorize', 'dag-model', 'dag-views', 'dispatch-prompt', 'format', 'progress-view', 'rule-form', 'service-restart', 'session-limit', 'status-sections', 'update-check', 'views', 'voice-input', 'voice-ui'];
  for (const name of nodeSafe) {
    const before = i18nTrace.calls.length;
    await import(`../public/${name}.mjs`);
    const calls = i18nTrace.calls.slice(before);
    if (calls.length) offenders.push(`${name}: ${calls.slice(0, 3).join(' | ')}`);
  }
  i18nTrace.calls = null;
  assert.deepEqual(offenders, []);
});

test('i18n：存储不可写时保留中文且不抛错', async () => {
  const i18n = await import('../public/i18n.mjs');
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() { throw new Error('storage blocked'); } };
  try {
    assert.equal(i18n.getLang(), 'zh');
    assert.equal(i18n.setLang('en'), 'zh');
    assert.equal(i18n.getLang(), 'zh');
  } finally { globalThis.localStorage = previous; }
});

test('i18n：连接状态随语言切换重绘', async () => {
  const { setLang } = await import('../public/i18n.mjs');
  const { createConnectionState, isNoResponseMessage } = await import('../public/connection-state.mjs');
  const storage = globalThis.localStorage;
  const doc = globalThis.document;
  globalThis.localStorage = { setItem() {} };
  const node = { replaceChildren(...children) { this.text = children.map(child => child.textContent).join(''); } };
  globalThis.document = { getElementById: () => node, createElement: () => ({}), createTextNode: text => ({ textContent: text }), querySelector: () => null, documentElement: {}, body: null };
  try {
    const state = createConnectionState({ replace() {}, showErrorNotice() {} });
    state.markConnected({ delayed: true });
    setLang('en');
    assert.equal(isNoResponseMessage('Request timed out. Please retry.'), true);
    assert.equal(isNoResponseMessage('Request failed (503)'), true);
    state.refreshLanguage();
    assert.match(node.text, /Data update delayed/);
    setLang('zh');
    state.refreshLanguage();
    assert.match(node.text, /数据更新延迟/);
  } finally { globalThis.document = doc; globalThis.localStorage = storage; }
});

test('i18n：管理后台分档预览翻译固定文案并保留平台名', async () => {
  const i18n = await import('../public/i18n.mjs');
  const { previewLines } = await import('../public/admin-platform-models.mjs');
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    const data = { platforms: [{ id: 'p', name: '用户平台' }] };
    const draft = { enabled: true, platforms: { p: { light: 'm', heavy: 'h' } }, roles: { dev: { primary: 'p', fallback: 'p' }, review: { primary: 'p' }, coord: { primary: 'p' } }, sessions: { coord: { tier: 'light' }, design: { platform: 'p', tier: 'xhigh' }, normal: { platform: 'p', tier: 'light' } } };
    i18n.setLang('en');
    assert.match(previewLines(data, draft)[0], /^Small node development → 用户平台/);
    assert.match(previewLines(data, draft)[2], /expert tier not configured/);
    i18n.setLang('zh');
    assert.match(previewLines(data, draft)[0], /^小节点开发 → 用户平台/);
  } finally { globalThis.localStorage = previous; }
});

test('i18n：源码体检的网页提示随语言切换，鸿蒙提示保持原文', async () => {
  const i18n = await import('../public/i18n.mjs');
  const { sourceAuditStartedToast } = await import('../public/harmony-dag.mjs');
  const previous = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  try {
    i18n.setLang('en');
    assert.match(sourceAuditStartedToast(false), /Source audit/);
    assert.match(sourceAuditStartedToast(true), /已启动后台源码优化体检/);
  } finally { i18n.setLang('zh'); globalThis.localStorage = previous; }
});

test('i18n：默认中文逐字原样；切到英文后翻译并持久化，切回中文还原', async () => {
  const store = new Map();
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) };
  try {
    const i18n = await import('../public/i18n.mjs');
    const { statusLabel, formatModel } = await import('../public/format.mjs');
    assert.equal(i18n.getLang(), 'zh');
    assert.equal(i18n.t('总览'), '总览');
    assert.equal(i18n.t('当前上限 {0} 个', 3), '当前上限 3 个');
    assert.equal(statusLabel('done'), '已完成');
    i18n.setLang('en');
    assert.equal(store.get(i18n.LANG_STORAGE_KEY), 'en');
    assert.equal(i18n.t('总览'), EN['总览']);
    assert.equal(statusLabel('done'), EN['已完成']);
    assert.equal(formatModel('未配置'), EN['未配置']);
    assert.equal(formatModel(EN['未配置']), EN['未配置']);
    assert.equal(i18n.t('不在词典里的原文'), '不在词典里的原文');
    i18n.setLang('zh');
    assert.equal(store.get(i18n.LANG_STORAGE_KEY), 'zh');
    assert.equal(statusLabel('done'), '已完成');
    assert.equal(formatModel(EN['未配置']), '未配置');
  } finally {
    globalThis.localStorage = previous;
  }
});

// 极简假 DOM：只实现 translateDom / setLang 用到的接口（浏览器回归见 test/browser-i18n.spec.mjs）。
class FakeText { constructor(data) { this.nodeType = 3; this.data = data; } }
class FakeElement {
  constructor(tagName, attrs = {}, children = []) {
    this.nodeType = 1; this.tagName = tagName; this.attrs = { ...attrs }; this.parent = null;
    this.childNodes = children.map(child => (typeof child === 'string' ? new FakeText(child) : child));
    for (const child of this.childNodes) child.parent = this;
  }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  querySelectorAll() { const out = []; const walk = node => { for (const child of node.childNodes) if (child.nodeType === 1) { out.push(child); walk(child); } }; walk(this); return out; }
  closest(selector) { const name = selector.slice(1, -1); for (let node = this; node; node = node.parent) if (node.nodeType === 1 && Object.hasOwn(node.attrs, name)) return node; return null; }
}

test('i18n：静态页面（index.html 文案）随切换在中英间来回替换，跳过双语控件与非词典文本', async () => {
  const i18n = await import('../public/i18n.mjs');
  const nav = new FakeElement('BUTTON', {}, ['总览']);
  const tab = new FakeElement('BUTTON', {}, ['普通 ', new FakeElement('SPAN', {}, ['0'])]);
  const search = new FakeElement('INPUT', { placeholder: '搜索会话', 'aria-label': '搜索会话' });
  const textarea = new FakeElement('TEXTAREA', { placeholder: '搜索会话' }, ['总览']);
  const langSwitch = new FakeElement('LABEL', { 'data-i18n-skip': '', title: '界面语言 / Language' }, [new FakeElement('OPTION', {}, ['中文'])]);
  const userText = new FakeElement('P', {}, ['用户自己写的内容']);
  const body = new FakeElement('BODY', {}, [nav, tab, search, textarea, langSwitch, userText]);
  const previous = globalThis.document;
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  globalThis.document = { documentElement: { lang: 'zh-CN' }, body };
  try {
    i18n.initI18n();
    const laterUserText = new FakeElement('P', {}, ['总览']);
    laterUserText.parent = body;
    body.childNodes.push(laterUserText);
    i18n.setLang('en');
    assert.equal(document.documentElement.lang, 'en');
    assert.equal(nav.childNodes[0].data, EN['总览']);
    assert.equal(tab.childNodes[0].data, `${EN['普通']} `, '保留文本两侧空白');
    assert.equal(search.getAttribute('placeholder'), EN['搜索会话']);
    assert.equal(search.getAttribute('aria-label'), EN['搜索会话']);
    assert.equal(textarea.getAttribute('placeholder'), EN['搜索会话']);
    assert.equal(textarea.childNodes[0].data, '总览', '文本域里的用户内容不翻译');
    assert.equal(langSwitch.childNodes[0].childNodes[0].data, '中文', '语言选项不翻译');
    assert.equal(userText.childNodes[0].data, '用户自己写的内容');
    assert.equal(laterUserText.childNodes[0].data, '总览', '动态用户内容即使与界面文案相同也不翻译');
    i18n.setLang('zh');
    assert.equal(document.documentElement.lang, 'zh-CN');
    assert.equal(nav.childNodes[0].data, '总览');
    assert.equal(tab.childNodes[0].data, '普通 ');
    assert.equal(search.getAttribute('placeholder'), '搜索会话');
  } finally {
    i18n.setLang('zh');
    globalThis.document = previous;
    globalThis.localStorage = previousStorage;
  }
});

test('i18n：文案表惰性翻译，切换后同一对象立即给出新语言', async () => {
  const i18n = await import('../public/i18n.mjs');
  const { RESTART_COPY } = await import('../public/service-restart.mjs');
  const { nodeStatus } = await import('../public/dag-model.mjs');
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  try {
    assert.equal(RESTART_COPY.console.name, '控制台');
    assert.deepEqual({ ...nodeStatus('dev') }, { label: '开发中', kind: 'active', icon: '●' });
    i18n.setLang('en');
    assert.equal(RESTART_COPY.console.name, EN['控制台']);
    assert.equal(nodeStatus('dev').label, EN['开发中']);
    assert.equal(nodeStatus('dev'), nodeStatus('dev'), '嵌套代理按原对象缓存，身份稳定');
  } finally {
    i18n.setLang('zh');
    globalThis.localStorage = previous;
  }
});
