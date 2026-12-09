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
