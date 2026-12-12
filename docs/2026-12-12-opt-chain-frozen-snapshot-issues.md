# Issues：优化编排冻结快照（第 4 条 DAG）

- 总括：[#921](https://github.com/halfmoon82/multiagent-autoloop/issues/921)
- 计划：[docs/dag-plans/2026-12-12-opt-chain-frozen-snapshot.json](dag-plans/2026-12-12-opt-chain-frozen-snapshot.json)

| 子 Issue | 节点 ID | 依赖 | 关键验收 |
| --- | --- | --- | --- |
| [#924](https://github.com/halfmoon82/multiagent-autoloop/issues/924) | `opt-frozen-snapshot-workspace` | 无 | 三棒在 `.worktrees/opt-<chainId>` 快照运行；护栏只校验快照 HEAD 与 status；终态与巡检回收快照；主工作区脏改动与大缓存不再导致失败。 |
| [#927](https://github.com/halfmoon82/multiagent-autoloop/issues/927) | `mac-notify-and-badge` | 无 | Mac 通知真实弹出、权限如实、测试通知、角标与页面一致。 |
| [#928](https://github.com/halfmoon82/multiagent-autoloop/issues/928) | `mac-download-panel` | mac-notify-and-badge | Chrome 式下载栏：列表、进度、Finder 显示、持久化。 |
| [#929](https://github.com/halfmoon82/multiagent-autoloop/issues/929) | `dag-fallback-and-utf8-stream` | 无 | 兜底显示真实执行者与模型；回复无汉字乱码。 |
| [#930](https://github.com/halfmoon82/multiagent-autoloop/issues/930) | `integration-review` | 全部 4 个业务节点 | 只读整合审阅，三套测试全绿。 |
