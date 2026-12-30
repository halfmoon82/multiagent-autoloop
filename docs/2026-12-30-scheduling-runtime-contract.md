# 调度运行基线与接线契约（runtime-evidence，issue #1508）

状态：runtime-evidence 节点交付物。日期：2026-12-30。
上游：[PRD](2026-12-30-scheduling-reliability-capacity-prd.md)（R1–R8）、[Spec](2026-12-30-scheduling-reliability-spec.md)、[事项表](2026-12-30-scheduling-reliability-issues.md)、[接线与容量调查](2026-12-30-scheduling-runtime-investigation.md)（B01–B07）。
实证入口：`test/scheduling-runtime-contract.test.mjs`（`node --test test/scheduling-runtime-contract.test.mjs`，只用临时目录与 127.0.0.1:0 假 Hub，不触真实服务、规则、数据或密钥）。
下游复用：review-reliability #1509、session-delivery #1510、capacity-dispatch #1511 复用第 7 节导出的假 Hub 夹具。

## 1. 版本与代码基线

| 项 | 值 | 证据 |
| --- | --- | --- |
| 仓库版本 | `multiagent-autoloop` 2.6.1，`"type": "module"`，engines `node >=24` | `package.json:2-7` |
| 运行版本 | 调查记录：运行中的控制台来自 2.6.1 发布目录；源码 checkout 与运行版本应分别核验，**运行进程实际版本本节点未核验**（见第 8 节） | 调查「现场与容量」 |
| Hub 客户端 | `src/hub.mjs`：`HubError`（:20）、`hubRequest`（:109）、`postSchedulingEvent`（:157）、`readSchedulingEvent`（:162）、`postReviewRequestEvent`（:168） | 本仓源码 |
| 派发适配 | `src/dag-runtime.mjs`：`createHubAdapter`，`dispatch`（:67）、`getRun`（:165）；`HUB_STATES = queued/claimed/unknown/done/nothing/cancelled`（:39） | 本仓源码 |
| run store | `src/dag-run.mjs`：`createRunStore`、`evaluateSlotRelease`（:446）、基线常量（:28-34） | 本仓源码 |
| 路由与事件类型 | `src/dag-routing.mjs`：`dagEventType`（:9）、`consumes`（:22，when.source/when.types 消费判定） | 本仓源码 |
| 调度规则写入口 | `src/configure-scheduling.mjs`：调度会话规则 `parallel: 4`、`emits: { source, types: ['sched.command'] }`（:34-38）；调度动作规则校验（:39-49） | 本仓源码 |
| 调度动作白名单 | `src/sched-action.mjs`：`ACTION_TYPES = ['dag.revive', 'dag.create', 'run_rule', 'pause_rule', …]`（:15），**不含 `dag.cancel`**（R8/#1512 的断口） | 本仓源码 |
| `dag.chain.complete` 生产者 | `src/node-events.mjs:124-130` 由根 run 终态派生；`src/dag-stall.mjs:760` 提示 worker 发送同名完成事件（B06 的两条生产路径） | 本仓源码 |

## 2. PRD R1–R8 × 调查 B01–B07 对照矩阵

实证状态口径：`契约测试实证` = 本节点测试经仓内真实模块入口验证；`未实证` = 不在本节点范围或缺现场证据，保持未知，不猜测。

