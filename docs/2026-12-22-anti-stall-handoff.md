# Epic #1305 调度交接单（含完成后 2.5.0 整体发布衔接）

- 日期：2026-12-22
- 适用对象：接手的调度会话（本文件只写落盘事实，调度会话按仓库契约只读 GitHub Epic/issues 与已落盘文档即可接手，无需聊天记录）
- 关联计划：`docs/dag-plans/anti-stall-and-sweep.json`（`plan_id: "anti-stall-and-sweep"`，`"status": "confirmed"`）
- GitHub Epic：[#1305](https://github.com/halfmoon82/multiagent-autoloop/issues/1305)（子 Issue：#1306、#1307、#1308、#1309）
- 后续发布规程：[docs/2026-12-22-v250-release-spec.md](./2026-12-22-v250-release-spec.md)

## 1. 任务范围与不可越过的边界
- 目标：实施并合并 Epic #1305 的 3 个业务节点 + 1 个只读整合审阅节点，审阅合并授权按仓库 `AGENTS.md` 与 Hub 审阅链执行。
- 严格不改 V7（Harmony 第七版）：V7 由其他会话负责；UI 节点严禁修改或重排网页/鸿蒙顶栏高度与布局、外层顶部合一栏、顶栏按钮顺序或 V7 会话分层结构（详见计划 UI 节点合同与设计主稿）。
- 已锁定的产品口径：无「持续推进开关」；普通与调度会话默认必然持续推进且回合末本地门检单次连续续推上限 3 轮；设计会话只保留主线抽屉注入与展示、不自动续推；收口扫描关闭即暂停、开启为 15 分钟；优化编排巡检无在途即休眠。

## 2. 建链前置：控制台运行进程与磁盘代码的版本差（关键）
- 本计划设计清单为 `schema: 2`（#1303 门禁合入后格式），设计清单、批准记录（`design-approval.json`）、对照稿 `comparisonPath` 均已落盘并通过 `loadNativePlan` 与 `assertDesignCoverage` 核验。
- **注意运行中的旧控制台进程**：若当前 `127.0.0.1:50761` 仍是 schema 2 门禁合入（#1303，2026-12-22 14:48）之前启动的进程，其内存里的校验器只认 `schema: 1`，调用控制台 `POST /api/dag-runs` 或 `dispatch-plan` 会报「设计清单 schema 必须为 1」。
  - 先用磁盘当前 `src/` 代码跑 `loadNativePlan({ projectRoot: '/Volumes/Storage/auto调度', planId: 'anti-stall-and-sweep' })` 判断磁盘预检是否通过（应通过）。
  - 再用接口实测预检或在安全窗口重启后建链：**不要在已知进程是旧代码时反复空试建链**。
- 主人已拍板：**不想因本任务重启打断正在运行的会话**；如需让控制台加载新代码，等现有运行会话自然进入安全空闲窗口后，用官方 `scripts/service-restart.mjs restart --target console --console-port 50761`（显式带 `AGENT_AUTOLOOP_HOME`）做**非强制**安全重启。非强制被空闲门禁挡下时停下等待，**未经主人明确同意不得 `force: true`**。用低频无模型脚本或长间隔定时器观察，避免高频空转烧模型额度。

## 3. 新代码生效后的建链方式（幂等、常规动作）
在确认控制台进程已是新代码（进程内 `loadNativePlan` 接受 `schema: 2`）后，调用：
- `POST http://127.0.0.1:50761/api/dag-runs`
- 请求头：`x-console-request: 1`、`content-type: application/json`
- Body：`project: "/Volumes/Storage/auto调度"`、`planId: "anti-stall-and-sweep"`、`sessionId: <接手调度会话自身的 record.id，显式传入>`、`confirm: true`、`confirmedActionIds`（取自 `src/dag-run.mjs` 导出的 `ALLOWED_ACTIONS`，只常规动作）、`selectedOptionalActions: []`（不开高风险可选动作）。`planDigest` 由服务端按落盘计划计算（不传即不额外比对自填摘要）。
- 建链包含设计基线冻结与 smoke / fallback 采集预检，耗时可能数分钟；同 `(project, planId, planDigest)` 服务端幂等复用在途 run，勿重复并发建链。
- PR 审阅与合并由 Hub 审阅链承接；后台 worker 开的 PR 须补跑 `node scripts/pr-review-register.mjs --repo halfmoon82/multiagent-autoloop --pr <号> --session <作者会话ID>` 登记。节点交付合并后回写 PR 号并关闭对应 Issues #1306–#1309，并在 `docs/fix-ledger.jsonl` 登记 `fix` 条目。

## 4. #1305 全部合并后：整体发布 2.5.0
- 全部节点合并、`npm test` 与 `npm run test:browser` 全绿、整合审阅无 P0–P2 后，立即按 **`docs/2026-12-22-v250-release-spec.md`** 执行整体发布。
- 发布范围已由主人确认：控制台 `v2.5.0`、Android `app-v2.5.0`（重新签名出包）、macOS `desktop-v2.5.0`；鸿蒙不发公开正式版；GitHub Release 说明写人话「新增/修复」；OSS catalog/latest 与官网同步并逐项回读 200 与 SHA-256。
- 主人已明确授权在 #1305 完成后按上述规程发布 2.5.0（避免反复发确认卡）；**但本机运行中的控制台覆盖升级/重启不在该授权内，需单独向主人确认**。
