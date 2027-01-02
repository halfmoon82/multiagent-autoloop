# 事项拆解清单：NoMoTo 风险分层验证预算、测试盘点隔离与 Worker 用量可观测优化

- **状态**：已确认（2026-12-31）
- **Plan ID**：`2026-12-31-efficiency-verify-token-opt`
- **Epic Issue**：[#1586](https://github.com/halfmoon82/multiagent-autoloop/issues/1586)
- **PRD / Spec**：[PRD](./2026-12-31-efficiency-verify-token-opt-prd.md)｜[Spec](./2026-12-31-efficiency-verify-token-opt-spec.md)
- **DAG 计划**：[docs/dag-plans/2026-12-31-efficiency-verify-token-opt.json](./dag-plans/2026-12-31-efficiency-verify-token-opt.json)

| 波次 | 节点 ID | 标题 | 依赖 | GitHub Issue | 设计表面 |
| --- | --- | --- | --- | --- | --- |
| Wave 1 | `phase0-inventory-and-env` | 6 维度测试盘点、打包烟测缓存实测、test:base/release 拆分与测试环境隔离 | 无 | [#1587](https://github.com/halfmoon82/multiagent-autoloop/issues/1587) | — |
| Wave 1 | `claude-worker-usage-observability` | 分离 Claude worker 用量宽松观测与严格定价，补齐失败与异常轮脱敏账本 | 无 | [#1588](https://github.com/halfmoon82/multiagent-autoloop/issues/1588) | — |
| Wave 2 | `verify-budget-and-cache-contract` | 落地 V0–V3 风险分层验证预算（声明∪真实 diff）与精确同提交缓存契约 | `phase0-inventory-and-env` | [#1589](https://github.com/halfmoon82/multiagent-autoloop/issues/1589) | — |
| Wave 3 | `structured-triage-and-timeout-rerun` | 结构化优先验证失败分流与明确瞬态超时的单次无模型完整复跑 | `verify-budget-and-cache-contract`、`claude-worker-usage-observability` | [#1590](https://github.com/halfmoon82/multiagent-autoloop/issues/1590) | — |
| Wave 4 | `integration-review` | 风险分层验证与用量可观测优化全链独立只读整合审阅 | 全部 4 个业务节点 | [#1591](https://github.com/halfmoon82/multiagent-autoloop/issues/1591) | — |
