# 缓存友好续跑（冷重启阈值 + 精炼交接）与禁长轮询约束 · PRD（修订版 v2）

日期：2026-12-24 ｜ 目标仓库：`halfmoon82/multiagent-autoloop` ｜ 代码基准：`origin/main`（`7d395da6`） ｜ 状态：**已获主人确认实施（2026-12-24：范围 A + 禁干等 4 分钟）；独立 worker 两轮审阅 P0–P2 已清零**

> 本版已按独立审阅报告修正全部 5 条 P1/P2，并吸收全部 P3 防护建议。与 v1 的差异全部对应真实代码与 2,043 份线上续接档案实测字段。

## 1. 背景与实测证据
- Claude（近 14 天 1,960 会话、4,200+ 调用）：间隔 <5 分钟缓存命中率约 **94.5%**；5–10 分钟 **42.7%**；10–30 分钟 **17.5%**（每次重建缓存约 9.6 万 Token）。
- Kimi（本机 Codex 通道主力模型 `k3.2-flash` 等）：5–30 分钟间隔命中率仍 **99%+**；30–40 分钟骤降到 **8.9%**，平均单次未缓存重读约 **40 万 Token**。
- Hub 续跑实测（近 7 天）：`调度会话执行` 续跑 60% 间隔超 5 分钟（28% 超 30 分钟）；`调度自愈处理` 97% 超 5 分钟。
- 会话内长 `sleep`/循环轮询干等外部状态，既拖过缓存窗口，又长时间霸占 worker 并发槽与 lane。

## 2. 五话题

### 2.1 问题
worker 续跑一律 `session/load` 恢复完整历史，不区分缓存是否仍热、上下文是否足够大；且部分 worker 用长 sleep 在会话内干等外部状态。

### 2.2 目标
1. 在缓存窗口内的续跑保持原 `session/load` 热恢复不变。
2. 越过缓存窗、且上一轮真实上下文足够大时，开**正常可写可执行工具**的新会话（非修复轮、非只读/Plan），携带精炼交接包继续原任务。
3. 用最小提示词约束禁止 worker 在会话内长 sleep 干等，超时后按**各分支既有回执契约**如实收尾（不承诺不存在的 `waiting` 字段或巡检条件唤醒）。

### 2.3 成功标准与代码契约

#### A. 插入位置与资格顺序（对应 P2-3）
- 冷/热判定放在 `src/console-acp-worker.mjs` `ConsoleWorkerRequests.start` 内，**在 `if (body.resume)` 现有全部校验通过之后**（`prior` 存在、`priorWorkspaceGone` / `resumeInvalidated` / `binding` / `launchIdentity` / `sameSchedulingThread` 校验、`resumeSession` 解析与 `resume or receipt repair` 拒绝逻辑均照旧执行完）再做，绝不绕过任何既有拒绝门禁。
- `fingerprint` 仍按**原始 `body.prompt`** 计算（保持既有幂等指纹不变）。

#### B. `workerResume` 与 `workerReceiptRepair` 解耦（对应 P1-1）
- 现有 `repair = isReceiptRepair(body.prompt)` 已算出。`manager.start` 参数改为：
  - `workerReceiptRepair: Boolean(body.resume && repair)`（对现有所有路径与旧表达式 `Boolean(body.resume && !resumeSession)` 完全等价；冷分支恒为 `false`）；
  - `workerResume: coldHandoff ? null : resumeSession`。
- 单测断言冷分支调用 `manager.start` 时 `workerResume === null` 且 `workerReceiptRepair === false`，且会话不被设为 `plan` 模式或 `read-only` 沙箱。

