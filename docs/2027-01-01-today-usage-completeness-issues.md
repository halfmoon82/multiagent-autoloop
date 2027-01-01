# Issues 清单：今日统计补齐、hub.db 单例、禁发纯 notice 与调度止损优化

- **状态**：已确认（2027-01-01，已含 `#1648`、`#1652` 与 `#1655`）
- **Plan ID**：`2027-01-01-today-usage-completeness`
- **Epic**：[#1643](https://github.com/halfmoon82/multiagent-autoloop/issues/1643)
- **关联文档**：[PRD](./2027-01-01-today-usage-completeness-prd.md)｜[Spec](./2027-01-01-today-usage-completeness-spec.md)｜[DAG 计划](./dag-plans/2027-01-01-today-usage-completeness.json)

## DAG 节点任务（已登记 GitHub，6 业务节点 + 1 只读整合审阅）

| 节点 ID | 子 Issue | 波次 | 依赖 | 核心职责 |
| --- | --- | --- | --- | --- |
| `usage-no-model-and-platform-capture` | [#1644](https://github.com/halfmoon82/multiagent-autoloop/issues/1644) | wave-0 | 无 | 无模型纯脚本自动判定（排除 `opt-chain-stage-*`）+ 全平台多源 Token 采集、普通 Hub `runId` 落账与 4MiB 备份轮转 |
| `direct-session-ledger-and-subscription-policy` | [#1645](https://github.com/halfmoon82/multiagent-autoloop/issues/1645) | wave-0 | 无 | 直连普通/设计会话写入稳定 `turnId` 与 `sessionKind`（零绝对路径脱敏）+ 包月套餐只标「套餐内」不做官价折算 |
| `today-settlement-merge-and-backfill` | [#1641](https://github.com/halfmoon82/multiagent-autoloop/issues/1641) | wave-1 | `usage-no-model-and-platform-capture`, `direct-session-ledger-and-subscription-policy` | 无模型脚本零误报 + 双文件旁车按 `runId` 反补 Token + 直连会话三项并入总览（含默认时区）与缓存即时刷新 |
| `block-non-decision-notice-cards` | [#1652](https://github.com/halfmoon82/multiagent-autoloop/issues/1652) | wave-1 | `usage-no-model-and-platform-capture` | 源头回执禁发 + 卡片路由/收口硬拦截无选项与无决策要求的 Hub `notice` 进入决策卡 |
| `shared-hub-db-readonly-pool` | [#1648](https://github.com/halfmoon82/multiagent-autoloop/issues/1648) | wave-2 | `today-settlement-merge-and-backfill` | 合并 11 条重复 `hub.db` 只读连接为共享单例池、文件替换自动重开并修净全部未关闭路径 |
| `receipt-repair-and-light-rework-escalation` | [#1655](https://github.com/halfmoon82/multiagent-autoloop/issues/1655) | wave-2 | `block-non-decision-notice-cards` | 收尾纯回执格式补修解耦主计时/正式重试预算（不放宽 180m）+ 轻模型二轮返工按原因阶梯升档（`light → standard`） |
| `integration-review` | [#1646](https://github.com/halfmoon82/multiagent-autoloop/issues/1646) | wave-3 | 全部 6 个业务节点 | 只读全链整合审阅与 `npm test` / `npm run test:browser` 全量验收 |
