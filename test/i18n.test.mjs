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

const publicDir = new URL('../public/', import.meta.url);
const read = name => readFileSync(new URL(name, publicDir), 'utf8');
const moduleFiles = readdirSync(publicDir).filter(name => name.endsWith('.mjs') && !name.startsWith('i18n'));
const { EN } = await import('../public/i18n-en.mjs');
const cook = raw => new Function(`return ${raw};`)();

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

function collect() {
  const violations = []; const keys = new Map();
  for (const file of moduleFiles) {
    const src = read(file);
    const lines = src.split('\n');
    const ranges = tableRanges(src);
    for (const lit of scanLiterals(src)) {
      const text = lit.kind === 'string' ? lit.value : lit.quasis.map(q => q.text).join('');
      if (!CJK.test(text)) continue;
      const line = lineOf(src, lit.start);
      const where = `${file}:${line}`;
      const marker = /\/\/\s*i18n-(key|ignore)\b/.exec(lines[line - 1]) || /\/\/\s*i18n-(key|ignore)\b/.exec(lines[line - 2] || '');
      if (marker?.[1] === 'ignore') continue;
      if (lit.kind === 'template') { violations.push(`${where} 模板字面量含中文，应改为 t('… {0} …', 参数)`); continue; }
      const value = cook(src.slice(lit.start, lit.end));
      if (isTranslatedCall(src, lit) || marker || ranges.some(([s, e]) => lit.start > s && lit.end < e)) keys.set(value, where);
      else violations.push(`${where} 未接入双语：${src.slice(lit.start, lit.end).slice(0, 60)}`);
    }
  }
  return { violations, keys };
}

test('i18n：public 模块里含中文的界面字面量都接入了 t() / i18nTable', () => {
  const { violations } = collect();
  assert.deepEqual(violations, []);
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

test('i18n：index.html 的静态中文文案都有英文译文', () => {
  const html = read('index.html').replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
  const texts = new Set();
  for (const [, text] of html.matchAll(/>([^<>]+)</g)) if (HAN.test(text)) texts.add(text.trim());
  for (const [, , value] of html.matchAll(/\s(placeholder|title|aria-label|alt)="([^"]*)"/g)) if (HAN.test(value)) texts.add(value.trim());
  texts.delete('中文'); texts.delete('界面语言 / Language'); // 语言切换控件双语书写（data-i18n-skip）
  const missing = [...texts].filter(text => !Object.hasOwn(EN, text));
  assert.deepEqual(missing, []);
});

test('i18n：顶栏有语言切换控件（中文 / English）', () => {
  const html = read('index.html');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.match(header, /<select id="lang-switch"[^>]*>/);
  assert.match(header, /<option value="zh">中文<\/option>/);
  assert.match(header, /<option value="en">English<\/option>/);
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
  const langSwitch = new FakeElement('LABEL', { 'data-i18n-skip': '', title: '界面语言 / Language' }, [new FakeElement('OPTION', {}, ['中文'])]);
  const userText = new FakeElement('P', {}, ['用户自己写的内容']);
  const body = new FakeElement('BODY', {}, [nav, tab, search, langSwitch, userText]);
  const previous = globalThis.document;
  globalThis.document = { documentElement: { lang: 'zh-CN' }, body };
  try {
    i18n.setLang('en');
    assert.equal(document.documentElement.lang, 'en');
    assert.equal(nav.childNodes[0].data, EN['总览']);
    assert.equal(tab.childNodes[0].data, `${EN['普通']} `, '保留文本两侧空白');
    assert.equal(search.getAttribute('placeholder'), EN['搜索会话']);
    assert.equal(search.getAttribute('aria-label'), EN['搜索会话']);
    assert.equal(langSwitch.childNodes[0].childNodes[0].data, '中文', '语言选项不翻译');
    assert.equal(userText.childNodes[0].data, '用户自己写的内容');
    i18n.setLang('zh');
    assert.equal(document.documentElement.lang, 'zh-CN');
    assert.equal(nav.childNodes[0].data, '总览');
    assert.equal(tab.childNodes[0].data, '普通 ');
    assert.equal(search.getAttribute('placeholder'), '搜索会话');
  } finally {
    i18n.setLang('zh');
    globalThis.document = previous;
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
