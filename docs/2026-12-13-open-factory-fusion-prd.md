# 产品需求文档（PRD）：Open Factory 规格减阻融合与设计挑战自包含修补

- **状态**：已确认（2026-12-13 主人确认放行）
- **计划编号**：`2026-12-13-open-factory-fusion`
- **确认出处**：设计会话 `conversation:f7498a41-e304-4c9c-af09-620229b6d55a`（经跨平台三棒挑战 `opt-2e1fe3a32d5238abeb08a4d9` 核验补漏后，主人于 2026-12-13T12:11+08:00 回复「已确认计划放行」）
- **关联文档**：
  - 技术规格书（Spec）：`docs/2026-12-13-open-factory-fusion-spec.md`
  - GitHub 事项清单（Issues）：`docs/2026-12-13-open-factory-fusion-issues.md`
  - 原生 DAG 计划：`docs/dag-plans/2026-12-13-open-factory-fusion.json`
  - 前置探查与运行审计：`docs/2026-12-13-open-factory-console-investigation.md`、`docs/2026-12-13-open-factory-runtime-audit.md`
- **界面设计稿门禁**：不适用（纯后端控制面契约、诊断与提示词闭合改造，零改动 `public/`、`mobile/`、`desktop/` 任何图形界面）

---

## 一、背景与五话题确认（附来源标记）

### 1. 问题（`user_confirmed` + `system_inferred`）
1. **回执缺失缺乏可证实归因**（`system_inferred`，源自运行审计）：7 天审计窗口内当前项目存在 18 条 `attemptReason=no-valid-advance` 后续尝试与 26 条 `attempts-exhausted` 取消记录；现网控制器在 Hub 轮次终态无生效 advance 时统一取消并重派，未保留回执被拒的确定性分类（零回执、格式畸形、ID/轮次错配或未知），难以定位真实根因。
2. **验证失败与审阅返工反馈不完整**（`system_inferred`，源自源码核对）：
   - `defaultRunTests` 仅截取 `stdout` 尾部 2000 字符，漏采 `stderr` 与超时信号，导致 `verify-failed` 重派时 worker 看不到 `stderr` 中的断言/语法错误栈而盲猜重跑；单测失败短路跳过设计验证时未显式区分 `not-run` 与 `failed`；
   - 普通节点独立审阅返回 `outcome: "rework"` 时，控制器重派 `dev` 与后续 `rework-cycle` 复审提示词未注入上一轮审阅回执中的受审 `head`、分级计数与阻断要点摘要。
3. **跨平台设计挑战上下文断链与只读白名单错配**（`system_inferred`，由 `opt-2e1fe3a32d5238abeb08a4d9` 三棒实证暴露）：
   - 未放行设计会话（`planApproved: false`）的成型方案位于会话转录中尚未落盘，发起「启动设计挑战」时挑战链仅传入 `digest` 哈希而未将方案正文物化进冻结快照，且 `resolveChainLockedFiles` 漏冻不含 `prd|spec|design|issues|plan` 词根的引用 `docs/**` 报告，导致异构三棒退化为“盲审哈希”；
   - 挑战提示词允许 `git status/diff/log/show`，但 `readOnlyWorker` 调用的 `isReadOnlyInspectionCommand` 白名单漏配只读 `git` 子命令，导致逐条上报权限的宿主首轮撞拒空耗轮次；`docs/architecture.md` 第 60 行描述亦与现网权限实现漂移。
4. **台账最高决策守护路径未接通控制面模块**（`system_inferred`，由三棒实证核实）：台账中两条 Open Factory 决策原先仅绑定未入库报告路径，且控制器 `buildLedgerInjection` 只读 `node.contract.files` 未合并顶层 `node.files`，导致改动 `src/hub.mjs`、`src/rules.mjs`、`src/dag-*.mjs` 时静默收不到决策提醒。

### 2. 目标（`user_confirmed`）
在不改动 Autoloop Hub 上游核心、绝不新增过度设计阻断门禁的前提下，吸纳 Open Factory Spec 的输入输出交接与客观状态分类思想，补齐回执非阻塞诊断、验证 `stderr`/超时与 `not-run` 反馈、独立审阅返工上下文直达、设计挑战方案物化与只读 `git` 白名单对齐，以及台账守护路径接通，预防工程阻塞与非预期的时间、Token、运行资源浪费，提升交付质量。

### 3. 用户场景（`user_confirmed` + `system_inferred`）
- **场景 A（未放行设计会话跨平台挑战）**：主人在未放行设计会话点击「启动设计挑战」，三棒异构平台在独立冻结快照 worktree 中直接读到与 `planDigest` 绑定的脱敏方案正文及全部引用 `docs/**` 报告，并跨宿主一致使用只读 `git` 检查源码；核验结论回传原会话且不自动放行。
- **场景 B（DAG 节点异常诊断与精准返工）**：节点发生回执缺失、单测失败或独立审阅 `rework` 时，运行状态留下有界去敏 `receiptDiag` 分类，重派 worker 直接在提示词中拿到 `stderr+stdout` 失败栈、`not-run` 标记与上轮审阅阻断要点，一次定位修复而不盲跑。
- **场景 C（台账最高约束持续守门）**：后续任何触碰 `src/hub.mjs`、`src/rules.mjs`、`src/dag-*.mjs` 的节点派发与 PR 台账审阅，均自动命中「绝不改 Hub 上游核心」与「减阻禁加过度设计门禁」两条生效决策。

