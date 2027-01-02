# 中台 Worker 容量利用率基线（只读测量）

状态：只读测量记录（未改任何规则、服务或配置）。日期：2026-12-31（+08:00）。
数据源：`autoloop-pilot.kRAgDa-state/hub.db` 的 `facts` 变更日志（seq 1–378698）逐条重放；窗口 2026-12-24 00:00 → 2026-12-31 约 21:32，共 11373 个分钟快照。

## 口径 v1（本文件即口径定义）

- **容量 C** = `config.json` 的 `worker.capacity`，当前 **5**。这是 Hub 这台 worker（`macminidemac-mini`）的「同时在手任务」上限：上游 worker 只有 `held < capacity` 时才向 Hub 要活（`app/worker/worker.ts` 的 `capacity: held.length < capacity`）。
- **样本**：按 `facts` 重放的状态（rules / pauses / limits / runs 都用当时的历史值，不是当前值），每分钟整点快照一次。
- **claimed**：Hub 中 `state=claimed` 的 run 数。**空槽分钟** = claimed < C 的分钟。
- **可派判定**：照 `app/kernel/decide.ts` 的 `claimNext` 逐条复算：规则存在且未暂停 → 有可接单 agent（fallback 链、额度）→ `not_before` 已到 → 同 `(grp, lane)` 无 claimed → 同 `grp` 的 parallel 未满 → `rule.maxActive` → `agent.maxActive`。
- **排队原因**：取上面顺序里第一个不满足的闸门（`lane_busy` / `group_parallel` / `not_before` / …）。
- **局限**：分钟粒度，亚分钟的接单间隙会漏掉；「若开 parallel 会怎样」是按历史 subject 做的上限估计（见 §4），不是预测。

## 1. 总体：平均只占 1.76 / 5

| claimed | 分钟数 | 占比 |
|---|---|---|
| 0 | 2677 | 23.6% |
| 1 | 3271 | 28.8% |
| 2 | 2263 | 19.9% |
| 3 | 1496 | 13.2% |
| 4 | 650 | 5.7% |
| 5（满载） | 1016 | 8.9% |

平均占用 **1.76 槽（35.1%）**；满载只占 8.9% 的分钟；91.1% 的分钟有空槽。

## 2. 空槽归因（10357 个空槽分钟）

| 分类 | 分钟 | 占空槽 |
|---|---|---|
| 没有排队（no_queue） | 8725 | 84.2% |
| 排队但在重试退避（not_before，全部 attempts>0） | 928 | 9.0% |
| 排队但同 (grp, lane) 已被占（lane_busy） | 688 | 6.6% |
| 排队但 grp 的 parallel 已满（group_parallel） | 6 | 0.06% |
| 有可派却空着（claimable_but_idle） | 10 | 0.10% |

- 大头是**没有活**：84% 的空槽分钟 Hub 里连排队的 run 都没有。
- not_before 的 928 分钟**全部**是重试退避（attempts>0），不是容量问题。
- claimable_but_idle 只有 10 分钟，每次一两分钟就恢复（12-24 07:41–07:42、12-30 20:21、12-31 09:46 / 11:16 等），形态像接单进程的短暂交接窗；未追到根因，列为持续观察。

## 3. 「有活但被串行挡住」逐条归因

排队等待分钟合计：lane_busy 1039 + group_parallel 22 = 1061。

- 按快照当时的规则状态拆（不是按现在的 rules.json）：**374 分钟**落在当时已带 parallel 的规则上，属于「同 subject 串行」，设计如此、不动：
  - `调度会话执行`（parallel=3，318 分钟）——同一调度会话 lane `scheduling:<id>` 串行；
  - `DAG·AI视频工作区·dev·heavy`（parallel=4，26 分钟）——同一 DAG 节点 lane 串行；
  - `PR独立审阅·pr-tier-standard` 的 19 分钟 group_parallel 发生在它带 parallel=2 的时段（见 §5）。
- 其余 **687 分钟**落在当时没有 parallel（默认串行 = 1）的规则上。下表是**整窗口按规则合计**的等待分钟（其中 `PR独立审阅·pr-tier-standard` 一行含它带 parallel=2 时段的 19 分钟，不属于上面 687 分钟，已注明）：

