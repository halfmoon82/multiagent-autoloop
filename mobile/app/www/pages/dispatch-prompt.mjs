// 调度口令识别（App 端副本，2026-12-04 主人选定方案二）。
// 网页与 App 是两个独立打包，口径必须逐字一致：test/dispatch-prompt.test.mjs 对两份实现做同表比对。
// 命中时新建页把类型「预选」为调度会话：不自动创建、不自动发送，用户手动改选始终优先。
export const DISPATCH_PRESELECT_HINT = '识别到调度口令：已预选调度会话，可手动改选。';

const PLAN_PATH = /docs\/dag-plans\/[A-Za-z0-9][A-Za-z0-9._-]*\.json/i;
const MARKERS = [/派发计划/, /创建\s*DAG/i, /子\s*Issue/i, /调度会话/];

export function looksLikeDispatchPrompt(text) {
  const value = String(text ?? '');
  if (!value.trim()) return false;
  if (PLAN_PATH.test(value)) return true;
  return MARKERS.filter(pattern => pattern.test(value)).length >= 2;
}