### 4. 成功标准（`user_confirmed`）
1. **设计挑战自包含且跨宿主只读一致**：未放行设计会话启动 `design-challenge` 时，冻结快照内可读到与 `planDigest` 一致的方案正文及引用的仓内 `docs/**` 文档；材料缺失或挑战期间方案变更可明示原因；`readOnlyWorker` 放行安全只读 `git` 子命令并硬拒一切写参数。
2. **回执缺失只读可归因、零阻断**：Hub 轮次终态无生效 advance 时，输出有界去敏 `receiptDiag`（`no-receipt | malformed-receipt | advance-id-mismatch | id-mismatch | attempt-mismatch | unknown`），诊断异常绝不阻塞 tick、重试或槽位回收。
3. **验证与审阅返工证据直达**：`defaultRunTests` 采集 `stderr + stdout`、退出码与超时标记（`<= 2000` 字符脱敏），前置失败跳过项标记 `not-run`；`outcome:rework` 重派 `dev` 与 `rework-cycle` 复审 `review` 提示词均携带上轮受审 `head`、`p0..p3` 计数与去敏阻断摘要；独立审阅与按受审 SHA 合并底线零降级。
4. **台账接通与存量计划摘要逐字节不变**：`buildLedgerInjection` 合并 `node.contract.files` 与 `node.files` 并稳定命中两条 Open Factory 决策；未声明新字段的存量计划 `createPlanDigest` 逐字节不变。

### 5. 非目标（`user_confirmed`）
1. **绝不改动 Autoloop Hub 上游核心**代码、数据库或事件协议。
2. **不新增任何阻塞式门禁**：不加人工确认卡、不加通用模型评委打分门（scorer）、不新增派发前通用规则静态硬门禁、不新造 `node.contract.test_files` 字段。
3. **不引入外部 YAML/Blueprint 导入器或自然语言状态流转**，不改动任何网页、手机 App 或 Mac 客户端图形界面。
4. **不在运行期向已批准计划 JSON 回写推导信息**；不将会话配置来源 UI 或固定起点离线模型基准评测纳入本期实施范围。

---

## 二、现有观测局限与产品决策记录

- **观测局限声明**：运行审计中的 `no-valid-advance`、`attempts-exhausted`、`verify-failed`、`rework-cycle` 跨度含并行、排队、等待与正常修复，不可相加折算为预计节省分钟数；全局 `usage` 与部分 ACP 宿主模型实采覆盖不全，缺失值不记零，不做未经证实的 Token/金额节省百分比承诺。
- **产品决策卡记录（`decisions[]`）**：无未决产品取舍（核心边界已由主人在 2026-12-13 两项台账决策与放行指令中明确拍板）。

---

## 三、闭合 `product-spec` 快照

```product-spec
{
  "title": "Open Factory 规格减阻融合与设计挑战自包含修补",
  "problem": "DAG 节点出现无有效回执重派（no-valid-advance）、验证失败漏采 stderr 导致盲目重跑、代码审阅返工意见未直达下一轮重派提示词；同时未放行设计会话发起跨平台设计挑战时未物化会话内方案正文且漏冻引用报告、只读 worker 白名单拒绝只读 git 子命令，且两条 Open Factory 台账决策未绑定实际受约束的控制面代码路径。",
  "goals": [
    "在不改动 Hub 上游核心、零新增阻断门禁的前提下，实现回执缺失的非阻塞去敏诊断归因",
    "补齐验证失败 stderr/超时有界脱敏反馈、not-run 未执行状态区分与独立审阅返工上下文直达注入",
    "补齐未放行设计会话挑战快照的方案正文物化、引用 docs 文档冻结与只读 git 检查命令权限对齐",
    "接通两条 Open Factory 最高决策的台账代码守护范围，并保证存量计划摘要逐字节兼容"
  ],
  "user_scenarios": [
    "主人在未放行设计会话点击「启动设计挑战」时，各棒异构平台在冻结快照内均可直接读取绑定摘要的方案正文与全部引用报告，并可执行只读 git 检查命令完成源码证伪，结果回传原会话且不自动放行",
    "DAG 节点发生回执缺失、测试失败或审阅返工时，控制器与重派 worker 直接获得去敏回执诊断、stderr+stdout 失败尾部、未执行项标记与上一轮审阅阻断要点，避免盲猜空跑",
    "后续任何改动 Hub 请求、规则或 DAG 控制器的节点与 PR 审阅均自动收到「绝不改 Hub 上游核心」与「避免新增过度设计门禁」的台账约束注入"
  ],
  "success_criteria": [
    "未放行设计会话发起设计挑战时，冻结快照内可读取与 planDigest 一致的方案正文及引用的仓内 docs 文档，只读 worker 放行安全只读 git 子命令且拒绝一切写参数与越权动作",
    "Hub 轮次终态无生效回执时输出确定性去敏 receiptDiag 分类（含 unknown 兜底），异常零阻断",
    "verify-failed 重派提示包含验证命令、退出码/超时标记、stderr+stdout 2000 字内脱敏尾部与 not-run 区分；outcome:rework 与 rework-cycle 提示包含上轮受审 head、分级计数与去敏阻断摘要",
    "台账派发注入同时覆盖 node.contract.files 与 node.files 并命中两条 Open Factory 决策；未声明新字段的存量计划 createPlanDigest 逐字节不变"
  ],
  "non_goals": [
    "绝不改动 Autoloop Hub 上游核心代码、数据库或事件协议",
    "不新增人工审批卡、通用模型评委打分门、派发前规则静态硬门禁或 node.contract.test_files 字段",
    "不引入外部 YAML/Blueprint 导入或自然语言状态机，不改动任何网页、手机 App 或 Mac 客户端图形界面",
    "不在运行期回写已批准计划 JSON，不将离线模型基准评测运行器或会话配置来源 UI 纳入本次范围"
  ],
  "verification_commands": [
    "npm test",
    "git diff --check"
  ],
  "decisions": []
}
```
