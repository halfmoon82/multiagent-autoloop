// 测试辅助：轻量 JS 词法扫描，找出源码里（注释之外）的字符串 / 模板字面量位置。
// 只为 i18n 守门测试服务：判断含中文的字面量是否都接入了 t()；不是通用 JS 解析器。
export const CJK = /[㐀-鿿！-～　-〿]/;
export const HAN = /[㐀-鿿]/;

const REGEX_PREV_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

// 返回 [{ kind: 'string'|'template', start, end, quasis: [{start,end,text}], exprs: [{start,end}] , value }]
export function scanLiterals(src) {
  const out = [];
  let i = 0;
  let prevSig = ''; // 上一个有意义 token 的类型：'id' | 'num' | 'punct:<c>' | 'str' | 'kw'
  const n = src.length;
  const isIdStart = c => /[A-Za-z_$\u0080-￿]/.test(c);
  const isId = c => /[A-Za-z0-9_$\u0080-￿]/.test(c);

  function skipString(q) {
    const start = i; i++;
    let value = '';
    while (i < n && src[i] !== q) {
      if (src[i] === '\\') { value += src.slice(i, i + 2); i += 2; continue; }
      value += src[i]; i++;
    }
    i++;
    out.push({ kind: 'string', start, end: i, value, quote: q });
  }

  function skipTemplate() {
    const start = i; i++;
    const quasis = []; const exprs = [];
    let qs = i;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { quasis.push({ start: qs, end: i, text: src.slice(qs, i) }); i++; break; }
      if (c === '$' && src[i + 1] === '{') {
        quasis.push({ start: qs, end: i, text: src.slice(qs, i) });
        i += 2;
        const es = i;
        scanCode('}');
        exprs.push({ start: es, end: i });
        i++; // skip }
        qs = i;
        continue;
      }
      i++;
    }
    const lit = { kind: 'template', start, end: i, quasis, exprs };
    lit.value = quasis.map(q => q.text).join('\u0000');
    out.push(lit);
  }

  function skipRegex() {
    i++;
    let inClass = false;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (inClass) { if (c === ']') inClass = false; }
      else if (c === '[') inClass = true;
      else if (c === '/') { i++; break; }
      else if (c === '\n') break;
      i++;
    }
    while (i < n && /[a-z]/.test(src[i])) i++;
  }

  function regexAllowed() {
    if (!prevSig) return true;
    if (prevSig === 'num' || prevSig === 'str') return false;
    if (prevSig === 'id') return false;
    if (prevSig.startsWith('kw')) return true;
    if (prevSig === 'punct:)' || prevSig === 'punct:]' || prevSig === 'punct:}') return false;
    return true;
  }

  // 扫描到 stop 字符（深度 0）为止；stop 为空则扫到文件尾。
  function scanCode(stop) {
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (stop && depth === 0 && c === stop) return;
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
      if (c === '\'' || c === '"') { skipString(c); prevSig = 'str'; continue; }
      if (c === '`') { skipTemplate(); prevSig = 'str'; continue; }
      if (c === '/') {
        if (regexAllowed()) { skipRegex(); prevSig = 'str'; continue; }
        i++; prevSig = 'punct:/'; continue;
      }
      if (/\s/.test(c)) { i++; continue; }
      if (/[0-9]/.test(c)) { while (i < n && /[0-9A-Za-z_.]/.test(src[i])) i++; prevSig = 'num'; continue; }
      if (isIdStart(c)) {
        const s = i; while (i < n && isId(src[i])) i++;
        const word = src.slice(s, i);
        prevSig = REGEX_PREV_KEYWORDS.has(word) ? 'kw' : 'id';
        continue;
      }
      if (c === '{' || c === '(' || c === '[') depth++;
      if (c === '}' || c === ')' || c === ']') depth--;
      prevSig = 'punct:' + c; i++;
    }
  }

  scanCode('');
  return out.sort((a, b) => a.start - b.start);
}

export function lineOf(src, pos) {
  let line = 1;
  for (let k = 0; k < pos; k++) if (src.charCodeAt(k) === 10) line++;
  return line;
}

// 字面量是否作为 t( / tr( 调用的第一个参数（允许中间空白）。
export function isTranslatedCall(src, lit, fnNames = ['t']) {
  let k = lit.start - 1;
  while (k >= 0 && /\s/.test(src[k])) k--;
  if (src[k] !== '(') return false;
  k--;
  const end = k + 1;
  while (k >= 0 && /[A-Za-z0-9_$.]/.test(src[k])) k--;
  const name = src.slice(k + 1, end);
  return fnNames.includes(name);
}
