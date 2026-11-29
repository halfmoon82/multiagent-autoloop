# App 端「新建项目 + 会话搜索 + 刷新修复 + APK」节点清单 — 2026-11-29

计划：docs/dag-plans/2026-11-29-app-project-create-search.json（plan_id: `2026-11-29-app-project-create-search`）
设计基线：docs/design/2026-11-29-app-project-create-search-baseline/（已批准，digest 386d8883…）
波次：wave-0→1→2→3 全串行（多节点共享 mobile/app/www/pages/sessions.mjs 写范围）
跨计划依赖：N2 消费在跑计划 2026-11-29-console-project-create-search N1 交付的 POST /api/projects，派发须在该 run 收口后。

## N1 app-session-refresh-fix（wave-0，standard；设计 surface: app-session-resume）

冷启动/回前台加载性能修复（主人 2026-11-29 报告两个问题）：①回前台后会话详情不自动刷新；②解锁后总览/会话 >1 分钟才加载（服务端实测 <150ms，慢在 App 启动链路）。
内容：启动计时埋点（解锁→存储→逐地址探测→首 API→首渲染）→ 按定位修复（并行化/地址 failover/短超时/快照先渲染，PR 说明取舍）→ 回前台详情立即拉取恢复轮询。
验收：回归测试先 RED 后 GREEN；冷启动解锁后 10 秒内可用（原 >60s）；回前台 3 秒内新回复自动显示；定时器唯一不动草稿；npm test 通过。

## N2 app-project-create（wave-1，standard，依赖 N1；设计 surface: app-project-create）

会话页头部「＋」纯图标入口 + bottom sheet 新建面板：kebab-case 实时校验、本地/远端路径实时预览、创建中/成功/分类失败态、成功后就地选中新项目；调 POST /api/projects（只消费不修改）；安全渲染。
验收：单测 + 移动 UI 测试覆盖打开/校验/预览/三结局；npm test 通过。

## N3 app-session-search（wave-2，standard，依赖 N2；设计 surface: app-session-search）

搜索匹配标题/提示词/项目名/归档摘要；进行中/已归档分组 + 条数 + 命中来源 + 高亮；点已归档开只读视图；无结果如实提示；保留既有筛选组合行为并在 PR 说明。
验收：单测 + 移动 UI 测试覆盖分组/空结果/归档打开；npm test 通过。

## N4 app-apk-build（wave-3，light，依赖 N3，无设计）

跑 mobile/app/build-apk.mjs 出签名 APK，放 apk/ 目录（产物可下载，深度 ≤3），文件名含日期/版本，报告大小与校验和；不发布不上传。
验收：构建成功、签名校验通过、产物在约定位置可见。
