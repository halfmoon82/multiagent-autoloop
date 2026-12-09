# NoMoTo 设计会话自动 Hub 跨平台优化编排链与研发流水线提速降本 Spec

- **状态**：已确认，2026-12-09。
- **计划编号**：`2026-12-09-opt-hub-chain-speedup`
- **对应 PRD**：`docs/2026-12-09-opt-hub-chain-speedup-prd.md`

---

## 1. 架构总览与精简设计边界

本方案复用现有 Autoloop Hub 事件链、无模型定时/事件巡检（同构于 `src/pr-review-chain.mjs` + `src/pr-review-sweep.mjs` + `src/pr-review-wiring.mjs`）、平台探测与模型家族分类（`src/platform-probe.mjs`、`src/platform-models.mjs`、`src/platform-recommend.mjs` 的 `vendorOf`）及 DAG 控制器基础设施，**零 UI 改动、零新增第三方依赖**，解决两大核心命题：

1. **设计期异构平台自动接力证伪（`opt-chain`）**：设计会话触发优化诉求 → 输出约定 `opt-chain` JSON 围栏块并结束当轮 → 服务端幂等登记并向 Hub 投递 `chain.opt.explore` → 无模型巡检按本机真实可用平台推进 `explore ⇄ falsify（最多 2 轮）→ verify` → 自动回传唤醒原设计会话。
2. **执行期流水线零漏测提速降本**：`scripts/run-tests.mjs` 位置文件参数修复、`publisher.verify` 同干净 `commit SHA` 测试结果缓存、`verify-failed` 重派注入脱敏 `n.tests.tail`、跨项目通用 `scripts/precheck.mjs`、连败满 3 次跨平台 `chooseApproach`，以及 `publisher.verify` 有界异步化（不阻塞全局单飞 `tickOnce`）与 `tickOnce` 在途 `pendingRerun` 标记。

```mermaid
flowchart LR
  D["设计会话输出 opt-chain 块"] --> S["服务端幂等登记并投 chain.opt.explore"]
  S --> E["第 1 棒 Explore（只读发散探索）"]
  E --> F["第 2 棒 Falsify（异构平台读原始源码挑刺）"]
  F -->|"CHALLENGE 且轮次 < 2"| E
  F -->|"CONVERGED 或满 2 轮"| V["第 3 棒 Verify（工程边界只读复核）"]
  V --> W["无模型巡检汇总证据并唤醒原设计会话"]
```

---

## 2. 不同用户机器运行环境差异适配契约（全节点硬性约束）

任何实现节点均**严禁假设目标机器装有与开发机相同的四个平台、相同的执行者 ID 或相同的目录与 PATH**，必须逐项满足以下环境适配契约：