| 项 | 内容 | 实证状态 | 仓内代码证据 | 约束与缺口 |
| --- | --- | --- | --- | --- |
| R1 / B04/B07 | 有独立任务时按真实容量持续推进 | 容量语义部分实证 | 假 Hub 容量模拟（受理即入队、`active < capacity` 才 claimed、超额记 `capacity-busy`、释放后 `pump()` 回填）+ 真实 `createHubAdapter.dispatch`；测试「R1/B07：有界并发」 | 上游 worker 按持有任务数接单是调查口径的建模，**不是对中台 `kernel/decide.ts`（不在本仓）的实证**；慢根隔离与控制器 tick 属 #1511 |
| R2 / B04 | 串行等待可解释 | 状态机部分实证 | 每项目一个活跃 DAG（`CONFLICT`，dag-run.mjs:690）、状态迁移表（:37-42）、重复 claim 幂等 | 排队原因的用户可见解释属 capacity-ui #1515 |
| R3 / B02/B03 | PR 审阅自动衔接、结果回传 | 未实证 | —（`src/pr-review-sweep.mjs` 6 小时/4 MiB 边界为调查记录，本节点未复测） | 归 review-reliability #1509（#1500/#1504/#1499/#1497/#1222） |
| R4 / B01/B05 | 会话接手不断线、终态投递 | 未实证 | —（`src/scheduling-session.mjs` 接线区分为调查记录） | 归 session-delivery #1510（#1491/#1381） |
| R5 / B05 | 审阅结果与主线进度可信 | 回执语义部分实证 | run store 判定 apply/duplicate/stale/invalid、`malformed-receipt` 不计失败、id/advanceId 伪造 invalid 计一次失败（测试「R2/R5」） | 主线对账与 PR 真值核验归 mission-reconcile #1513 |
| R6 / B06 | 接线拒绝不再静默 | 实证 | 白名单拒收 403 留痕（`reason: 'emits-whitelist'`）、被拒不入回执流、重复 id 幂等去重、404→unknown、502/503/401 边界（测试「R6/B06」「R6 未知边界」） | 历史 14 条拒绝的因果追踪未做（第 8 节）；`dag.chain.complete` 合法路径须先核实生产者/消费者再决定改提示词还是接线，不得为消日志放宽白名单 |
| R7 | 远端客户端功能接通 | 未实证 | —（`desktop/src/device-view.mjs` 缺 DAG 取消映射为 PRD/调查记录） | 归 remote-connectivity #1514；须复现截图精确操作，不泛化 |
| R8 | 调度会话受控取消 DAG run | 取消通道语义实证，动作接线未实证 | 假 Hub cancel 路由：owner 密钥 200、来源密钥 401、queued/claimed→cancelled（测试「R6 未知边界」）；真实 `ACTION_TYPES` 无 `dag.cancel`（sched-action.mjs:15） | 归 scheduling-cancel #1512；现场实际拒绝点未追溯 |

| 调查项 | 本节点结论 |
| --- | --- |
| B01 | 未复现（#1491/#1381 需假 Hub 覆盖续跑/孤儿会话，归 #1510） |
| B02/B03 | 未实证，归 #1509 |
| B04 | 「单飞循环逐根 `await tick()`、慢根拖住其他控制器」为调查记录；本节点仅实证派发/回执接线，慢根隔离归 #1511 |
| B05 | `dag.chain.complete` 两条生产路径已定位（node-events.mjs:124-130、dag-stall.mjs:760）；投递可靠性归 #1510/#1513 |
| B06 | 白名单拒收契约已实证并留痕；历史 8 条 `dag.chain.complete` 拒绝未被证明需要 Hub 消费或导致漏通知，保持未知 |
| B07 | 5 槽上限实证（下节）；`worker.capacity=8` 只是持久化配置快照，上游 group/lane/maxActive 不在本仓，进程实际采用值未核验 |

## 3. 容量、并发、槽位、队列与状态约束（基线常量实证）

以下常量由测试「基线」直接断言，来源 `src/dag-run.mjs`：

