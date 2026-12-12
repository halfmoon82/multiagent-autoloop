# Issues：优化编排冻结快照（第 4 条 DAG）

- 总括：[#921](https://github.com/halfmoon82/multiagent-autoloop/issues/921)
- 计划：[docs/dag-plans/2026-12-12-opt-chain-frozen-snapshot.json](dag-plans/2026-12-12-opt-chain-frozen-snapshot.json)

| 子 Issue | 节点 ID | 依赖 | 关键验收 |
| --- | --- | --- | --- |
| [#924](https://github.com/halfmoon82/multiagent-autoloop/issues/924) | `opt-frozen-snapshot-workspace` | 无（单业务节点，免整合审阅） | 三棒在 `.worktrees/opt-<chainId>` 快照运行；护栏只校验快照 HEAD 与 status；终态与巡检回收快照；主工作区脏改动与大缓存不再导致失败。 |
