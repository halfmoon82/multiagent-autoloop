# 中台快照：节点事项清单

- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209
- DAG：`docs/dag-plans/hub-snapshot-single-reader.json`（revision 3）
- 独立排查事项（不在本 DAG 内）：https://github.com/halfmoon82/multiagent-autoloop/issues/1215

| 顺序 | 节点 | GitHub Issue | 依赖 | 核心验收 |
|---|---|---|---|---|
| 前置 | PR #1202 | https://github.com/halfmoon82/multiagent-autoloop/pull/1202 | 无 | 今日结算改读本地库并合并入 main |
| 1 | `snapshot-core` | https://github.com/halfmoon82/multiagent-autoloop/issues/1210 | PR #1202 | 30 秒单读者快照；预计算总览；`cards`/`recentCards`/`tags` 契约；`structuredClone`；`HUB_SNAPSHOT_ENABLED=0` 回退；守卫测试 |
| 2（并行） | `realtime-local` | https://github.com/halfmoon82/multiagent-autoloop/issues/1212 | `snapshot-core` | 写前核对、决策卡、归档/DAG 历史翻页、会话状态改读本地库索引点查；HTTP 桩测试迁移 |
| 2（并行） | `background-consumers` | https://github.com/halfmoon82/multiagent-autoloop/issues/1211 | `snapshot-core` | 通知/收口/巡检/独立脚本读快照；DAG 探活改 `/healthz`；独立脚本降级跨进程限频 |
| 2（并行） | `upstream-summary-plugin` | https://github.com/halfmoon82/multiagent-autoloop/issues/1214 | `snapshot-core` | 中台热插拔只读摘要插件 + 上游 PR；控制台摘要适配层与契约回退测试；本机中台核心零改动 |
| 3 | `integration-review` | https://github.com/halfmoon82/multiagent-autoloop/issues/1213 | 上述全部 | 只读核验：读取计数、实时点查延迟、卡片契约、回退开关与插件独立性 |

各节点详细验收标准与文件范围以 GitHub Issue 与 `docs/2026-12-19-hub-snapshot-spec.md` 为准。
