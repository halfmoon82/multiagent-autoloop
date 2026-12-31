# 中台 Worker 容量利用率 PRD

状态：已确认。日期：2026-12-31。确认出处：会话 `f1eb1ee6-1a38-4f84-b816-5d72cd88849d`，主人 2026-12-31「PRD 同意定稿，capacity status 这件事情也一并做」。
依据：[容量基线](2026-12-31-worker-capacity-baseline.md)、[调度契约](scheduling-contract.md)。
已确认方向（会话 `f1eb1ee6-1a38-4f84-b816-5d72cd88849d`）：主人目标是「不管调度会话、普通会话、设计会话，还是规则触发，只要是派到中台（Hub）的任务，都要尽量把中台的 worker capacity 用满；空槽要能说明原因」；并同意「只动控制台、不动上游」「事件规则按 subject 逐条放开 parallel，cron 保持串行」。

## 1. 问题与用户

中台的 worker capacity（`config.json` 的 `worker.capacity`，当前 5）是「同时在手任务数」的上限。过去 7.9 天只读重放（11373 个分钟样本）显示：平均只占用 1.76 槽（35.1%），满载只占 8.9% 的分钟，91.1% 的分钟有空槽。

空槽里 84.2% 是真的没活；9.0% 是重试退避；6.6% 是「有活但被同规则串行挡住」——几乎全是 PR 独立审阅/返工的各 tier 规则（事件 subject=pr-NNNN，天然可以并行，但规则默认 serial=1）。另有 0.10%（10 分钟）出现「有可派任务却空着」，形似接单交接窗。

用户看不到这些归因，只能看到「有空位但任务在等」，误以为 2.6.3 的容量修复失效。

## 2. 目标与成功标准

1. **有活用满**：事件驱动、同规则内 subject 不同的规则，按 subject 并行（同 subject 仍串行）；不同 PR 的审阅/返工可以同时跑。
2. **生成即带**：控制台生成 PR 审阅/返工规则时默认带 parallel，规则重存（平台与模型页）不再把它抹掉。
3. **不做无谓放开**：cron 规则、subject 单一的规则（如调度自愈处理、tjfund-gap-fill-researcher）保持串行。
4. **空槽可解释**：容量面板/状态能按基线 §2 的类别给出当前空槽原因（已有 `capacityStatus` 的基础上补齐）。

### 可验收指标（对比基线 v1，同口径复测）

| 指标 | 目标 |
|---|---|
| 全部规则的「lane_busy 空槽分钟」（基线 688 分钟/7.9 天；其中 PR 审阅/返工 what-if 可补位上限 171 分钟） | 第一轮 top 规则放开后同口径复测：lane_busy 空槽分钟下降、what-if 可补位分钟归零 |
| 并行后同一 PR 的并发审阅 | 0（同 subject 必须串行） |
| claimable_but_idle 分钟 | 不高于 0.10% |
| parallel 设置留存 | 「平台与模型」重存后 parallel 仍在（回归测试） |
| 未放开的规则 | parallel 字段保持原样（cron / 单一 subject 不动） |

## 3. 非目标与硬边界

- 不改上游内核（worker/kernel 语义），只动控制台（规则生成器 + 存量规则）。
- 不调大 `worker.capacity`（当前没有饱和证据）。
- 不为填满而制造任务、拆任务或空转。
- 不放宽同 subject 串行、审阅占位、合并门禁。
- 不给 cron 规则或 subject 单一的规则开 parallel。
- 不一次性全量改 `rules.json` 的 1080 条规则；逐条（逐批）来，改完可回滚。

## 4. 用户场景与需求

- **S1 两个不同 PR 同时等待审阅**：以前 `PR独立审阅·pr-tier-light` 一次只能跑一个；放开 parallel 后，不同 PR 可同时审阅。基线 §5 已实证：12-24 设过 parallel=2，12-25 01:53 两轮审阅并发。
- **S2 同一 PR 的重审/返工**：仍串行（parallel 的 lane 就是 subject=pr-NNNN），不会同时审同一个 PR。
- **S3 规则重存**：在「平台与模型」页重存后，parallel 不丢。
- **S4 新项目**：新生成 PR 审阅/返工规则自动带 parallel。
- **S5 空槽归因**：状态里能看到当前空槽属于「无排队 / 退避 / 同 subject 串行 / 可并行未放开 / 接单间隙」。

## 5. 范围

- 第一批（先放）：`PR独立审阅·pr-tier-light`、`PR独立审阅·pr-tier-heavy`、`PR独立审阅·gujianzhu·pr-tier-heavy`、`PR独立审阅·OpenMontage·pr-tier-light`、`PR独立审阅·health-service-core·pr-tier-heavy`（基线 what-if 前五，合计 159 分钟上限）及其生成源。
- 第二批：其余 PR 审阅/返工 tier 与 per-project 规则（按基线排名逐条）。
- 具体值（parallel=2 等）与落地步骤见 [spec](2026-12-31-worker-capacity-utilization-spec.md)。
