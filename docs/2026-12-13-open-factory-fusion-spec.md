# 技术规格书（Spec）：Open Factory 规格减阻融合与设计挑战自包含修补

- **状态**：已确认（2026-12-13 主人确认放行）
- **计划编号**：`2026-12-13-open-factory-fusion`
- **基线分支**：`origin/main`（v2.1.0+，含冻结快照优化编排、整合审阅 `patchWait` 与 DAG 终态交付报告）
- **关联文档**：
  - PRD：`docs/2026-12-13-open-factory-fusion-prd.md`
  - Issues 清单：`docs/2026-12-13-open-factory-fusion-issues.md`
  - 原生 DAG 计划：`docs/dag-plans/2026-12-13-open-factory-fusion.json`
  - 前置探查与运行审计：`docs/2026-12-13-open-factory-console-investigation.md`、`docs/2026-12-13-open-factory-runtime-audit.md`

---

## 一、架构不变量与非阻塞护栏

1. **Hub 零侵入**：不修改 Autoloop Hub 上游任何源码、数据库或 HTTP 路由；所有事件投递继续遵守 `/v1/events` `detail <= 4000` 码点限制（超长提示词继续走 `dag-prompts/` 落盘指引）。
2. **零新增阻断门禁**：
   - 不改变 `src/dag.mjs` 的 `validateDag` 四项必填节点契约（`input`、`output`、`error_behavior`、`acceptance_example`）；
   - 不在 `src/dag-plan.mjs` `loadNativePlan` 中为未声明可选字段填充默认键，确保所有历史已确认计划的 `createPlanDigest`（`src/vibe-plan.mjs`）逐字节不变；
   - 运行期推导的台账提醒、回执诊断、验证尾部与审阅返工上下文严禁回写到 `docs/dag-plans/*.json`；
   - 诊断或上下文拼装自身抛错时一律捕获并降级为 `unknown` 或空提示（观测 fail-open），既有授权快照、写范围敏感路径、测试退出码、设计基线 SHA 与独立审阅 SHA 维持 fail-closed。
3. **无 UI 变更**：本计划零触碰 `public/`、`mobile/`、`desktop/` 及任何 `.html/.css` 文件，按 `loadNativePlan` 规则属于纯后端/纯逻辑计划，不配置 `design` 块。

---

## 二、模块技术契约

### 2.1 设计挑战上下文自包含与只读 `git` 权限对齐（节点：`challenge-context-and-readonly-git`）

- **拥有文件**：
  - `src/opt-chain.mjs`、`src/opt-chain-sweep.mjs`、`src/server.mjs`
  - `src/session-permission.mjs`、`docs/architecture.md`
  - `test/opt-chain-frozen-snapshot.test.mjs`、`test/opt-chain-split.test.mjs`、`test/opt-chain.test.mjs`、`test/session-permission-matrix.test.mjs`
- **未落盘方案正文物化与引用 `docs/**` 全量冻结**：
  1. **方案快照提取**：在 `src/opt-chain.mjs` 新增纯函数（如 `extractDesignChallengeMaterial(session, env)`），按与 `computeDesignPlanDigest` 完全一致的输入源提取会话当前成型方案正文（`product-spec` 块、成型方案消息 `planMessages`、已登记 `planArtifacts` 清单），经 `redactOptText` 脱敏与有界截断（如上限 `64KB`）生成确定性 Markdown 载荷并绑定同一 `digest`。
  2. **注册与冻结物化**：
     - `src/server.mjs` 的 `triggerDesignChallengeAction` 在调用 `sweeper.register` 时传入上述脱敏方案载荷（或由 `sweeper.register` 从 `console-sessions/<session>.json` 同源提取并校验 `digest` 一致）；若提取不到成型方案正文或计算的 `digest` 与请求不一致，直接返回明确错误，绝不派发空哈希盲审；
     - `src/opt-chain-sweep.mjs` 的 `createFrozenOptSnapshot` 在 `mode === 'design-challenge'` 且存在会话方案载荷时，将其写入**仅存在于冻结快照 worktree 内**的固定相对路径（如 `docs/.opt-challenge-proposal.md` 或 `docs/_challenge-proposal-<chainId>.md`，经 `normalizeProjectPath` 与符号链接边界校验后提交进快照本地 commit，**严禁写回主工作区**）；
     - 扩展 `resolveChainLockedFiles`：在 `mode === 'design-challenge'` 下，除原正则外，识别会话消息（含 Markdown 链接与 `file://` 工作区内链接）及主工作区 `docs/fix-ledger.jsonl` 新增/生效条目 `files` 字段引用的全部仓内实际存在 `docs/**` 普通文件（受 `OPT_MAX_SNAPSHOT_DOC_BYTES` 5MB 与防越界符号链接保护），一并拷入冻结快照 worktree；
     - `buildOptStagePrompt`（`design-challenge` 分支）显式列出快照内方案正文相对路径、绑定 `planDigest`、冻结 `snapshotCommit` 与已冻结引用文档清单。
