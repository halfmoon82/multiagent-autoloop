# Issues：第 4 条 DAG（优化编排冻结快照、Mac 体验、卡片反馈、轮询降载、会话保序去轮询闹钟与审阅自动举证）

- 总括：[#921](https://github.com/halfmoon82/multiagent-autoloop/issues/921)
- 计划：[docs/dag-plans/2026-12-12-opt-chain-frozen-snapshot.json](dag-plans/2026-12-12-opt-chain-frozen-snapshot.json)
- 当前修订：revision 7（8 个业务节点 + 1 个只读整合审阅节点；已并入 #943 Mac/网页会话状态与已运行计时防卡死；4 面离线交互设计基线已获主人「确认设计稿」批准并落盘 `design-approval.json`，`designDigest: 885506c1e7e8a26e8365e8664bfc0a9e1af792576699ad770458af90aca02aee`）。

| 子 Issue | 节点 ID | 依赖 | 设计面 | 关键验收 |
| --- | --- | --- | --- | --- |
| [#924](https://github.com/halfmoon82/multiagent-autoloop/issues/924) | `opt-frozen-snapshot-workspace` | 无 | 无 | 三棒在 `.worktrees/opt-<chainId>` 快照运行；树哈希兼容断点续棒；护栏只校验快照；终态与巡检回收；主工作区脏改动与 GB 缓存不再导致失败。 |
| [#927](https://github.com/halfmoon82/multiagent-autoloop/issues/927) | `mac-notify-and-badge` | 无 | `mac-notify-permission` | #904：原生权限探针与三态提示、带声音测试通知、投递记录、未作答待办角标与页面同口径且轮询失败不归零。 |
| [#928](https://github.com/halfmoon82/multiagent-autoloop/issues/928) | `mac-download-panel` | `mac-notify-and-badge` | `mac-download-panel` | #905：Chrome 式下载图标与列表、进度/取消/重试、Finder 显示/打开、重名加序号与持久化。 |
| [#929](https://github.com/halfmoon82/multiagent-autoloop/issues/929) | `dag-fallback-and-utf8-stream` | 无 | `dag-node-fallback` | #907 #926：旧控制台兜底显示已上报执行者与模型；ACP 分段流式回复无汉字乱码。 |
| [#936](https://github.com/halfmoon82/multiagent-autoloop/issues/936) | `card-answer-feedback` | 无 | `card-answer-feedback` | #931 #943：三端卡片即时反馈与已答扣减角标、旧报错清理、真实项目名；Mac/网页「已运行」本地秒跳、活跃会话独立轻刷与超时接管防卡死。 |
| [#937](https://github.com/halfmoon82/multiagent-autoloop/issues/937) | `console-poll-performance` | `card-answer-feedback` | 无 | #909：预序列化缓存与并发 miss 合并、兼容有/无条件头客户端、默认列表减重 ≥70%、心跳延迟受控。 |
| [#941](https://github.com/halfmoon82/multiagent-autoloop/issues/941) | `scheduling-turn-and-timer-stream` | `dag-fallback-and-utf8-stream`, `console-poll-performance`, `review-claim-and-ledger-proof` | 无 | #935：同会话连发消息按序排队入档不吞回复、被动事件唤醒回复进聊天流、剥离并禁止调度轮询 `timers`（0 空轮 Token）、补齐后台 202 建链失败 0 Token 自动唤醒。 |
| [#942](https://github.com/halfmoon82/multiagent-autoloop/issues/942) | `review-claim-and-ledger-proof` | 无 | 无 | #938：审阅 run 终态即按真实 holder 释放占位、复审优先续接原审阅上下文、台账从 base 取信实跑回归测试免机械手写豁免。 |
| [#930](https://github.com/halfmoon82/multiagent-autoloop/issues/930) | `integration-review` | 全部 8 个业务节点 | 无 | 只读整合审阅；核对全部 8 项业务与跨节点契约，三套总测试全绿且 P0–P2 为 0。 |

可交互设计：[HTML](2026-12-12-mac-client-design.html) / [PNG](2026-12-12-mac-client-design.png)；清单 [design-manifest.json](design/2026-12-12-opt-chain-frozen-snapshot/design-manifest.json)。实现交付后回写 PR 号并关闭对应子 Issue 与来源工单。
