# PRD：NoMoTo 风险分层验证预算、测试盘点隔离与 Worker 用量可观测优化

- **状态**：已确认（2026-12-31）
- **Plan ID**：`2026-12-31-efficiency-verify-token-opt`
- **Epic Issue**：[#1586](https://github.com/halfmoon82/multiagent-autoloop/issues/1586)
- **决策出处**：`console-session:67e08057-747c-4782-95b7-33cd91bcc197`（主人拍板 `v1-merge-full-gate`、`v1-merge-gate-empirical` 并放行落盘）
- **相关文档**：[Spec](./2026-12-31-efficiency-verify-token-opt-spec.md)｜[Issues 清单](./2026-12-31-efficiency-verify-token-opt-issues.md)｜[DAG 计划](./dag-plans/2026-12-31-efficiency-verify-token-opt.json)

## 1. 背景与问题（`user_confirmed` + 实证核验）

随着 NoMoTo 控制面持续迭代，自动验证耗时与 DAG worker Token 消耗出现三类结构性浪费，且缺乏可审计的观测闭环：

1. **验证预算未按风险分层，重型打包烟测拖垮普通任务**：
   - 截至最新主线（`origin/main`），仓库已累积 418 个 `*.test.mjs` 与 19 个 `test:browser` 套件（外加 2 个独立浏览器 spec）。
   - `npm test` 捆绑了需在临时目录执行 `npm ci` 的重型打包烟测（`test/release-runtime-smoke.test.mjs` 耗时 177–948s、`test/notebooklm-release.test.mjs` 耗时约 163s），历史记录中在无关业务节点上失败 9 次，且疑似受临时 `HOME` 下冷 `npm_config_cache` 放大。
   - 同时，本地直接或由 worker 运行 `scripts/run-tests.mjs` 时未隔离供应商 API 基址环境变量（如 `OPENAI_BASE_URL`），易引发误报或意外指向外部中转。
   - 另一侧，`.github/workflows/ci.yml` 对 `**/*.md` 与 `docs/**` 配置了 `paths-ignore`，而仓内约 87 个测试读取文档或契约，纯文档改动缺少显式完整的本地文档守卫。
2. **Claude DAG worker 用量观测存在断点，无法量化缓存与返工成本**：
   - 失败、取消、steer、对账异常或缺少 5m/1h 缓存写细分的轮次会丢失或归零原始用量计数，导致真实缓存命中率、单请求开销与返工损耗不可见。
3. **验证失败分流易受文本噪声误判，瞬态超时直接消耗模型重试**：
   - 现有失败分流对日志尾部做正则匹配，容易把测试断言（如 `200 !== 401`）或测试名（如 `context window limit`）误判为 `auth` 或 `capability_gap`；且明确的瞬态超时/信号中断未做无模型复跑就直接唤醒模型返工。

## 2. 目标（`user_confirmed`）

在不削弱任何安全、权限、Git 硬加固、凭据隔离、原子写、数据保护与独立审阅（P0–P2）门禁的前提下，分阶段落地可度量、可回滚的提效降本改造：

1. 建立 6 维度只读测试资产盘点与打包烟测冷/共享缓存对照实测，为后续治理提供客观基线（本轮不凭猜测删减或弱化任何测试）。
2. 落地 **V0 / V1 / V2 / V3 风险分层验证预算**：普通非敏感子任务合入前保留全量基础回归（`npm run test:base`），将重型打包烟测拆离至发布档（`npm run test:release`），`npm test` 保持全量向后兼容；档位一律以「声明范围 ∪ 真实 diff」最高风险为准。
3. 收紧测试环境隔离：仅剥离供应商 API 基址变量，保留联网安装所需代理并保护 `127.0.0.1,localhost` 回环。
4. 建立精确 `(commit, verifyTier, envContractDigest)` 同提交验证结果复用与审阅摘要透传，完整保留清理旧缓存与干净工作区不变量。
5. 打通 Claude DAG worker 脱敏逐请求用量观测与严格定价分离，全量覆盖成功、失败、取消与异常轮次，缺计费依据如实标未计价。
6. 实现结构化优先的验证失败分流与明确瞬态超时的至多一次无模型完整复跑。

## 3. 成功标准（`user_confirmed` + `system_inferred`）

1. `package.json` 新增 `test:base`（全量基础回归）与 `test:release`（重型打包烟测），`npm test` 默认全量行为不变；Phase 0 产出可独立运行的 6 维度只读测试盘点脚本（覆盖 19+2 浏览器 spec 与冷/共享缓存实测）及方法论文档。
2. `scripts/run-tests.mjs` 的 `testEnv()` 仅剥离供应商 API 基址变量，保留 `HTTP_PROXY`/`HTTPS_PROXY`，确保 `NO_PROXY` 包含 `127.0.0.1,localhost`。
3. 验证预算模块 `src/verify-budget.mjs` 接线 `commitPr()` 返回的真实 `changedFiles`：
   - **V0**：纯文档改动运行完整「文档契约守卫测试注册表」，注册表缺失/为空或触及未映射文档时 fail-closed 自动回落 `test:base`。
   - **V1**：普通非敏感子任务运行 `npm run test:base`。
   - **V2**：触及扩展敏感控制面清单或 `public/**` UI 文件时运行 `test:base` + 对应敏感/确定性浏览器套件映射。
   - **V3**：触及任一门禁/测试执行器/打包发布/服务入口文件时强制运行全量基础回归 + 重型打包烟测；老分支缺 `test:base` 时自动回落 `npm test`。
4. 验证结果缓存仅在精确 `(commit, verifyTier, envContractDigest)` 命中时复用（不引入无实证收益的跨档包含），保留 `rmSync`-before-run 与干净工作区不变量，并向审阅提示词注入只读已验证摘要。
5. Claude worker 用量采集与严格定价分离：失败、取消、steer、对账异常与缺 5m/1h 细分轮次均写入 `0600` 权限脱敏旁路账本 `usage-requests.jsonl`（零提示词/回复正文/密钥/个人路径），非 `verified` 或缺细分时明确拒绝计价并标注 `unpricedReason`。
6. `src/dag-approach.mjs` 改为结构化字段优先（`timedOut`/`signal`/`exitCode`/`receiptDiag`），不再被断言 `401` 或测试名 `context window` 误判；`src/dag-controller.mjs` 对明确瞬态超时/信号在消耗模型重试前至多无模型完整复跑 1 次目标验证档。
7. 全量验证命令（`npm run test:base`、`npm run test:release`、`npm test`、`npm run test:browser`）及 6 项必跑反例测试全绿，独立整合审阅 P0–P2 清零。

## 4. 非目标（`user_confirmed`）

- 不修改任何 Web/App/Mac/鸿蒙控制台图形界面（零 UI 表面改动，不涉及设计稿）。
- 不削弱任何安全、权限、Git 硬加固、凭据隔离、原子写、数据保护或独立审阅（P0–P2）门禁。
- 本轮不凭猜测删除或弱化任何现有测试。
- 不修改真实运行环境中的 `rules.json`、`platform-models.json`，不触发线上服务重启或发版。
- 不引入空 ping 缓存保活，不实施已由 PR `#1522`/`#1533` 覆盖的重复改造，不实施缺乏跨次前缀命中证据的提示词重排节点或历史零命中的跨档缓存包含。

## 5. 用户场景（`system_inferred`）

1. **日常非敏感开发与合入**：业务子任务修改普通逻辑或单测时按 V1 执行 `npm run test:base`，既守住跨模块快速回归（历史中 7–316ms 单测多次拦截真实缺陷），又不再被 163–948s 的无关打包烟测阻塞。
2. **纯文档与规范小修**：文档变更触发 V0 完整文档契约守卫，弥补 CI `paths-ignore` 的盲区；一旦触及未映射文档自动 fail-closed 回落 `test:base`。
3. **敏感控制面、UI、门禁与发布改动**：无论节点事先如何声明，只要真实 diff 触及扩展敏感清单、UI 路径或门禁/发布文件，控制器自动升至 V2/V3 执行对应浏览器或打包烟测。
4. **成本审计与排障**：调度方与主人可从 `0600` 脱敏旁路账本核对每次 worker 请求的输入、缓存读写（含 5m/1h 细分标记）、输出、重试/压缩/返工关联与诚实计价状态。
5. **瞬态环境抖动**：验证因瞬态超时或信号失败时，控制器先自动无模型完整复跑一次目标验证档，仅在确认持续失败后才消耗模型重试。

## 6. 已确认产品决策记录

| 决策 ID | 问题 | 状态 | 主人选定结论 |
| --- | --- | --- | --- |
| `v1-merge-full-gate` | 对于不涉及安全、权限、密钥、资金和数据持久化的普通改造任务，每个子任务合入主线前是否仍须强制通过一次全量自动验证？ | `approved` | 要求结合历史开发任务实证给出推荐方案（2026-12-31T04:03:23Z） |
| `v1-merge-gate-empirical` | 结合历史开发记录，普通非敏感子任务合入主线前，采用哪种放行校验方式？ | `approved` | **单任务合入前保留全量基础回归，但把重型打包烟测拆离到发布档**（2026-12-31T04:10:59Z） |

## 7. 验收命令

```bash
npm run test:base
npm run test:release
npm test
npm run test:browser
```
