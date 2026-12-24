import { redactTitle } from './session-title.mjs';

export function missionHistoryText(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter(message => ['user', 'agent'].includes(message?.role) && typeof message.text === 'string' && message.text.trim())
    .map(message => `${message.role === 'user' ? '用户' : '助手'}：${redactTitle(message.text)}`)
    .join('\n\n');
}

export async function summarizeMissionHistory(messages, { summarize, chunkSize = 24000, signal } = {}) {
  if (typeof summarize !== 'function') return null;
  const transcript = missionHistoryText(messages);
  if (!transcript) return null;
  const size = Math.max(256, Number(chunkSize) || 24000);
  let goal = '';
  for (let start = 0; start < transcript.length;) {
    signal?.throwIfAborted();
    let end = Math.min(start + size, transcript.length);
    if (end < transcript.length && /[\uD800-\uDBFF]/.test(transcript[end - 1]) && /[\uDC00-\uDFFF]/.test(transcript[end])) end -= 1;
    const value = await summarize(`此前归纳（可能被后续对话更正）：${goal || '无'}\n\n本段会话：\n${transcript.slice(start, end)}`, { signal });
    signal?.throwIfAborted();
    if (typeof value !== 'string' || !value.trim()) return null;
    goal = redactTitle(value).trim().slice(0, 500);
    start = end;
  }
  return { goal };
}
