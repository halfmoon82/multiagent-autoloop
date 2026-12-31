// 双语覆盖守卫：public/ 中每条含汉字的字符串/模板字面量与 index.html 文案，英文模式下都必须能译成不含汉字的文本。
// 新增中文界面文案而未登记 public/i18n-en.mjs 时本测试失败，并列出缺失条目。
// 运行 `node test/i18n-coverage.test.mjs --list` 可按文件打印缺失条目（JSON）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { translateText } from '../public/i18n.mjs';

const HAN = /\p{Script=Han}/u;
const PUBLIC = new URL('../public/', import.meta.url);

// 有意保留中文、不属于界面文案的字面量（如发给 Agent 的提示词、与服务端约定的匹配串）。
export const ALLOW = new Set([]);

// 提取 JS 中含汉字的字符串与模板字面量（模板 ${…} 记为 {0}{1}…），跳过注释与正则字面量。
export function scanJs(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  let prev = '';
  const add = text => { if (HAN.test(text)) out.push(text); };
  // 转义按运行时取值还原，使提取结果与 DOM 中实际文本（即字典键）一致
  const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  function readEscape() {
    const e = src[i + 1];
    if (e === 'u' && src[i + 2] === '{') { const end = src.indexOf('}', i); const ch = String.fromCodePoint(parseInt(src.slice(i + 3, end), 16)); i = end + 1; return ch; }
    if (e === 'u') { const ch = String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)); i += 6; return ch; }
    if (e === 'x') { const ch = String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16)); i += 4; return ch; }
    i += 2;
    return e === '\n' ? '' : (ESC[e] ?? e);
  }
  function readString(q) {
    i++;
    let text = '';
    while (i < n && src[i] !== q) {
      if (src[i] === '\\') { text += readEscape(); continue; }
      text += src[i++];
    }
    i++;
    add(text);
  }
  function readTemplate() {
    let text = '';
    let k = 0;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { text += readEscape(); continue; }
      if (c === '`') { i++; break; }
      if (c === '$' && src[i + 1] === '{') {
        i += 2;
        let depth = 1;
        while (i < n && depth) {
          const e = src[i];
          if (e === '{') depth++;
          else if (e === '}') { depth--; if (!depth) break; }
          else if (e === '"' || e === "'") { readString(e); continue; }
          else if (e === '`') { i++; readTemplate(); continue; }
          i++;
        }
        i++;
        text += `{${k++}}`;
        continue;
      }
      text += c;
      i++;
    }
    add(text);
  }
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '"' || c === "'") { readString(c); prev = 'a'; continue; }
    if (c === '`') { i++; readTemplate(); prev = 'a'; continue; }
    if (c === '/' && /[(,=:[!&|?{};+\-*%<>~^]|^$/.test(prev)) {
      i++;
      let cls = false;
      while (i < n) {
        const d = src[i];
        if (d === '\\') { i += 2; continue; }
        if (d === '[') cls = true;
        else if (d === ']') cls = false;
        else if ((d === '/' && !cls) || d === '\n') break;
        i++;
      }
      i++;
      while (/[a-z]/.test(src[i] || '')) i++;
      prev = 'a';
      continue;
    }
    if (!/\s/.test(c)) {
      if (/[\w$]/.test(c)) {
        const start = i;
        while (i < n && /[\w$]/.test(src[i])) i++;
        prev = /^(return|typeof|case|in|of|else|do)$/.test(src.slice(start, i)) ? '(' : 'a';
        continue;
      }
      prev = /[)\]]/.test(c) ? 'a' : c;
    }
    i++;
  }
  return out;
}

export function scanHtml(src) {
  const html = src.replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  for (const m of html.matchAll(/>([^<]+)</g)) if (HAN.test(m[1])) out.push(m[1].trim());
  for (const m of html.matchAll(/\b(?:placeholder|title|aria-label|alt)="([^"]*)"/g)) if (HAN.test(m[1])) out.push(m[1]);
  return out;
}

// 语言开关自身的中文标签是两种语言下都显示的固定控件（data-i18n-skip）。
const SELF = new Set(['中文', '语言 / Language']);
const FILES = readdirSync(PUBLIC).filter(f => (f.endsWith('.mjs') && !f.startsWith('i18n')) || f === 'index.html').sort();

export function missingFor(file) {
  const src = readFileSync(new URL(file, PUBLIC), 'utf8');
  const literals = file.endsWith('.html') ? scanHtml(src) : scanJs(src);
  return [...new Set(literals)].filter(s => !ALLOW.has(s) && !SELF.has(s) && HAN.test(translateText(s)));
}

if (process.argv.includes('--list')) {
  const report = Object.fromEntries(FILES.map(f => [f, missingFor(f)]).filter(([, m]) => m.length));
  console.log(JSON.stringify(report, null, 1));
} else {
  for (const file of FILES) {
    test(`i18n 覆盖: ${file}`, () => {
      const missing = missingFor(file);
      assert.deepEqual(missing, [], `以下文案未登记英文（public/i18n-en.mjs）：\n${JSON.stringify(missing, null, 1)}`);
    });
  }
}