- `MAX_SLOTS = 5`（:28）——单 DAG 开发与审阅合计最多 5 路；槽位必须是 1–5 整数，越界 `BAD_SLOT`（:705-706），被占用 `SLOT_UNAVAILABLE`（:711）。
- `MAX_ATTEMPTS = 3`（:29）——同一任务累计满 3 次必须换打法：`CHANGE_APPROACH_REQUIRED`（:792-796）。
- `MAX_GENERATION = 12`（:30）——超限 `GENERATION_LIMIT`，节点转 gate（:799）。
- `SLOT_RELEASE_MIN_OFFLINE_MS = 24h`（:32）——slot-release fail-closed：worker 在线拒绝；unknown 满 24h **且** `processGroupVerified === true` 才放行，证据缺失拒绝（`within-24h-grace` / `missing-verification`，:446-457）；拒绝抛 `RELEASE_DENIED`（:746）；claimed 且离线获放行 → `abandoned`（:748）。
- 终态集合 `TERMINAL_STATUSES = done/cancelled/abandoned/blocked_unknown`（:34）；主链 `queued → claimed → done/cancelled`，异常路径 unknown/abandoned（:37-42）。
- 每项目最多一个活跃 DAG：重复创建抛 `CONFLICT`（消息标注 409，:690）。
- Hub 侧状态白名单 `HUB_STATES`（dag-runtime.mjs:39）；`getRun` 对 404 返回 `{ status: 'unknown' }`，不虚报（:168）。
- 调度会话规则 `parallel: 4`（configure-scheduling.mjs:34）——是规则级限额，不是全局限额；不得据此推断全部规则为 4。
- 历史配置快照 `worker.capacity = 8`（调查记录）：只是持久化配置，进程启动实际采用值**未核验**。
- 假 Hub 容量语义（夹具建模，对应 B07「按持有任务数接单」）：受理即入队，`active < capacity` 才 claimed；超额入队并记 `capacity-busy`；`setCapacity`/`completeRun`/cancel 后自动回填排队 run。容量收紧只停新接单、不强杀在途。

**这些是不同层的约束，任一静态数字都不等于系统可用容量**（Spec「证据与边界」）：DAG 5 槽、Hub 规则 parallel/group/lane/maxActive、上游 worker 容量、agent maxActive、资源保护各自生效；有效容量取共同约束的最小值，值未知时标未知。

## 4. 真实派发入口与回执事件白名单接线契约

派发链路（全部经仓内真实模块，测试逐一实证）：

1. **派发**：`createHubAdapter(config).dispatch({ run, slot, worktree, branch, expectedAdvanceId, … })`（dag-runtime.mjs:67）→ `POST /v1/events`，`Authorization: Bearer <来源密钥>`；事件 `id = "dag:<runId>"`（幂等去重键）、`type = dagEventType(project, role)`（dag-routing.mjs:9）、`detail` 含 nodeId/slot/expectedAdvanceId。重复派发同 id 由 Hub 幂等去重，不产生第二个 run。
2. **调度事件**：`postSchedulingEvent(config, event)`（hub.mjs:157）走同一 `hubRequest`；缺来源密钥在**发请求前**抛 `HubError(503)`（hub.mjs:129），不静默丢事件。
3. **消费判定**：`consumes(rule, source, type)`（dag-routing.mjs:22）按 `rule.when.source` + `rule.when.types` 匹配；非白名单类型 403 拒收并记录。
4. **回执白名单**：worker 回执类型必须在来源规则 `rule.emits.source/types` 内；不在则 403 拒收（`reason: 'emits-whitelist'`）、留痕、**不入回执流**。B06 现场口径：`dag.chain.complete` 未被调度会话规则允许 → 拒收建模；`dag.node.advance` 正常受理。
5. **状态推导**：`getRun(eventNo)`（dag-runtime.mjs:165）从事件结果 `runs[].state + runs[].events` 推导；404 → `unknown`；Hub 不可达抛 502，由控制器本轮记 lastError、不改状态。
6. **取消**：`POST /v1/runs/:id/cancel` 必须 owner 密钥（来源密钥 401）；queued/claimed → cancelled。

回执判定语义（真实 run store，测试「R2/R5」实证）：`apply`（正常推进）/ `duplicate`（幂等重放）/ `stale`（attempt、generation 不符或非结构化回执 `malformed-receipt`，不计失败）/ `invalid`（runId、advanceId 不符或伪造，计一次失败）。