### 2.1 平台数量、自定义执行者 ID 与模型家族动态适配
1. **零硬编码执行者名**：不得在代码中硬编码 `antigravity`、`pr-review-executor`、`workbuddy`、`gemini-4-*`、`claude-fable-*` 等某台机器的配置值。统一从本机 `AGENT_AUTOLOOP_HOME/rules.json`、`platform-models.json`、`detour-policy.json` 与 `detours.json` 动态解析已登记 AI 执行者。
2. **可用性与频限过滤**：过滤掉非 AI 执行者（`command`、`feishu`、`webhook` 等）、探查判定为 `broken`（可执行文件缺失或明确未登录）的平台，以及当前处于 `detours.json` 活跃频限绕行中的被拦 `agent + model`。
3. **基于性格画像与 `vendorOf` 的三级弹性选棒（纯函数可单测）**：
   - 利用平台 `use` / `hostKey` 与 `src/platform-recommend.mjs` 的 `vendorOf(model)` 识别模型家族（如 Google/Gemini、Anthropic/Claude、OpenAI/GPT、DeepSeek、Moonshot、智谱、腾讯、阿里等），优先选用开启分档后的 `heavy` / `standard` 档位（未开分档则用该平台模板执行者）：
     - **探索棒偏好**：优先发散型家族（Google/Gemini 等 ACP 平台，若无则取设计会话当前配置平台或首个可用平台 `P1`）；
     - **挑刺棒偏好**：**强制优先与 `P1` 不同 `vendorOf`（次选不同 `hostKey`）** 的挑剔型平台（优先 Anthropic/Claude，其次其他异构可用平台 `P2`）；
     - **工程复核棒偏好**：优先与前两棒互补或当前 `roles.dev.primary` 对应的工程平台 `P3`（优先 OpenAI/Codex 等可写工程平台）。
   - **三级优雅适配矩阵**：
     - **可用平台 ≥ 3**：`P1（探索）→ P2（异构挑刺）→ P3（第三平台工程复核）`，三棒互异；
     - **可用平台 = 2**（外部用户最常见组合，如仅装 Codex + Claude）：`P1（探索）→ P2（严格异构挑刺）→ P1 或 roles.dev.primary（工程边界复核）`，完整保留跨平台异构证伪；
     - **可用平台 = 1**（新装单平台机器）：不阻断失败、不伪造跨平台标签！在独立干净的 Hub 轮次中按 `explore → falsify` 跑独立上下文源码核查（跳过重复的第三棒或合并复核），并在唤醒原设计会话的汇总首行**强制标注**：`【运行环境提示：本机当前仅 1 个可用平台（<平台显示名>），已完成独立上下文源码挑刺复核，未做跨平台异构验证】`；
     - **可用平台 = 0**：登记阶段直接向设计会话回传可读诊断（提示先通过管理后台或安装向导完成至少 1 个平台的安装与登录），不投递无人消费的僵尸 Hub 事件。

### 2.2 操作系统、极简 PATH、特殊字符路径与工作区边界
1. **脱离交互 shell 的绝对路径纪律**：所有新增的 `command` 类 Hub 执行者（如 `opt-chain-sweep`）生成命令时，Node 运行时一律取 `process.execPath`（绝对路径），外部 CLI 解析一律走 `src/platform-probe.mjs` 的 `resolveExecutable`，严禁依赖交互终端 `~/.zshrc` 的 `PATH` 或写死特定包管理器安装前缀、用户家目录绝对路径。
2. **中文/空格/软链/跨平台路径兼容**：测试与源码定位统一用 `node:url` 的 `fileURLToPath(import.meta.url)`、`path.resolve`、`path.join` 与 `realpathSync`；严禁用 `new URL(...).pathname`（中文路径百分号编码会导致 `ENOENT`）或手拼 `/` 分隔符。
3. **禁写 `/tmp` 与越界目录**：编排链中间状态与交接资料一律落在 `AGENT_AUTOLOOP_HOME/opt-chains/`（`0700`/`0600` 原子写），被派发只读 worker 的 `cwd` 落在目标项目工作区（或 `.worktrees/` 只读检出），不写 `/tmp`，避免触发权限层越界决策卡或 macOS 外置卷/TCC 问题。

### 2.3 低配机器硬件资源保护与异构目标项目兼容
1. **低内存机器验证并发保护**：异步化后的 `publisher.verify` 绝不无限制并发跑测试；单控制台进程设置可配的有界验证并发上限（默认单 DAG 同时至多 `MAX_CONCURRENT_VERIFIES = 2`，当 `mem-throttle` 处于 `critical` 降级态时自动收紧为 `1`），排队验证的节点保持在途态不超时误判、不打爆 8GB/16GB 用户机器内存。
2. **目标项目技术栈无关性**：
   - `publisher.verify` 的同 `commit SHA` 测试缓存只以「目标槽位 `HEAD === commit` 且工作区无未提交改动且上次 `runTests` `exitCode === 0`」为键，不假设目标项目是 Node.js、不依赖目标项目存在 `scripts/run-tests.mjs`；
   - `scripts/precheck.mjs` 在目标项目不存在 `docs/fix-ledger.jsonl` 时按 `no-ledger` 正常通过，不要求外部业务项目必须建有本控制面的台账结构。

