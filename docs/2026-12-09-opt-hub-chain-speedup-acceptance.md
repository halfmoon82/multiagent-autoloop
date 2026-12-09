# NoMoTo 设计会话自动 Hub 跨平台优化编排链与研发流水线提速降本 — 整合审阅与验收报告

- **计划编号**：`2026-12-09-opt-hub-chain-speedup`
- **日期**：2026-12-09
- **GitHub Epic**：[#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770)
- **整合审阅基线提交（`main` HEAD）**：`d4628aaa7b1de4a68f6d7335bbd03881432fb4ab`
- **整合审阅结论**：**通过（P0 = 0，P1 = 0，P2 = 0，P3 = 3）**。前序 4 个实现节点全部满足已确认 PRD（AC1–AC6）、Spec（§2 多机运行环境差异适配契约）与 `docs/fix-ledger.jsonl` 既有活跃守护项；零网页/App 前端界面改动，零新增第三方运行时依赖。本文记录源码与离线自动化验收证据，不代表已重启本机生产服务、已改写用户真实运行目录配置或已对外发布。

---

## 1. 节点交付、PR/Issue 与台账回写总览

| 波次 | 节点 ID | 子 Issue（状态） | 合并 PR | 合并提交 SHA | 范围核对与台账状态 |
| --- | --- | --- | --- | --- | --- |
| Wave 1 | `opt-hub-chain` | [#771](https://github.com/halfmoon82/multiagent-autoloop/issues/771)（已回写关闭） | [#788](https://github.com/halfmoon82/multiagent-autoloop/pull/788) | `d4628aaa7b1de4a68f6d7335bbd03881432fb4ab` | 9 个文件与节点合同逐字一致；待调度收口补记 `fix` 台账（草案见 §5） |
| Wave 1 | `test-runner-sha-cache` | [#772](https://github.com/halfmoon82/multiagent-autoloop/issues/772)（已回写关闭） | [#794](https://github.com/halfmoon82/multiagent-autoloop/pull/794) | `72b98d950721e468c2b40d71bb332b6b53f7fd6a` | 4 个文件与节点合同逐字一致；已登记 `fix-test-runner-sha-cache-794` |
| Wave 1 | `precheck-and-cross-platform-approach` | [#773](https://github.com/halfmoon82/multiagent-autoloop/issues/773)（已回写关闭） | [#795](https://github.com/halfmoon82/multiagent-autoloop/pull/795) | `803adeb863d6d7c398f68b4d9403f20ac31ea5f4` | 5 个文件与节点合同逐字一致；已登记 `fix-precheck-cross-platform-795` |
| Wave 2 | `async-verify-rework-tail-playbook` | [#774](https://github.com/halfmoon82/multiagent-autoloop/issues/774)（已回写关闭） | [#799](https://github.com/halfmoon82/multiagent-autoloop/pull/799) | `c80b5d2afaca785c72a33ccad5a0a507ccf95074` | 5 个文件与节点合同逐字一致；待调度收口补记 `fix` 台账（草案见 §5） |
| Wave 3 | `integration-review` | [#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775)（随本节点合并关闭） | 由 DAG 控制器发布 | 由控制器按工作区改动构造 | 仅新增本验收报告 `docs/2026-12-09-opt-hub-chain-speedup-acceptance.md` |

---

## 2. PRD 验收标准（AC1–AC6）逐条实证结论

| 验收项 | 结论 | 源码与测试实证 |
| --- | --- | --- |
| **AC1：设计会话自动 Hub 跨平台优化链** | **通过** | `src/scheduling-session.mjs`（`buildDesignPrompt` 与设计会话 `end_turn` 收尾）检测唯一有界 ```` ```opt-chain ```` JSON 块后幂等调用 `optChain.register`；`src/opt-chain.mjs` + `src/opt-chain-sweep.mjs` 以按平台哈希绑定的 `chain.opt.run.<key>` 事件依序推进 `explore ⇄ falsify（最多 2 轮有界对质）→ verify`，每棒独立干净只读设计核验上下文（`readOnly: true`、`planApproved: false`、工具层拦截一切非只读命令且不弹确认卡，前后校验 `snapshotOptWorkspace` 工作区指纹），完整棒次输出经 `$AGENT_AUTOLOOP_HOME/opt-chains/<key>.result.json`（`0600` 原子写）跨棒传递、避开 Hub 4000 字上限与首行摘要截断，终态通过 `/api/scheduling-sessions/:id/messages` 幂等唤醒原设计会话一次。实证：`test/opt-chain.test.mjs`、`test/opt-chain-wiring.test.mjs` 全绿。 |
| **AC2：多用户机器环境差异弹性适配** | **通过** | 零硬编码平台/执行者 ID 或开发机路径；`selectOptChainRoster` 与 `readOptEnvironment` 动态读取运行目录 `rules.json`、`platform-models.json`、`detour-policy.json`、`detours.json` 与 `probePlatform` / `vendorOf`，完整覆盖 `≥3`/`2`/`1`/`0` 可用平台分级与单平台首行诚实降级提示；`buildOptChainWiring` 使用 `process.execPath`、`fileURLToPath` 与显式 `--root` 生成只读规则与 `*/2 * * * *` 无模型巡检，接入 `applyPlatformModels` 与 `planSessionWiring`；`PATH=""` 与中文/空格软链目录子进程实跑通过，零 `/tmp` 硬编码写入。 |
| **AC3：连败满 3 次跨平台换打法** | **通过** | `src/dag-approach.mjs`（`createCrossPlatformApproachChooser`）在节点累计失败满 3 次换打法时，动态排除 `broken`、非 AI 执行者、同宿主别名、权限不足执行者（`dev` 要求可写、`review` 允许只读）及 `detours.json` 活跃频限宿主，优先选择 `roles[role].fallback` 等异构平台并保持 `nodeTier(..., { bump: 1 })` 升档与敏感节点 `heavy` 底线；单平台或配置缺失/损坏时安全回退 `{ reason: 'auto-escalate-after-3-attempts', tierBump: 1 }`，且 `dag-controller.mjs` 按角色隔离 `roleTargets` 防止开发打法污染独立审阅。实证：`test/dag-approach.test.mjs`、`test/dag-controller.test.mjs`、`test/dag-runtime.test.mjs` 全绿（路由层边界见 P3-1）。 |
| **AC4：单测秒级单跑 ＋ 同版本测试缓存** | **通过** | `scripts/run-tests.mjs` 基于 `node:util` `parseArgs({ tokens: true })` 精确分离 Node 24 带值测试选项与位置测试目标参数：传指定文件时仅执行目标文件 1 次（保留 `--test-name-pattern` 等选项与 `withSandbox` 临时目录清理），无位置目标时运行全仓 `test/*.test.mjs`；`src/dag-publish.mjs` 在 `verify` 中仅对工作区完全干净（`git status --porcelain=v1 -z --untracked-files=all` 为空）、`HEAD === commit` 且测试前后均无脏改动的精确 `commit SHA` 原子读写 `exitCode === 0` 通过缓存，脏树/新 SHA/非零退出/损坏路径一律 fail closed 实跑测试，不绑定特定测试框架。实证：`test/run-tests-entry.test.mjs`、`test/dag-publish.test.mjs` 全绿。 |
| **AC5：重派带失败日志 ＋ 跨项目零模型预检** | **通过** | `src/dag-controller.mjs`（`verificationTail`）在 `dev` 重派提示中注入有界窗口（64KB 换行对齐防超长正则回溯 → 2000 字尾部）且抹除全协议 URL、API Key/PAT/JWT/Bearer 与命令行密钥的失败日志，异常输入掩码兜底不外泄原串；`src/precheck.mjs` + `scripts/precheck.mjs` 分层执行工作区、暂存区与 `base..HEAD` 的 `git diff --check`（防反向修改掩盖空白或冲突标记）并联动 `reviewLedger` 输出触碰条目与 `regressionTest` 提示，无 `docs/fix-ledger.jsonl` 的外部非 Node 仓库返回 `verdict: 'no-ledger'` 正常退出 `0`。实证：`test/precheck.test.mjs`、`test/dag-controller.test.mjs` 全绿。 |
| **AC6：有界异步验证 ＋ 待补跑标记 ＋ 技能入库** | **通过** | `src/dag-controller.mjs`（`verifyNode` / `advanceVerification`）将耗时 `publisher.verify` 改为单写者邮箱异步执行，单节点跑测试期间不阻塞同轮其余就绪节点派发、已审节点合并与锁文件心跳刷新；`n.verifying` 落盘支持重启按原 SHA 幂等恢复且保持 `n.state` 为既有枚举不破坏前端状态展示；`src/dag-runtime.mjs` `tickOnce` 增加同步重入安全的 `pendingRerun` 尾随补跑标记并接入 `onVerifySettled` 即时唤醒；`docs/2026-12-09-first-principles-optimization-playbook.md` 与 `docs/install/skills/optimizing-with-first-principles/SKILL.md`（frontmatter 316 字节 ≤ 1024 字节，随 `collectFiles` 发布包分发，产物页 `listArtifacts`/`readArtifact` 自检可读）均核验通过。 |

---

## 3. 多机运行环境差异适配矩阵实证（Spec §2）

| 环境差异维度 | 核验机制与源码位置 | 自动化实证用例 | 结论 |
| --- | --- | --- | --- |
| **≥ 3 个可用异构平台** | `selectOptChainRoster` 按 `vendorOf` / 宿主特征选出探索（发散型优先）、挑刺（强制优先异构厂商）、工程复核（互补或主开发平台），三棒宿主互异（`src/opt-chain.mjs:84-108`） | `test/opt-chain.test.mjs`（`tri-platform`、同厂商与别名去重用例） | **通过** |
| **= 2 个可用异构平台** | 探索棒与挑刺棒严格异构交叉，最多 2 轮对质后第 3 棒回到主开发/首个工程平台复核（`src/opt-chain.mjs:99-106`） | `test/opt-chain.test.mjs`（`dual-platform` 与设计平台别名匹配用例） | **通过** |
| **= 1 个可用平台** | `mode: 'single-platform'`，独立干净轮次跑 `explore → falsify`（省去同平台重复第 3 棒），唤醒结论首行强制标注单平台降级、绝不伪造跨平台标签（`src/opt-chain.mjs:105-120,147-149`） | `test/opt-chain.test.mjs`（单平台两轮对质封顶与首行降级标注端到端用例） | **通过** |
| **= 0 个可用平台** | `mode: 'unavailable'`，登记阶段直接唤醒回传可读安装/登录诊断，零僵尸 Hub 事件（`src/opt-chain.mjs:97`、`src/opt-chain-sweep.mjs:161-168`） | `test/opt-chain.test.mjs`（0 平台幂等诊断与零事件断言） | **通过** |
| **零硬编码 ID / 活跃频限跳过** | 动态枚举已安装规则与执行者，过滤 `broken`/`unauthenticated` 与非 AI 通道；`isOptModelDetoured` 与 `dag-approach` 识别同宿主别名及 `coord-acp-*-tier-*` 活跃频限绕行并自动跳过或切档 | `test/opt-chain.test.mjs:85-108`、`test/dag-approach.test.mjs:60-70,169-175` | **通过** |
| **脱离交互 shell 极简 PATH** | `opt-chain-wiring.mjs` 以 `process.execPath` 与 `path.join(consoleDir, 'scripts/opt-chain-sweep.mjs')` 组装绝对路径命令；外部 CLI 统一经 `resolveExecutable` 解析 | `test/opt-chain-wiring.test.mjs:41-43,63-64,221-223`（`env: { PATH: '' }` 实跑退出码 0） | **通过** |
| **中文 / 空格 / 软链目录与禁写 `/tmp`** | 源码与测试统一用 `fileURLToPath`、`path.resolve`、`realpathSync` 与 `git -z` NUL 分隔输出，零 `new URL(...).pathname`；编排状态写 `$AGENT_AUTOLOOP_HOME/opt-chains/`（`0700`/`0600`），不写 `/tmp` | `test/opt-chain-wiring.test.mjs:17,58-65`、`test/run-tests-entry.test.mjs:64`、`test/precheck.test.mjs:11,23`、`test/dag-approach.test.mjs:12` | **通过** |
| **无台账与异构测试栈外部项目** | `runPrecheck` 在无 `docs/fix-ledger.jsonl` 时返回 `no-ledger`、`exitCode: 0`；`dag-publish.mjs` SHA 测试缓存只认干净 Git 树与 `exitCode === 0`，配合 `detectVerifyCommand`（Node/Python/Go/Rust）跨技术栈通用 | `test/precheck.test.mjs:40-47`、`test/dag-publish.test.mjs` | **通过** |
| **低内存机器验证并发保护** | `advanceVerification` 默认并发上限 `2`，当 `mem-throttle` 处于 `critical` 或 `degraded` 时自动收紧为 `1`；排队验证节点保持在途不烧 attempt，正在验证的槽位拒绝提前释放（`src/dag-controller.mjs:364,451-452,970`） | `test/dag-controller.test.mjs`（`slow verifies are bounded to two`、`critical memory limits verification to one`、`cancel does not release a slot`） | **通过** |

---

## 4. 非作者独立整合审阅发现（P0–P3 分级）

按 `docs/review-severity.md` 三条件（会真实发生 ＋ 本计划改动造成 ＋ 后果达标）与四类对抗例外（外部输入、多租户、真实资金、个人隐私/凭据）逐文件跨模块核查前序 4 个合并提交的全部 23 个改动文件及其上下游调用方：

- **P0（丢钱/丢数据/泄露凭据）**：**0 项**。
- **P1（主流程坏掉/结果错/状态不一致/CI 必红）**：**0 项**。
- **P2（常见场景回归/活跃台账无豁免破坏/高风险逻辑缺聚焦测试）**：**0 项**。
- **P3（不阻断合并，登记为已知后续）**：**3 项**：
  1. **P3-1（跨平台换打法的 Hub 规则消费边界，`src/dag-approach.mjs` / `src/dag-runtime.mjs`）**：
     - **现状与触发条件**：节点连败满 3 次后，`createCrossPlatformApproachChooser` 选出的异构目标（`platform` / `agent` / `model`）已写入 `publish.approachChanges` 与派发事件 `detail`，同时 `tierBump: 1` 将事件类型升档为 `dag.<slug>.<role>.<tier>`；但当前 `buildRules` 生成的 DAG 分档规则固定指向主平台 `coord-acp-<primary>-tier-<tier>`，且 `resolveWorkerLaunch` 按安全边界只信任规则绑定的 `command/model`（不从事件 `detail` 动态覆盖执行者，也不自动改写 `rules.json`），因此在未触发频限绕行改派规则时，Hub 实际执行的仍是主平台升档后的执行者。
     - **建议后续**：若需连败换打法在 Hub 侧自动跨平台直派，后续可在 `platform-models.mjs` 中参照 `opt-chain` 的 `chain.opt.run.<platformKey>` 模式，为备用平台预置受控的按平台 DAG 事件规则，由 `dag-runtime.mjs` 在存在对应规则时按 `agent`/`platform` 路由。
  2. **P3-2（非 WorkBuddy ACP 默认模型守卫可收拢复用，`src/platform-models.mjs:46` / `src/opt-chain-sweep.mjs:235` / `src/session-execution.mjs:56`）**：
     - **现状与触发条件**：为防止 `agy`/`gemini`/`opencode`/`qwen` 等 ACP 平台误读本机 `.codebuddy/settings.json` 中的默认模型，`platform-models.mjs` 与 `opt-chain-sweep.mjs` 各写了一处正则守卫，而 `session-execution.mjs` 的 `defaultModelOf` 仍对所有 `isAcp(agent)` 读取 `.codebuddy/settings.json`（未开分档且机器同时存在 `.codebuddy/settings.json` 与无显式 `model` 的非 WorkBuddy ACP 备选时，`dag-approach.mjs` 调 `defaultModelOf` 会读到该默认值）。
     - **建议后续**：将非 WorkBuddy ACP 判断收拢进 `src/session-execution.mjs` 的 `defaultModelOf`，删除两处调用方重复分支（约可精简 6 行）。
  3. **P3-3（从 `$AGENT_AUTOLOOP_HOME/dag-mirrors/**` 槽位内手工跑全量测试的环境变量隔离，`scripts/run-tests.mjs:39`）**：
     - **现状与触发条件**：控制器 `defaultRunTests`（`src/dag-runtime.mjs:124`）已显式净化子进程环境变量，验证完全正常；但后台 worker 会话环境携带 `AGENT_AUTOLOOP_HOME`，在该目录下的 DAG mirror worktree 内直接手工运行 `npm test` 时，`src/projects.mjs` 的 `discoverGitProjects` 默认排除 `$AGENT_AUTOLOOP_HOME` 会连带排除 worktree 内的测试夹具目录（加 `env -u AGENT_AUTOLOOP_HOME` 即 3528 项全绿 0 失败）。
     - **建议后续**：在 `scripts/run-tests.mjs` 沙箱 `env` 构造时默认移除继承的 `AGENT_AUTOLOOP_HOME`（测试有需要时由各用例自身显式设置）。

---

## 5. 项目台账（`docs/fix-ledger.jsonl`）守护核查与待收口条目

1. **既有活跃守护项零回归核查**：
   - 使用 `reviewLedger` 对前序 4 节点全部 23 个改动文件做精确交集核查，共触碰 63 条 `active` 台账条目（覆盖 `src/scheduling-session.mjs`、`src/platform-models.mjs`、`src/dag-controller.mjs`、`src/dag-runtime.mjs`、`src/dag-publish.mjs`、`scripts/run-tests.mjs` 的会话容量、只读设计门、产物落盘核验、等待锚点闸、decided 卡片结案、ACP 完全访问拉齐、分档保存绕行对账、原生与 ACP 计费快照等守护项）。
   - 逐条核对源码改动均保持原有契约不变，且对应 `regressionTest` 在全量回归中 **100% 通过（0 失败）**。
   - 本整合审阅节点新增 `docs/2026-12-09-opt-hub-chain-speedup-acceptance.md` 经 `node scripts/precheck.mjs --body ""` 核验为 `clear`（触碰 0 条活跃台账）。
2. **本计划台账沉淀状态与待调度会话追加草案**：
   - 已在 `docs/fix-ledger.jsonl` 落盘的条目：
     - `decision-opt-hub-chain-speedup-20261209`（主人 d1/d2 拍板与多机环境适配决策，Epic #770）
     - `fix-test-runner-sha-cache-794`（PR #794，`72b98d950721e468c2b40d71bb332b6b53f7fd6a`）
     - `fix-precheck-cross-platform-795`（PR #795，`803adeb863d6d7c398f68b4d9403f20ac31ea5f4`）
   - 按 `AGENTS.md §4.13` 与本节点 `contract.files` 范围约束（worker 仅写合同声明文件，不越界改写 `docs/fix-ledger.jsonl`），供调度会话在整链收口时追加的 `#799` 与 `#788` 台账记录草案如下：
     - `fix-async-verify-rework-tail-799`：PR `#799`，合并提交 `c80b5d2afaca785c72a33ccad5a0a507ccf95074`，`regressionTest: "test/dag-controller.test.mjs"`，`files: ["src/dag-controller.mjs", "src/dag-runtime.mjs", "docs/install/skills/optimizing-with-first-principles/SKILL.md", "test/dag-controller.test.mjs", "test/dag-runtime.test.mjs"]`。
     - `fix-opt-hub-chain-788`：PR `#788`，合并提交 `d4628aaa7b1de4a68f6d7335bbd03881432fb4ab`，`regressionTest: "test/opt-chain.test.mjs"`，`files: ["src/opt-chain.mjs", "src/opt-chain-sweep.mjs", "src/opt-chain-wiring.mjs", "scripts/opt-chain-sweep.mjs", "src/scheduling-session.mjs", "src/platform-models.mjs", "src/session-wiring-migration.mjs", "test/opt-chain.test.mjs", "test/opt-chain-wiring.test.mjs"]`。

---

## 6. 验证命令实证与未覆盖边界

### 实际执行命令与结果

| 执行命令 | 实测结果 |
| --- | --- |
| `node scripts/run-tests.mjs test/opt-chain.test.mjs test/opt-chain-wiring.test.mjs test/run-tests-entry.test.mjs test/dag-publish.test.mjs test/precheck.test.mjs test/dag-approach.test.mjs test/dag-controller.test.mjs test/dag-runtime.test.mjs` | **199 项全部通过**（199 pass / 0 fail / 0 skip），同时实证位置参数仅执行指定文件不拼全仓 |
| `node scripts/run-tests.mjs test/install-skill-links.test.mjs test/artifacts.test.mjs` | **10 项全部通过**（10 pass / 0 fail / 0 skip），新技能发布包收录、内部链接可达与产物页读取均通过 |
| `env -u AGENT_AUTOLOOP_HOME node scripts/run-tests.mjs test/integration-verify.test.mjs test/mobile-session-actions-write.test.mjs test/mobile-write-api.test.mjs test/workbuddy-runtime-validation.test.mjs test/service-restart.test.mjs` | **126 项全部通过**（126 pass / 0 fail / 0 skip） |
| `env -u AGENT_AUTOLOOP_HOME npm test` | **3617 项：3528 通过、0 失败、89 跳过**，退出码 `0` |
| `git diff --check` / `node scripts/precheck.mjs --body ""` | **全部通过**（退出码 `0`，空白与冲突标记零报错，台账核验 `clear`） |

### 未覆盖项与运行边界声明

1. **未触碰生产运行态与真实规则**：按授权边界，本轮未重启本机控制台或 Hub 服务，未对真实运行目录执行 `session-wiring-migration` 或重新保存「平台与模型」；已合入的 `opt-chain` 自动接线需待主人后续在管理后台保存平台设置或授权迁移重启后在生产运行目录生效。
2. **浏览器与可选外部环境跳过项**：全量 `npm test` 中的 `89` 项 `skipped` 为当前测试环境未安装 Playwright Chromium 或未挂载外部上游内核目录的既有条件跳过用例；本计划零前端 UI/样式/DOM 修改，不涉及浏览器视觉基线变更。
3. **跨机器真机联跑边界**：`≥3`/`2`/`1`/`0` 平台弹性降级、`PATH=""` 脱离交互 shell、中文/空格/软链路径与无台账非 Node 仓库均已通过离线子进程与假适配器/临时 Git 仓库矩阵实证，尚未在 Windows 物理主机或单平台全新裸机上做真实外部模型端到端联跑。
