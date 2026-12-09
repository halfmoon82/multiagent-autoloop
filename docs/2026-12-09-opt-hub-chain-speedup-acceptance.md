# NoMoTo 设计会话自动 Hub 跨平台优化编排链与研发流水线提速降本 — 整合审阅与验收报告

- **计划编号**：`2026-12-09-opt-hub-chain-speedup`
- **日期**：2026-12-09
- **GitHub Epic**：[#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770)（子节点 [#771](https://github.com/halfmoon82/multiagent-autoloop/issues/771)–[#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775)）
- **槽位冻结基线（前序 4 节点合入态）**：`d4628aaa7b1de4a68f6d7335bbd03881432fb4ab`
- **远端 `main` 复审基线（含 P2-1 补丁 [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816)）**：`e8466a2495d805b22a7d13f928765f1dca4b6663`
- **当前审阅轮次**：`integration-review`（`dev`，`generation 2 / attempt 3`，`blocked-resolved` 复活复审）
- **整合审阅结论**：**通过（P0 = 0，P1 = 0，P2 = 0，P3 = 2）**。前序 4 个实现节点（PR [#788](https://github.com/halfmoon82/multiagent-autoloop/pull/788)、[#794](https://github.com/halfmoon82/multiagent-autoloop/pull/794)、[#795](https://github.com/halfmoon82/multiagent-autoloop/pull/795)、[#799](https://github.com/halfmoon82/multiagent-autoloop/pull/799)）连同针对前轮拦截项 P2-1（AC3 连败满 3 次跨平台换打法路由）合入 `main` 的补丁 PR [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816)，经异构平台非作者视角逐行复审源码、调用链与测试证据，全部满足已确认 PRD（AC1–AC6）、Spec（§2 多机运行环境差异适配契约）与 `docs/fix-ledger.jsonl` 既有活跃守护项；零网页/App 前端界面改动，零新增第三方运行时依赖。本文记录源码审阅与离线自动化验收证据，不代表已重启生产服务、已改写用户真实运行目录配置或已对外发布。

---

## 1. 节点交付、补丁闭环、PR/Issue 与台账回写总览

| 波次 | 节点 ID / 补丁 | 子 Issue（状态） | 合并 PR | 合并提交 SHA | 整合审阅核对与台账状态 |
| --- | --- | --- | --- | --- | --- |
| Wave 1 | `opt-hub-chain` | [#771](https://github.com/halfmoon82/multiagent-autoloop/issues/771)（已回写关闭） | [#788](https://github.com/halfmoon82/multiagent-autoloop/pull/788) | `d4628aaa7b1de4a68f6d7335bbd03881432fb4ab` | **通过**：9 个改动文件与节点合同逐字一致；待整链收口补记 `fix` 台账（草案见 §5） |
| Wave 1 | `test-runner-sha-cache` | [#772](https://github.com/halfmoon82/multiagent-autoloop/issues/772)（已回写关闭） | [#794](https://github.com/halfmoon82/multiagent-autoloop/pull/794) | `72b98d950721e468c2b40d71bb332b6b53f7fd6a` | **通过**：4 个改动文件与节点合同逐字一致；已登记 `fix-test-runner-sha-cache-794` |
| Wave 1 | `precheck-and-cross-platform-approach` | [#773](https://github.com/halfmoon82/multiagent-autoloop/issues/773)（已补记 `#816` 关闭） | [#795](https://github.com/halfmoon82/multiagent-autoloop/pull/795) | `803adeb863d6d7c398f68b4d9403f20ac31ea5f4` | **通过（含 `#816` 闭环）**：5 个文件与节点合同一致；已登记 `fix-precheck-cross-platform-795` |
| Wave 2 | `async-verify-rework-tail-playbook` | [#774](https://github.com/halfmoon82/multiagent-autoloop/issues/774)（已回写关闭） | [#799](https://github.com/halfmoon82/multiagent-autoloop/pull/799) | `c80b5d2afaca785c72a33ccad5a0a507ccf95074` | **通过**：5 个改动文件与节点合同逐字一致；待整链收口补记 `fix` 台账（草案见 §5） |
| 门禁补丁 | `P2-1`（AC3 跨平台换打法路由闭环） | 关联 [#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770) / [#773](https://github.com/halfmoon82/multiagent-autoloop/issues/773) | [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816) | `e8466a2495d805b22a7d13f928765f1dca4b6663` | **复审通过（P2-1 已清零）**：新增受控跨平台 DAG 路由、实时频限/暂停回退与真实接单记录；待收口补记台账 |
| Wave 3 | `integration-review` | [#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775)（待本节点合并关闭） | 由 DAG 控制器发布 | 由控制器按工作区改动构造 | 仅修改本合同声明文件 `docs/2026-12-09-opt-hub-chain-speedup-acceptance.md`（历史 [#812](https://github.com/halfmoon82/multiagent-autoloop/pull/812) 见注） |

> **审阅演进与基线说明**：`g1a2`（提交 `21a78ef`，对应 [#812](https://github.com/halfmoon82/multiagent-autoloop/pull/812)）曾将 AC3 跨平台目标未被 Hub 事件路由消费归为 `P3-1`，经 DAG 独立审阅（`dagrun-mxg5wlcp-298f43b3`）与 `g2a2` 复核升级为 `P2-1` 阻断并进入 `waiting`（`anchor: "upstream"`）。调度侧随后通过 PR [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816)（head `72c996a8f97c73c20b44d5f1319ba2bc5da29788`，合并提交 `e8466a2495d805b22a7d13f928765f1dca4b6663`）完成修复并唤醒本轮 `g2a3` 复审收口。

---

## 2. PRD 验收标准（AC1–AC6）逐条实证

| 验收项 | 契约要求摘要 | 实现位置与测试实证 | 结论 |
| --- | --- | --- | --- |
| **AC1**：设计会话自动 Hub 跨平台优化链 | 输出单个有界 ```` ```opt-chain ```` JSON 块后幂等登记，无模型巡检推进 `explore ⇄ falsify（最多 2 轮对质）→ verify`，只读护栏校验无脏改动，终态幂等回传唤醒原设计会话 | `src/opt-chain.mjs`、`src/opt-chain-sweep.mjs`、`scripts/opt-chain-sweep.mjs`、`src/scheduling-session.mjs`（`buildDesignPrompt`、回合结束触发、`readOnlyWorker` 权限硬拒绝非只读工具、回传去重）；`test/opt-chain.test.mjs`、`test/opt-chain-wiring.test.mjs` 全绿 | **通过** |
| **AC2**：多用户机器环境差异弹性适配 | 动态读取已登记平台、`vendorOf` 与活跃 `detours.json`，`≥3/2/1/0` 平台诚实降级；`process.execPath` 与 `resolveExecutable` 绝对路径；兼容中文/空格/软链，禁写 `/tmp`，零个人私有路径 | `src/opt-chain.mjs`（`selectOptChainRoster`、`isOptModelDetoured`）、`src/opt-chain-wiring.mjs`（`fileURLToPath`、`process.execPath`）、`src/opt-chain-sweep.mjs`（`$AGENT_AUTOLOOP_HOME/opt-chains/` `0700`/`0600` 原子写）；离线矩阵全绿 | **通过** |
| **AC3**：连败满 3 次跨平台换打法 | 节点连败满 3 次进入 `chooseApproach` 时优先切换本机非 `broken`、非活跃频限且具备受控路由的异构平台执行者；无跨平台路由、规则暂停或单平台环境如实回退同平台升档 | `src/dag-approach.mjs` + PR [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816)（`src/dag-routing.mjs`、`src/platform-models.mjs` 生成 `DAG·换打法·*.via-<hash>` 受控桥接规则、`src/dag-runtime.mjs` 投递与暂停回退、`src/dag-controller.mjs` 记录实际接单平台/模型）；`test/dag-approach.test.mjs` 与 `test/dag-runtime.test.mjs` 8 场景端到端验证通过 | **通过** |
| **AC4**：单测秒级单跑 ＋ 同版本测试缓存 | `scripts/run-tests.mjs <目标...>` 仅跑指定文件（保留 runner 选项与 `withSandbox` 清理），无位置参数跑全仓；`publisher.verify` 对干净工作区同一精确 `commit SHA` 的 `exitCode === 0` 结果原子缓存复用 | `scripts/run-tests.mjs`（`util.parseArgs` 精确剥离 Node 24 带值选项与位置目标）、`src/dag-publish.mjs`（`cleanTestCommit` 含 `status --porcelain=v1 -z --untracked-files=all` 与 `HEAD === commit` 校验）；`test/run-tests-entry.test.mjs`、`test/dag-publish.test.mjs` 全绿 | **通过** |
| **AC5**：重派带失败日志 ＋ 跨项目零模型预检 | `verify-failed` 重派提示附带 URL/Token 脱敏且有界截断的 `n.tests.tail`；`scripts/precheck.mjs` 一键执行分层 `git diff --check` 与台账校验，无 `docs/fix-ledger.jsonl` 时按 `no-ledger` 退出 0 | `src/dag-controller.mjs`（`verificationTail` O(1) 窗口 + 多类凭据/URL/CLI 参数掩码 + 2000 字符截断）、`src/precheck.mjs`、`scripts/precheck.mjs`；`test/dag-controller.test.mjs`、`test/precheck.test.mjs` 全绿 | **通过** |
| **AC6**：有界异步验证 ＋ 待补跑不丢唤醒 ＋ 技能入库 | `publisher.verify` 按节点有界异步执行（不阻塞其他节点派发/合并/心跳，受 `mem-throttle` 约束，持久化 `verifying` 支持重启恢复）；`tickOnce` 在途置 `pendingRerun` 补跑；入库通用优化技能且零前端 UI 改动 | `src/dag-controller.mjs`（`advanceVerification`、`verifyNode`、验证在途禁放槽位）、`src/dag-runtime.mjs`（`pendingRerun` 合并补跑回路）、`docs/install/skills/optimizing-with-first-principles/SKILL.md`；`test/dag-controller.test.mjs`、`test/dag-runtime.test.mjs`、`test/install-skill-links.test.mjs`、`test/artifacts.test.mjs` 全绿 | **通过** |

---

## 3. 多机运行环境差异适配矩阵实证（Spec §2）

| 环境差异维度 | 核验机制与源码位置 | 自动化实证用例 | 结论 |
| --- | --- | --- | --- |
| **≥ 3 个可用异构平台** | `selectOptChainRoster` 按 `vendorOf` / 宿主特征选出探索（发散型优先）、挑刺（强制优先异构厂商）、工程复核（互补或主开发平台），三棒宿主互异（`src/opt-chain.mjs:84-108`）；DAG 连败换打法跳过主平台与频限备选切向第 3 可用平台 | `test/opt-chain.test.mjs`（`tri-platform`、同厂商与别名去重）；`test/dag-runtime.test.mjs`（`3 platforms` / `preferred fallback detoured`） | **通过** |
| **= 2 个可用异构平台** | 探索棒与挑刺棒严格异构交叉，最多 2 轮对质后第 3 棒回到主开发/首个工程平台复核（`src/opt-chain.mjs:99-106`）；DAG 连败换打法在分档开启/关闭下均准确路由至第 2 平台受控桥接器 | `test/opt-chain.test.mjs`（`dual-platform` 与别名匹配）；`test/dag-runtime.test.mjs`（`2 platforms` / `tiers disabled` / `paused fallback`） | **通过** |
| **= 1 个可用平台** | `mode: 'single-platform'`，独立干净轮次跑 `explore → falsify`（省去同平台重复第 3 棒），唤醒结论首行强制标注单平台降级、绝不伪造跨平台标签（`src/opt-chain.mjs:105-120,147-149`）；`chooseApproach` 平稳退回同平台升档 | `test/opt-chain.test.mjs`（单平台两轮封顶与首行降级标注）；`test/dag-approach.test.mjs`、`test/dag-runtime.test.mjs`（`1 platform`） | **通过** |
| **= 0 个可用平台** | `mode: 'unavailable'`，登记阶段直接唤醒回传可读安装/登录诊断，零僵尸 Hub 事件（`src/opt-chain.mjs:97`、`src/opt-chain-sweep.mjs:161-168`）；`chooseApproach` 安全退回默认升档不抛错 | `test/opt-chain.test.mjs`（0 平台幂等诊断与零事件断言）；`test/dag-runtime.test.mjs`（`0 available platforms`） | **通过** |
| **零硬编码 ID / 活跃频限跳过** | 动态枚举 `rules.json`、`platform-models.json`、`detour-policy.json` 与 `detours.json`，过滤 `broken`/`unauthenticated` 与非 AI 通道；识别同宿主别名及 `coord-acp-*-tier-*` 活跃频限绕行并自动跳过 | `test/opt-chain.test.mjs`、`test/dag-approach.test.mjs`、`test/dag-runtime.test.mjs` | **通过** |
| **脱离交互 shell 极简 PATH** | `opt-chain-wiring.mjs` 以 `process.execPath` 与 `path.join(consoleDir, 'scripts', 'opt-chain-sweep.mjs')` 组装绝对路径命令；外部 CLI 统一经 `resolveExecutable` 解析，不依赖交互 shell 配置 | `test/opt-chain-wiring.test.mjs`（`env: { PATH: '' }` 脱离交互 PATH 子进程实跑退出码 `0`） | **通过** |
| **中文 / 空格 / 软链目录与禁写 `/tmp`** | 源码与测试统一使用 `fileURLToPath`、`path.resolve`、`realpathSync`、`pathToFileURL(realpathSync(...))` 与 `git -z` NUL 分隔输出，零 `new URL(...).pathname`；编排状态写 `$AGENT_AUTOLOOP_HOME/opt-chains/`（`0700`/`0600`），不写 `/tmp` | `test/opt-chain-wiring.test.mjs`、`test/run-tests-entry.test.mjs`、`test/precheck.test.mjs`、`test/dag-approach.test.mjs`（均含中文+空格+软链路径实跑） | **通过** |
| **无台账与异构测试栈外部项目** | `runPrecheck` 在无 `docs/fix-ledger.jsonl` 时返回 `verdict: 'no-ledger'`、`exitCode: 0`；`dag-publish.mjs` SHA 测试缓存只认干净 Git 树与 `exitCode === 0`，配合 `detectVerifyCommand`（Node/Python/Go/Rust）跨技术栈通用 | `test/precheck.test.mjs`（非 Node 无台账仓库通过）、`test/dag-publish.test.mjs` | **通过** |
| **低内存机器验证并发保护** | `advanceVerification` 默认单 DAG 并发验证上限 `2`，当 `mem-throttle` 处于 `critical` 或 `degraded` 时自动收紧为 `1`；排队验证节点保持在途不烧 attempt，正在验证的槽位拒绝提前释放（`src/dag-controller.mjs:364,451-452,970`） | `test/dag-controller.test.mjs`（`slow verifies are bounded to two`、`critical memory limits verification to one`、`cancel does not release a slot`） | **通过** |

---

## 4. 非作者独立整合审阅发现（P0–P3 分级）

按 `docs/review-severity.md` 三条件（会真实发生 ＋ 本计划改动造成 ＋ 后果达标）与四类对抗例外（外部不可信输入、多租户、真实资金、个人隐私/凭据），对前序 4 个合并提交的全部 23 个改动文件以及补丁 PR [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816) 的 10 个改动文件及其上下游调用方进行了独立复审：

- **P0（真实丢钱/丢数据/泄露隐私或凭据）**：**0 项**。
- **P1（主流程坏掉/结果错/状态不一致/CI 必红）**：**0 项**。
- **P2（常见场景回归/活跃台账无豁免破坏/高风险逻辑缺聚焦测试）**：**0 项**（前轮 `P2-1` 已由 [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816) 完整修复闭环，见下）。
  - **已关闭历史拦截项 `P2-1` 复审核验记录**：在 [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816)（`e8466a2495d805b22a7d13f928765f1dca4b6663`）中，`src/platform-models.mjs` 与 `src/session-wiring-migration.mjs` 为每个可用可写平台按项目、角色与档位预置唯一受控桥接订阅 `DAG·换打法·dag.<slug>.<role>[.<tier>].via-<sha1_16>`（最长 64 字符无溢出，保留 `dag.node.advance` 回执出口、工作目录与绕行对账）；`src/dag-approach.mjs` 仅在受控跨平台路由唯一存在且宿主未处频限期时提出切换；`src/dag-runtime.mjs` 派发前持久化 `dispatchRoute` 保证崩溃重入幂等，并在目标规则被 Hub 暂停（`routed: []`）时自动以 `:fallback` 退回常规路由；`src/dag-controller.mjs` 以实际接单路由回写 `approachChanges` 与 `roleTargets`，彻底消除了「只写 `detail` 未跨平台路由且状态失实」的问题。
- **P3（不阻断合并，登记为已知后续）**：**2 项**：
  1. **P3-1（非 WorkBuddy ACP 默认模型守卫可收拢复用，`src/platform-models.mjs` / `src/opt-chain-sweep.mjs` / `src/session-execution.mjs`）**：
     - **现状与触发条件**：为避免 `agy`/`gemini`/`opencode`/`qwen` 等 ACP 平台误读 `.codebuddy/settings.json` 默认模型，`platform-models.mjs` 与 `opt-chain-sweep.mjs` 各维护了一处可执行文件名正则守卫，而 `session-execution.mjs` 的 `defaultModelOf` 尚未内置该分支（仅在分档关闭、机器同时存在 `.codebuddy/settings.json` 且非 WorkBuddy ACP 备选未显式配 `model` 时，`dag-approach` / `dag-routing` 调 `defaultModelOf` 会读到该默认值）。
     - **建议修法**：将该可执行文件名判断下沉至 `src/session-execution.mjs` 的 `defaultModelOf`，删去两处调用方重复分支（约可精简 6 行）。
  2. **P3-2（从 `$AGENT_AUTOLOOP_HOME/dag-mirrors/**` 槽位手工执行全量测试时的环境变量净化，`scripts/run-tests.mjs:39`）**：
     - **现状与触发条件**：控制器 `defaultRunTests`（`src/dag-runtime.mjs`）已显式使用净化的子进程环境（不含 `AGENT_AUTOLOOP_HOME`），自动验证完全正常；但后台 worker 交互命令继承了 `AGENT_AUTOLOOP_HOME` 时，在位于该目录下的 DAG mirror 槽位内直接手工运行 `npm test`，`discoverGitProjects` 默认排除 `$AGENT_AUTOLOOP_HOME` 会连带过滤掉槽位内新建的临时夹具目录（通过 `env -u AGENT_AUTOLOOP_HOME npm test` 运行即 3528 项全绿 0 失败）。
     - **建议修法**：在 `scripts/run-tests.mjs` 构造子进程 `env` 时默认剔除继承的 `AGENT_AUTOLOOP_HOME`（需要该变量的单测均由用例自身显式传入）。

---

## 5. 项目台账（`docs/fix-ledger.jsonl`）守护核查与待收口条目

1. **既有活跃守护项零回归核查**：
   - 使用 `reviewLedger` 对前序 4 节点全部 23 个改动文件做精确交集核查，共触碰 **63 条** `active` 台账条目（`ledgerProblems: []`，覆盖会话容量、项目工作区真实绑定、只读设计门、产物落盘核验、等待锚点闸、已决卡片结案、ACP 完全访问能力门控、分档保存绕行对账、原生与 ACP 计费快照等守护项）；补丁 PR [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816) 触碰的 30 条活跃守护项亦已在 PR 内逐条附有效 `ledger-waiver` 并核验成立。
   - 逐条核对源码改动均保持既有安全与业务契约不变，关联 `regressionTest` 在全量回归中 **100% 通过（0 失败）**。
   - 本整合审阅节点仅修改 `docs/2026-12-09-opt-hub-chain-speedup-acceptance.md`，经 `node scripts/precheck.mjs --body ""` 核验为 `verdict: "clear"`（触碰 0 条活跃台账，退出码 `0`）。
2. **本计划台账沉淀状态与待调度会话追加草案**：
   - 已在 `docs/fix-ledger.jsonl` 落盘的条目：
     - `decision-opt-hub-chain-speedup-20261209`（主人 `d1`/`d2` 拍板与多机环境适配决策，Epic [#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770)）
     - `fix-test-runner-sha-cache-794`（PR [#794](https://github.com/halfmoon82/multiagent-autoloop/pull/794)，`72b98d950721e468c2b40d71bb332b6b53f7fd6a`）
     - `fix-precheck-cross-platform-795`（PR [#795](https://github.com/halfmoon82/multiagent-autoloop/pull/795)，`803adeb863d6d7c398f68b4d9403f20ac31ea5f4`）
   - 按 `AGENTS.md §4.13` 与本节点 `contract.files` 单文件写边界（worker 不越界改写 `docs/fix-ledger.jsonl`），供调度会话在整链收口时追加的其余合并 PR 台账草案如下：
     - `fix-async-verify-rework-tail-799`：PR `#799`，合并提交 `c80b5d2afaca785c72a33ccad5a0a507ccf95074`，`regressionTest: "test/dag-controller.test.mjs"`，`files: ["src/dag-controller.mjs", "src/dag-runtime.mjs", "docs/install/skills/optimizing-with-first-principles/SKILL.md", "test/dag-controller.test.mjs", "test/dag-runtime.test.mjs"]`。
     - `fix-opt-hub-chain-788`：PR `#788`，合并提交 `d4628aaa7b1de4a68f6d7335bbd03881432fb4ab`，`regressionTest: "test/opt-chain.test.mjs"`，`files: ["src/opt-chain.mjs", "src/opt-chain-sweep.mjs", "src/opt-chain-wiring.mjs", "scripts/opt-chain-sweep.mjs", "src/scheduling-session.mjs", "src/platform-models.mjs", "src/session-wiring-migration.mjs", "test/opt-chain.test.mjs", "test/opt-chain-wiring.test.mjs"]`。
     - `fix-dag-cross-platform-escalation-route-816`：PR `#816`，合并提交 `e8466a2495d805b22a7d13f928765f1dca4b6663`，`regressionTest: "test/dag-runtime.test.mjs"`，`files: ["src/config.mjs", "src/dag-approach.mjs", "src/dag-controller.mjs", "src/dag-routing.mjs", "src/dag-runtime.mjs", "src/dag-tier.mjs", "src/platform-models.mjs", "test/dag-approach.test.mjs", "test/dag-runtime.test.mjs", "test/session-wiring-migration.test.mjs"]`。

---

## 6. 验证命令实证与未覆盖边界

### 本轮实际执行命令与结果

| 执行命令 | 实测结果 |
| --- | --- |
| `env -u AGENT_AUTOLOOP_HOME node scripts/run-tests.mjs test/opt-chain.test.mjs test/opt-chain-wiring.test.mjs test/run-tests-entry.test.mjs test/dag-publish.test.mjs test/precheck.test.mjs test/dag-approach.test.mjs test/dag-controller.test.mjs test/dag-runtime.test.mjs test/install-skill-links.test.mjs test/artifacts.test.mjs` | **209 项全部通过**（209 pass / 0 fail / 0 cancelled / 0 skipped，耗时 77.9s），同时实证位置参数仅执行指定文件不拼全仓 |
| `env -u AGENT_AUTOLOOP_HOME npm test`（本槽位冻结基线 `d4628aa` 全量回归） | **3617 项：3528 通过、0 失败、0 取消、89 跳过**，退出码 `0`（连续两轮完整通过；另分片 `--test-shard=1/4`、`2/4` 抽检 844 + 847 通过、0 失败） |
| 远端 `main` 补丁 PR [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816) 验证核对（`e8466a24`） | `gh pr diff 816` 全量源码复审通过；定向 5 文件 173 项（含 8 个 AC3 跨平台路由用例）与全量六分片 **3535 通过、0 失败、89 跳过** |
| `git diff --check` 与 `node scripts/precheck.mjs --body ""` | **全部通过**（退出码 `0`，空白与冲突标记零报错，台账核验 `clear`，敏感信息与个人路径正则扫描零命中） |

### 未覆盖项与运行边界声明

1. **未触碰生产运行态与真实规则**：按授权边界，本轮未重启本机控制台或 Hub 服务，未对真实运行目录执行 `session-wiring-migration` 或重新保存「平台与模型」；已合入的 `opt-chain` 自动接线与 `DAG·换打法·*` 跨平台接收规则需待主人在管理后台重新保存一次平台设置（或在授权维护窗口执行接线迁移）后在生产运行目录生成生效，生效前连败换打法按无跨平台路由如实回退同平台升档。
2. **控制器镜像基线与历史 PR 状态提示**：本节点 `waiting` 期间，外部审阅链合并了首版报告 PR [#812](https://github.com/halfmoon82/multiagent-autoloop/pull/812)（`9946ec88`）且调度侧合入了 [#816](https://github.com/halfmoon82/multiagent-autoloop/pull/816)（`e8466a24`），而控制器 mirror 的本槽位 `prepareBase` 仍冻结在 `d4628aa`、根 run 记录中 `#812` 仍标 `open`。本 worker 严格遵守契约不自行写 mirror Git 元数据或执行 `git commit/push/merge`；控制器自动发布本修订版报告时若遇 `closeSuperseded` 关闭已合并 `#812` 报错或远端同名文件 `add/add` 变基冲突，由控制器/调度会话同步 mirror 基线后合入并关闭 [#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775) 与 [#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770)。
3. **浏览器与跨物理机真机联跑边界**：全量 `npm test` 中的 `89` 项 `skipped` 为当前无头测试环境未安装 Playwright Chromium 或未挂载外部上游内核目录的既有条件跳过项（本计划零前端 UI/样式/DOM 修改）；多机环境矩阵均已通过离线子进程与假适配器/临时 Git 仓库实证，尚未在 Windows 物理主机或单平台全新裸机上做真实外部模型端到端联跑。