---

## 3. 模块详细设计

### 3.1 设计会话自动 Hub 跨平台优化链（节点 `opt-hub-chain`）

- **`src/opt-chain.mjs`（纯逻辑、无副作用）**：
  - `extractOptChainRequest(reply)`：解析设计会话回复中的 ```` ```opt-chain ```` JSON 代码块（字段：`goal` 必填、`metric` 可选极值标尺、`guardrails` 可选数组、`focus` 可选关注路径数组；长度封顶防注入与超大报文）。
  - `selectOptChainRoster({ platforms, settings, detours })`：按 §2.1 规则选出 `{ mode: 'tri-platform' | 'dual-platform' | 'single-platform' | 'unavailable', stages: { explore, falsify, verify }, note }`。
  - 事件协议与幂等 ID：
    - 事件类型：`chain.opt.explore`、`chain.opt.falsify`、`chain.opt.verify`（或按平台执行者绑定的槽位事件 `chain.opt.stage.<platformId>`，使 Hub 原生规则无需动态改 `rules.json` 即可由编排器精确点名不同平台的只读规则！——**关键精简设计**：为本机已登记的每个可用平台各预置一条只读规则 `优化编排·<platformId>` 监听 `chain.opt.run.<platformId>`，编排器想让哪个平台跑第 1 棒、哪个异构平台跑第 2 棒、哪个平台跑第 3 棒，只需投 `type: "chain.opt.run.<chosenPlatformId>"` 并在 `detail` 写清当前棒次 `stage: "explore" | "falsify" | "verify"` 与前序证据文件路径！这样新平台或换备胎平台时零规则改写即可自由按顺序点将！）。
    - 有界对质回路：`round` 从 1 起算，`MAX_OPT_ROUNDS = 2`；`falsify` 输出首行带 `OPT-VERDICT: CHALLENGE` 且 `round < 2` 时回投下一轮 `explore` 对质；输出 `OPT-VERDICT: CONVERGED` 或 `round >= 2` 时进入 `verify`（单平台模式下 `falsify` 完成后直接收敛回传，省去同平台多余第三棒）。
    - 只读硬约束：所有 `优化编排·<platformId>` 规则提示词显式禁止写业务代码、建分支、开 PR 或改配置；编排巡检在每棒完成后校验目标仓库无新增脏改动（只读护栏）。
- **`src/opt-chain-sweep.mjs` + `scripts/opt-chain-sweep.mjs`**：
  - 与 `src/pr-review-sweep.mjs` 同构：读取 `AGENT_AUTOLOOP_HOME/opt-chain-state.json`（原子写、条数上限 200）与 Hub `/v1/events/:eventNo` 或 `/v1/state` runs 输出，推进下一棒事件；终态（完成或单棒连续失败超限）后拼装含各棒平台/模型身份、降级说明（如有）、被证伪项与存活清单的 `【跨平台优化编排结论】` 消息，调用控制台 `/api/scheduling-sessions/:id/messages` 唤醒原设计会话（同一链终态只唤醒一次）。
- **`src/opt-chain-wiring.mjs` + 既有接线集成（`src/scheduling-session.mjs`、`src/platform-models.mjs`、`src/session-wiring-migration.mjs`）**：
  - `buildOptChainWiring(raw, { source, worker, root, consoleDir, node })`：在状态锁内为当前 `rules.json` 已登记的可用 AI 平台幂等生成只读 `优化编排·<platformId>` 规则与 `优化编排巡检`（`opt-chain-sweep`，cron `*/2 * * * *` 或事件驱动触发）command 规则；`applyPlatformModels` 保存与 `session-wiring-migration` 迁移时自动同步刷新，保留用户全部既有规则与主备配置。
  - `scheduling-session.mjs`：`buildDesignPrompt` 增加简明条款——当主人提出系统级提速、降本、瘦身或架构优化诉求时，先输出 ```` ```opt-chain ```` 块触发 Hub 跨平台只读编排链，待收到 `【跨平台优化编排结论】` 唤醒后再把脱水确认单写入 `docs/` 产物页；会话回合结束时若检测到新的合法 `opt-chain` 块且本会话未在途运行同摘要编排，自动登记并投出第 1 棒事件（投递失败向会话追加可读降级提示，不崩溃）。

