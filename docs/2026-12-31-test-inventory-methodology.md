# 测试资产 6 维度只读盘点与环境隔离方法论

- **状态**：已落盘（2026-12-31）
- **所属计划**：`2026-12-31-efficiency-verify-token-opt`（Spec §2.1 · Issue [#1587](https://github.com/halfmoon82/multiagent-autoloop/issues/1587)）
- **配套实现**：`scripts/test-inventory.mjs`、`scripts/run-tests.mjs`、`package.json`、`test/test-inventory.test.mjs`、`test/run-tests-env.test.mjs`

---

## 1. 原则与治理红线

1. **无实测证据不删减、不弱化测试**：Phase 0 仅建立客观只读盘点基线与分层运行入口，不删除、不跳过、不放宽任何现有断言；后续任何合并、降频或退役候选，必须同时满足「有真实多轮遥测证据」「确认已被同风险域回归覆盖」「经修复台账（`docs/fix-ledger.jsonl`）逐条核对无唯一回归绑定」。
2. **只读盘点、不编造数据**：`scripts/test-inventory.mjs` 严禁修改仓内源码、测试文件、用户 `~/.npmrc` 或真实运行目录；未挂载历史运行遥测（`--history <jsonl>`）时，`measuredMs`、`observedRuns`、`observedFailures`、`failureRate` 一律输出 `null`，绝不凭经验估算填充。
3. **测试隔离与联网安装并存**：`scripts/run-tests.mjs` 的 `testEnv()` 仅剥离运行态泄漏键（`AGENT_AUTOLOOP_*`、`CODEX_HOME`）及供应商 API 基址环境变量（`OPENAI_BASE_URL`、`OPENAI_API_BASE`、`ANTHROPIC_BASE_URL`、`GEMINI_API_BASE`、`GOOGLE_GEMINI_BASE_URL`、`CLOUD_CODE_URL`、`AGY_LLM_GATEWAY_URL` 等），**严禁剥离 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`（含小写）**，同时去重合并 `NO_PROXY`/`no_proxy` 确保始终包含 `127.0.0.1,localhost`，既保护本机假 Hub 回环测试，又避免代理环境下打包烟测 `npm ci` 断网。
4. **默认全量向后兼容**：`package.json` 新增 `test:base`（`--profile=base`）与 `test:release`（`--profile=release`），`npm test` 保持默认全量（`--profile=all`）行为不变；`base ∪ release === all` 且互不相交。

---

## 2. 6 维度盘点口径

执行入口：

```bash
# 输出结构化 JSON 盘点报告（纯只读）
node scripts/test-inventory.mjs --format=json

# 输出人类可读 Markdown 摘要
node scripts/test-inventory.mjs --format=markdown

# 可选：挂载历史遥测 JSONL（每行含 file / durationMs / passed 或 exitCode）
node scripts/test-inventory.mjs --history .tmp/test-history.jsonl --format=json

# 可选：实测重型打包烟测在冷 vs 共享 npm_config_cache 下的耗时对照
node scripts/test-inventory.mjs --benchmark-cache --format=markdown
```

六个结构化盘点维度定义如下：

| 维度字段 | 采集口径 | 用途与限制 |
| --- | --- | --- |
| `defectCapture` | 统计 `docs/fix-ledger.jsonl` 中 `regressionTest`/`files` 指向该测试的台账条目（`ledgerReferences`）、用例内回归标识计数与 `test()`/`t.test()` 用例数 | 识别「曾真实拦住线上缺陷」的高价值回归；台账绑定测试原则上禁止降级 |
| `singleRunDuration` | 若挂载 `--history` 则计算实测均耗时 `measuredMs`（否则为 `null`）；同时静态标注开销类别（`fast-unit` / `process-spawn` / `browser-playwright` / `heavy-packaging`）与显式 `timeout` | 区分毫秒级基础单测与分钟级打包烟测，支撑 `test:base` / `test:release` 切分 |
| `flakinessFailureRate` | 若挂载 `--history` 则计算 `observedRuns`、`observedFailures`、`failureRate`（否则为 `null`）；静态标注波动风险信号（`real-network-npm-ci`、`browser-chromium`、`timers-setTimeout`、`fixed-timeout-wait`、`cwd-temp-dir`） | 发现依赖真实网络、固定等待或工作区临时目录的易抖动用例 |
| `overlap` | 解析去注释后的相对模块导入，统计与同一源码模块（`src/`、`scripts/`、`public/`、`mobile/`、`desktop/`、`vpn-service/`）存在交叉覆盖的测试集合及分桶（`unique`/`low`/`medium`/`high`） | 仅为后续审视冗余提供线索；高重叠不等于可删（可能覆盖不同故障路径） |
| `maintenanceCost` | 统计文件行数、字节数及夹具复杂度（是否起子进程、Playwright、临时 Git 仓库、仓内 cwd 临时目录、假 HTTP Hub），归档为 `low` / `medium` / `high` | 评估夹具改造成本与并行冲突风险 |
| `riskCoverage` | 识别安全/权限（`security-permission`）、Git/mirror 隔离（`git-mirror-isolation`）、设计门禁（`design-gate`）、打包发布（`release-packaging`）、服务运维（`service-ops`）、文档契约（`docs-contract`）、UI 表面（`ui-surface`）等风险域，输出重要性分档（`critical`/`elevated`/`standard`）及读取文档清单 `docReferences` | 为 Wave 2 `src/verify-budget.mjs` 的 V0 文档守卫注册表、V2 敏感/UI 映射与 V3 门禁强制档提供只读事实依据 |

---

## 3. 全仓测试资产实测基线（2026-12-31）

基于本工作区运行 `node scripts/test-inventory.mjs --format=json` 的只读快照：

- **根仓单测（`test/*.test.mjs`）**：共 **420** 个（含本节点新增的 `test/run-tests-env.test.mjs` 与 `test/test-inventory.test.mjs`）
  - `test:base`：**418** 个（含 19 个 `*.browser.test.mjs`）
  - `test:release`：**2** 个（`test/release-runtime-smoke.test.mjs`、`test/notebooklm-release.test.mjs`）
- **浏览器 Spec（`test/*.spec.mjs`）**：共 **28** 个
- **子项目单测**：**9** 个（`desktop/test/*.test.mjs` 8 个 + `vpn-service/test/*.test.mjs` 1 个）
- **读取文档契约的测试**：**105** 个（涵盖读取 `docs/` 或根 `.md` 的单测与浏览器 spec，含 `'../docs/...'` 字面量与 `new URL('../docs/...', import.meta.url)` 写法，对应 CI `paths-ignore` 盲区，供 Wave 2 V0 注册表参考）
- **修复台账引用测试**：**281** 个
- **开销类别分布（单测 + 浏览器 Spec 合计 448 个）**：`fast-unit` 258、`browser-playwright` 95、`process-spawn` 93、`heavy-packaging` 2
- **风险重要性分布**：`critical` 205、`elevated` 132、`standard` 111（含跨行 `import { ... } from '...'` 依赖修正后的实测值；`test/wifi-6digit-pair.test.mjs` 与 `test/hub-self-heal-loop.test.mjs` 因跨行导入 `src/device-auth.mjs`/`src/wifi-pair.mjs`/`src/dag-stall.mjs` 被正确归入 `critical`）

---

## 4. 浏览器 Spec 归属核查结论（19 直接 + 5 间接导入 + 4 独立未接入）

脚本通过对去注释后的 ESM `import`/`import()` 依赖图执行 BFS，将全仓 28 个 `test/*.spec.mjs` 明确划为三类：

1. **直接接入 `package.json` `test:browser`（19 个，`wired-direct`）**：
   `browser.spec.mjs`、`browser-dag.spec.mjs`、`browser-archive.spec.mjs`、`browser-design-verify.spec.mjs`、`browser-admin.spec.mjs`、`browser-update-agents.spec.mjs`、`browser-restart.spec.mjs`、`browser-cost-view.spec.mjs`、`browser-session-plugins.spec.mjs`、`browser-notebooklm.spec.mjs`、`browser-challenge-audit.spec.mjs`、`browser-reply-copy.spec.mjs`、`browser-approved-projects.spec.mjs`、`browser-harmony-pura.spec.mjs`、`browser-session-switch.spec.mjs`、`browser-mission-drawer.spec.mjs`、`browser-plugin-marketplace-web.spec.mjs`、`browser-plugin-marketplace-mobile.spec.mjs`、`browser-plugin-marketplace-degraded.spec.mjs`。
2. **经 `test:browser` 入口间接执行（5 个，`wired-via-import`）**：
   - `test/browser-overview.spec.mjs`：由 `test/browser-dag.spec.mjs` 导入并调用 `runBrowserOverviewTests()`，同时支持 `node test/browser-overview.spec.mjs` 独立执行。
   - `test/browser-scheduling-rework.spec.mjs`：由 `test/browser-dag.spec.mjs` 顶层副作用导入执行，同时支持独立运行。
   - `test/browser-harmony-topbar.spec.mjs`、`test/browser-harmony-dag.spec.mjs`、`test/browser-harmony-session.spec.mjs`：由 `test/browser-harmony-pura.spec.mjs` 动态导入聚合执行。
   - **归属结论**：上述 5 个 spec 均已在 `npm run test:browser` 主链中被真实执行，并非孤儿文件；Wave 2 建立 V2 UI 确定性映射时，对定向单跑可直接映射到子 spec 或其宿主入口，无需重复写入 `package.json` `test:browser` 造成双跑。
3. **独立未接入 `test:browser` 主链（4 个，`unwired-standalone`）**：
   - `test/browser-artifact-preview.spec.mjs`（689 行，产物预览/媒体/CSP/Range）
   - `test/browser-design-dispatch.spec.mjs`（483 行，设计派发与基线门禁）
   - `test/browser-notify-routing.spec.mjs`（383 行，通知点击冷开路由）
   - `test/browser-source-audit.spec.mjs`（432 行，来源审计与权限）
   - **归属结论**：本阶段保留原样不擅自增删 `test:browser`；Wave 2 在 `src/verify-budget.mjs` 维护 V2 UI 映射时，可将这 4 个独立 spec 作为对应模块变更的定向专项补充，避免在修改相关 `public/` 文件时遗漏。

---

## 5. 打包烟测冷 / 共享 `npm_config_cache` 对照实测

### 5.1 实测方法

`benchmarkReleaseCache()` 在系统临时沙箱为每个目标创建独立空冷缓存目录（`npm-cache-cold-<i>`），先以空缓存运行一次目标测试，再用同一预热缓存（或显式 `--shared-cache-dir`）紧接着运行第二轮；全程通过 `testEnv()` 净化供应商 API 基址、保留代理并保护 `127.0.0.1,localhost` 回环，结束后整目录清理临时沙箱。任一轮非零退出时 `deltaMs`/`speedupRatio` 固定为 `null`，不输出伪造加速比。

### 5.2 本机实测结果（2026-12-31，macOS，Node 24.14.0，`sharedCacheSource=reused-after-cold`）

| 目标测试 | 冷缓存耗时 | 冷退出码 | 共享缓存耗时 | 共享退出码 | 耗时差值 | 加速倍率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `test/release-runtime-smoke.test.mjs` | 38,129 ms | 0 | 6,185 ms | 0 | -31,944 ms | **6.16x** |
| `test/notebooklm-release.test.mjs` | 43,357 ms | 0 | 13,930 ms | 0 | -29,427 ms | **3.11x** |

### 5.3 结论与后续输入

- 实测证实：在一次性临时 `HOME` 下，`npm ci` 缺少可复用 `npm_config_cache` 会使两个打包烟测合计多消耗约 **61.4 秒**（冷态 81.5s vs 复用缓存 20.1s），在网络抖动或慢代理条件下会被进一步放大。
- `test:base` 将上述两个重型打包烟测拆离至 `test:release` 后，日常普通子任务既能继续运行全部 418 个基础回归，又能避开真实联网 `npm ci` 抖动；发布/门禁档（V3）继续执行完整 `test:base` + `test:release`（或 `npm test`）。
