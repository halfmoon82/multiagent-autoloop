// 控制台中英双语（2026-12-18）：以中文原文为键的字典翻译，DOM 级接入。
// 中文模式 = 原版 DOM 一字不动；英文模式 = MutationObserver 把新渲染的文本节点与
// placeholder/title/aria-label/alt 属性按字典即时换成英文，切回中文时按记录原样还原。
// 渲染代码无需改动：各视图仍写中文，切换只发生在展示层；字典见 i18n-en.mjs。
// 纯函数部分（translateText / t / getLang）在 Node 中可直接导入测试，DOM 部分仅在浏览器执行。
import { EN } from './i18n-en.mjs';

export const LANG_KEY = 'nomoto.lang';
export const LANGS = ['zh', 'en'];
const HAN = /\p{Script=Han}/u;
const PLACEHOLDER = /\{(\d+)\}/g;

export function getLang() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(LANG_KEY) === 'en' ? 'en' : 'zh';
  } catch {
    return 'zh';
  }
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const compiled = new WeakMap();
function compile(dict) {
  let entry = compiled.get(dict);
  if (entry) return entry;
  const patterns = [];
  const plain = [];
  // 运行时按去首尾空白后的文本查找，字典键同样按去空白后的形态建索引（拼接片段常带空格）
  const exact = new Map();
  for (const rawKey of Object.keys(dict)) {
    const key = rawKey.trim();
    const value = String(dict[rawKey]).trim();
    if (!key) continue;
    exact.set(key, value);
    if (/\{\d+\}/.test(key)) {
      const order = [];
      let source = '';
      let last = 0;
      for (const m of key.matchAll(PLACEHOLDER)) {
        source += escapeRe(key.slice(last, m.index)) + '([\\s\\S]*?)';
        order.push(Number(m[1]));
        last = m.index + m[0].length;
      }
      source += escapeRe(key.slice(last));
      const literal = key.replace(PLACEHOLDER, '').length;
      patterns.push({ re: new RegExp(`^${source}$`, 'u'), order, value, literal });
    } else if (HAN.test(key) && key.length >= 2) {
      // 单字键（如「无」）只做整句匹配，不参与片段替换，避免把其他词拆坏
      plain.push(key);
    }
  }
  patterns.sort((a, b) => b.literal - a.literal);
  plain.sort((a, b) => b.length - a.length);
  const fallback = plain.length ? new RegExp(plain.map(escapeRe).join('|'), 'gu') : null;
  entry = { exact, patterns, fallback };
  compiled.set(dict, entry);
  return entry;
}

function normalize(s) {
  return s
    .replace(/，/g, ', ').replace(/：/g, ': ').replace(/；/g, '; ').replace(/。/g, '. ')
    .replace(/、/g, ', ').replace(/（/g, ' (').replace(/）/g, ')').replace(/？/g, '?')
    .replace(/！/g, '!').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/《/g, '"').replace(/》/g, '"')
    .replace(/…/g, '...').replace(/～/g, '~')
    .replace(/ {2,}/g, ' ').replace(/ +([),.;:!?])/g, '$1').replace(/\( +/g, '(')
    .trim();
}

// 译出的短语嵌进句中时首字母转小写（「a scheduling session」），句首、冒号后与专有名词保持原样
const PROPER = /^(Hub|NoMoTo|GitHub|Codex|Claude|WorkBuddy|DAG|PRD|Spec|AGENTS|Agent|Token|Tokens|PR|ACP|Plan Mode|OK)\b/;
function inSentence(before, original, translated) {
  if (translated === original || !before.trim() || /[.:!?]\s*$/.test(before)) return translated;
  return /^[A-Z][a-z]/.test(translated) && !PROPER.test(translated) ? translated[0].toLowerCase() + translated.slice(1) : translated;
}

function translateCore(core, dict, depth) {
  const { exact, patterns, fallback } = compile(dict);
  if (exact.has(core)) return exact.get(core);
  const colon = /[：:]$/.exec(core);
  if (colon) {
    const base = core.slice(0, -1);
    if (exact.has(base)) return `${exact.get(base)}:`;
  }
  if (depth < 4) {
    for (const p of patterns) {
      const m = p.re.exec(core);
      if (!m) continue;
      const groups = {};
      p.order.forEach((n, i) => { groups[n] = m[i + 1]; });
      return p.value.replace(PLACEHOLDER, (all, n, offset) => (n in groups ? inSentence(p.value.slice(0, offset), groups[n], translateInner(groups[n], dict, depth + 1)) : all));
    }
    // 「A · B」「A｜B」由多段拼成：逐段翻译，用户内容段保持原文，界面段照常译出
    for (const sep of [' · ', '｜', ' | ']) {
      if (!core.includes(sep)) continue;
      const parts = core.split(sep);
      const out = parts.map(part => translateInner(part, dict, depth + 1));
      if (out.some((part, i) => part !== parts[i])) return out.join(sep === '｜' ? ' | ' : sep);
    }
  }
  if (fallback) {
    // 片段拼接的界面文案需整句都能译出才采用；残留汉字说明混有用户内容（规则名、标题等），保持原文不拆
    const replaced = core.replace(fallback, key => ` ${exact.get(key)} `);
    if (replaced !== core && !HAN.test(replaced)) return replaced;
  }
  return core;
}

function translateInner(text, dict, depth) {
  if (typeof text !== 'string' || !HAN.test(text)) return text;
  const lead = /^\s*/.exec(text)[0];
  const trail = /\s*$/.exec(text)[0];
  const core = text.slice(lead.length, text.length - trail.length);
  const out = translateCore(core, dict, depth);
  if (out === core) return text;
  return lead + normalize(out) + trail;
}