## 5. 错误码与拒绝语义（仓内实证口径）

| 码/标记 | 语义 | 证据 |
| --- | --- | --- |
| 401 | 鉴权拒绝：事件写入必须带来源自己的密钥；cancel 必须 owner 密钥；owner 密钥发事件被拒。均留痕（`reason: 'auth'`） | 假 Hub 路由 + 测试「R6 未知边界」；真实侧授权分治见 dag-runtime.mjs 注释 |
| 403 | `emits-whitelist` 拒收：回执类型或事件类型不在来源规则白名单；留痕可查、不入回执流 | 测试「R6/B06」；B06 的 `dag.chain.complete` 拒绝建模 |
| 404 | 事件/run 不存在；`getRun` 404 → `{ status: 'unknown' }`，不得虚报状态 | dag-runtime.mjs:168 |
| 409 | `CONFLICT`：每项目最多一个活跃 DAG | dag-run.mjs:690（消息标注 409） |
| 429 | 频限/额度类：本仓把它归为可重试信号——`retryable = status >= 500 || status === 429`（hub-scheduling-session.mjs:23）；模型探针归类「限流或额度用尽」（model-probe.mjs:59）；移动写入口提示「排队消息过多」（mobile-write.mjs:197）。**本轮派发链路测试未实证到 429 实际发生** | 见左列行号 |
| 502 | Hub 不可达或响应不可读（`hubRequest` 包装为 `HubError`） | hub.mjs:143,148 |
| 503 | 缺来源密钥，发请求前拒绝 | hub.mjs:129 |
| `capacity-busy` | 假 Hub 容量超额排队记录（`capacityRejections[].reason`），对应 B07 接单判断建模；非 HTTP 状态码 | 夹具 + 测试「R1/B07」 |
| DagRunError 码 | `CONFLICT` / `BAD_SLOT` / `SLOT_UNAVAILABLE` / `RELEASE_DENIED` / `CHANGE_APPROACH_REQUIRED` / `GENERATION_LIMIT` | dag-run.mjs（行号见第 3 节） |

## 6. 契约测试覆盖对照（`test/scheduling-runtime-contract.test.mjs`，6 用例）

| 用例 | 覆盖 |
| --- | --- |
| 基线 | R2/B07：槽位 5、attempt 3、generation 12、每项目一个活跃 DAG（409）、BAD_SLOT、claim 幂等 |
| R6/B06 | 真实派发入口回执白名单：`dag.node.advance` 受理、`dag.chain.complete` 拒收留痕不入回执流、事件 id 幂等去重、来源密钥鉴权 |
| R6 未知边界 | 404→unknown、Hub 不可达 502、缺来源密钥 503（发请求前）、owner 密钥发事件 401、cancel 密钥分治 401/200 |
| R1/B07 | 有界并发：容量 2 第 3 派发排队 `capacity-busy`、释放后自动接单、容量收紧只停新接单 |
| R2/R5 | 真实 run store 回执判定 apply/duplicate/stale（含 malformed 不计失败）/invalid（伪造计失败）、slot-release fail-closed（24h 观察期 + 进程组核实） |
| 复用契约 | 导出夹具可独立实例化两次、记录互不串扰、白名单差异可查（#1509/#1510/#1511 复用入口） |

未覆盖（有意留给下游节点，见第 8 节）：R3/R4/R7、审阅与投递端到端、慢根隔离、真实上游 worker 容量行为、历史拒绝因果追踪。

## 7. 可复用假 Hub 测试夹具契约（下游节点 #1509/#1510/#1511 复用）

两个导出函数，均在 `test/scheduling-runtime-contract.test.mjs`，可被下游测试直接 import。全部实例只用临时目录与 `127.0.0.1:0` 随机端口，实例间记录完全隔离（事件号各自从 50 000 起算，隔离以事件 id 与请求记录为准）。

### 7.1 `createSchedulingRuntimeFakeHub(options = {})`

