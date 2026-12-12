# Issues：优化编排冻结快照（第 4 条 DAG）

- 总括：[#921](https://github.com/halfmoon82/multiagent-autoloop/issues/921)
- 计划：[docs/dag-plans/2026-12-12-opt-chain-frozen-snapshot.json](dag-plans/2026-12-12-opt-chain-frozen-snapshot.json)
- 当前修订：revision 4；新增 #931 卡片反馈与 #909 控制台性能，设计原型待批准。

| 子 Issue | 节点 ID | 依赖 | 关键验收 |
| --- | --- | --- | --- |
| [#924](https://github.com/halfmoon82/multiagent-autoloop/issues/924) | `opt-frozen-snapshot-workspace` | 无 | 三棒在 `.worktrees/opt-<chainId>` 快照运行；护栏只校验快照 HEAD 与 status；终态与巡检回收快照；主工作区脏改动与大缓存不再导致失败。 |
| [#927](https://github.com/halfmoon82/multiagent-autoloop/issues/927) | `mac-notify-and-badge` | 无 | Mac 通知真实弹出、权限如实、测试通知、角标与页面一致。 |
| [#928](https://github.com/halfmoon82/multiagent-autoloop/issues/928) | `mac-download-panel` | mac-notify-and-badge | Chrome 式下载栏：列表、进度、Finder 显示、持久化。 |
| [#929](https://github.com/halfmoon82/multiagent-autoloop/issues/929) | `dag-fallback-and-utf8-stream` | 无 | 兜底显示真实执行者与模型；回复无汉字乱码。 |
| [#936](https://github.com/halfmoon82/multiagent-autoloop/issues/936) | `card-answer-feedback` | 无 | #931：三端立即显示已提交、确认后已回答、失败回滚、重复提交明示、成功刷新/手动关闭旧报错、真实项目标签；设计面 `card-answer-feedback`。 |
| [#937](https://github.com/halfmoon82/multiagent-autoloop/issues/937) | `console-poll-performance` | card-answer-feedback | #909：JSON 热点实测、状态缓存与 ETag/增量、精简轮询载荷、失效与兼容回归；无 UI 文件，与卡片节点串行修改服务端。 |
| [#930](https://github.com/halfmoon82/multiagent-autoloop/issues/930) | `integration-review` | 全部 6 个业务节点 | 只读整合审阅；含三端卡片反馈与控制台缓存、ETag、负载/tick 证据；三套测试全绿。 |

可交互设计：[HTML](2026-12-12-mac-client-design.html) / [PNG](2026-12-12-mac-client-design.png)；清单 [design-manifest.json](design/2026-12-12-opt-chain-frozen-snapshot/design-manifest.json)。实现交付后回写 PR 并关闭对应子 Issue，本设计 PR 不关闭业务事项。