const cache = new Map();
const CACHE_MAX = 5000;
// 纯函数：把一段中文界面文案译为英文；无汉字原样返回，字典未覆盖的部分保留原文。
export function translateText(text, dict = EN) {
  if (typeof text !== 'string' || !HAN.test(text)) return text;
  if (dict !== EN) return translateInner(text, dict, 0);
  let out = cache.get(text);
  if (out === undefined) {
    out = translateInner(text, dict, 0);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(text, out);
  }
  return out;
}

export function t(text) {
  return getLang() === 'en' ? translateText(text) : text;
}

// ---------- DOM 接入（仅浏览器） ----------
// data-label：管理后台窄屏表格由表头文本复制而来，经 CSS attr() 显示
const ATTRS = ['placeholder', 'title', 'aria-label', 'alt', 'data-label'];
const BUTTON_INPUT = new Set(['button', 'submit', 'reset']);
// 跳过：脚本样式、可编辑区，以及对话气泡、Markdown 产物、排队消息、决策卡正文、任务摘要等
// 用户/Agent 撰写的内容（不是界面文案，片段替换会把它们改坏）
const SKIP = [
  'script', 'style', 'textarea', '[data-i18n-skip]', '[contenteditable=""]', '[contenteditable="true"]',
  '.bubble-text', '.md-view', '#artifact-body', '.queue-chip', '.decision-text', '.run-task-value', '.update-notes', '.permission-detail',
].join(',');
const textRecs = new WeakMap();
const attrRecs = new WeakMap();
let current = getLang();

const skipped = el => !el || Boolean(el.closest?.(SKIP));
const attrsOf = el => (el.tagName === 'INPUT' && BUTTON_INPUT.has(el.type) ? [...ATTRS, 'value'] : ATTRS);

function translateTextNode(node) {
  if (skipped(node.parentElement)) return;
  const rec = textRecs.get(node);
  if (rec && node.data === rec.applied) return;
  const orig = node.data;
  const applied = translateText(orig);
  if (applied !== orig) {
    textRecs.set(node, { orig, applied });
    node.data = applied;
  } else {
    textRecs.delete(node);
  }
}

function translateAttr(el, name) {
  if (!el.hasAttribute(name) || skipped(el)) return;
  if (name === 'value' && !(el.tagName === 'INPUT' && BUTTON_INPUT.has(el.type))) return;
  let recs = attrRecs.get(el);
  const value = el.getAttribute(name);
  if (recs?.[name] && value === recs[name].applied) return;
  const applied = translateText(value);
  if (applied !== value) {
    if (!recs) attrRecs.set(el, (recs = {}));
    recs[name] = { orig: value, applied };
    el.setAttribute(name, applied);
  } else if (recs) {
    delete recs[name];
  }
}

function walk(root, onText, onElement) {
  if (root.nodeType === 3) return onText(root);
  if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
  if (root.nodeType === 1) {
    if (skipped(root)) return;
    onElement(root);
  }
  const walker = document.createTreeWalker(root, 5 /* SHOW_ELEMENT | SHOW_TEXT */, {
    acceptNode: node => (node.nodeType === 1 && node.matches(SKIP) ? 2 /* REJECT */ : 1 /* ACCEPT */),
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 3) onText(node);
    else onElement(node);
  }
}

function translateTree(root) {
  walk(root, translateTextNode, el => { for (const name of attrsOf(el)) translateAttr(el, name); });
}

function restoreTree(root) {
  walk(root, node => {
    const rec = textRecs.get(node);
    if (rec && node.data === rec.applied) node.data = rec.orig;
    textRecs.delete(node);
  }, el => {
    const recs = attrRecs.get(el);
    if (!recs) return;
    for (const [name, rec] of Object.entries(recs)) if (el.getAttribute(name) === rec.applied) el.setAttribute(name, rec.orig);
    attrRecs.delete(el);
  });
}

function syncSwitch() {
  for (const btn of document.querySelectorAll('#lang-switch [data-lang]')) btn.setAttribute('aria-pressed', String(btn.dataset.lang === current));
}

export function setLang(lang) {
  lang = lang === 'en' ? 'en' : 'zh';
  try { localStorage.setItem(LANG_KEY, lang); } catch { /* 隐私模式：仅本页生效 */ }
  if (typeof document === 'undefined') return;
  current = lang;
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
  if (lang === 'en') translateTree(document.documentElement);
  else restoreTree(document.documentElement);
  syncSwitch();
  window.dispatchEvent(new CustomEvent('langchange', { detail: { lang } }));
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  new MutationObserver(records => {
    if (current !== 'en') return;
    for (const r of records) {
      if (r.type === 'childList') r.addedNodes.forEach(translateTree);
      else if (r.type === 'characterData') translateTextNode(r.target);
      else if (r.type === 'attributes') translateAttr(r.target, r.attributeName);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [...ATTRS, 'value'] });

  // 原生对话框不经 DOM：消息文本同样走字典
  for (const name of ['alert', 'confirm', 'prompt']) {
    const native = window[name]?.bind(window);
    if (native) window[name] = (message, ...rest) => native(message == null ? message : t(String(message)), ...rest);
  }

  document.addEventListener('click', event => {
    const btn = event.target.closest?.('#lang-switch [data-lang]');
    if (btn) setLang(btn.dataset.lang);
  });

  document.documentElement.lang = current === 'en' ? 'en' : 'zh-CN';
  if (current === 'en') translateTree(document.documentElement);
  syncSwitch();
  document.documentElement.classList.remove('i18n-pending');
}