# 多平台费用统计闭环整链验收报告（#804）

验收日期：2026-12-10。验收对象：`origin/main` @ `38cbb18`（含 PR #808 `8dc20e6`、#809 `782057b`、#810 `6e700df`）。验收方：独立 integration-review worker，只读核验，未改实现代码。

## 结论

**代码侧通过，未发现 P0–P2。** AC1–AC5 在源码、调用链和测试三方面都有证据。不支持的入口和模型都如实落为 unknown 或"按量 · 无法计算"，没有发现降级为零费用或猜测价格的路径。

需要说明的限制有三条：

- 本机 `npm test` 有 62 项失败，全部可归因到环境：worktree 内的临时目录与 node_modules 布局。排除环境因素后，受影响文件复跑 236/239 通过，剩余 3 项也是同类环境原因。同一份代码在 CI 上为 3541 通过、0 失败（证据见"测试结果"）。
- 本机运行目录（`~/.agent-autoloop`）尚未部署新代码，也没有重新保存平台设置：最近 300 个 run 没有一个计费快照，`billing-launchers/` 不存在。所以本报告只证明代码合入正确，不代表线上已出现四种状态。
- 官方价格页没有在本次重新联网核对。价格以 #806 证据文档（2026-12-09 核验）和 #809 独立审阅的交叉核验为准。

## 节点与 PR 核对

| 节点 | Issue | PR | 合入 | 独立审阅 |
| --- | --- | --- | --- | --- |
| complete-execution-snapshots | #805 已关闭 | #808 | 2026-12-09T10:16:46Z | `cost_snapshot_review` 已审 `4075587`：两条 P2 清零，无新增 P0–P2 |
| provider-price-adapters | #806 已关闭 | #809 | 2026-12-09T10:56:22Z | 已审 `82b6bbc`：P0–P2 均为 0，初轮 P1 已修复并复现验证 |
| cost-view-parity | #807 已关闭 | #810 | 2026-12-09T15:05:15Z | 占位 `codex-f7f8dfd7` 审阅 `55fdd2c` 后释放，CI 绿后合入 |
| #793 被吸收 | — | #793 已关闭 | 2026-12-09T10:17:11Z 关闭，晚于 #808 合入 25 秒 | 关闭说明指向 #808 |

#793 的文件全部出现在 #808 中，#808 另外补了 `src/native-billing-launcher.mjs`、`src/scheduling-session.mjs` 和对应测试。#793 在替代 PR 合入之后才关闭，满足 PRD 约束。

## AC1：执行入口 → 启动时不可变计费快照

| 入口 | 快照写入点（调用方） | 冻结时机 | 失败行为 |
| --- | --- | --- | --- |
| Hub 原生 Codex / Claude | `src/platform-models.mjs:661-668` 保存平台设置时把 program 换成 `src/native-billing-launcher.mjs` 包装；包装脚本先调 `captureBillingSnapshot` 再 `spawnSync` 原 CLI | 进程启动前 | 快照不可写时记日志并继续执行（结果为 unknown）；冲突时写 `billing-snapshot-invalid` |
| Hub ACP / 分档 ACP / HTTP worker | `src/console-acp-worker.mjs:170-179`，在 `manager.start` 之前，经 `canonicalPlatformId` 把 `antigravity-tier-light` 等归一到平台 id | spawn 前（`test/console-acp-worker.test.mjs:46-55`、`:91-105` 在 spawnFn 内断言快照已存在） | 同上；`BILLING_SNAPSHOT_UNSAFE` 直接抛错，不静默 |
| 直接 normal/design ACP 会话 | `src/scheduling-session.mjs:807-809` 写入 `console-billing/<UUID>/` | spawn 前 | 写失败记日志；不伪造 Hub run |
| Windows 原生 Hub CLI | `native-billing-launcher.mjs:9` 直接返回原 program | 无快照 | unknown（已登记为已知后续） |
| 历史执行、未配置平台 | `runBilling` 对无快照的 attempt 记 `unknown`；缺失的 attempt 号也计入 unknown（`official-cost.mjs:209-211`） | — | unknown，不回填 |

不可变性：快照用 `flag: 'wx'` 只写一次（`src/billing-snapshot.mjs:41`），同一 attempt 重试会读取原快照。平台不一致时快照失效（`:44-50`）。`test/billing-snapshot.test.mjs:8` 验证了后改配置不会改变历史。

## AC2：官方价格与逐类 Token 映射

价格表在 `src/provider-cost.mjs:6-15`，每个结果都带 `source`、`sourceUrl`、`priceDate: 2026-12-09`。来源 URL 和 Token 口径见 `docs/2026-12-09-cost-provider-evidence.md`。

