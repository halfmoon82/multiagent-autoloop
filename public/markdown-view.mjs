// 极简 Markdown 渲染：标题/列表/代码块/引用/链接/粗斜体/行内代码，全部走 textContent，无 HTML 注入面。
// 会话产物对话框与已归档任务产物共用这一份，避免两处渲染行为漂移。
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };

export function renderMarkdown(text) {
  const container = el('div', 'md-view');
  let list = null; let code = null;
  const flushList = () => { if (list) { container.append(list); list = null; } };
  const inline = (parent, str) => {
    const pattern = /(\*\*[^*]+\*\*)|(\*[^*]+\*)|(`[^`]+`)|(\[[^\]]+\]\([^)]+\))/g;
    let last = 0; let match;
    while ((match = pattern.exec(str))) {
      if (match.index > last) parent.append(document.createTextNode(str.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith('**')) parent.append(el('strong', '', token.slice(2, -2)));
      else if (token.startsWith('`')) parent.append(el('code', '', token.slice(1, -1)));
      else if (token.startsWith('*')) parent.append(el('em', '', token.slice(1, -1)));
      else {
        // 协议白名单：产物 md 不可信，javascript:/data: 等一律文本化（点击 XSS 防护）
        const label = token.slice(1, token.indexOf(']'));
        const url = token.slice(token.indexOf('(') + 1, -1);
        if (/^(https?:|mailto:|#)/i.test(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
          const link = el('a', '', label); link.href = url; link.target = '_blank'; link.rel = 'noreferrer'; parent.append(link);
        } else parent.append(document.createTextNode(`${label}（${url}）`)); // i18n-ignore: preserve user Markdown text and punctuation
      }
      last = match.index + token.length;
    }
    if (last < str.length) parent.append(document.createTextNode(str.slice(last)));
  };
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    if (line.startsWith('```')) { if (code) { container.append(code); code = null; } else code = el('pre', 'md-code'); continue; }
    if (code) { code.append(document.createTextNode(rawLine + '\n')); continue; }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) { flushList(); const node = el(`h${Math.min(4, heading[1].length)}`); inline(node, heading[2]); container.append(node); continue; }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) { flushList(); const node = el('blockquote', 'md-quote'); inline(node, quote[1]); container.append(node); continue; }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) { if (!list || list.dataset.kind !== 'ul') { flushList(); list = el('ul'); list.dataset.kind = 'ul'; } const item = el('li'); inline(item, bullet[1]); list.append(item); continue; }
    const numbered = line.match(/^\s*\d+\.\s+(.*)$/);
    if (numbered) { if (!list || list.dataset.kind !== 'ol') { flushList(); list = el('ol'); list.dataset.kind = 'ol'; } const item = el('li'); inline(item, numbered[1]); list.append(item); continue; }
    if (!line.trim()) { flushList(); continue; }
    flushList();
    const para = el('p');
    inline(para, line);
    container.append(para);
  }
  flushList();
  if (code) container.append(code);
  return container;
}
