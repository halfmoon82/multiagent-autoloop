# NoMoTo 设计会话自动 Hub 跨平台优化编排链与研发流水线提速降本 — 事项清单

- **状态**：已确认，2026-12-09。
- **计划编号**：`2026-12-09-opt-hub-chain-speedup`
- **GitHub Epic**：[#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770)
- **关联文档**：
  - PRD：`docs/2026-12-09-opt-hub-chain-speedup-prd.md`
  - Spec：`docs/2026-12-09-opt-hub-chain-speedup-spec.md`
  - DAG JSON：`docs/dag-plans/2026-12-09-opt-hub-chain-speedup.json`

---

## 节点与拓扑总览

| 波次 | 节点 ID | GitHub Issue | 标题 | 依赖节点 | 复杂度 | 写范围（零重叠） |
| --- | --- | --- | --- | --- | --- | --- |
| Wave 1 | `opt-hub-chain` | [#771](https://github.com/halfmoon82/multiagent-autoloop/issues/771) | 设计会话自动触发的 Hub 跨平台优化编排链与多机环境弹性适配 | 无 | `heavy` | `src/opt-chain.mjs`, `src/opt-chain-sweep.mjs`, `src/opt-chain-wiring.mjs`, `scripts/opt-chain-sweep.mjs`, `src/scheduling-session.mjs`, `src/platform-models.mjs`, `src/session-wiring-migration.mjs`, `test/opt-chain.test.mjs`, `test/opt-chain-wiring.test.mjs` |
| Wave 1 | `test-runner-sha-cache` | [#772](https://github.com/halfmoon82/multiagent-autoloop/issues/772) | 单测入口位置参数秒级单跑修复与同版本干净提交测试缓存 | 无 | `standard` | `scripts/run-tests.mjs`, `src/dag-publish.mjs`, `test/run-tests-entry.test.mjs`, `test/dag-publish.test.mjs` |
| Wave 1 | `precheck-and-cross-platform-approach` | [#773](https://github.com/halfmoon82/multiagent-autoloop/issues/773) | 跨项目零模型提交前自检脚本与连败满 3 次跨平台换打法策略 | 无 | `standard` | `src/precheck.mjs`, `scripts/precheck.mjs`, `src/dag-approach.mjs`, `test/precheck.test.mjs`, `test/dag-approach.test.mjs` |
| Wave 2 | `async-verify-rework-tail-playbook` | [#774](https://github.com/halfmoon82/multiagent-autoloop/issues/774) | 有界异步 `verify`、轮询待补跑标记、重派失败日志注入与跨平台技能入库 | `test-runner-sha-cache`, `precheck-and-cross-platform-approach` | `heavy` | `src/dag-controller.mjs`, `src/dag-runtime.mjs`, `docs/install/skills/optimizing-with-first-principles/SKILL.md`, `test/dag-controller.test.mjs`, `test/dag-runtime.test.mjs` |
| Wave 3 | `integration-review` | [#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775) | 全链路独立整合审阅、多机环境矩阵核验与验收报告落盘 | `opt-hub-chain`, `async-verify-rework-tail-playbook` | `heavy` | `docs/2026-12-09-opt-hub-chain-speedup-acceptance.md` |

---

## 各节点验收契约明细

### 1. `opt-hub-chain`（[#771](https://github.com/halfmoon82/multiagent-autoloop/issues/771)）：设计会话自动触发的 Hub 跨平台优化编排链与多机环境弹性适配
- **依赖**：无（Wave 1 并行）
- **核心交付**：
  1. `src/opt-chain.mjs`：解析设计会话 `opt-chain` 块；动态读取本机可用平台、模型与 `vendorOf` 家族及 `detours.json` 在途绕行，弹性生成 ≥3 平台三棒异构、2 平台探索/挑刺异构交叉、1 平台独立上下文核验并首行如实标注单平台降级、0 平台直接返回诊断；最多 2 轮有界对质（`explore ⇄ falsify → verify`）。
  2. `src/opt-chain-sweep.mjs` + `scripts/opt-chain-sweep.mjs`：无模型推进各棒并在终态唤醒原设计会话（同一链终态幂等唤醒一次），状态落盘 `AGENT_AUTOLOOP_HOME/opt-chain-state.json`。
  3. `src/opt-chain-wiring.mjs`：用当前机器 `process.execPath`、实际目录与 `AGENT_AUTOLOOP_HOME` 幂等生成只读规则与巡检执行者，接入 `platform-models.mjs` 保存与 `session-wiring-migration.mjs` 迁移。
  4. `src/scheduling-session.mjs`：`buildDesignPrompt` 补充优化需求触发指引，设计会话回合结束自动幂等登记首棒事件。
- **验收**：`test/opt-chain.test.mjs`、`test/opt-chain-wiring.test.mjs` 覆盖 3+/2/1/0 平台、频限跳过、2 轮封顶、脱离交互 shell 绝对路径、中文/空格路径全绿；不改任何前端界面文件。

### 2. `test-runner-sha-cache`（[#772](https://github.com/halfmoon82/multiagent-autoloop/issues/772)）：单测入口位置参数秒级单跑修复与同版本干净提交测试缓存
- **依赖**：无（Wave 1 并行）
- **核心交付**：
  1. `scripts/run-tests.mjs`：传入显式位置测试文件参数时仅运行目标文件（不再拼入全仓 `test/*.test.mjs`），无位置目标参数时运行全量，保留 `--test-name-pattern` 等选项与 `withSandbox` 清理。
  2. `src/dag-publish.mjs`：`verify` 在工作区无未提交改动、`HEAD === commit` 且同一 `commit SHA` 已有 `exitCode === 0` 缓存记录时直接复用测试通过结果（不绑定特定语言或测试框架），其余一律 fail closed 实跑测试。
- **验收**：`test/run-tests-entry.test.mjs`、`test/dag-publish.test.mjs` 全绿。

### 3. `precheck-and-cross-platform-approach`（[#773](https://github.com/halfmoon82/multiagent-autoloop/issues/773)）：跨项目零模型提交前自检脚本与连败满 3 次跨平台换打法策略
- **依赖**：无（Wave 1 并行）
- **核心交付**：
  1. `src/precheck.mjs` + `scripts/precheck.mjs`：检查 `git diff --check` 与 `reviewLedger` 台账豁免及关联 `regressionTest`；目标项目不存在 `docs/fix-ledger.jsonl` 时按 `no-ledger` 正常通过，兼容外部任意业务项目。
  2. `src/dag-approach.mjs`：节点连败满 3 次换打法时优先切换本机已验证可用且不在频限期的异构平台执行者；单平台机器优雅退回同平台升档。
- **验收**：`test/precheck.test.mjs`、`test/dag-approach.test.mjs` 全绿。

### 4. `async-verify-rework-tail-playbook`（[#774](https://github.com/halfmoon82/multiagent-autoloop/issues/774)）：有界异步 `verify`、轮询待补跑标记、重派失败日志注入与跨平台技能入库
- **依赖**：`test-runner-sha-cache`, `precheck-and-cross-platform-approach`（Wave 2）
- **核心交付**：
  1. `src/dag-controller.mjs`：`verify-failed` 重派提示附带 URL/Token 脱敏且有界截断的 `n.tests.tail`；`publisher.verify` 改为按节点有界异步执行（不阻塞同轮其他节点派发、合并与心跳，默认并发上限 2，`mem-throttle` 严重级自动收紧为 1 保护低内存机器，持久化状态支持重启恢复）。
  2. `src/dag-runtime.mjs`：`tickOnce` 在途收到新触发时置 `pendingRerun` 并在当轮结束后自动补跑；默认 `chooseApproach` 接入 `src/dag-approach.mjs`。
  3. `docs/install/skills/optimizing-with-first-principles/SKILL.md`：沉淀多机环境通用的异构破框探索＋源码挑刺技能。
- **验收**：`test/dag-controller.test.mjs`、`test/dag-runtime.test.mjs` 全绿。

### 5. `integration-review`（[#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775)）：全链路独立整合审阅、多机环境矩阵核验与验收报告落盘
- **依赖**：`opt-hub-chain`, `async-verify-rework-tail-playbook`（Wave 3）
- **核心交付**：独立整合审阅、全量 `npm test` 与 `git diff --check`、多机环境适配与零硬编码核查、回写各节点 PR/Issue 与项目台账，落盘 `docs/2026-12-09-opt-hub-chain-speedup-acceptance.md`。