按 `test/provider-cost.test.mjs` 的样例手工复算，结果都一致：

| 样例 | 手算 | 测试断言 |
| --- | --- | --- |
| gpt-6.2-sol：输入 100k（缓存 25k），输出 10k | 75k×2 + 25k×0.1 + 10k×10 = $0.2525 | 0.2525 |
| 同上，输入 300k，逐请求长上下文 | 275k×4 + 25k×0.2 + 10k×15 = $1.255 | 1.255；非逐请求时为 null |
| claude-opus-5-5：输入 100k，缓存读 25k，5m 写 15k，1h 写 5k，输出 10k | 0.4 + 0.005 + 0.075 + 0.04 + 0.2 = $0.72 | 0.72 |
| gemini-4-neon：prompt 100k（缓存 25k），输出 8k，thinking 2k | 75k×3 + 25k×0.15 + 10k×15 = $0.37875 | 0.37875 |

缺 Token 类别、缓存写入缺 5m/1h 分解、Gemini total 对不上、模型别名未知（如 `gemini-4-neon-high`）时都返回 null（`provider-cost.mjs:21-26`、`:38`、`:53-54`）。`usage_update` 的上下文占用不参与计价（`provider-cost.test.mjs:48`）。

## 平台矩阵

| 平台 | 入口 | 快照 | 计费方式（本机配置，只读） | 官价 | 网页/App 显示 |
| --- | --- | --- | --- | --- | --- |
| Codex | 原生 CLI；Codex ACP | 有 | `pr-review-executor`: 按量 | OpenAI 标准价；原生走 rollout 逐请求核对，ACP 走 `_meta.quota.model_usage` | 官价估算 $x（openai-standard-api 2026-12-09） |
| Claude | 原生 stream-json；Claude ACP；`coord-acp-claude*` 桥接 | 有 | `claude`: 按量 | Anthropic 标准价；必须与 `modelUsage` 完整对账 | 官价估算，或按量 · 无法计算 |
| Antigravity | `agy acp` 经 Hub ACP（`coord-acp-antigravity*`） | 有（分档归一到 `antigravity`） | `antigravity`: 按量 | 已有 Gemini 计算器，但 ACP 没有经过核验的完整计费字段和规范模型映射，`promptBillingUsage` 只接受 codex/claude（`provider-usage.mjs:46`） | **按量 · 无法计算**（如实 unknown） |
| WorkBuddy | console-acp / hub-acp（codebuddy） | 有 | `workbuddy`: 套餐 | 不计算（`official-cost.mjs:100`） | 套餐用量 · 费用不按量上报 |

本机计费配置与 PRD 一致：WorkBuddy 为套餐，其余按量。本次只读取了 `platform-models.json`，没有修改。

## AC3：四种状态在各页面、网页与 App 语义一致

- 共用标签函数 `mobile/src/core/billing.mjs:14-28`。网页（`public/format.mjs`、`public/status-sections.mjs`、`public/views.mjs`）和 App（`mobile/src/features/dag-ring/usage.mjs`）都导入同一实现，标签文本只有一份来源。
- 覆盖的位置：总览今日费用、运行卡、项目费用、串行链累计、DAG 节点和归档。`test/cost-view-parity.test.mjs:65` 对每个位置都断言了四种状态的文字。
- `test/browser-cost-view.spec.mjs` 用假 Hub 在网页和 App、1440×900 与 390×844 两种视口下断言五段文字（实报、套餐、官价估算、无法计算、未确定）都可见且不溢出。本次复跑结果为 PASS。

## AC4：不重复计价，估算不覆盖原始费用

- 同一回执按 `identity` 和指纹去重，重读只计一次，冲突时整轮 unknown（`official-cost.mjs:115-122`；`provider-cost.test.mjs:71` 用两条相同事件断言结果仍为 0.2525）。
- 累计轮次只在逐请求 rollout 的增量、总量和模型完全吻合时计价（`official-cost.mjs:32-90`）；Codex 线程换模型后，旧轮次按自己的 `turn_context` 计价（`provider-cost.test.mjs:128`）。
- 只要有一个 attempt 为 unknown，或按量证据不完整，整轮估算就作废，不会把部分金额当成整轮（`official-cost.mjs:110-112`；`provider-cost.test.mjs:107`）。
- 原始费用：`withBilling` 只替换 `officialCost` 和 `billing`，保留 Hub 的 `cost`、`input`、`output`（`official-cost.mjs:229-232`）；`test/official-cost.test.mjs:150` 有断言。展示上"实报 $x"和"官价估算 $y"分列，不相加。
- 串行链台账 v4 按 run 记录状态与估算，变化时先减去旧值再加新值（`src/chain-usage.mjs:363-389`）。v3 中无法逐轮去重的台账会整体重放（`:269-271`），避免重复计入原始费用。