### 3.2 单测入口位置参数修复与同 SHA 测试缓存（节点 `test-runner-sha-cache`）

- **`scripts/run-tests.mjs`**：
  - 解析 `process.argv.slice(2)`：区分 `node --test` 选项（以 `-` 开头，注意 `--test-name-pattern`、`--test-reporter` 等可为 `--flag=val` 或 `--flag val` 双词形式）与显式传入的位置测试文件/目录参数；
  - 若存在位置目标参数：仅将位置目标规范化后传给 `node --test`（`['--test', ...runnerFlags, ...explicitTargets]`），不再拼入全量 `globSync('test/*.test.mjs')`，彻底修掉「指定 1 个文件却跑 230 个文件且目标跑两遍」的缺陷；
  - 若无位置目标参数：保持原行为，运行全量 `test/*.test.mjs`；全路径继续包裹在 `withSandbox` 内自动清理临时目录。
- **`src/dag-publish.mjs`**：
  - 在 `verify({ nodeId, worktree, commit })` 中，先检查 `before = (await changed(worktree))` 是否为空（工作区完全干净）且 `head === commit`；
  - 在 `store.directory/test-cache/<rootRunId>/<commit>.json`（或同级受控缓存目录，原子写 `0600`）维护按精确 `commit SHA` 索引的通过缓存 `{ commit, exitCode: 0, tail, cachedAt }`；
  - 命中干净同 `commit SHA` 的 `exitCode === 0` 缓存时直接复用 `{ exitCode: 0, tail, cached: true }`，跳过重复 `runTests(worktree)`（设计证据补验 `dag-controller.mjs:499`、未改树复查等路径直接零等待通过）；`exitCode !== 0`、工作区有未提交改动或缓存损坏一律不命中、实跑 `runTests`。

### 3.3 提交前零模型通用自检与连败跨平台换打法（节点 `precheck-and-cross-platform-approach`）

- **`src/precheck.mjs` + `scripts/precheck.mjs`**：
  - 支持 CLI：`node scripts/precheck.mjs [--root <项目根>] [--base <基准ref>] [--body <PR描述> | --body-file <文件>] [--json]`；
  - 检查项：① `git diff --check`（覆盖工作区未提交改动与相对 `base` 已提交改动，拦截空白错误与冲突标记）；② 调用 `src/ledger-review.mjs` 的 `reviewLedger`：若目标项目无 `docs/fix-ledger.jsonl`，返回 `verdict: 'no-ledger'` 并放行（`exitCode = 0`）；若触碰活跃台账条目，输出触碰条目清单与关联 `regressionTest` 建议命令，并在传入 `--body/--body-file` 且存在未豁免触碰时返回非零退出码提醒补齐豁免或核对回归测试。
- **`src/dag-approach.mjs`**：
  - 导出 `createCrossPlatformApproachChooser({ config })`：当节点连续失败满 `MAX_ATTEMPTS`（3 次）触发 `chooseApproach({ nodeId, run })` 时：
    - 读取 `platform-models.json`、`rules.json` 与活跃 `detours.json`；
    - 在常规 `tierBump: 1` 基础上，检查本机是否存在与当前失败执行者不同平台、非 `broken`、具备所需写/读权限且不在活跃频限期的可用平台（优先 `roles[role].fallback`，其次其他已配齐三档的异构平台）；
    - 若存在且存在对应可执行路由（或通过节点 `approach.platform / approach.model` 注入），记录跨平台切换原因与目标标识；若本机仅单平台可用或无异构备选，则优雅回退 `{ reason: 'auto-escalate-after-3-attempts', tierBump: 1 }`，100% 兼容既有单平台环境。

