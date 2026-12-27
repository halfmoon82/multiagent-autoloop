/**
 * billion-context 回执净化器：仅剥离 fenced 代码块之外的压缩状态提示行，
 * 不改动正文、代码块内容或多行文本结构。
 *
 * 匹配规则（Spec §4.4）：行首（允许前导空白）后紧跟 📦 [ACP] Compressed 的独立提示行。
 *
 * - 仅在 fenced 代码块（``` 或 ~~~ 开关）之外剥离压缩提示行；代码块内部原样保留。
 * - agent-autoloop 回执块使用 fenced code block 语法（``` 包裹），因此其中的内容
 *   被视为代码块内部，压缩提示行原样保留、不被剥离。
 * - 不改动普通正文的其它行。
 * - 空值 / 非字符串输入安全返回原值（同一引用）。
 *
 * 幂等性：检测/剥离均使用「非全局」正则逐行判定，绝不依赖 /g 正则的 lastIndex，
 * 因此连续多次调用结果一致，不会被上一次 .test() 残留的 lastIndex 污染。
 */

// 非全局正则：无 /g 标志，.test() 不维护 lastIndex，连续调用幂等。
const COMPRESSED_LINE_RE = /^\s*📦\s*\[ACP\]\s*Compressed\b/;
// fenced 代码块开关：行首（允许前导空白）连续 3+ 个反引号或波浪线。
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/;

/**
 * 从回执文本中剥离 billion-context 插入的压缩状态提示行（仅代码块之外）。
 *
 * @param {string|null|undefined} text - 原始回执文本
 * @returns {string|null|undefined} 净化后的文本；非字符串原样返回同一引用
 */
export function sanitizeCompressedOutput(text) {
  if (text == null) return text;
  if (typeof text !== 'string') return text;

  const lines = text.split('\n');
  const out = [];
  let inFence = false;

  for (const line of lines) {
    // fenced 代码块开关行：切换状态并原样保留该行本身
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    // 代码块内部：原样保留，绝不剥离压缩提示行
    if (inFence) {
      out.push(line);
      continue;
    }
    // 代码块之外：剥离独立的压缩提示行
    if (COMPRESSED_LINE_RE.test(line)) {
      continue;
    }
    out.push(line);
  }

  return out.join('\n');
}

/**
 * 判断文本是否包含压缩提示行（用于测试与日志）。
 *
 * 逐行非全局检测，连续调用幂等，不受 lastIndex 污染。
 *
 * @param {string|null|undefined} text
 * @returns {boolean}
 */
export function hasCompressedLine(text) {
  if (typeof text !== 'string') return false;
  return text.split('\n').some((line) => COMPRESSED_LINE_RE.test(line));
}