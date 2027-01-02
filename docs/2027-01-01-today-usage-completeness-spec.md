# 技术规格 Spec：今日统计补齐、hub.db 单例、禁发纯 notice 与调度止损优化

- **状态**：已确认（2027-01-01，已含 `#1648`、`#1652` 与 `#1655`）
- **Plan ID**：`2027-01-01-today-usage-completeness`
- **Epic Issue**：[#1643](https://github.com/halfmoon82/multiagent-autoloop/issues/1643)
- **对应 PRD**：[2027-01-01-today-usage-completeness-prd.md](./2027-01-01-today-usage-completeness-prd.md)
- **执行计划**：[docs/dag-plans/2027-01-01-today-usage-completeness.json](./dag-plans/2027-01-01-today-usage-completeness.json)

## 1. 节点拓扑与写范围隔离（纯后端 · 零 UI 改动）

拆分为 **6 个高内聚业务节点 + 1 个只读整合审阅节点**，同波次写范围 100% 零交集：

| 波次 | 节点 ID | Issue | 依赖 | 核心写范围 |
| --- | --- | --- | --- | --- |
| wave-0 | `usage-no-model-and-platform-capture` | #1644 | 无 | `src/hub-acp-worker.mjs`, `src/console-acp-worker.mjs`, `src/hub-acp-usage.mjs`, `src/provider-usage.mjs`, `src/chain-usage.mjs`, `src/opt-chain.mjs`, `test/usage-receipt-pipeline.test.mjs`, `test/provider-usage-pipeline.test.mjs`, `test/chain-usage.test.mjs` |
| wave-0 | `direct-session-ledger-and-subscription-policy` | #1645 | 无 | `src/scheduling-session.mjs`, `src/official-cost.mjs`, `test/scheduling-session.test.mjs`, `test/official-cost.test.mjs`, `test/billing-label.test.mjs` |
| wave-1 | `today-settlement-merge-and-backfill` | #1641 | `usage-no-model-and-platform-capture`, `direct-session-ledger-and-subscription-policy` | `src/usage-settlement.mjs`, `src/project-usage.mjs`, `src/server.mjs`, `test/usage-settlement-accuracy.test.mjs`, `test/project-usage.test.mjs`, `test/state.test.mjs` |
| wave-1 | `block-non-decision-notice-cards` | #1652 | `usage-no-model-and-platform-capture` | `src/card-router.mjs`, `src/card-routing.mjs`, `src/card-quality.mjs`, `src/card-closeout.mjs`, `src/console-acp-worker.mjs`, `test/card-router.test.mjs`, `test/card-routing-selfheal.test.mjs`, `test/card-quality.test.mjs`, `test/worker-receipt-boundary.test.mjs` |
| wave-2 | `shared-hub-db-readonly-pool` | #1648 | `today-settlement-merge-and-backfill` | `src/hub-usage-db.mjs`, `src/hub-scheduling-session.mjs`, `src/notifier.mjs`, `src/dag-runtime.mjs`, `src/chain-usage.mjs`, `src/usage-settlement.mjs`, `src/server.mjs`, `scripts/pr-review-sweep.mjs`, `test/hub-usage-db.test.mjs`, `test/hub-scheduling-session.test.mjs`, `test/notifier.test.mjs`, `test/dag-runtime.test.mjs`, `test/hub-state-readers-guard.test.mjs` |
| wave-2 | `receipt-repair-and-light-rework-escalation` | #1655 | `block-non-decision-notice-cards` | `src/dag-run.mjs`, `src/dag-approach.mjs`, `src/dag-controller.mjs`, `src/console-acp-worker.mjs`, `src/pr-review-chain.mjs`, `src/pr-review-sweep.mjs`, `test/dag-run.test.mjs`, `test/dag-approach.test.mjs`, `test/dag-controller-rework.test.mjs`, `test/pr-review-sweep.test.mjs`, `test/console-acp-worker.test.mjs` |
| wave-3 | `integration-review` | #1646 | 全部 6 个业务节点 | `[]`（只读） |

## 2. 分节点技术规格

### 2.1 `usage-no-model-and-platform-capture`（#1644，wave-0）

1. **无模型执行者统一判定（`d5-1`，修补 P0-2）**：
   - 在 `src/chain-usage.mjs` 的 `noModelAgentsOf` 基础上统一识别无模型纯脚本执行者（`use === 'command'` 及内置无模型巡检/扫描/路由脚本），**并显式排除真实调用大模型的 `opt-chain-stage-*` 执行者**（防止误杀），供下游今日结算与项目聚合直接复用。
2. **全平台多源 Token 采集、Hub `runId` 落账与账本安全轮转（`d5-2`，修补 P0-2 / P1-4）**：
   - 在真实核心实现 `src/console-acp-worker.mjs`、`src/hub-acp-worker.mjs`、`src/hub-acp-usage.mjs`、`src/provider-usage.mjs`、`src/opt-chain.mjs` 修通 WorkBuddy、Claude、Antigravity、Codex 及 `opt-chain-stage-*` 多源 Token 采集与回填，修正 Claude 多条 SDK 消息与累计配额对账误判 `mismatch`；
   - `src/console-acp-worker.mjs` 写入 `usage-requests.jsonl` 时，除 DAG `runId` 外一并将普通 Hub run 的数字 `runId`（来自 `worker/runs/<runId>-<attempt>/context.json`）落账，确保非 DAG Hub run 也能按 `runId` 精确反补；
   - `src/provider-usage.mjs` 4 MiB 轮转改为保留 `.1` 备份文件（`usage-requests.jsonl.1`），杜绝单日超 4 MiB 时清空文件丢失当日已计账目。

### 2.2 `direct-session-ledger-and-subscription-policy`（#1645，wave-0）

1. **直连会话轮次标识与脱敏不变量（`d4`）**：
   - `src/scheduling-session.mjs`（`#settleObservedUsage`）为控制台直连会话（`role === 'session'`，`kind === 'normal'` 与 `kind === 'design'`）每轮写入稳定唯一防重键 `turnId` 与 `sessionKind`（`normal` / `design`）；
   - 严格保持 `usage-requests.jsonl` 脱敏白名单：绝不写入提示词、回复正文、凭据或个人绝对路径（项目归属由下游结算经 `sessionId` 关联存档/内存解析）。
2. **包月套餐口径固化（`d5-3`，修补 P2-5）**：
   - 按主人 `d5` 明确决策，`src/official-cost.mjs` 严格确保 `mode: 'subscription'` 包月套餐轮次仅归类 `billing.subscription`（「套餐内」）且**不做官价折算**（不生成套餐轮次的 `officialCost`）；
   - **严禁破坏按量付费（`pay-as-you-go`）既有的官价估算契约**，确保 `test/official-cost.test.mjs`、`test/billing-label.test.mjs` 等全部既有按量计费契约测试保持全绿。

### 2.3 `today-settlement-merge-and-backfill`（#1641，wave-1）

1. **无模型脚本零误报与旁车双文件按 `runId` 反补（`d5-1` + `d5-2`，修补 P1-4）**：
   - `src/usage-settlement.mjs` 消费 `noModelAgentsOf`（排除 `opt-chain-stage-*`）对无模型执行者统一打 `usageNoModel: true`，彻底不计入 `missingCostRounds`；
   - 读侧同时读取 `usage-requests.jsonl` 与轮转备份 `usage-requests.jsonl.1`，当 Hub run 缺 `usage` 时按 `runId` 精确反补真实 Token（绝不伪造费用）。
2. **直连普通/设计会话并入今日总账与缓存及时刷新（`d4`，修补 P1-4 / P2-3）**：
   - `src/usage-settlement.mjs` 消费当日（同 `resolveUsageTimeZone` 结算日）`role === 'session'` 的直连会话记录，按 `(sessionId, turnId)` 合并同轮多请求并严格排除 `role === 'hub'` / `'worker'` 与含 `runId` 记录（杜绝与 Hub `runs` 双算），经 `sessionId` 关联内存会话或 `console-sessions/<sessionId>.json` 解析并经 `normalizeProjectRoot` 归一化归属项目；
   - 按 `d4` 口径将**轮次计数（`doneToday`）、Token（`input + output`）、实报费用与套餐内标注**并入总览与按项目今日统计；**默认主机时区路径（未显式传 `timeZone` 时）同样叠加直连会话今日轮次到 `totals.doneToday`**（兼容空运行目录静态测试）；
   - `src/server.mjs` 将 `usage-requests.jsonl` 的文件签名（`ino:size:mtimeMs`）纳入 `/api/state` 与 `/api/project-usage` 预计算缓存失效键，确保直连会话刚结束时即使 Hub `state.seq` 未变也能立即反映最新统计，零前端版式改动。

### 2.4 `block-non-decision-notice-cards`（#1652，wave-1）

1. **回执源头禁发纯 `notice` 进 Hub 决策卡（`src/console-acp-worker.mjs`）**：
   - 更新调度与后台 worker 回执提示词：严禁使用 `notice` 发中台卡片，普通通知、进度与需跟踪工程异常一律走会话正文或调度事件；
   - 在回执出口增加结构化过滤守卫：任何 `notice`（或无 ≥2 个真实选项且不含明确凭据/密钥/人工授权请求的回执卡片项）不得写入 Hub 卡片表，剥离并保留原文到会话输出/事件留痕，避免静默丢信息。
2. **卡片路由与收口硬拦截（`src/card-router.mjs`、`src/card-routing.mjs`、`src/card-quality.mjs`、`src/card-closeout.mjs`）**：
   - 泛化替换极窄的 `isSchedulingProgressNotice` 正则：凡 `kind === 'notice'` 且 `realDecisionOptions(card).length < 2`、且不属于明确凭据/密钥/真机操作授权或系统兜底呈报（`fallbackPresented`）的纯通知卡片，统一判定转调度/自动收口归档，严禁进入「待我处理」决策卡列表与人工通知；
   - 保持真正 ≥2 选项的决策卡与凭据/真机硬门禁正常送达主人，绝不误吞真实人工阻塞。

### 2.5 `shared-hub-db-readonly-pool`（#1648，wave-2）

1. **按规范化路径共享只读 `DatabaseSync` 单例池**：
   - 在 `src/hub-usage-db.mjs` 实现按规范化绝对路径（`realpath` 回退 `path.resolve`）复用的只读连接池，导出 `getSharedHubDb(root, opts)`、`closeSharedHubDb(root, opts)`、`closeAllSharedHubDbs()`；
   - 保持 `readOnly: true` 与 `PRAGMA busy_timeout = 2000`；库尚未生成或暂时不可读时不缓存永久失败态，后续请求可自动重试；检测文件 `ino`/`dev` 变化（如 `hub.db` 被重建或替换）时先安全关闭旧句柄再重开，避免读到陈旧 inode；
   - `createUsageRunsReader` 与 `createHubCardReaders` 底层全部改为复用共享单例，并暴露 `.close()` 方法释放/解绑（不破坏原有 `USAGE_DB_UNREADABLE` 显式报错契约）。
2. **统一收口 11 条重复只读连接并修净未关闭路径**：
   - `src/hub-scheduling-session.mjs`：移除独立 `new DatabaseSync(file, { readOnly: true })`，与 `cardReaders` 共用同一共享只读单例，并补齐释放/关闭入口；
   - `src/notifier.mjs`、`src/dag-runtime.mjs`（`finalReportRunsReaders` 与 `createHubCardReaders`）：统一走共享单例，控制器停止/关闭时释放清理；
   - `src/chain-usage.mjs`、`src/usage-settlement.mjs`（`settlementReaders`）：统一走共享单例并支持按 root 清理；
   - `src/server.mjs`（`localRunReaders` 与 `hubCardReaders`）：复用共享单例，在 `server.on('close', ...)` 清理对应 root 缓存与关闭句柄（防止测试与重启残留句柄泄漏）；
   - `scripts/pr-review-sweep.mjs`：进程退出 `finally` 显式关闭只读连接。

### 2.6 `receipt-repair-and-light-rework-escalation`（#1655，wave-2）

1. **收尾回执补修与主任务计时 / 正式失败次数解耦（不放宽全局 180 分钟硬上限）**：
   - **不修改全局 180 分钟默认会话上限**：避免跑飞的重活无限霸占槽位与额度（长活继续按规则单独配专用长时限执行者）。
   - `src/dag-run.mjs` 与 `src/dag-controller.mjs`：对已完成业务但仅因回执缺失/格式不合规导致的 `no-valid-advance` 补修引入有界 `receipt-repair` 路径（`MAX_RECEIPT_REPAIRS = 2`），在 `effectiveAttempt()` 中扣除（比照 `waiting` `#455`），并加入可恢复取消原因白名单，使纯格式补修不消耗正式 `MAX_ATTEMPTS = 3` 失败预算、不重做整轮业务；超过 2 次仍无法产出合法回执时按既有失败流程收口，绝不死循环。
   - `src/console-acp-worker.mjs`：给 `workerReceiptRepair` 轻量无工具补修轮配置独立的短时限预算（与主任务 180 分钟墙钟解耦），防止临近收尾撞线时一刀切毁掉已完成的业务成果。
2. **轻模型连续返工第 2 轮按原因阶梯升档（`light → standard`）**：
   - `src/dag-approach.mjs` 与 `src/dag-controller.mjs`：新增纯判定函数 `shouldEarlyStepUpLightTier({ currentTier, failureCategory, effectiveAttempt, reworkCount })`——当 `light` 档节点进入第 2 轮返工/重试且失败根因非外部/瞬态故障（严格排除 `env`、`auth`、`deps`、`test_baseline`、`timedOut`、`signal`）时，自动阶梯升一档（`light → standard`），不必等满 3 轮；严守 `heavy` 封顶、永不自动进 `xhigh`，并保持 `standard`/`heavy` 既有 `MAX_ATTEMPTS = 3` 与 `canBumpTierForFailure` 契约不变。
   - `src/pr-review-chain.mjs` 与 `src/pr-review-sweep.mjs`：独立 PR 审阅链因 `CHANGES` 派发第 2 轮返工（`round >= 2`）且原返工档为 `light` 时，经 `prDispatchType(rules, route.reworkType, 'standard')` 自动阶梯升一档（无分档返工规则时安全回落基础返工规则），封顶 `heavy`、绝不自动进 `xhigh`。

### 2.7 `integration-review`（#1646，wave-3，只读）

- 独立只读审查全部 6 个业务节点 PR：核查去重与脱敏不变量、无模型零误报（且不误杀 `opt-chain-stage-*`）、4 MiB 轮转不丢账、默认时区 `doneToday` 生效与缓存即时失效、套餐不折算官价且不破坏按量付费官价契约、`hub.db` 共享只读单例收敛与全部未关闭路径清理、无选项无决策要求 `notice` 在源头与路由两道硬拦截且不误吞真决策/凭据硬门禁，以及收尾回执补修解耦（不放宽全局 180 分钟、最多 2 次不扣正式尝试）与轻模型二轮返工按原因阶梯升档（`light → standard`、外部/瞬态不误升、绝不进 `xhigh`），运行 `npm test` 与 `npm run test:browser`，确认 P0–P2 清零。