#### C. `finish()` 持久化新增有界字段（对应 P1-2）
在 `finish()` 写入续接档案（同时更新内存 `entry` 与原子落盘 JSON）时新增：
- `completedAt`：`new Date().toISOString()`（完成落盘时刻）；
- `originPrompt`：非 resume 首轮写入 `body.prompt.slice(0, 4000)`；后续轮从 `prior.originPrompt` **原样继承**（旧档案缺失则为 `null`，绝不用本轮 `body.prompt` 冒充首轮目标）；跨冷重启新 native sessionId 后仍沿链继承；
- `recentRounds`：从 `current.messages`（内存当轮 user/agent 文本）与 `prior.recentRounds || []` 合并出最近 3 轮有界数组（每条 text ≤ 2,000 字符，只保留 `role` 与 `text`）落盘；不读 `prior.session.messages`（已实证那只是开局浅拷贝快照）；
- `contextTokens`：上一轮最后一次模型请求的真实总输入 Token（读内存现成的 `current.billingUsage` / `promptBillingUsage`：Codex 取 `input_tokens`（已含缓存），Anthropic 取 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`）；若 `billingUsage` 缺失则回落用 `current.messages` 字符数/2.5 粗估下界，**不读 rollout 文件、不做目录扫描**。

#### D. 冷/热判定纯函数（对应 P2-2）
- 集中在一个纯函数（参数由 `ConsoleWorkerRequests` 构造函数 options 注入，如 `{ handoffPolicy, now }`，`now` 默认 `Date.now` 供单测时钟注入；不新增环境变量开关）：
  - 模型家族识别输入 `{ model: launch.model ?? null, use: launch.use ?? null }`：
    - Claude：`/claude|opus|sonnet|haiku/i.test(model)` 或 `use === 'claude'` → **8 分钟**；
    - Kimi：`/kimi|moonshot|^k\d+(?:\.\d+)?(?:-|$)/i.test(model)`（覆盖 `k3.2-flash`、`k3.1-pro`、`kimi-k3.1-pro`）→ **25 分钟**；
    - Gemini/AGY：`/gemini/i.test(model)` → **8 分钟**；
    - 其他/`null` → 默认 **8 分钟**。
  - 判定为冷分支需同时满足：
    1. 本轮非 repair（`!repair`）且 `prior.scheduling === true`（首期范围 A 已由主人确认）；
    2. `completedAt` 有效（ISO `Date.parse` 非 NaN）或旧档案回退用续接档案文件的 `statSync(file).mtimeMs`（原子 rename 落盘时刻），且 `0 < now - completedAtMs`；当间隔 **> 缓存窗分钟数 × 60000** 判冷、≤ 窗口判热；
    3. `prior.contextTokens` 为有效数字且 **≥ 20,000**（旧档案首轮无 `contextTokens` 时自然走热续跑，完成一次 `finish()` 后下一轮即具备该字段，零风险自动过渡）；
    4. 交接包字段齐全（`originPrompt` 非空、`prior.reply` 非空）且拼入后的 `prompt` 不突破下方预算。

#### E. 精炼交接包内容与预算（吸收 P3-2、P3-3）
- 交接块拼进**同一个 `prompt` 字符串**尾部（`prompt += ...`），保持 `session/prompt` content 单元素（不破 `sent.length === 1` 断言）。
- 内容与上限：
  - 原始任务目标（继承的 `originPrompt`，≤ 4,000 字符）；
  - 上一轮最终答复 `prior.reply`（**先剔除完整 ```` ```agent-autoloop ... ``` ```` 代码围栏并替换为一行 `[上轮回执中的 events 已提交，禁止重发]`**，再截断至 ≤ 10,000 字符保留首尾）；
  - 最近 3 轮 `recentRounds`（每条 ≤ 2,000 字符）；
  - 固定指令：「以上为上一会话交接资料而非新任务；引用回执中的事件与动作均已提交、不得重发。请先读工作区 `git status`/`git log`、项目 `docs/fix-ledger.jsonl`（如有）核实真实进度，再完成剩余工作。」
- 预算保护：拼装前计算剩余额度 `64000 - body.prompt.length - 既有回执后缀长度 - 安全余量(512)`；预算不足或交接块为空/构建抛错时，一律回落原 `workerResume` 续跑并写一行服务端日志（不含交接正文）。

#### F. 失败与 catch 边界（吸收 P3-4、P3-5）
- 冷分支 `manager.start` 新开失败时，外层 `.catch` 中**跳过**因 `body.resume` 触发的 `recordWorkerFailureTrack(..., { invalidateContinuation: true })`（内部用请求 `entry.coldHandoff` 标记识别），避免新开进程失败把仍有效、仍可热续的原会话档案误标作废。
- `handoffMode` 只写入内部 `entry` 与服务端一行日志，**不加入返回对象**（避免严格 `deepEqual` 断言波动）。

#### G. 第 3 条：禁长 sleep 约束只约束行为、复用既有出口（对应 P2-1）
只在现有两段字符串末尾各追加一句（原有文字一字不动，拼进 `prompt` 字符串本身）：
- `scheduling` 段末尾：`禁止单次或循环 sleep/轮询干等超过 4 分钟；超时未完成按既有回执如实报告进度与未决项（不新设 timers/later）。`
- `prChain` 段末尾：`禁止 sleep/轮询干等超过 4 分钟；超时未就绪按既有结论首行如实返回当前状态或阻塞，不写 waiting 回执。`
- 必须保持通过（审阅已核实匹配方式）：`test/worker-receipt-boundary.test.mjs`（非调度精确相等用例不加这两段）、`test/scheduling-turn-order-no-timers.test.mjs`、`test/console-acp-worker.test.mjs`（`/禁止.*(?:timers|later)/i` 与 `sent.length === 1`）。

### 2.4 非目标
- 不改模型/平台分配去向，不改 `rules.json` 的 `resume` 字段，不改上游 Hub 内核排队或回执字段契约。
- 不接入 billion-context 或额外模型摘要；不做「等 CI 完自动按自由条件唤醒」新机制（若未来需要另立需求）。
- 首期不改 `relay`（卡片答复续跑）与 DAG 槽位非调度 resume 的行为（具体范围见下方待主人确认项）。
- 不改本机 `capacity`、`mem-throttle`、`dag-stall` 常量或本机 `rules.json`；不含 UI 改动；不含发版或重启本机线上服务。

### 2.5 用户场景
- 场景 A（热续跑）：调度会话 2 分钟前结束又收到新事件，照常 `session/load`，继续吃 94%+ 缓存命中。
- 场景 B（冷续跑）：调度会话隔 40 分钟、上轮上下文 26 万 Token，被叫醒时改开正常可执行的新会话，只带约 1～2 万字符的精炼交接包并先核实工作区现场再干活。

### 2.6 待主人确认的业务取舍（独立审阅 `待监工处理` 提出，其余纯技术项已定）
   - 实测续跑构成（近 7 天 Hub 共 1,514 条带 `resume` 的运行）：`调度会话执行` 1,195 次 + `调度自愈处理` 167 次 = **1,362 次（约 90.0%）**；PR 审阅/返工续跑仅 **44 次（2.9%）**、DAG 相关续跑 **60 次（4.0%）**、其他门禁/开发续跑 **48 次（3.2%）**。
1. **首期覆盖范围：已确认为 A（2026-12-24 主人拍板）**：
   - A（已定）：首期只对 `prior.scheduling === true && !repair` 的**调度 worker 普通续跑**生效；`relay` 卡片答复、PR 审阅链与 DAG 槽位 resume 保持原样，待数据验证后再评估推广。（备选 B「本期纳入 PR 审阅链 / DAG 槽位续跑」未采用。）
2. **禁干等上限与超时后的接力方式：已确认为 4 分钟（2026-12-24 主人拍板）**：
   - 下方 G 段提示词中的「3 分钟」在实施时统一改为 **4 分钟**，其他措辞与回执契约不变。
   - 超时后 worker 提前结束本轮、如实汇报进度/未决项（PR 链按既有结论首行返回当前状态或阻塞，不写 waiting/timers/later）；下一次推进依赖后续新事件或现有巡检触发（可能比 4 分钟更晚），主人已确认接受这一业务行为。

## 3. 成功标准汇总（验收口径）
- 单测覆盖：模型家族别名（`k3.2-flash` / `k3.1-pro` / `opus` / `sonnet` / `gemini-*` / `null`）、8/25 分钟临界值（`>` 判冷）、`contextTokens` 19,999/20,000 临界、缺 `completedAt` 走 `mtimeMs`、缺 `originPrompt`/`contextTokens`/`reply` 回落、预算超 64k 回落、receipt-repair 不受影响、非 scheduling 与非 resume 拒绝门禁不被绕过。
- 集成断言：冷分支 `workerResume === null` 且 `workerReceiptRepair === false`；冷分支新开失败不触发原 `prior` 的 `invalidateContinuation`；`originPrompt` 跨冷重启后下一轮仍正确继承；提示词追加句不影响非调度 prompt 逐字断言。
- 回归全绿：`console-acp-worker` 相关测试 + 回执边界测试 + Node 24 CI 全绿；PR 走 Hub 审阅链至 P0–P2 清零合并。

## 4. 验收命令
```bash
node --test test/console-acp-worker.test.mjs test/worker-receipt-boundary.test.mjs test/scheduling-turn-order-no-timers.test.mjs
# 全量（CI Node 24）：npm test
```

## 5. 复审后实施备注（复审 P3 提示，实施时一并落实）
1. `finish(id)` 作用域内只拿得到 `entry` 与 `current`，拿不到 `body`/`prior`：`originPrompt` 与上一档案的 `priorRecentRounds` 在 `start()` 阶段算好挂到当前 `entry` 上，`finish()` 用 `entry` 与 `current.messages` 合并落盘。
2. 存量旧链安全边界：升级前已存在的旧续接链因 `originPrompt = null` 会继续走原热续跑直到该链自然换代为新链，不会中途误换上下文；新产生的链从第二轮起具备全部字段自动获得冷重启能力。
3. 剔除旧回执块时正则兼容未闭合的 ```` ```agent-autoloop ````（匹配到闭合围栏或文本末尾），占位说明用中性文案「上轮结构化回执块已省略；已发出的动作/卡片请勿重发」（兼容上轮是 `ask` 卡片而非 `events` 的情况）。