### 3.4 有界异步 `verify`、`tickOnce` 待补跑、重派失败日志注入与技能入库（节点 `async-verify-rework-tail-playbook`）

- **`src/dag-controller.mjs`**：
  1. **重派注入脱敏报错尾部**：在 `prompt(root, id, run, n)` 中，当 `run.role === 'dev'` 且上次失败原因为 `verify-failed`（或 `n.tests && n.tests.exitCode !== 0 && n.tests.tail`）时，将 `n.tests.tail` 经 URL/Token 凭据脱敏并有界截断（如最后 1200 字符）后注入派发提示：`上次本地验证失败输出尾部（请直接据此定位修复，优先用定向单测验证）：\n...`。
  2. **有界异步 `publisher.verify`（解开全局单飞阻塞）**：
     - 控制器实例内维护本进程在途验证表 `inflightVerifies = new Map()`（`nodeId -> Promise`）及并发上限 `maxConcurrentVerifies`（默认 `2`；当 `mem?.phase === 'degraded'` / `mem-throttle` 限流激活时自动压至 `1`）；
     - `onDone`（以及补验路径）在完成 `commitPr` 并持久化 `n.commit`、`n.prUrl`、`n.verifying = { commit: pr.commit, startedAt: now() }` 后，若在途验证数未超上限则启动后台 `publisher.verify` 任务并**立即返回**（不 `await` 阻塞当前 `tick` 的其余节点派发、合并与心跳刷新！），验证完成后通过回调触发 `onVerifySettled?.()` 唤醒下一轮 `tickOnce` 收割结果并转入 `review` 或 `failure('verify-failed')`；
     - **崩溃/重启恢复安全性**：`n.verifying` 落盘后若进程重启，新进程 `inflightVerifies` 为空，下一轮 `tick` 检测到 `n.state === 'dev'`（或待补验）且 `n.verifying` 无本进程在途 Promise 时自动重新发起验证（结合 3.2 的同 SHA 缓存，已跑过的不会重复跑）。
- **`src/dag-runtime.mjs`**：
  - `tickOnce` 单飞改造：增加 `let pendingRerun = false;`——若调用 `tickOnce()` 时 `inflight` 非空，置 `pendingRerun = true` 并返回一条在本轮结束后自动续跑一轮新 `runOnce()` 的 Promise 链，彻底消除「轮询在途时新建/复活/异步验证完成调用 `tickOnce()` 被静默吞掉白等 15 秒」的竞态；
  - `createDagRuntime` 默认接入 `createCrossPlatformApproachChooser({ config })`，并把异步验证完成回调接到 `tickOnce`。
- **入库通用技能 `docs/install/skills/optimizing-with-first-principles/SKILL.md`**：
  - 对齐 `docs/install/skills/configuring-runtime/SKILL.md` 结构，沉淀「何时启用/何时直通、4 类极值破框提问模板、自动 Hub 链与人工触发双路径、3+/2/1 平台多机环境诚实适配规则、挑刺四问红线」。

---

## 4. 失败行为与安全不变式

1. **只读隔离不变式**：`chain.opt.*` 全阶段绝不获得项目业务代码写权限或合并权限；若任一棒超时或报错，巡检按有界重试（最多 2 次）或切换可用备选平台处理，超限后如实带已得证据与失败原因唤醒原设计会话，绝不静默吞掉。
2. **零漏测合并底线**：正式代码变更进入合并前依然完整通过 `publisher.verify` 全套测试（仅对代码一字未改的同一干净 `commit SHA` 复用已通过结果）与非作者独立审阅 P0–P2 清零门禁。
3. **无秘密外泄**：注入重派提示的 `n.tests.tail` 与回传设计会话的编排摘要一律抹除 URL 内嵌凭据、GitHub PAT / Bearer token 等敏感串；不含任何个人开发机绝对路径。
