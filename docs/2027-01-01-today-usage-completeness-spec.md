# 技术规格 Spec：总览今日统计纳入直连会话与根治轮次数据缺失

- **状态**：已确认（2027-01-01）
- **Plan ID**：`2027-01-01-today-usage-completeness`
- **Epic Issue**：[#1643](https://github.com/halfmoon82/multiagent-autoloop/issues/1643)
- **对应 PRD**：[2027-01-01-today-usage-completeness-prd.md](./2027-01-01-today-usage-completeness-prd.md)
- **执行计划**：[docs/dag-plans/2027-01-01-today-usage-completeness.json](./dag-plans/2027-01-01-today-usage-completeness.json)

## 1. 节点拓扑与写范围隔离（纯后端 · 零 UI 改动）

拆分为 **3 个高内聚业务节点 + 1 个只读整合审阅节点**，同波次写范围 100% 零交集：

| 波次 | 节点 ID | Issue | 依赖 | 核心写范围 |
| --- | --- | --- | --- | --- |
| wave-0 | `usage-no-model-and-platform-capture` | #1644 | 无 | `scripts/hub-acp-worker.mjs`, `src/hub-acp-usage.mjs`, `src/provider-usage.mjs`, `test/hub-acp-usage.test.mjs`, `test/provider-usage.test.mjs` |
| wave-0 | `direct-session-ledger-and-subscription-policy` | #1645 | 无 | `src/scheduling-session.mjs`, `src/official-cost.mjs`, `test/scheduling-session.test.mjs`, `test/official-cost.test.mjs` |
| wave-1 | `today-settlement-merge-and-backfill` | #1641 | `usage-no-model-and-platform-capture`, `direct-session-ledger-and-subscription-policy` | `src/usage-settlement.mjs`, `src/project-usage.mjs`, `src/server.mjs`, `test/usage-settlement.test.mjs`, `test/project-usage.test.mjs`, `test/state.test.mjs` |
| wave-2 | `integration-review` | #1646 | 全部 3 个业务节点 | `[]`（只读） |

## 2. 分节点技术规格

### 2.1 `usage-no-model-and-platform-capture`（#1644，wave-0）

1. **无模型执行者统一判定（`d5-1`）**：
   - 导出可复用的无模型执行者识别逻辑（识别 `use === 'command'` 及内置无模型巡检/扫描/路由执行者如 `pr-review-sweep`、`supervisor-scan`、`quota-scan`、`detour-verify`、`pr-dispatch-router-*`、`opt-chain-sweep`、`sched-action` 等），供下游今日结算与项目聚合直接消费。
2. **全平台多源 Token 采集与对账修正（`d5-2`）**：
   - 修通 `scripts/hub-acp-worker.mjs`、`src/hub-acp-usage.mjs`、`src/provider-usage.mjs` 对 WorkBuddy、Claude、Antigravity、Codex、opt-chain 通道的多源 Token 采集与回填（统一汇总 ACP `usage_update`、流式消息 `usage` 与 `result.usage`）；
   - 修正 Claude 多条 SDK 消息与累计配额对账误判 `mismatch` 问题（防止已采到真实 Token 却被整批作废）。

### 2.2 `direct-session-ledger-and-subscription-policy`（#1645，wave-0）

1. **直连会话轮次标识与脱敏不变量（`d4`）**：
   - `src/scheduling-session.mjs`（`#settleObservedUsage`）为控制台直连会话（`role === 'session'`，`kind === 'normal'` 与 `kind === 'design'`）每轮写入稳定唯一防重键 `turnId` 与 `sessionKind`（`normal` / `design`）；
   - 严格保持 `usage-requests.jsonl` 脱敏白名单：绝不写入提示词、回复正文、凭据或个人绝对路径（项目归属由下游结算经 `sessionId` 关联存档/内存解析）。
2. **包月套餐口径固化（`d5-3`）**：
   - 按主人 `d5` 明确决策，`src/official-cost.mjs` 对包月套餐轮次（`billing.subscription`）**不做官价折算**（不产出套餐轮次的 `officialCost`），仅保留 Token 与「套餐内」标识；同步更新 `test/official-cost.test.mjs` 对齐新契约，确保全量测试绿灯。

### 2.3 `today-settlement-merge-and-backfill`（#1641，wave-1）

1. **无模型脚本零误报与旁车按 `runId` 反补（`d5-1` + `d5-2`）**：
   - `src/usage-settlement.mjs` 对命中的无模型执行者统一打 `usageNoModel: true`，在 `src/project-usage.mjs` 与总览汇总中彻底排除于 `missingCostRounds` 之外；
   - 当 Hub run 缺失 `usage` 时，按 `runId` 精确检索当日 `usage-requests.jsonl` 反补真实 Token（绝不伪造费用）。
2. **直连普通/设计会话并入今日总账（`d4`）**：
   - `src/usage-settlement.mjs` 只读消费当日（同 `resolveUsageTimeZone` 结算日）`role === 'session'` 的 `usage-requests.jsonl` 记录，严格排除 `role === 'hub'` / `'worker'` 与含 `runId` 记录（杜绝与 Hub `runs` 双算）；
   - 按 `(sessionId, turnId)` 合并同轮多条底层请求为 1 轮，通过 `sessionId` 关联内存会话或 `console-sessions/<sessionId>.json` 解析并经 `normalizeProjectRoot` 归一化归属项目；
   - 按 `d4` 口径把**轮次计数（`doneToday`）、Token（`input + output`）、实报费用与套餐内标注**统一并入 `computeTodayOverview`、`summarizeTodaySpending` 与 `aggregateProjectUsage`；
   - `src/server.mjs` 将统一后的今日结算透传给 `/api/state` 与 `/api/project-usage`，网页/桌面/鸿蒙/手机端零改版直接生效。

### 2.4 `integration-review`（#1646，wave-2，只读）

- 独立只读审查 3 个业务节点 PR、去重与脱敏不变量、无模型零误报、套餐不折算官价契约，运行 `npm test` 与 `npm run test:browser`，确认 P0–P2 清零。
