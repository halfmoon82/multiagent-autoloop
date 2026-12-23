# 主线收口事项清单

状态：已确认；实际 Issue 编号以 GitHub Epic 及节点事项为准。每个节点关联 PR 和验收标准以 `docs/dag-plans/2026-12-23-mainline-closeout.json` 为准。

| 节点 | 既有 PR | 验收重点 |
| --- | --- | --- |
| review-chain | 无 | 审阅巡检可定位、去重并回传；真实规则更改另行授权 |
| project-create | #1311 | 项目名、回车交互、仓库可见性及安全校验 |
| timezone | #1313 | 用户时区、跨日、夏令时和缓存隔离 |
| capacity | #1312 | 容量处理及会话类型边界 |
| design-card | #1315 | 会话隔离和归档恢复 |
| test-baseline | #1317 | 测试夹具、服务关闭及完整检查 |
| harmony-binding | #1314 | 鸿蒙扫码和绑定码 |
| mac-binding | #1316 | Mac 本机及中转绑定 |
| android-binding | #1318 | Android 绑定、无锁自动解锁和错误反馈 |
| peer-isolation | #1319 | 多控制台凭证与通知隔离 |
| binding-integration | #1322 | 在合并后的主线上跨端集成，不重复合入旧分支 |
| integration-review | 无 | 全部节点合并证据、独立审阅、测试、台账与未验真机清单 |

已合并 #1310、#1320、#1323、#1325；不得重复合并。#1310 的既有工作区包含来源未确认的忽略文件，保留至确认归属。
