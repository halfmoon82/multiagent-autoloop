import { t } from './i18n.mjs';
// 调度口令识别（前端本地判断，2026-12-04 主人选定方案二）：只认结构化特征，不做宽泛关键词猜测。
// 命中时新建页把类型「预选」为调度会话：不自动创建、不自动发送，用户手动改选始终优先。
// 口径见 docs/2026-12-04-session-flow-notify-prd.md §1.2b 与 Spec §3 补充验收。
export const DISPATCH_PRESELECT_HINT = '识别到调度口令：已预选调度会话，可手动改选。'; // i18n-key：使用处 t() 翻译

// 计划文件路径：docs/dag-plans/<planId>.json（planId 与文件名一致，带编号即可认）。
const PLAN_PATH = /docs\/dag-plans\/[A-Za-z0-9][A-Za-z0-9._-]*\.json/i;
// 结构化指令词：同时出现两个及以上才算口令，单个词（如日常提到「调度会话」）不触发。
const MARKERS = [/派发计划/, /创建\s*DAG/i, /子\s*Issue/i, /调度会话/];

export function looksLikeDispatchPrompt(text) {
  const value = String(text ?? '');
  if (!value.trim()) return false;
  if (PLAN_PATH.test(value)) return true;
  return MARKERS.filter(pattern => pattern.test(value)).length >= 2;
}
