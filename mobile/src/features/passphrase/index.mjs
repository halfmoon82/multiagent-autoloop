// 口令段解析（双端共用）：把会话回复里用「」/『』括起来的口令短语拆出来，供一键复制按钮使用。
// 只认明确引号，不做语义猜测；超长（>60 字）或跨行引号不视为口令，避免把整段回复当口令。
export const PASSPHRASE_MAX = 60;

const PATTERN = new RegExp(`「([^「」\\n\\r]{1,${PASSPHRASE_MAX}})」|『([^『』\\n\\r]{1,${PASSPHRASE_MAX}})』`, 'g');

// 返回 [{type:'text', text} | {type:'passphrase', value, raw}]；无口令时返回单个 text 段。
export function splitPassphrases(text) {
  const source = String(text ?? '');
  const parts = [];
  let last = 0;
  for (const match of source.matchAll(PATTERN)) {
    if (match.index > last) parts.push({ type: 'text', text: source.slice(last, match.index) });
    const value = match[1] ?? match[2] ?? '';
    if (value.trim()) parts.push({ type: 'passphrase', value, raw: match[0] });
    else parts.push({ type: 'text', text: match[0] });
    last = match.index + match[0].length;
  }
  if (last < source.length) parts.push({ type: 'text', text: source.slice(last) });
  return parts.length ? parts : [{ type: 'text', text: source }];
}

export function passphrasesOf(text) {
  return splitPassphrases(text).filter(part => part.type === 'passphrase').map(part => part.value);
}

const FENCE_LINE = /^ {0,3}(`{3,})([^`\r\n]*)(?:\r?\n|$)/gm;

export function splitCopyBlocks(text) {
  const source = String(text ?? '');
  const parts = [];
  let last = 0;
  let open = null;
  for (const match of source.matchAll(FENCE_LINE)) {
    const size = match[1].length;
    const language = match[2].trim();
    if (!open) {
      open = { index: match.index, contentStart: match.index + match[0].length, language, size };
      continue;
    }
    if (language || size < open.size) continue;
    // 较长围栏只用于识别被包住的示例，复制框使用三反引号起止。
    if (open.size === 3) {
      if (size !== 3) continue;
      if (open.index > last) parts.push({ type: 'text', text: source.slice(last, open.index) });
      // 去掉闭围栏前的分隔换行，保留内文其余字节和空行。
      const text = source.slice(open.contentStart, match.index).replace(/\r?\n$/, '');
      parts.push({ type: 'copy-block', language: open.language, text });
      last = match.index + match[0].length;
    }
    open = null;
  }
  if (last < source.length) parts.push({ type: 'text', text: source.slice(last) });
  return parts.length ? parts : [{ type: 'text', text: source }];
}

export async function copyReplyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch { /* 降级 execCommand */ }

  const area = document.createElement('textarea');
  area.value = value;
  area.readOnly = true;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  const previousFocus = document.activeElement;
  let exact = area.value === value;
  // textarea 会把 CRLF 转成 LF，copy 事件可直接使用原文。
  const writeOriginal = event => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', value);
    event.preventDefault();
    exact = true;
  };
  try {
    document.body.append(area);
    area.select();
    document.addEventListener('copy', writeOriginal);
    return document.execCommand('copy') === true && exact;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', writeOriginal);
    area.remove();
    previousFocus?.focus({ preventScroll: true });
  }
}
