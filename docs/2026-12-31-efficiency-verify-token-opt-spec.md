# 技术规格（Spec）：NoMoTo 风险分层验证预算、测试盘点隔离与 Worker 用量可观测优化

- **状态**：已确认（2026-12-31）
- **Plan ID**：`2026-12-31-efficiency-verify-token-opt`
- **Epic Issue**：[#1586](https://github.com/halfmoon82/multiagent-autoloop/issues/1586)
- **基线提交**：对齐 `origin/main`（`e4e45aa0`；已核销 PR `#1522` 与 PR `#1533` 的重复工作，并吸收设计方案挑战 `opt-eb64515d3e65390828e45f31` 的全部 8 项轨 A 工程修补）
- **相关文档**：[PRD](./2026-12-31-efficiency-verify-token-opt-prd.md)｜[Issues 清单](./2026-12-31-efficiency-verify-token-opt-issues.md)｜[DAG 计划](./dag-plans/2026-12-31-efficiency-verify-token-opt.json)

---

## 1. 架构原则与不可破坏不变量

1. **安全与审阅零降级**：不得放松 `session-permission`、`protected-push`、`git-safe`、`dag-mirror`、`design-verify`、`design-baseline`、`review-claim`、`service-restart`、凭据隔离或独立审阅（P0–P2）门禁。
2. **向后兼容**：`npm test` 维持全量默认行为；缺少 `test:base` 脚本的老分支自动回落 `npm test`。
3. **无证据不删测、无依据不计价**：本轮不删除或弱化任何现有测试；缺少计费依据或非 `verified` 对账轮次绝不编造费用。
4. **纯控制面改造**：所有节点写范围零 UI 表面文件，不触发设计基线门禁。

---

## 2. 分节点详细设计

### 2.1 `phase0-inventory-and-env`（Wave 1 · `standard` · Issue [#1587](https://github.com/halfmoon82/multiagent-autoloop/issues/1587)）

- **写入范围**：`scripts/test-inventory.mjs`（新建）、`scripts/run-tests.mjs`、`package.json`、`test/test-inventory.test.mjs`（新建）、`test/run-tests-env.test.mjs`（新建）、`docs/2026-12-31-test-inventory-methodology.md`（新建）。
- **测试分层拆分**：
  - `scripts/run-tests.mjs` 新增 `--profile=base|release|all`（默认 `all`，保持 `npm test` 完全兼容）：
    - `release` 集合显式包含重型打包烟测（`test/release-runtime-smoke.test.mjs`、`test/notebooklm-release.test.mjs`）。
    - `base` 集合包含除 `release` 外的全部 `*.test.mjs`。
  - `package.json` 新增：
    - `"test:base": "node scripts/run-tests.mjs --profile=base"`
    - `"test:release": "node scripts/run-tests.mjs --profile=release"`
- **测试环境隔离（吸收 fix-2）**：
  - 修正归因：控制器 `defaultRunTests`（`src/dag-runtime.mjs`）已过滤宿主环境，`OPENAI_BASE_URL` 泄漏发生在直接或 worker 运行 `scripts/run-tests.mjs` 时。
  - `testEnv()` 仅剥离供应商 API 基址变量（`OPENAI_BASE_URL`、`OPENAI_API_BASE`、`ANTHROPIC_BASE_URL`、`GEMINI_API_BASE`、`GOOGLE_GEMINI_BASE_URL` 等），**严禁剥离 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`**（保障代理环境下打包烟测 `npm ci` 联网），并合并确保 `NO_PROXY`/`no_proxy` 包含 `127.0.0.1,localhost` 以保护本机假 Hub 回环测试。
- **6 维度只读测试盘点与缓存实测**：
  - `scripts/test-inventory.mjs` 只读扫描仓内全部单测（418+）与浏览器套件（`package.json` 中 19 个 `test:browser` 套件及未接入的 `test/browser-overview.spec.mjs`、`test/browser-scheduling-rework.spec.mjs`），按 6 维度（缺陷捕获、单次耗时、波动/失败率、重叠度、维护成本、风险覆盖）输出结构化只读报告；支持可选实测模式对照打包烟测在冷 `npm_config_cache` vs 共享缓存下的耗时差异。
  - `docs/2026-12-31-test-inventory-methodology.md` 固化盘点口径、浏览器 spec 归属结论与「无实测证据不删减测试」纪律。

### 2.2 `claude-worker-usage-observability`（Wave 1 · `heavy` · Issue [#1588](https://github.com/halfmoon82/multiagent-autoloop/issues/1588)）

- **写入范围**：`src/provider-cost.mjs`、`src/provider-usage.mjs`、`src/hub-acp-usage.mjs`、`src/official-cost.mjs`、`src/console-acp-worker.mjs`、`src/console-acp-plugin.mjs`、`src/scheduling-session.mjs` 及对应测试（含 `test/provider-cost.test.mjs`、`test/provider-usage-pipeline.test.mjs`、`test/usage-receipt-pipeline.test.mjs`、`test/official-cost.test.mjs`、`test/console-acp-worker.test.mjs`）。
- **宽松观测与严格定价分离（吸收 fix-6）**：
  - `src/provider-cost.mjs` 将 `claudeTokenUsage` 拆分为：
    1. **宽松观测提取**：只要上游存在任意原始 Token 计数，均完整保留脱敏数值（`inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`cacheWrite5mTokens`、`cacheWrite1hTokens`、`outputTokens`），并显式标注 `reconcileStatus`（`verified | partial | mismatch`）与 `cacheWriteBreakdownPresent`（boolean）。
    2. **严格定价计算**：仅当 `reconcileStatus === 'verified'` 且费率表与所需缓存写细分（5m/1h）均齐备时才计算估算费用；否则明确返回 `costUsd: null` 并附结构化 `unpricedReason`（如 `reconcile_not_verified`、`cache_write_breakdown_missing`、`rate_unavailable`），绝不清零或丢弃原始观测计数。
  - **旁路脱敏账本**：在受管运行目录写入 `0600` 权限的 `usage-requests.jsonl`（追加写、受控体积上限或按 run 隔离），覆盖成功、失败、取消、steer 与对账异常全路径，记录：脱敏计数、计价状态与来源、压缩/续跑/重试标记、执行/等待时长、验收/返工关联 ID；**严禁写入提示词正文、回复正文、密钥、环境变量或个人绝对路径**。
  - **事件与插件失败路径**：复用 `buildHubAcpResultEvent`；检查并修补 `src/console-acp-plugin.mjs` 在失败分支丢失用量观测的问题（以 `usage-requests.jsonl` 为权威脱敏源；若失败结果事件需同步 Hub，仅透传纯标量归一化 `usage`，绝不附带正文或敏感元数据）。

### 2.3 `verify-budget-and-cache-contract`（Wave 2 · `heavy` · 依赖 `phase0-inventory-and-env` · Issue [#1589](https://github.com/halfmoon82/multiagent-autoloop/issues/1589)）

- **写入范围**：`src/verify-budget.mjs`（新建）、`src/dag-publish.mjs`、`src/dag-runtime.mjs`、`src/dag-controller.mjs`、`test/verify-budget.test.mjs`（新建）、`test/dag-publish.test.mjs`、`test/dag-runtime.test.mjs`、`test/dag-controller.test.mjs`。
- **合并设计与零波内冲突（吸收 fix-8）**：验证预算模块与控制器/发布器接线收敛至单一节点，避免并行改动冲突。
- **按「声明范围 ∪ 真实 diff」最高风险定档（吸收 fix-3、fix-4、fix-5）**：
  - `src/dag-publish.mjs` 的 `commitPr()` 返回其基于 `nodeDiffBase` 已计算出的完整 `changedFiles` 列表；`src/dag-controller.mjs` 将 `union(declaredFiles, actualChangedFiles)` 传入 `resolveVerifyBudget()`。
  - **V3（最高档：全量基础回归 + 重型打包烟测，必要时含浏览器）**：凡触及门禁/测试执行器/打包发布/服务入口任一路径即强制 V3，包含但不限于：
    `scripts/run-tests.mjs`、`src/verify-budget.mjs`、`src/dag-publish.mjs`、`src/dag-runtime.mjs`、`src/dag-controller.mjs`、`src/dag-tier.mjs`、`test/release-runtime-smoke.test.mjs`、`test/notebooklm-release.test.mjs`、`src/server.mjs`、`src/plugins/notebooklm/**`、`src/service-restart.mjs`、`docs/install/**`、`package.json`、`package-lock.json`、`.github/**`、`scripts/release.mjs`、`scripts/start.mjs`。
  - **V2（敏感控制面 / UI 专项档：`test:base` + 对应专项/浏览器套件）**：
    - 在 `src/verify-budget.mjs` 维护扩展版敏感控制面清单（在 `dag-tier.mjs` 5 项基础上补全 `src/session-codex-home.mjs`、`src/session-full-access.mjs`、`src/dag-run.mjs`、`src/design-verify.mjs`、`src/design-baseline.mjs`、`src/dag-mirror.mjs`、`src/config.mjs`、`src/mobile-write.mjs` 及全部凭据/权限/安全边界文件）。
    - 建立 `public/**`（及对应 UI 文件）到 `package.json` 19 个 `test:browser` 套件（含盘点确认的额外 spec）的确定性映射表与可执行命令，未映射 UI 路径保守运行全量 `npm run test:browser`。
  - **V1（普通非敏感任务档）**：执行 `npm run test:base`；若目标分支 `package.json` 无 `test:base` 脚本则自动回落 `npm test`。
  - **V0（纯文档改动档）**：维护显式完整的「文档契约守卫测试注册表」（覆盖读取 `docs/` 或根 `.md` 的契约单测，避免与 `.github/workflows/ci.yml` 的 `paths-ignore` 产生盲区）；若注册表缺失/为空或改动了未映射文档路径，**fail-closed 自动回落 `npm run test:base`**。
- **精确同提交缓存与审阅摘要（吸收 fix-8）**：
  - 缓存键固定为精确三元组 `(commit, verifyTier, envContractDigest)`（移除跨档包含逻辑），完整保留运行前 `rmSync` 清理旧缓存与干净工作区安全校验不变量。
  - 验证通过后向审阅提示词注入结构化只读已验证摘要（`commit`、`verifyTier`、`command`、`changedFiles`、`envContractDigest`、`verifiedAt`），减少审阅阶段重复盲跑。
  - 可选由控制器侧在验证结束后被动记录非阻塞 `0600` 耗时遥测，严禁向测试子进程注入 `AGENT_AUTOLOOP_HOME`。

### 2.4 `structured-triage-and-timeout-rerun`（Wave 3 · `standard` · 依赖 `verify-budget-and-cache-contract`、`claude-worker-usage-observability` · Issue [#1590](https://github.com/halfmoon82/multiagent-autoloop/issues/1590)）

- **写入范围**：`src/dag-approach.mjs`、`src/dag-stall.mjs`、`src/dag-controller.mjs`、`src/dag-tier.mjs`、`docs/scheduling-contract.md` 及对应测试（`test/dag-approach.test.mjs`、`test/dag-stall.test.mjs`、`test/dag-controller.test.mjs`、`test/dag-tier.test.mjs`）。
- **结构化优先失败分流（吸收 fix-7）**：
  - `src/dag-approach.mjs` 优先依据结构化字段（`timedOut`、`signal`、`exitCode`、`receiptDiag`）归类失败原因；仅在结构化信号不足时才回落文本扫描，且文本规则排除单测断言失败行（如 `200 !== 401`）与测试名称/堆栈噪声（如 `context window limit`），防止误判 `auth` 或误触发 `capability_gap` 升档。
  - 完整保留 `src/dag-tier.mjs` 的敏感/审阅 `heavy` 底线及「仅 `capability_gap` 允许升档且永不进 `xhigh`」契约。
- **瞬态超时单次无模型完整复跑（吸收 fix-7）**：
  - `src/dag-controller.mjs` 在 `verify-failed` 准备消耗模型重试前，若验证回执明确为瞬态超时或信号终止（`timedOut === true || Boolean(signal)`），在同一提交上自动执行**至多 1 次目标验证档的完整复跑**并写入追踪轨迹；严禁用单文件测试通过替代整档通过。复跑通过直接放行，仍失败再转入正常模型重试/换打法流程。
- **上下文纪律补充**：
  - 在 `docs/scheduling-contract.md` 固化「严禁空 ping 保活提示词缓存」与「冷交接仅记录轻量字节/元数据观测、不靠无实证前缀重排虚构收益」口径（PR `#1522` 已落盘压缩纪律，不重复改写 `src/ponytail-guide.mjs`）。

### 2.5 `integration-review`（Wave 4 · `heavy` · 只读 · 依赖全部 4 业务节点 · Issue [#1591](https://github.com/halfmoon82/multiagent-autoloop/issues/1591)）

- **写入范围**：`[]`（`integration_review: true`, `read_only: true`）。
- **核验清单**：
  1. 独立审阅 4 个业务节点全部已合并/待合 PR 及其跨模块接口契约一致性。
  2. 逐项确认以下 **6 项必跑反例测试** 均已落盘且通过：
     - 文档守卫盲区反例（修改被文档测试引用的 `docs/*.md` 或未映射文档时 V0 不静默放过、fail-closed 回落 `test:base`）。
     - 越界修改敏感文件反例（声明普通文件但真实 diff 含 `src/session-codex-home.mjs` / `src/dag-publish.mjs` 时自动升至 V2/V3）。
     - 门禁自改反例（修改 `scripts/run-tests.mjs` 或 `src/verify-budget.mjs` 强制触发 V3，且老分支缺 `test:base` 回落 `npm test`）。
     - 用量观测与严格定价分离反例（失败/取消/缺 5m·1h 细分保留脱敏计数入 `0600` 旁路账本，同时 `costUsd: null` + `unpricedReason`，零正文/密钥）。
     - 失败归类抗误报反例（`Expected 200 !== 401` 与测试名 `context window limit` 不误判 `auth`/`capability_gap` 且不误升档）。
     - 瞬态超时单次完整复跑反例（`timedOut`/`signal` 先完整复跑 1 次目标验证档，绝不用单测替代整档）。
  3. 确认 `npm run test:base`、`npm run test:release`、`npm test`、`npm run test:browser` 全绿且 P0–P2 清零。

---

## 3. 回滚与降级策略

- 所有验证分层与环境隔离变更均保持 `npm test` 默认全量兼容；若需紧急回退分层，可在控制器配置中强制指定全量档或单提交回滚 `verify-budget` 接线，不影响 `npm test` 与既有安全门禁。
- 旁路账本 `usage-requests.jsonl` 与控制器验证耗时遥测均为非阻塞追加写，写盘异常仅记录诊断不中断主调度链路。
