# Mac 通知与菜单栏未读列表、「扫描本地项目」一键导入 NoMoTo、协同缺口修复及开放单据收口事项清单

状态：已确认并完成 GitHub 登记（2026-12-16）。

- **GitHub Epic**：[#1101](https://github.com/halfmoon82/multiagent-autoloop/issues/1101)
- **配套 PRD**：`docs/2026-12-16-mac-notify-and-reliability-prd.md`
- **配套 Spec**：`docs/2026-12-16-mac-notify-and-reliability-spec.md`
- **可交互设计基线**：`docs/2026-12-16-mac-notify-and-reliability-design.html`
- **原生 DAG 计划**：`docs/dag-plans/2026-12-16-mac-notify-and-reliability.json`

## 1. 本计划 DAG 节点与子事项映射

| 节点 ID | 子事项 | 关联原单 | 依赖节点 | 设计面 / Playbook 要求 |
| --- | --- | --- | --- | --- |
| `mac-notify-unread-menubar` | [#1102](https://github.com/halfmoon82/multiagent-autoloop/issues/1102) | `#1068` | 无（Wave 1） | `mac-menubar-unread` |
| `project-local-scan-and-wiring` | [#1103](https://github.com/halfmoon82/multiagent-autoloop/issues/1103) | `#1090` | 无（Wave 1） | `project-scan-local-import` + 更新 `docs/install/playbook.md` |
| `pr-review-wake-audit-retry` | [#1104](https://github.com/halfmoon82/multiagent-autoloop/issues/1104) | `#1088` | 无（Wave 1） | 无界面改动 |
| `dag-waiting-card-revive` | [#1105](https://github.com/halfmoon82/multiagent-autoloop/issues/1105) | `#1073` | 无（Wave 1） | 无界面改动 |
| `service-restart-wrapper-force` | [#1106](https://github.com/halfmoon82/multiagent-autoloop/issues/1106) | `#874`、`#994` | 无（Wave 1） | 更新 `docs/install/skills/configuring-runtime/runtime-lifecycle.md` |
| `integration-review` | [#1107](https://github.com/halfmoon82/multiagent-autoloop/issues/1107) | — | 上述全部 5 项 | 只读整合审阅 + 复核下方 17 项已合入旧单证据 |

## 2. 17 项代码已合并上线的历史开放单据核对表（零重复开发，由 `#1107` 复核证据供关单）

| 单号 | 标题摘要 | 主干已合并 PR 证据 |
| --- | --- | --- |
| `#1004` | Epic：DAG 巡检唤醒进主调度会话 + DAG 页只拉在途详情 | PR `#1056`、`#1060`（已随 v2.3.0 发布） |
| `#1005` | `#995`/`#1003` 只读整合审阅 | 统一计划 DAG `dagrun-mxo5f1zm-94000ca0` 整合审阅已完成 |
| `#969` | Epic：Open Factory 规格减阻融合与设计挑战自包含修补 | PR `#999`、`#1001` |
| `#972` | Open Factory 融合整链只读整合审阅 | 合批 DAG `dagrun-mxliedpm-75dd8f5e` 已完成验收 |
| `#919` | 后台源码体检异步启动、未跟踪大缓存与 Mac 报错文案 | PR `#932`、`#945` |
| `#877` | Epic：调度可靠性、费用抓准、全宽横滑与双端发布（R1–R10） | 三条子 DAG 均已合入并随 v2.1.0–v2.3.0 发布 |
| `#865` | 减少调度工程故障弹卡：派发前预防与 Hub 事件自愈 | PR `#891`、`#895`、`#912`、`#920` |
| `#864` | DAG 终结后自动交付完整调度报告并在产物页提供 | PR `#910`、`#914`、`#1032` |
| `#860` | 派发前校验目标项目和 worker 工作区 | PR `#895` |
| `#859` | 核实并启用工程卡退回调度 | PR `#891`、`#920`、`#1046` |
| `#858` | 调度会话收到已确认计划口令后自动预检建链 | PR `#895`、`#1062` |
| `#857` | 整合审阅发现问题后在原 DAG 内完成返工与复审 | PR `#903`（并在 `#1093` 实际跑通原链整合返工） |
| `#824` | 工程类待处理卡自动转调度自愈和自动结案 | PR `#891`、`#920` |
| `#813` | DAG 卡住/被闸事件化唤醒与工程闸门「调度处理中」文案 | PR `#1056`、`#1060`、`#1084` |
| `#811` | DAG worker 超时后重试必败改开新会话 | PR `#825`、`#925` |
| `#749` | 打包含决策卡自定义回答的新 Android APK | v2.0.0–v2.3.0 正式签名 APK 均已打包发布 |
| `#447` | `chain-closeout` 收口链规则关联与暂停 | PR `#780` |

## 3. 维持既有独立边界、不并入本计划的 18 项单据

- **集中推送服务（10 单，按 2026-12-07 主人决定暂放）**：`#642`、`#634`、`#635`、`#636`、`#637`、`#638`、`#639`、`#640`、`#641`、`#776`。
- **竖版宣传片与独立仓（8 单，独立工作区与样片预算审批流）**：`#1018`、`#1019`、`#1020`、`#1021`、`#1022`、`#1023`、`#1024`、`#1025`。