| 规则 | lane_busy | group_parallel | 事件 subject（样本内 distinct） |
|---|---|---|---|
| 调度自愈处理 | 211 | 0 | 只有 `autoloop`（1 种）→ 开了也没用 |
| tjfund-gap-fill-researcher | 156 | 0 | 只有 `Researcher`（1 种）→ 开了也没用 |
| PR独立审阅·pr-tier-light | 86 | 0 | 8 种（pr-1594、pr-1563、…） |
| PR独立审阅·pr-tier-heavy | 51 | 0 | 4 种 |
| PR独立审阅·pr-tier-standard | 31 | 19 | 多（pr-1220…）；窗口内曾带 parallel=2，见 §5 |
| PR独立审阅·gujianzhu·pr-tier-heavy | 36 | 0 | 7 种 |
| PR独立审阅·health-service-core·pr-tier-heavy | 28 | 0 | 3 种 |
| PR独立审阅·OpenMontage·pr-tier-light | 23 | 0 | 6 种 |
| PR审阅链巡检 | 23 | 0 | cron（无 subject）→ 保持串行 |
| PR返工·pr-tier-heavy | 18 | 0 | 多 |
| PR返工·OpenMontage·pr-tier-light | 6 | 0 | 2 种 |
| PR独立审阅·tjfund·pr-tier-heavy | 4 | 0 | 1 种（pr-356） |
| 其他 PR 审阅/返工规则 | ≤5 各 | | 多 |

`tjfund-gap-fill-researcher`、`调度自愈处理` 的 subject 只有一种，`PR审阅链巡检` 是 cron —— 这些**不开 parallel**。

## 4. 「若开 parallel」的上限估计

对「事件驱动 + 同规则内存在不同 subject」的规则做 what-if：若它的 parallel 打开（lane=subject），在空槽分钟里这条排队 run 是否本可被派。

| 规则 | 可补位分钟（上限） |
|---|---|
| PR独立审阅·pr-tier-light | 50 |
| PR独立审阅·pr-tier-heavy | 38 |
| PR独立审阅·gujianzhu·pr-tier-heavy | 30 |
| PR独立审阅·OpenMontage·pr-tier-light | 21 |
| PR独立审阅·health-service-core·pr-tier-heavy | 20 |
| PR返工·OpenMontage·pr-tier-light | 6 |
| PR独立审阅·tjfund·pr-tier-light | 3 |
| PR独立审阅·health-service-core·pr-tier-light | 2 |
| PR返工·pr-tier-light | 1 |
| **合计** | **171 分钟**（约占全窗口 1.5%、占空槽分钟 1.65%） |

（已剔除 `调度自愈处理` 18 分钟——它 subject 恒为 `autoloop`，放 parallel 也不会并发。§3 的 `PR独立审阅·pr-tier-standard` 没进这张表：它在窗口内 12-24 21:14–12-25 14:38 带 parallel=2，按当时 parallel 值的 what-if 可补位分钟为 0。）

## 5. 已有实证：parallel=2 曾生效，但被规则重存冲掉

- 12-24 21:14 的 `rules` 事实里，`PR独立审阅·pr-tier-standard` 与 `PR独立审阅·tjfund·pr-tier-heavy` 的 `parallel` 为 **2**；12-25 14:38 一次规则重存后变回 `None`，12-28 23:16 再存仍为 `None`。
- 生效期间确实并发了：12-25 01:53:08 领取 `pr-1369`、01:53:33 领取 `pr-1413`，两轮审阅**同时**在跑（重叠约 19 分钟）；其后 `pr-1220` 等前一轮结束（02:12:35）才被领取 —— 同 subject 仍串行。
- 结论：**只改 `rules.json` 存不住**——`platform-models` 重存会把 tier 规则从 base 规则重新克隆重建，`parallel` 被抹掉；必须让生成器带上。

## 6. 结论

1. 当前利用率低的主因是**没活**（84% 空槽）与**重试退避**（9%），不是 capacity 不够，也不建议调大 `worker.capacity`。
2. 真正可动的是「事件规则默认串行」：687 分钟里以 PR 独立审阅/返工 tier 规则为主（subject=pr-NNNN，天然可并行）。
3. 放开的上限收益 ≈ 171 分钟 / 7.9 天（≈ 1.5% 的分钟）；量不大但方向确定、风险低。
4. 放开必须从规则生成器下手（`pr-review-chain.mjs` 的 `generatedPrRules`），并给存量规则补一轮；cron 与单一 subject 规则保持串行。
