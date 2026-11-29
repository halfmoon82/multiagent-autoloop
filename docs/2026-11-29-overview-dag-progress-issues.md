# 总览「DAG run 进度接入 + App 打断修复」节点清单 — 2026-11-29

计划：docs/dag-plans/2026-11-29-overview-dag-progress.json（plan_id: `2026-11-29-overview-dag-progress`）
设计基线：docs/design/2026-11-29-overview-dag-progress-baseline/（已批准，digest b5e44b17…）
波次：wave-0（N0∥N1）→ wave-1（N2∥N3）→ wave-2（N4）

## N0 app-steer-interrupt-fix（wave-0，standard；设计 surface: app-steer-interrupt）

App 打断修复：忙时按钮恒可用；空文本=纯停止（移动端路由放行 interrupt 空文本）；有文本=steer；静默守卫改可见提示。
验收：RED→GREEN 回归测试覆盖纯停止/steer/可见反馈；npm test 通过。

## N1 overview-dag-progress-api（wave-0，standard，无设计）

服务端把活跃+最近 DAG run 聚合为 progress-view 同构数据并入 /api/serial-progress（向后兼容、白名单字段、缓存 TTL、损坏跳过）。
验收：单测覆盖聚合/兼容/降级；npm test 通过。

## N2 web-overview-dag-progress（wave-1，standard，依赖 N1；设计 surface: overview-dag-progress）

网页总览接入 DAG 环（来源标签区分）；指针口径修正为进度弧填充末端（含串行链回归）。
验收：单测+浏览器回归（DAG 环/并行双指针/点选详情）；npm test + test:browser 通过。

## N3 app-overview-dag-progress（wave-1，standard，依赖 N1，与 N2 并行；设计 surface: app-overview-dag-progress）

App 总览进度环同口径接入 DAG view + 指针口径修正。
验收：移动 UI 测试；npm test 通过。

## N4 overview-apk-build（wave-2，light，依赖 N0+N3，无设计）

签名 APK 放 apk/（产物可下载），报告大小与 sha256；不发布。
