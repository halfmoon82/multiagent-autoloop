# 总览「DAG run 进度接入 + App 打断修复」Spec — 2026-11-29

对应 PRD：docs/2026-11-29-overview-dag-progress-prd.md。计划：docs/dag-plans/2026-11-29-overview-dag-progress.json。
设计基线：docs/design/2026-11-29-overview-dag-progress-baseline/（digest b5e44b17…，已批准）。

## 1. App 打断修复（N0）

- 客户端（mobile/app/www/pages/sessions.mjs）：打断按钮在 session.busy 时恒可用（不随输入为空禁用）；空文本点击 = 纯停止（发送 interrupt:true、text 为空）；有文本 = steer；`sendComposer` 静默守卫（write/autogrow 未就绪）改为可见 banner 提示。
- 移动端路由（src/mobile-write.mjs session-message）：interrupt===true 时允许空文本（纯停止语义），非 interrupt 仍拒绝空文本；与服务端 #sendToHub 既有「空文本纯停止」口径对齐。
- 回归测试：RED 复现（空文本被 400 / 按钮禁用）→ GREEN；覆盖纯停止/steer/可见反馈三路径。

## 2. DAG 进度聚合 API（N1）

- 新 src/overview-progress.mjs（或并入既有路由实现）：读运行目录 dag-runs/*.json，把本项目活跃 + 最近完成（上限与串行链口径一致）的 run 转成 progress-view 同构 view（nodes/wave/status.kind/percent/title/extra.current），来源标记 kind:'dag'。
- 并入 GET /api/serial-progress 响应（并列数组或合并列表，保持串行链字段不变，向后兼容）；白名单字段出服务端，不泄露运行目录绝对路径。
- 只读、带缓存 TTL（与 serial-progress 同节奏）；run 文件损坏跳过并如实计数。

## 3. 网页总览接入（N2）

- public/app.mjs 把 DAG view 并入总览项目进度渲染；progress-view 复用 progressRing/progressOverview，来源标签「DAG/串行链」。
- 指针口径修正：progress-view.mjs 的 ring-pointer 从扇区中线改为内圈弧填充末端（nodeInnerProgress 位置），串行链同改；回归测试覆盖。
- 浏览器回归：DAG run 环渲染、并行双指针、点扇区切换详情。

## 4. App 总览接入（N3）

- mobile core.mjs 进度环同口径渲染 DAG view（复用既有 ring 实现）；指针口径同 N2 修正。
- 移动 UI 测试：DAG 环、并行指针、详情切换。

## 5. APK（N4）

- build-apk.mjs 出签名包放 apk/（产物可下载），报告大小与 sha256；不发布。

## 6. 验收命令

npm test；npm run test:browser（UI 改动）
