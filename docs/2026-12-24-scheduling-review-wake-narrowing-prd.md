# PR 审阅回传调度会话侧收窄（修正版方案 1）· 需求契约

日期：2026-12-24 ｜ 目标仓库：`halfmoon82/multiagent-autoloop` ｜ 状态：**已获主人确认实施**（决策：`docs/fix-ledger.jsonl` `decision-pr-review-wake-scheduling-narrow-20261224`）

## 1. 问题与背景证据
- PR #1075（v2.3.0）引入的作者归属归并与多通道回落，使 PR 审阅结论大量进入既有调度会话（近 7 天回传审计中约 121 次直接发到调度会话、83 次投 Hub `scheduling.message` 回落；其中 `merged` 类占回传总量约 85%）。
- 2.3.0 之前调度会话不接收这套回传也运转正常：旧巡检已有自动返工/复审、僵死自愈、合并重试及只回原始 `item.session` 的通知，本机主仓合并日均 23.4 个、耗时中位约 25 分钟，不劣于回传后。
- 实证副作用：调度会话大量回「没事可做（返工已在跑）」白烧全量历史；`needs-owner` 在审阅 worker 已发 Hub 确认卡片后仍唤醒调度会话复述，并催生出重复确认卡（如卡片 558/559、561/562）。同时，`blocked`（满 3 轮停手）等停手接力有实测成功案例（PR #9 自动换打法加派返工；独立 Hub 任务在作者会话不可用时也能有效收尾/关重复 PR/解冲突）。

## 2. 目标（主人选定口径）
1. **普通会话（非调度作者会话）回传完全不动**：`merged`、`changes`、`needs-owner`、`unparsed`、`blocked` 等照旧直达普通作者会话（含瞬时失败重试与不可用重试语义），完整保留 2.5.0 回合末门检依赖的审阅跟踪回传契约。
2. **彻底关闭「往既有调度会话聊天塞结论」与「回落别的调度会话发聊天」**：不再把调度会话或临时调度 worker 会话号当聊天回传目标。
3. **例行/已有卡片结论不触发任何模型唤醒**：落到调度侧（无可用普通作者会话接手）时，`merged`、普通 `changes`、`needs-owner`、`unparsed`、`rework-empty` 只落 `reported`（按原键幂等）和 `channel=skipped` 审计结案，不写 PR 唤醒评论标记，不反复重试。
4. **只保留停手接力的窄口且只走独立任务事件**：仅 `blocked`（含 3 轮耗尽）、`over-limit-changes`、`review-stuck`、`merge-stuck` 四种 verdict 在没有可用普通作者会话时，投 `pr-review-wake-<PR号>` Hub `scheduling.message` 独立任务事件（沿用既有 `eventId` 幂等、空路由重试、响应丢失核实机制），不投会话消息。

## 3. 非目标
- 不改普通会话回传行为；不改审阅链自动返工/复审/合并/占位居自愈逻辑；不改 `resolveAuthorSession` 的跟踪归属解析（`item.session` 登记与审阅事件 `authorSession` 字段契约不变）；不改 `hasSessionOpenReviewTracking` 门检读取口径。
- 不新增自动删除本地 worktree/分支的无模型清理脚本（避免误删未跟踪文件）；不改 2.5.0 门检代码；不含发版或重启本机控制台。

## 4. 用户场景
- 场景 A：普通会话开 PR 并挂主线任务 -> 作者普通会话照常收到回传继续主线，门检因 `hasOpenReviewTracking` 照常放行。
- 场景 B：worker 或调度链开的 PR 已合并/打回/需要确认设计 -> 不再把老调度会话叫醒（打回由链自动返工；确认由既有 Hub 卡片直达主人）。
- 场景 C：PR 满 3 轮返工仍 `CHANGES`（转 `blocked`）或合并/审阅僵死重试耗尽且没有可用普通会话作者 -> 派一轮独立的 `pr-review-wake-<PR号>` 调度任务去接手（核实原因、换打法续推或清理），同结论只投一次。

## 5. 验收标准与命令
- 普通会话 4 类结论回传及瞬时失败重试行为不变；调度会话名下 4 类非停手结论 `wake` 与 Hub 任务均为 0、重复 sweep 不重试；worker 临时会话号同样不塞聊天；`blocked` / 第 3 轮耗尽只投一次独立 Hub 任务；普通作者已关闭时不回落其他活跃调度会话；窄口 verdict 集合精确断言。
- 命令：`node --test test/pr-review-scheduling-wake-policy.test.mjs test/pr-review-sweep.test.mjs` 及全部引用 `pr-review-sweep` 的回归测试。