选项：`{ rules = [], workerCapacity = 2, sourceName = 'console', autoClaim = true }`。

路由：`POST /v1/events`（来源密钥写入，白名单/去重/容量接单）、`GET /v1/events/:id`（事件结果，供 `getRun` 推导）、`POST /v1/runs/:id/cancel`（owner 密钥）。

返回记录与 API：

- `requests[]`：`{ method, url, headers, body }` 全部入站请求。
- `rejections[]`：拦截留痕——`{ id, type, source, reason: 'emits-whitelist', status: 403 }`（POST 事件）、`{ eventNo, type, source, reason: 'emits-whitelist', status: 403 }`（回执）、`{ reason: 'auth', status: 401, detail }`（鉴权）。
- `capacityRejections[]`：`{ run, reason: 'capacity-busy' }` 容量超额排队。
- `deliverReceipt(eventNo, receipt = {})`：按来源规则 `emits.types` 白名单校验，返回 `{ status: 200, event }` / `{ status: 403, rejected, reason: 'emits-whitelist' }` / `{ status: 404, rejected, reason: 'unknown-event' }`；通过的回执入 `run.events`。
- `completeRun(eventNo, state = 'done')`、`setCapacity(next)`（触发排队回填）、`runs()`、`events()`、`snapshot()`、`close()`。

### 7.2 `createSchedulingRuntimeHarness({ projects, emitTypes = ['dag.node.advance'], workerCapacity = 2 } = {})`

组装：临时目录 + 规则文件 + 真实 `createHubAdapter` + 真实 `createRunStore`。规则含「调度会话执行」（`parallel: 4`、when `scheduling.message`；其 `sched.command` 回执出口**受 `emitTypes` 门控，默认不启用**）与每项目 DAG dev/review 规则（emits 为 `[...emitTypes]`）。

返回：`{ root, projects, rulesFile, rules, hub, config, adapter, store, eventType(project, role), createRootRun(projectIndex, over), close() }`。

复用约定：

1. `emitTypes` 默认只含 `dag.node.advance`（与 B06 现场一致）；需要放行其他回执类型（如 `sched.command`）的节点**必须在夹具参数中显式声明，不得默默放宽**。
2. 事件 id 约定 `dag:<runId>`，重复派发靠 Hub 幂等去重；断言隔离时以事件 id 与 `requests` 记录为准，不以事件号为准。
3. 假 Hub 是对本仓可见契约的建模，不是对中台上游实现（`kernel/decide.ts` 等，不在本仓）的实证；下游节点引用容量语义时须保留此口径。

## 8. 无法实证 / 未知项清单（保持未知，不修改真实规则/数据/服务）

| 未知项 | 原因 |
| --- | --- |
| Hub 进程启动时实际采用的 `worker.capacity` | 配置文件值 8 只是持久化快照；需运行环境核验，本节点不触真实服务 |
| 上游 `kernel/decide.ts` 的 group/lane/maxActive 实际行为 | 不在本仓；假 Hub 容量语义仅为建模 |
| 历史 14 条回执拒绝（含 8 条 `dag.chain.complete`）的因果影响 | 需逐条核对生产者/消费者与通知真值（R6 验收），本节点只做契约建模 |
| #1491/#1381（B01）、#1500/#1504/#1499/#1497/#1222（B02/B03）、#1501/#864 等（B05）、#1410（B04）的现场复现 | 分别归 #1509/#1510/#1511/#1513；open issue 不证明现版仍存在同一缺陷 |
| R7 远端截图的精确触发动作与各端支持矩阵 | 截图不能单独确定动作；归 #1514 复现 |
| R8 用户现场的实际取消拒绝点与历史版本变化 | 归 #1512 审计追溯 |
| 运行中控制台进程版本与源码 checkout 是否一致 | 需运行环境核验 |
| 429 在真实派发链路中的实际发生 | 本仓只有归类与重试口径（第 5 节），测试环境未复现 |