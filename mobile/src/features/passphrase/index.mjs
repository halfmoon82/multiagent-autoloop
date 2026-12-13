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

const FENCE_OPEN = /^ {0,3}(`{3,})([^`]*)$/;

// 围栏文本块切分（双端共用）：识别 Agent 回复中独立成行的 ``` 起止围栏（可带任意语言标注），
// 保留块内多行与缩进原文（不含围栏与语言标注）；未闭合围栏与空白围栏按普通文本处理。
// 块外文本由调用方继续交给 splitPassphrases，保持引号短口令复制可用。
export function splitCopyBlocks(text) {
  const source = String(text ?? '');
  if (!source.includes('```')) return [{ type: 'text', text: source }];
  const lines = source.split(/\r?\n/);
  const segments = [];
  let textLines = [];
  let foundBlock = false;
  const flushText = () => {
    if (!textLines.length) return;
    const joined = textLines.join('\n');
    if (joined) segments.push({ type: 'text', text: joined });
    textLines = [];
  };
  let i = 0;
  while (i < lines.length) {
    const open = FENCE_OPEN.exec(lines[i]);
    if (open) {
      const fenceLen = open[1].length;
      const lang = open[2].trim();
      const closeRe = new RegExp(`^ {0,3}\`{${fenceLen},}[ \\t]*$`);
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (closeRe.test(lines[j])) { closeIdx = j; break; }
      }
      if (closeIdx !== -1) {
        const value = lines.slice(i + 1, closeIdx).join('\n');
        if (value.trim()) {
          flushText();
          segments.push({
            type: 'copy-block',
            lang,
            value,
            raw: lines.slice(i, closeIdx + 1).join('\n'),
          });
          foundBlock = true;
          i = closeIdx + 1;
          continue;
        }
        // 空白围栏保留原文作为普通文本，跳过闭合行以免被误判为下一段起始围栏。
        for (let k = i; k <= closeIdx; k++) textLines.push(lines[k]);
        i = closeIdx + 1;
        continue;
      }
    }
    textLines.push(lines[i]);
    i++;
  }
  if (!foundBlock) return [{ type: 'text', text: source }];
  flushText();
  return segments.length ? segments : [{ type: 'text', text: source }];
}