## AC5：测试结果

环境：macOS，Node v24.14.0，可用磁盘约 3.9–4.9GB（全程没有出现 ENOSPC）。按要求临时目录放在 worktree 内（`.review-tmp/`），没有写 `/tmp`。

| 运行 | 结果 | 说明 |
| --- | --- | --- |
| `npm test` 全量（TMPDIR 在 worktree 内） | 3633 项：3482 通过、**62 失败**、89 跳过、0 取消，用时 27 分钟 | 环境失败，原因见下 |
| 受影响的 7 个文件复跑（为临时目录建立 git 边界，补 node_modules 目录） | 239 项：236 通过、3 失败、0 跳过 | 剩余 3 项为 `card-delegate` 的环境失败 |
| 费用相关 11 个文件定向复跑 | 243 项：241 通过、0 失败、2 跳过 | 包括 billing-snapshot、provider-cost、provider-usage-pipeline、cost-view-parity、official-cost、chain-usage、console-acp-worker、platform-models、scheduling-session、mobile 对齐 |
| `npm run test:browser` 全量 | 8 个脚本全部通过，退出码 0 | 包括 `browser-cost-view` 和 `browser-admin` |
| CI（main `4498cae`，与 `38cbb18` 相比 src/test/public/mobile/scripts 无差异） | `npm test` 3633 项：3541 通过、0 失败、92 跳过；`test:browser` 通过 | GitHub Actions run 48340052568 |

62 项失败的环境原因（均与费用改动无关）：

1. `console-worker-identity`（21 项）：测试在 `node_modules/` 下 `mkdtemp`，而新建的 worktree 没有 node_modules 目录（ENOENT）。补一个空目录后通过。
2. `dag-api`、`dag-plan`、`dag-runs-cache`、`protected-push`、`session-permission-matrix`（37 项）：临时目录位于本仓库 worktree 内，测试里的 git 命令向上找到了宿主仓库，导致 remote 和 mirror 判断错误（例如 `ensureMirror` 拿到 undefined root）。在临时目录建立 git 边界后全部通过。
3. `card-delegate`（3 项，两轮都失败）：`src/card-delegate.mjs:104` 在 `/.worktrees/` 处截断路径，用来收拢项目根，于是 worktree 内的临时路径被收拢到主 checkout。临时目录必须放在 worktree 内，这一约束和该逻辑无法同时满足。CI 上同一代码为 0 失败。

## 分级结论（docs/review-severity.md）

资金相关路径按对抗场景审，外部一方是 Hub/平台上报的用量数据。重点检查了以下情况：伪造或重复回执、缺类别、模型别名、累计轮次、套餐、历史数据和快照冲突。每种情况都 fail closed 为 unknown，或者去重。没有找到同时满足三个拦截条件的问题。

**P0：0；P1：0；P2：0。**

## P3 已知后续

| 问题 | 触发条件 | 建议 |
| --- | --- | --- |
| 本机尚未生效 | 运行目录仍是旧代码；最近 300 个 run 没有快照，`billing-launchers/` 不存在 | 由主人决定何时部署并重启。原生 Codex/Claude 包装只在部署后**重新保存一次平台设置**时安装，部署说明需写明这一步，否则原生入口会一直是"计费方式未确定" |
| Antigravity 无法估价 | 当前 `agy acp` 没有经过核验的完整计费字段和规范模型映射 | 拿到协议证据后在 `promptBillingUsage` 增加 google 分支 |
| Windows 原生 Hub CLI 没有快照 | win32 | 需要原生 shim |
| 直接 normal/design ACP 只有启动快照 | 不属于 Hub run | 后续接入聚合时再评估 |
| `card-delegate` 测试依赖临时目录不在 `.worktrees/` 下 | 在 worktree 内设置 TMPDIR 跑测试 | 测试卫生：fixture 改用不含 `/.worktrees/` 的根，或者测试侧显式声明这一前提 |
| `console-worker-identity` 测试要求 `node_modules/` 存在 | 新 worktree 未安装依赖 | 测试卫生：fixture 先 `mkdirSync` |
| 官价没有重新联网核对 | 本次验收环境 | 价格调整时按证据文档更新 `provider-cost.mjs` 和 `PRICE_DATE` |

## 未核验项

没有调用真实模型，没有读取账户账单或凭据，没有部署或重启服务，没有修改运行目录配置，也没有写 `docs/fix-ledger.jsonl`。台账核查（`scripts/ledger-review.mjs`）对本报告文件的结论为 clear。
