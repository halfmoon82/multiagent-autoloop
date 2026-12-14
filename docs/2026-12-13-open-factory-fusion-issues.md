# Issues：Open Factory 规格减阻融合与设计挑战自包含修补

- **状态**：已确认（2026-12-13 主人确认放行）
- **计划编号**：`2026-12-13-open-factory-fusion`（revision 1，纯后端/控制面逻辑计划，无 UI 改动与设计基线块）
- **总括 Epic**：[#969](https://github.com/halfmoon82/multiagent-autoloop/issues/969)
- **原生 DAG 计划**：`docs/dag-plans/2026-12-13-open-factory-fusion.json`
- **关联文档**：
  - PRD：`docs/2026-12-13-open-factory-fusion-prd.md`
  - Spec：`docs/2026-12-13-open-factory-fusion-spec.md`
  - 前置探查：`docs/2026-12-13-open-factory-console-investigation.md`
  - 运行审计：`docs/2026-12-13-open-factory-runtime-audit.md`

---

## 一、节点事项与依赖拓扑

| 子 Issue | 节点 ID | 波次 / 依赖 | 角色属性 | 关键交付与验收标准 |
| --- | --- | --- | --- | --- |
| [#970](https://github.com/halfmoon82/multiagent-autoloop/issues/970) | `challenge-context-and-readonly-git` | Wave 1 / 无 | 开发 + 独立审阅 | 未放行设计会话启动 `design-challenge` 时将绑定 `planDigest` 的脱敏方案正文物化进冻结快照（不写回主工作区），并冻结会话与未提交台账引用的全部仓内 `docs/**` 文档；`isReadOnlyInspectionCommand` 补齐 fail-closed 只读 `git` 白名单并同步修正 `docs/architecture.md`。 |
| [#971](https://github.com/halfmoon82/multiagent-autoloop/issues/971) | `dag-receipt-verify-rework-feedback` | Wave 1 / 无 | 开发 + 独立审阅 | Hub 轮次终态无生效 advance 时生成去敏非阻塞 `receiptDiag`；`defaultRunTests` 采集 `stderr+stdout` 与超时信号（`<=2000` 字脱敏）并标记短路设计验证为 `not-run`；`outcome:rework` 与 `rework-cycle` 提示词注入上轮受审 `head`、`p0..p3` 与去敏阻断摘要；`buildLedgerInjection` 合并顶层 `node.files` 且锁定存量计划 `createPlanDigest` 逐字节不变。 |
| [#972](https://github.com/halfmoon82/multiagent-autoloop/issues/972) | `integration-review` | Wave 2 / `challenge-context-and-readonly-git`, `dag-receipt-verify-rework-feedback` | 只读整合审阅（`files: []`） | 只读复核 `#970`、`#971` 合入代码与审阅证据，核验零改 Hub 上游核心、零新增阻断门禁、零 UI 改动、台账守护命中及全量 `npm test`、`git diff --check` 全绿且 P0–P2 为 0。 |

---

## 二、原生 DAG 计划摘要（`docs/dag-plans/2026-12-13-open-factory-fusion.json`）

- **执行模式**：2 个写范围零重叠的 Wave 1 并行开发节点 + 1 个依赖全部业务节点的只读整合审阅节点（符合多节点强制 `integration-review` 契约）。
- **高风险可选动作（`optionalHighRiskActions`）**：`[]`（仅使用常规 worktree、运行测试、推分支、开 PR、独立审阅、返工、squash 合并与关闭被取代 PR 标准授权）。
- **收口纪律**：每个业务节点经独立审阅 P0–P2 清零并合并后回写 PR 号、关闭对应子 Issue（`#970`、`#971`），最终由 `#972` 只读整合审阅通过后关闭 Epic `#969`。