- **只读 `git` 检查命令白名单与文档同步**：
  1. 在 `src/session-permission.mjs` 的 `isReadOnlyInspectionCommand` 中新增 `isGitReadOnly(tokens)`：
     - 仅允许 `tokens[0].text === 'git'`；
     - 全局选项仅允许无副作用只读开关（如 `--no-pager`、`--no-optional-locks`），**凡出现 `-c`、`-C`、`--exec-path`、`--git-dir`、`--work-tree`、`--namespace`、`--super-prefix` 一律返回 `false`**；
     - 子命令严格白名单：`status`、`diff`、`log`、`show`、`rev-parse`、`ls-files`、`ls-tree`；
     - 参数中凡含 `--output`（或 `-o` 在可写子命令中）、`--ext-diff`、`--textconv`、`ext::` 协议或未引号包裹元字符（已由 `hasUnquotedMeta` 拦截）一律返回 `false`（fail closed）；
     - 保持一切写操作、分支/提交/推送、平台扩展/MCP 工具调用与自动放行计划在 `readOnlyWorker` 下继续硬拒绝，且保留 `runOptChainStage` 工具被拒后的同会话单次文字追问兜底。
  2. 更新 `docs/architecture.md` 第 60 行关于 `design` 会话权限的过时表述，如实写明：常规 `design` 会话与 `normal` 共用工作区内权限矩阵（`design:auth-no-design-readonly-gate`），未获批阶段维持原生 `plan` 模式，而优化编排/设计挑战后台只读 worker 通过 `readOnlyWorker` 强制覆写为仅允许原生只读工具与 `isReadOnlyInspectionCommand` 白名单命令。

### 2.2 回执非阻塞诊断、验证返工反馈、审阅返工闭环与台账接通（节点：`dag-receipt-verify-rework-feedback`）

- **拥有文件**：
  - `src/dag-runtime.mjs`、`src/dag-run.mjs`、`src/dag-controller.mjs`、`src/dag-publish.mjs`、`src/scheduling-context.mjs`
  - `test/dag-runtime.test.mjs`、`test/dag-run.test.mjs`、`test/dag-controller.test.mjs`、`test/dag-controller-rework.test.mjs`、`test/dag-final-report.test.mjs`、`test/dag-plan.test.mjs`、`test/scheduling-context.test.mjs`
- **回执路径非阻塞只读诊断（`receiptDiag`）**：
  1. `src/dag-runtime.mjs` `createHubAdapter().getRun`：保留既有 `receipts` 解析语义不变（`JSON.parse` → `parsePlainReceipt` → `{ malformed: true }`），同时对畸形回执附带安全的只读元数据（如原始长度与经凭据脱敏后的前 160 字片段，不进入 `appliedAdvance` 业务字段，不影响 `evaluateAdvance` 原有 `stale / malformed-receipt` 判定）。
  2. `src/dag-controller.mjs`：在 `advanceNode`（Hub 终态无生效 advance 触发 `attempts-exhausted` + `no-valid-advance`）及 `releaseNodeSlot`（`hub-terminal-slot-release`）收敛前，用纯函数汇总本轮观测到的回执判定，生成有界去敏 `receiptDiag`：
     - 字段：`{ at, hubRunId, hubRun, hubState, receiptCount, category, reason, sample }`；
     - `category` 确定性枚举：`no-receipt`（Hub 终态且 `receiptCount === 0`）、`malformed-receipt`、`advance-id-mismatch`、`id-mismatch`、`attempt-mismatch`、`terminal-run`、`unknown`；
     - `sample` / `reason` 经凭据脱敏并硬截断 `<= 200` 字符；
     - 持久化在节点发布态 `n.lastReceiptDiag`（及当前子 run 的 `hub.receiptDiag`），并在 `no-valid-advance` 重派 `prompt()` 与 `collectFinalReportData`（`src/dag-runtime.mjs` 终态报告节点/返工诊断摘要）中只读展示；任何异常 try/catch 吞掉并降级 `category: 'unknown'`，绝不影响 `failure()` 与槽位释放。
- **验证失败 `stderr`/超时有界采集与 `not-run` 客观状态区分**：
  1. `src/dag-runtime.mjs` `defaultRunTests`：
     - `execFile` 回调同时接收 `(error, stdout, stderr)`；
     - 检测超时/信号（`error?.killed === true` 或 `error?.signal`），生成标准化首行头部：`[verify] <label> (exit=<exitCode>[, timeout/signal=<signal>])`；
     - 合并非空 `stderr` 与 `stdout`（优先保留 `stderr` 关键尾部，再分配 `stdout` 尾部，合并总长硬截断 `<= 2000` 字符），继续由控制器 `verificationTail` 做凭据脱敏。
  2. `src/dag-publish.mjs` 与 `src/dag-controller.mjs`：
     - 当 `tests.exitCode !== 0` 短路返回时，UI 节点的设计验证状态显式标为 `'not-run'`（区分于未配置证据的 `'missing'` 与检查失败的 `'deviation'`；合并门禁对 `'not-run'` 同样保持不放行，不削弱任何安全检查）；
     - `verify-failed` 重派 `dev` 的 `prompt()` 明确打印本次验证命令、适用 `commit`、单测结果（`failed` + 去敏 `stderr/stdout` 尾部）及未执行项（如 `designVerify: not-run（因前置单测未通过未执行）`）。
