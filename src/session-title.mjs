// 会话标题：续跑会话的首轮提示词是 buildContinuation 拼的包装文本，开头永远是「【会话续跑】…」，
// 直接截前 N 字会让所有续跑会话标题一样。这里把包装剥掉，还原成原任务说明；嵌套多层逐层剥开。
// 同口径副本：public/views.mjs、mobile/app/www/pages/sessions.mjs（契约测试 test/session-title.test.mjs 守门）。
const WRAPPER_HEAD = '【会话续跑】';
const PROMPT_MARK = '【首轮调度说明】\n';
const TRANSCRIPT_MARK = '\n\n【最近转录】';
const MAX_DEPTH = 10;

export function originalPromptText(value) {
  let text = String(value ?? '').trim();
  for (let depth = 0; depth < MAX_DEPTH && text.startsWith(WRAPPER_HEAD); depth += 1) {
    const start = text.indexOf(PROMPT_MARK);
    if (start >= 0) {
      const body = text.slice(start + PROMPT_MARK.length);
      const end = body.indexOf(TRANSCRIPT_MARK);
      text = (end >= 0 ? body.slice(0, end) : body).trim();
      if (text) continue;
    }
    // 原会话没有首轮说明：退到转录里第一条主人发言；都没有就保留原文，不编造。
    const firstOwner = /【主人】([^\n]+)/.exec(text);
    return firstOwner ? firstOwner[1].trim() : String(value ?? '').trim();
  }
  return text;
}

export function initialTaskTitle(value) {
  const original = originalPromptText(value).split(/[。！？\n]/, 1)[0].replace(/\s+/g, ' ').trim();
  return Array.from(original).slice(0, 80).join('') || '会话';
}
