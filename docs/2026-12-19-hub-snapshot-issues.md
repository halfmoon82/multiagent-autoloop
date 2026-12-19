# 中台快照：节点事项清单

- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209
- DAG：`docs/dag-plans/hub-snapshot-single-reader.json`（revision 2）

| 顺序 | 节点 | GitHub Issue | 依赖 | 核心验收 |
|---|---|---|---|---|
| 前置 | PR #1202 | https://github.com/halfmoon82/multiagent-autoloop/pull/1202 | 无 | 今日结算改读本地库并合并入 main |
| 1 | `snapshot-core` | https://github.com/halfmoon82/multiagent-autoloop/issues/1210 | PR #1202 | `/v1/stream` 推送 + 30 秒兜底；预计算总览；`cards`/`recentCards`/`tags` 契约；`structuredClone`；`HUB_SNAPSHOT_ENABLED=0` 回退；守卫测试 |
| 2（并行） | `realtime-local` | https://github.com/halfmoon82/multiagent-autoloop/issues/1212 | `snapshot-core` | 写前核对、决策卡、归档/DAG 历史翻页、会话状态改读本地库；HTTP 桩测试完成迁移 |
| 2（并行） | `background-consumers` | https://github.com/halfmoon82/multiagent-autoloop/issues/1211 | `snapshot-core` | 通知/收口/巡检/独立脚本读快照；DAG 探活改 `/healthz`；独立脚本降级跨进程限频 |
| 3 | `integration-review` | https://github.com/halfmoon82/multiagent-autoloop/issues/1213 | 上述全部 | 只读核验：读取计数、SSE 降级、卡片契约、实时性、回退开关 |

各节点详细验收标准与文件范围以 GitHub Issue 与 `docs/2026-12-19-hub-snapshot-spec.md` 为准。
