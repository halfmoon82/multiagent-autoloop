# DAG 节点 Issue 清单

Epic：[#803 NoMoTo 多平台费用统计闭环](https://github.com/halfmoon82/multiagent-autoloop/issues/803)。源合同：[`docs/2026-12-09-cost-accounting-completion-prd.md`](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-09-cost-accounting-completion-prd.md) 与 [`docs/2026-12-09-cost-accounting-completion-spec.md`](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-09-cost-accounting-completion-spec.md)。机器可读拓扑：[`docs/dag-plans/2026-12-09-cost-accounting-completion.json`](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/dag-plans/2026-12-09-cost-accounting-completion.json)。

| 节点 | Issue | 依赖 | 验收 |
|---|---:|---|---|
| `complete-execution-snapshots` | [#805](https://github.com/halfmoon82/multiagent-autoloop/issues/805) | 无 | 依对应 Issue 的验收合同 |
| `provider-price-adapters` | [#806](https://github.com/halfmoon82/multiagent-autoloop/issues/806) | #805 | 依对应 Issue 的验收合同 |
| `cost-view-parity` | [#807](https://github.com/halfmoon82/multiagent-autoloop/issues/807) | #806 | 依对应 Issue 的验收合同 |
| `integration-review` | [#804](https://github.com/halfmoon82/multiagent-autoloop/issues/804) | #807 | 依对应 Issue 的验收合同 |

全部开发节点在隔离 worktree 交付独立 PR；前置节点 PR 经自动独立 Review 并合并后才开始依赖节点。
