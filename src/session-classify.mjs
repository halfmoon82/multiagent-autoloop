// 新建会话类型（session-type-first-turn，主人 2026-12-04 确认）：新建默认普通会话，手动选择优先；
// 是否需要改开设计会话交给普通会话首轮 agent 按 vibe-entry S1 判断（见 BRANCH_DISCIPLINE_PROMPT），
// 前端不再按首句关键词推荐。关键词与「首句超过 45 字」规则已删除；保留本函数与返回值形状，
// 只为 /api/session-classify 等旧调用方不崩溃。
const NORMAL_REASON = '默认普通会话。需要从完整 PRD 开始的大项目，会话里会建议你改开设计会话。';

export function classifySessionRequest() {
  return { kind: 'normal', reason: NORMAL_REASON };
}
