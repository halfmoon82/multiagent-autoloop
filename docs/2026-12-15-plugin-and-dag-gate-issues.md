# App 插件面板隔离、DAG 暂停文案、远程一键导入与项目显式登记表事项映射

状态：已确认（2026-12-15）。原始事项：#906、#766（界面文案部分；控制器部分在 `2026-12-15-pr-chain-callback` 的 `dag-review-retry-gate`）、#1063、#1064。

- Epic 总事项：[#1065](https://github.com/halfmoon82/multiagent-autoloop/issues/1065)
- 节点子事项：[#1066](https://github.com/halfmoon82/multiagent-autoloop/issues/1066)、[#1067](https://github.com/halfmoon82/multiagent-autoloop/issues/1067)、[#1069](https://github.com/halfmoon82/multiagent-autoloop/issues/1069)、[#1070](https://github.com/halfmoon82/multiagent-autoloop/issues/1070)、[#1071](https://github.com/halfmoon82/multiagent-autoloop/issues/1071)

| 节点 ID | 子事项 | 关联原始事项 | 波次与依赖 | 设计面（Surface） |
| --- | --- | --- | --- | --- |
| `dag-gate-wording-ui` | #1066 | #766（界面部分） | Wave 1（无前置） | `dag-gate-wording-ui` |
| `mobile-plugin-panel-bridge` | #1067 | #906 | Wave 1（无前置） | `mobile-plugin-panel-bridge` |
| `remote-plugin-local-import` | #1069 | #1063（卡 444） | Wave 2（依赖 `mobile-plugin-panel-bridge`） | `remote-plugin-local-import` |
| `approved-projects-registry` | #1070 | #1064 | Wave 3（依赖 `remote-plugin-local-import`） | `approved-projects-registry` |
| `integration-review` | #1071 | Epic #1065 | Wave 4（依赖全部 4 个业务节点，只读） | 只读核验全部 4 个设计面 |

派发顺序：待当前在途统一计划 DAG 完成后，由调度会话 `66388ce2` 与 `docs/dag-plans/2026-12-15-pr-chain-callback.json` 一起安排派发；两份计划的业务节点 `contract.files` 交集为空。各节点交付合并后回写 PR 号并关闭对应子事项。
