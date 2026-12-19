# 中台快照：节点事项清单

- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209
- DAG：`docs/dag-plans/hub-snapshot-single-reader.json`

| 顺序 | 节点 | GitHub Issue | 依赖 | 核心验收 |
|---|---|---|---|---|
| 前置 | PR #1202 | https://github.com/halfmoon82/multiagent-autoloop/pull/1202 | 无 | 今日结算改读本地库并合并入 main |
| 1 | `snapshot-core` | https://github.com/halfmoon82/multiagent-autoloop/issues/1210 | PR #1202 | 10 个并发前端 60 秒仅 2 次中台读取；失败保留旧快照并带 stale；守卫测试建立 |
| 2 | `realtime-local` | https://github.com/halfmoon82/multiagent-autoloop/issues/1212 | `snapshot-core` | 写前核对、决策卡、归档/DAG 历史翻页、会话轮次信息改读本地库，速度不降 |
| 3 | `background-consumers` | https://github.com/halfmoon82/multiagent-autoloop/issues/1211 | `snapshot-core`、`realtime-local` | 通知/收口/巡检/独立脚本读快照；守卫白名单收紧为最终 3 个文件 |
| 4 | `integration-review` | https://github.com/halfmoon82/multiagent-autoloop/issues/1213 | 上述全部 | 只读核验：白名单 3 个文件、10 分钟读取计数达标、实时性不降、重启不空白 |

各节点详细验收标准与文件范围以 GitHub Issue 与 `docs/2026-12-19-hub-snapshot-spec.md` 为准。
