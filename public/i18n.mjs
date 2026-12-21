// 网页控制台双语（中文 / English）运行时。
// 约定：界面文案以中文原文为键（t('原文')），中文模式原样返回，保证与原版逐字一致；
// 英文模式查 i18n-en.mjs 词典，查不到回退原文（不编造）。模板参数用 {0}、{1}… 占位。
// 语言选择存 localStorage，刷新后保持；切换时广播 console-langchange，各视图按需重绘。
import { EN } from './i18n-en.mjs';

export const LANGS = Object.freeze(['zh', 'en']);
export const LANG_STORAGE_KEY = 'autoloop.console.lang';
const LANG_EVENT = 'console-langchange';

function readStoredLang() {
  try {
    const value = globalThis.localStorage?.getItem(LANG_STORAGE_KEY);
    return LANGS.includes(value) ? value : 'zh';
  } catch { return 'zh'; }
}

let current = readStoredLang();
// 守门测试用：非 null 时记录每次 t() 调用（检测模块顶层求值的文案，它们不会随切换更新）。
export const i18nTrace = { calls: null };

export const getLang = () => current;
// Intl / toLocaleString 使用的区域：中文模式保持原版 zh-CN。
export const locale = () => (current === 'en' ? 'en-US' : 'zh-CN');

function format(text, args) {
  if (!args.length) return text;
  return text.replace(/\{(\d+)\}/g, (match, index) => (Number(index) < args.length ? String(args[Number(index)]) : match));
}

// 文本是否为某个键的原文或任一语言的译文（用于识别已翻译过的状态哨兵值）。
export const isTextOf = (key, text) => text === key || (Object.hasOwn(EN, key) && EN[key] === text);

export function t(key, ...args) {
  if (i18nTrace.calls) i18nTrace.calls.push(key);
  const source = String(key ?? '');
  const text = current === 'en' && Object.hasOwn(EN, source) ? EN[source] : source;
  return format(text, args);
}

// 模块顶层的文案表：取值时才翻译，切换语言后自动生效（嵌套对象/数组同样惰性翻译，代理按原对象缓存）。
const tableCache = new WeakMap();
export function i18nTable(table) {
  if (tableCache.has(table)) return tableCache.get(table);
  const proxy = new Proxy(table, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === 'symbol') return value;
      if (typeof value === 'string') return t(value);
      if (value && typeof value === 'object') return i18nTable(value);
      return value;
    },
  });
  tableCache.set(table, proxy);
  return proxy;
}

const listeners = new Set();
export function onLangChange(listener) { listeners.add(listener); return () => listeners.delete(listener); }

export function setLang(lang) {
  if (!LANGS.includes(lang)) return current;
  try { globalThis.localStorage?.setItem(LANG_STORAGE_KEY, lang); } catch { /* 隐私模式等：本次会话内仍生效 */ }
  if (lang === current) return current;
  current = lang;
  if (globalThis.document) {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    translateDom(document.body);
  }
  for (const listener of [...listeners]) { try { listener(lang); } catch (error) { console.error(error); } }
  globalThis.dispatchEvent?.(new CustomEvent(LANG_EVENT, { detail: { lang } }));
  return current;
}

// ---------- 静态 DOM（index.html）翻译 ----------
// index.html 保留中文原文（契约测试按原文定位入口）；运行时按词典替换文本节点与可见属性。
// 已被翻成英文的节点通过反查表还原键，所以中英可以来回切换。
let reverse = null;
function reverseMap() {
  if (!reverse) { reverse = new Map(); for (const [zh, en] of Object.entries(EN)) if (!reverse.has(en)) reverse.set(en, zh); }
  return reverse;
}
function sourceOf(text) {
  if (Object.hasOwn(EN, text)) return text;
  return reverseMap().get(text) ?? null;
}
function translateString(value) {
  const trimmed = value.trim();
  if (!trimmed) return value;
  const source = sourceOf(trimmed);
  if (source === null || /\{\d+\}/.test(source)) return value;
  const start = value.indexOf(trimmed);
  return value.slice(0, start) + t(source) + value.slice(start + trimmed.length);
}
const TRANSLATED_ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt'];
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'PRE', 'CODE']);

export function translateDom(root) {
  if (!root || !globalThis.document) return;
  const skipped = node => node.closest?.('[data-i18n-skip]');
  const elements = root.nodeType === 1 ? [root, ...root.querySelectorAll('*')] : [...root.querySelectorAll('*')];
  for (const element of elements) {
    if (SKIP_TAGS.has(element.tagName) || skipped(element)) continue;
    for (const name of TRANSLATED_ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (value) { const next = translateString(value); if (next !== value) element.setAttribute(name, next); }
    }
    for (const child of element.childNodes) {
      if (child.nodeType !== 3) continue;
      const next = translateString(child.data);
      if (next !== child.data) child.data = next;
    }
  }
}

// 顶栏语言切换：选项名用各自语言书写（中文 / English），不随界面语言变化。
export function mountLangSwitch(select) {
  if (!select) return;
  select.value = current;
  select.addEventListener('change', () => setLang(select.value));
  onLangChange(lang => { select.value = lang; });
}

export function initI18n() {
  if (!globalThis.document) return;
  document.documentElement.lang = current === 'en' ? 'en' : 'zh-CN';
  if (current !== 'zh') translateDom(document.body);
}
