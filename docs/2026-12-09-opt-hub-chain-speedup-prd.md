# NoMoTo 设计会话自动 Hub 跨平台优化编排链与研发流水线提速降本 PRD

- **状态**：已确认，2026-12-09。
- **计划编号**：`2026-12-09-opt-hub-chain-speedup`
- **GitHub Epic**：[#770](https://github.com/halfmoon82/multiagent-autoloop/issues/770)；5 个子节点 [#771](https://github.com/halfmoon82/multiagent-autoloop/issues/771)–[#775](https://github.com/halfmoon82/multiagent-autoloop/issues/775)。
- **确认来源**：主人在本设计会话完成 `d1`、`d2` 选定后明确指令「已确认放行。请注意我上面提到的不同用户机器的运行环境差异问题」（按 AGENTS.md §10 视为整体确认并授权落盘与 GitHub 登记）。
- **关联文档**：
  - 技术规格（Spec）：`docs/2026-12-09-opt-hub-chain-speedup-spec.md`
  - 节点事项清单：`docs/2026-12-09-opt-hub-chain-speedup-issues.md`
  - 原生 DAG 计划：`docs/dag-plans/2026-12-09-opt-hub-chain-speedup.json`
  - 可复用操作手册：`docs/2026-12-09-first-principles-optimization-playbook.md`
  - 确认单归档：`docs/2026-12-09-autoloop-speedup-plan-confirm.md`

---

## 1. 背景与用户问题

1. **单模型优化方案存在同构盲区，需由中台按模型性格跨平台交叉证伪** `[user_confirmed]`：
   在 2026-12-09 对本系统的真机三平台演练（Antigravity Gemini 4 Carbon ⇄ Claude Fable 5.2 ⇄ Codex GPT-6.1 Sol）中实证：发散型模型能在 1 分钟内提出破框方案，但自审自证漏掉了「合并路径不等远端 CI 导致裁剪单测漏测合入主干」「界面预检按路径跳过破坏各节点独立表面覆盖」等 3 处严重盲点；异构挑刺模型通过亲自回读原始源码在 55 秒内全部拦下，并反挖出同步阻塞测试、同版本重复跑全量测试与重派缺报错日志三大真黑洞。主人决定将这套跨平台按性格接力验证通过**设计会话自动触发的 Hub 调度链**内化为系统能力，且**不改任何界面与日常用法**。
2. **不同用户机器的运行环境存在显著差异，严禁把单一开发机的四平台环境写死** `[user_confirmed]`：
   不同外部用户与不同主机上，已安装/已登录的 CLI 平台数量（3+ 平台、2 平台、仅 1 个平台）、执行者自定义命名、模型供应商（原生或第三方 API Provider）、操作系统与脱离交互 shell 的极简 PATH、工作目录（含中文/空格/软链/外置卷）、硬件内存容量及目标项目测试技术栈各不相同。机制必须基于本机实证探查动态适配、诚实降级，绝不硬编码特定平台 ID、模型名或个人路径。
3. **研发流水线存在 4 处经三平台源码核实的零漏测损耗点** `[system_inferred]`：
   - `scripts/run-tests.mjs` 传入单个测试文件参数时仍无条件拼接全仓 229 个单测文件（实跑 230 个）；
   - `publisher.verify` 对工作区干净且代码未变的同一 `commit SHA` 在证据补验/复查路径重复跑全量测试；
   - `verify-failed` 重派开发时未注入已采集的 `n.tests.tail` 失败报错尾部，导致重派模型盲跑全量测试找错并在连败满 3 次后只同平台升档、不跨平台换脑子；
   - `publisher.verify` 在全局单飞 `tickOnce` 内同步阻塞运行（最长 20 分钟），单节点跑测试卡死所有 DAG 节点派发、合并与心跳，且轮询在途收到新触发时缺少待补跑标记。

---

## 2. 产品目标与平台范围

- **界面与平台范围**：纯控制面服务端、无模型编排巡检、本地通用脚本与文档技能改造；**不新增或修改网页控制台与手机 App 任何图形界面、样式或操作入口**（纯后端/文档计划，无 `design` 块）`[user_confirmed]`。
- **核心目标**：
  1. 设计会话识别系统优化/提速/降本/瘦身需求时，自动触发 Hub 跨平台只读编排链，按本机真实可用平台依序调度「破框探索 → 异构源码挑刺（最多 2 轮有界对质）→ 工程边界复核」，完成后自动汇总唤醒原设计会话 `[user_confirmed]`；
  2. 全链路自适应不同用户机器环境（平台数弹性降级、频限绕行跳过、绝对路径解析、跨 OS/中文路径安全、低配机器内存保护、任意目标项目测试栈兼容）`[user_confirmed]`；
  3. 落地单测入口秒级单跑、同 SHA 测试结果复用、重派附失败日志、提交前零模型自检、连败满 3 次跨平台换打法，以及有界异步 `verify` 与 `tickOnce` 待补跑标记 `[user_confirmed]`；
  4. 入库跨托管项目通用的第一性原理跨平台优化技能与手册 `[user_confirmed]`。

---

## 3. 验收标准（Success Criteria）

- **AC1（设计会话自动 Hub 跨平台优化链）**：设计会话回复输出约定 `opt-chain` 触发块后，服务端幂等登记并向 Hub 投递 `chain.opt.explore`，由无模型编排巡检按顺序推进 `explore → falsify（最多 2 轮有界对质）→ verify`，完成后将各棒提案、源码反证与存活清单自动回传唤醒原设计会话；全程纯只读（不改目标项目业务代码、不建分支、不开 PR）。
- **AC2（多用户机器环境差异弹性适配）**：
  - **平台集合自适应**：不硬编码 `antigravity` / `claude` / `pr-review-executor` 等特定执行者 ID；动态读取本机 `platform-models.json`、`rules.json`、实证探查（非 `broken`）与 `vendorOf` 模型家族及活跃 `detours.json`——可用平台 ≥3 时三棒异构接力；可用平台 =2 时探索与挑刺严格异构交叉、第三棒复用可用工程平台；可用平台 =1 时独立干净轮次自检并在回传首行如实标注「单平台环境降级核验，未跨平台异构验证」；无可用平台时返回可读工程诊断。
  - **环境与路径可移植**：新装、升级迁移与后台保存平台设置时，以当前机器 `process.execPath`、`resolveExecutable`、实际仓库目录与 `AGENT_AUTOLOOP_HOME` 幂等接线；兼容脱离交互 shell 的极简 PATH、含中文/空格路径（统一 `fileURLToPath` / `realpathSync`），零 `/tmp` 硬编码越界写入，零个人私有路径入库。
- **AC3（连败满 3 次跨平台换打法）**：DAG 节点连续失败满 3 次进入换打法（`chooseApproach`）时，在既有升档规则基础上优先从本机已配置且未处于频限绕行期的其他可用平台中选择异构执行者；单平台机器平稳回退同平台升档，不抛错、不卡死。
- **AC4（单测秒级单跑 ＋ 同版本测试缓存）**：`node scripts/run-tests.mjs <指定测试文件...>` 仅运行目标测试文件（保留 `--test-name-pattern` 等 runner 选项与一次性沙箱清理），无文件参数时运行全量 `test/*.test.mjs`；`publisher.verify` 在工作区干净且精确 `commit SHA` 已有通过缓存时直接复用测试结果，且不绑定特定项目测试框架。
- **AC5（重派带失败日志 ＋ 跨项目零模型预检）**：`verify-failed` 重派提示自动附带有界截断并脱敏的 `n.tests.tail` 失败输出；`scripts/precheck.mjs` 支持一键执行 `git diff --check` 与台账豁免预检，目标项目无 `docs/fix-ledger.jsonl` 时按 `no-ledger` 正常放行。
- **AC6（有界异步验证不卡全局 ＋ 待补跑不丢唤醒 ＋ 技能文档入库）**：单节点运行 `publisher.verify` 期间不阻塞其他就绪节点派发、已审节点合并与心跳刷新，同时受 `mem-throttle` 与有界验证并发上限约束以保护低内存机器；`tickOnce` 在途收到新触发时当轮结束后自动补跑一轮；操作手册与 `docs/install/skills/optimizing-with-first-principles/SKILL.md` 完整可读且通过产物页规则自查。

---

## 4. 非目标（Non-Goals）

1. 不新增或修改网页控制台与手机 App 的任何页面、按钮、样式或后台表单。
2. 不实施已被三平台挑刺证伪的「合并前裁剪静态引用单测」「按校验器路径跳过其余界面节点备用演练」等有漏测风险的方案。
3. 不引入任何新的第三方 npm 运行时依赖；不放宽独立审阅 P0–P2 分级门禁、授权快照与设计基线校验。
4. 不要求日常简单明确的小修小补强制走多平台优化探索链；PR 合并不代表本机控制台服务已重启或真实运行目录规则已改写。

---

## 5. 已拍板产品决策记录（Decisions）

| 编号 | 决策问题 | 主人选定结论 | 状态 |
| --- | --- | --- | --- |
| `d1-optimization-landing-mode` | 借鉴文章的「破框探索加独立挑刺」方法，下一步要先以哪种方式在我们的系统中落地？ | 先拿本系统做一次提速降本实战体检，并沉淀为轻量可复用操作流程（App 卡片，`2026-12-08T23:36:41.530Z`） | `approved` |
| `d2-cross-platform-mechanism-depth` | 把不同平台模型按性格分工并反复交叉验证的能力，本次要在我们的系统里做到哪一层？ | 在设计会话中增加自动的 Hub 调度链来完成。不改界面和用法，当我们触发这个优化需求时，自动触发一套编排，由 Hub 去调度不同的平台 worker 按照顺序要求干活（网页卡片，`2026-12-09T01:53:46.951Z`，并补充要求兼容不同用户机器运行环境差异） | `approved` |

---

## 6. 验收命令

```bash
npm test
git diff --check
```
