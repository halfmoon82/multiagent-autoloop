# 中台 Worker 容量利用率 技术规格

状态：已确认。日期：2026-12-31。确认出处：会话 `f1eb1ee6-1a38-4f84-b816-5d72cd88849d`，主人 2026-12-31「PRD 同意定稿，capacity status 这件事情也一并做」。需求与验收以 [PRD](2026-12-31-worker-capacity-utilization-prd.md) 为准；数据口径见 [基线](2026-12-31-worker-capacity-baseline.md)。

## 现状（已核实）

- 上游语义（`app/kernel/decide.ts` `claimNext`、`protocol/rules.ts`）：规则无 `parallel` → 同规则同 lane（lane 恒为空）串行；有 `parallel=N` → 事件 subject 作 lane、跨 subject 最多 N 并发，同 subject 仍串行；`group` 缺省 = 规则名，同 group 的 parallel 必须一致。
- 控制台生成 PR 审阅/返工规则：`src/pr-review-chain.mjs` 的 `generatedPrRules` 返回 review/rework 两条，**不带 parallel**。
- 分档规则：`src/platform-models.mjs` 用 `structuredClone(rule)` 从 base 规则克隆出 `·pr-tier-*`，会继承 base 的 parallel；但 base 没有 parallel，所以分档规则也没有。
- 表单保存：`public/rule-form.mjs` 有「并发上限（可留空）」字段，`src/rules.mjs` `ruleFrom` 解析 `input.parallel`（1–100 整数）；`saveRule` 对已存在规则先 `delete preserved.parallel` 再合并 `...rule` —— 表单**留空保存会清除**已有 parallel，填写则覆盖。
- 历史接线：`src/pr-review-wiring.mjs` 给 `PR独立审阅`/`PR返工` 写过 `parallel: 4`（旧接线路径）；现行 `generatedPrRules`（`pr-review-chain.mjs`）没带。
- 现场 `$STATE/rules.json`：`pr-tier` 规则 174 条、`PR独立审阅/PR返工` base 规则 224 条，`parallel` 全部为空；PR 相关 233 条里 0 条有 parallel。
- 现场教训：12-24 21:14 曾给两条 pr-tier 规则设 `parallel: 2`（12-25 01:53 实证并发成功），12-25 14:38 一次 rules 变更把它们改回 `None`（写入路径未核：表单留空保存会清空 parallel，平台与模型重存则从 base 克隆），12-28 23:16 再存仍为 `None`。

## 契约

1. **生成器带 parallel**：`generatedPrRules` 产出的 review/rework 规则带 `parallel`（常量；建议先 **2**，与旧接线 `pr-review-wiring.mjs` 的 4 相比更保守，可先 2 观察再放大）。`platform-models` 生成的 tier 规则从 base 克隆后自然继承。
2. **存量补齐**：给已有 `PR独立审阅*` / `PR返工*` 规则补 `parallel: 2`（仅 `when.source` 为事件且 subject 为 pr-* 的规则）。cron、subject 单一规则（调度自愈处理、tjfund-gap-fill-researcher、PR审阅链巡检）不动。
3. **幂等**：重复补齐不改已有非空 `parallel`。
4. **一致**：同一 group（缺省=规则名）内 parallel 一致。
5. **可回滚**：删除 parallel 即回串行；保留变更记录。

## 实施步骤（建议）

1. RED：`test/pr-review-chain.test.mjs`（或现有同类）断言 `generatedPrRules` 返回带 `parallel`；`platform-models` 生成 tier 规则带 parallel。
2. GREEN：`src/pr-review-chain.mjs` 给两条规则加 `parallel: 2`。
3. 存量迁移：一次性脚本（state 锁内原子改 `$STATE/rules.json`）或由「平台与模型」重存触发重建（需确认重建会带上 base 的 parallel）。
4. 验证：`npm test`；对现场只读复测同口径基线——看 lane_busy 空槽分钟是否下降、同 subject 是否仍串行、claimable_but_idle 是否不升。

## capacityStatus 空槽归因（主人确认一并做）

现状：`src/capacity-status.mjs` 的 `buildCapacityStatus` 只给 `running / queued / configuredCapacity / dispatchable(null) / waitingReason`，`waitingReason` 只有 `none / configured-capacity-reached / unverified` + DAG 原因；看不出「空槽时到底卡在哪」。

契约（按基线 §2 的分类口径，只读 Hub 已知状态，不调上游）：
- 空槽且 `queued == 0` → `no-queue`；
- 空槽且有 queue → 逐条复算 `claimNext` 的闸门并给出最高频原因：`not-before`（退避）、`lane-busy`（同 (grp,lane) 已 claimed）、`group-parallel`（组 parallel 满）、`rule-max-active` / `agent-max-active`、`paused`、`no-agent`；
- 有可派任务却空槽 → 单独标 `dispatchable-pending`（对应基线 claimable_but_idle）；
- 仍算不出时如实给 `unverified`（不猜）。
- 不改 UI 版式（纯字段+测试）；UI 要改另走设计稿门。

## 不在本规格内

- 上游 kernel 的 worker/claimNext 语义。
- `worker.capacity` 数值调整。
