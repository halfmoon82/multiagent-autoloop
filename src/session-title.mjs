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
  const original = originalPromptText(value);
  // 本地提取动作与对象，不调用模型：准备步骤、礼貌用语和问题的后续影响不占任务标题。
  const clauses = original.split(/[。！？；;，,\n]|(?:然后|接下来|最后|再|并)(?=请|帮|修复|解决|新增|添加|实现|优化|调整|重构|排查)/u)
    .map(clause => clause.replace(/\s+/g, ' ').trim().replace(/^(?:(?:请|麻烦|帮我|替我|给我|帮忙|先|再|然后|接下来|最后|仔细|认真|尽快|直接)\s*)+/u, '')
      .replace(/^(?:please\s+|then\s+|could you\s+|can you\s+|help me\s+)+/i, '').trim())
    .filter(Boolean);
  const deliverable = /^(?:修复|解决|新增|添加|实现|优化|调整|重构|改造|创建|开发|更新|迁移|整理|编写|生成|设计|fix\b|add\b|implement\b|update\b|create\b|build\b|refactor\b)/i;
  const investigation = /^(?:排查|分析|检查|核实|调查|研究|对比|review\b|investigate\b|analyze\b|check\b)/i;
  const intent = clauses.find(clause => deliverable.test(clause))
    || clauses.find(clause => investigation.test(clause)) || clauses[0] || '';
  const phrase = intent.replace(/(?:之后|以后|后(?=无法|不能)|以便|从而|导致|\s+before\s+|\s+after\s+).*$/i, '')
    .replace(/(?:的问题|这件事|这项任务)[。.]?$/u, '').replace(/[。.!?]+$/, '').trim();
  // 按词收束，避免把英文单词或中文词语切成残片。
  let title = '';
  for (const { segment } of new Intl.Segmenter('zh', { granularity: 'word' }).segment(phrase)) {
    if (Array.from(title + segment).length > 16) break;
    title += segment;
  }
  return title.trim() || Array.from(phrase).slice(0, 16).join('') || '会话';
}