- **独立审阅返工上下文直达注入**：
  1. 在 `src/dag-controller.mjs` `onDone` 处理 `run.role === 'review'` 且 `run.outcome === 'rework'` 时，从 `run.appliedAdvance?.result?.detail` 提取有界去敏摘要写入 `n.lastCodeRework`：`{ runId: run.runId, generation: run.generation, attempt: run.attempt, head: reviewedHead || n.commit, pr: detail.pr ?? null, p0, p1, p2, p3, summary: verificationTail(String(detail.tests || '')).slice(0, 1200), at: now() }`（兼容既有 `detailMalformed` 标量约束，不要求新增嵌套对象字段）。
  2. 在 `prompt(root, id, run, n)` 中：
     - 当 `run.role === 'dev'` 且存在未过审的 `n.lastCodeRework`（尤其 `run.attemptReason === 'outcome:rework'` 或换打法重派）时，注入 `上次独立代码审阅返工摘要（受审提交 <head>，P0=<p0>/P1=<p1>/P2=<p2>/P3=<p3>）：<summary>`，指导 worker 逐条核实修复 P0–P2；
     - 当 `run.role === 'review'` 且存在上一轮 `n.lastCodeRework`（`rework-cycle` 或换打法复审）时，注入上一轮阻断摘要与受审 `head`，明确要求核对原阻断项是否已在当前新 `commit` 闭环，同提交/同证据条件下已闭环项不重复追加阻断、P3 只记已知后续不阻塞合并；
     - 审阅提示词中的 `rework` 回执说明补充指引：在 `detail.tests` 中简明写清 P0–P2 阻断项定位、证据与复验条件。
- **台账派发注入文件范围对齐与 `planDigest` 逐字节不变回归**：
  1. `src/dag-controller.mjs` 调用 `buildLedgerInjection` 时传入 `[...(node.contract?.files || []), ...(node.files || [])]`，并在 `src/scheduling-context.mjs` 中去重规范化（保留目录末尾 `/` 以兼容 `fix-ledger.mjs` `fileHit` 目录前缀匹配）。
  2. 在 `test/dag-plan.test.mjs` 新增回归测试：锁定既有未声明任何新字段的原生计划 JSON 经 `loadNativePlan` + `createPlanDigest` 计算的 SHA-256 逐字节不变，且验证 `loadNativePlan` 不会向返回的 `nodes` 对象注入未声明默认键。

---

## 三、DAG 拓扑与写范围无冲突矩阵

| 波次 | 节点 ID | 角色属性 | `depends_on` | 写范围（`contract.files`） | 冲突核验 |
| --- | --- | --- | --- | --- | --- |
| Wave 1 | `challenge-context-and-readonly-git` | 开发 + 独立审阅 | `[]` | `src/opt-chain.mjs`, `src/opt-chain-sweep.mjs`, `src/server.mjs`, `src/session-permission.mjs`, `docs/architecture.md`, `test/opt-chain-frozen-snapshot.test.mjs`, `test/opt-chain-split.test.mjs`, `test/opt-chain.test.mjs`, `test/session-permission-matrix.test.mjs` | 与 Wave 1 另一节点 **0 重叠** |
| Wave 1 | `dag-receipt-verify-rework-feedback` | 开发 + 独立审阅 | `[]` | `src/dag-runtime.mjs`, `src/dag-run.mjs`, `src/dag-controller.mjs`, `src/dag-publish.mjs`, `src/scheduling-context.mjs`, `test/dag-runtime.test.mjs`, `test/dag-run.test.mjs`, `test/dag-controller.test.mjs`, `test/dag-controller-rework.test.mjs`, `test/dag-final-report.test.mjs`, `test/dag-plan.test.mjs`, `test/scheduling-context.test.mjs` | 与 Wave 1 另一节点 **0 重叠** |
| Wave 2 | `integration-review` | 只读整合审阅（`integration_review: true`） | `["challenge-context-and-readonly-git", "dag-receipt-verify-rework-feedback"]` | `[]`（顶层 `files` 与 `contract.files` 均为空） | 只读零写入，依赖全部业务节点 |

---

## 四、验证与回归命令

| 层级 | 命令 | 通过标准 |
| --- | --- | --- |
| 定向单测 | `node --test test/opt-chain.test.mjs test/opt-chain-split.test.mjs test/opt-chain-frozen-snapshot.test.mjs test/session-permission-matrix.test.mjs test/dag-runtime.test.mjs test/dag-run.test.mjs test/dag-controller.test.mjs test/dag-controller-rework.test.mjs test/dag-final-report.test.mjs test/dag-plan.test.mjs test/scheduling-context.test.mjs` | 全部新增与既有断言 0 失败 |
| 全量测试套件 | `npm test` | 全仓单元与集成测试全绿 |
| 静态空白与敏感扫描 | `git diff --check` | 退出码 0，无凭据/个人绝对路径泄露，无 UI 目录或 Hub 上游改动 |
