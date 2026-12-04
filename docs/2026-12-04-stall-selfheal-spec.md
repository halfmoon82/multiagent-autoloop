# 等待卡死自动发现（stall-selfheal）· 需求与验收

- 日期：2026-12-04
- 计划：`docs/dag-plans/2026-12-04-stall-selfheal.json`
- 复盘与证据：`docs/2026-12-04-dag-stall-selfheal-proposal.md`
- 已交付：2026-12-04 由 PR #596 以普通小修完成（合并 aa9f45c），未走 DAG；节点 #595 与 Epic #594 已关闭。
- 触发事故：计划 `2026-12-03-app-parity-fixes` 的 `integration-review` 节点在阻塞条件（PR #591）已解除后，仍停在 waiting 并静默冷却 4 小时，无人叫醒。

## 用户/场景

调度会话在无人值守时段的唯一保障：任何节点停在等待态、或控制器自己停摆，都能在 15 分钟内被发现并自动处理；调度方处理不了的由调度方升级给主人，而不是等主人自己发现。

## 输入

- 控制器每轮推进后的节点状态（`dag-runs/*.json` 的 `publish.nodes`）
- worker 回执 `waiting` 里的 `dueAt` 与 `reason`
- 控制器心跳（每轮 tick 成功后刷新）

## 输出

1. 过期等待：worker 报告的 `dueAt` 在回执落地时已过去 → 节点标记 `waiting.needsReview=true`；巡检在 15 分钟后叫醒调度会话，说明「报告到期时间已过，阻塞条件需重新核实」。
2. 控制器心跳：非终态 DAG 的控制器 5 分钟没有推进 → 巡检叫醒调度会话，说明「控制器 N 分钟没有推进」。
3. 两条唤醒都与既有卡住巡检共用去重表：同一次等待、同一次停摆只叫醒一次。

## 成功标准

- 单测覆盖：过期 dueAt 停靠 → needsReview 为真；未过期 → 不设；needsReview 超过 15 分钟 → 产出唤醒；心跳 stale → 产出唤醒；心跳新鲜 → 不产出。
- 唤醒事件文案含足够的现场信息（哪个链、哪个节点、报告到期时间、停了多少分钟）。
- `npm test` 全绿（除 main 上既有 4 条与本改动无关的红）。

## 失败行为

- 叫醒失败（中台不可达）按既有口径逐轮重试并记日志，不丢事件。
- 不做自动复活：是否 revive 由调度会话核实阻塞条件后决定，避免每 15 分钟烧一次 attempt。

## 非目标

- 不做「自动判断阻塞条件是否满足」（PR 合并、窗口到达由调度会话核实）。
- 不改界面等待文案（`public/` 属 UI 写域，需要设计基线；另排一批）。
- 不改槽位恢复性能（886 文件约 75 秒，另记后续）。

## 写范围

`src/dag-controller.mjs`、`src/dag-stall.mjs`、`src/dag-runtime.mjs`、`test/dag-controller-waiting.test.mjs`、`test/dag-stall.test.mjs`
