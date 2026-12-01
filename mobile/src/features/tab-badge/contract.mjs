// 待办 Tab 条数角标契约（issue #452，主人 2026-12-01 真机定形态）：「待办」Tab 上像角标一样显示开放待办条数。
// 计数与通知角标同一口径（badgeCount(open)，由 core 页待办数据流推送），本模块只管显示文案：
// 0 条不显示；1–99 如实显示；>99 封顶「99+」（简单方案，主人确认取简单方案即可）。
// 纯函数：不触碰浏览器全局、不依赖 Node 内置模块，Node 边界测试与移动端打包器都可导入。
export function formatTabBadge(count) {
  const value = Math.floor(Number(count));
  if (!Number.isFinite(value) || value <= 0) return '';
  return value > 99 ? '99+' : String(value);
}
