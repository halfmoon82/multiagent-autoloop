# 调度会话与事件链契约

## 定义

**调度会话**是控制面中的协调上下文：选择任务和模型、创建事件、观察状态、诊断失败、组织独立审阅并处理交付事务。

**执行任务**是目标项目中的具体实现。它在目标项目的隔离工作区运行，拥有自己的需求、代码、测试、Git 提交和发布授权。

调度会话位于本项目不等于目标任务代码属于本项目。

## 调度方职责

1. 读取规则、轮次、卡片、`why` 和相关日志，先判断失败原因。
2. 按任务复杂度、失败成本和审阅风险选择最具性价比的平台/模型。
3. 可自愈的本地脚本、配置、状态和规则问题直接修复，做最小验证后恢复或重触发。
4. 组织开发、独立审阅、返工和合并；保持目标项目工作区与 Git 边界。审阅分级与合并门禁统一按 [review-severity.md](review-severity.md)，派发 reviewer 时写入其拦截三条件与四类例外（含“只防外部一方”）。
5. 对无模型可发现的异常使用定时扫描，命中后再唤醒调度 Agent；相同异常在冷却期内不重复唤醒。
6. 只有《升级给用户的最小门禁》列出的事项才请用户决策，其余一律由调度方处理并担责。

“待调度处理”默认由调度方推进，不能把所有开放卡片直接转嫁给用户。

普通会话遇到较大任务时自行拆批并持续推进；具备派发能力且已获授权时可派 worker。不得仅凭预估单轮容量不足停止或让用户选择工程分档；确实无法完成时如实说明已完成内容、障碍和未验证项。DAG worker 按节点派发回执反馈实际障碍，由调度侧决定后续处理。

## 升级给用户的最小门禁（2026-11-14 收紧）

用户是产品经理，只决策产品类问题（另加两类必经升级：用户独有凭据、穷举失败）；工程实现一律由调度方自行决定、执行并担责。
生成「待我处理」卡片仅限以下六类，卡片文本必须说明业务含义与后果，不得罗列工程选项：

1. **产品功能**：改变产品真正功能、用户可见行为、利益或责任边界的选择。
2. **个人隐私**：个人数据的收集、使用、保留或对外提供。
3. **财务**：会产生真实花费、采购、定价或预算超支的事。
4. **对外影响**：对他人可能造成误导或影响的事件（公开发布、对外消息、第三方可见变更）。
5. **只有用户掌握的 key、凭据、账号或授权**：只说明缺什么、给出恢复路径，不让用户选择工程方案。
6. **穷举失败**：按重试纪律穷尽替代方式（换 Agent、换模型、拆小任务、改无模型脚本）仍失败，必须改变打法的任务——挂起并向用户报告分歧点。

**禁止升级**（调度方必须自行处理，不得包装成选项卡片）：工程实现选型与方案对比、
重试与自愈、模型选择、worktree 与分支、依赖与环境修复、脚本与状态修复、
规则启停、审阅返工。用户已多次决策但问题仍未解决的工程事项，调度方必须自己动手
落地或换打法，禁止反复生成同类卡片催人。

### 初始化时必须继承的发卡纪律（2026-11-17）

任何项目初始化、调度规则模板和调度会话提示词都必须完整继承以下四项，不得只登记在单个项目，也不得用「同上」等依赖另一规则副本的省略写法；每条模板可独立阅读，术语统一使用「本人/用户」：

【发卡纪律·初始化原则】① ask 仅限六类：产品功能、个人隐私、财务、对外影响、只有本人掌握的凭据与授权、换打法满 3 次仍失败。② 写权限、通道与配置、模型与额度、返工与复审安排、worktree/分支、环境依赖、脚本与状态、规则启停等工程问题一律自行处理或换打法（改派可写通道、无模型脚本、notice 挂起留痕），不得 ask，不得让本人代跑工程命令。③ 同一阻塞已有 open 卡不得重发 ask；同问题发过卡未解决必须换打法，禁止再发同类卡。④ 发现「任务要求写文件但本通道只读」的契约错配：汇报首行写「契约错配：<规则名>」，由调度方改派可写通道，不向本人发卡。

【审阅分级·初始化原则】拦截三条件同时满足才算 P0–P2：①会真实发生——worker、作者 Agent、同一系统用户一律按合作方，不按攻击者；②是本 PR 引入或让其变得可触发的，未改动的旧代码问题不算；③后果够级：P0 真实丢钱/丢数据/持久化数据写错/泄露隐私或凭据，P1 主流程坏或计算/展示结果错或事务留下不一致，P2 常见场景下的行为回归或明显错误。四类例外按对抗场景审：本 PR 改到处理外部不可信输入、多租户、真实资金、个人隐私/凭据的代码路径时，考虑恶意输入、越权和伪造，但只防外部一方。审阅不止看 diff，改到签名/返回值/共享逻辑须跨 diff 查调用方，每条发现必给具体故障场景；新增非平凡高风险逻辑完全缺测按 P2 拦截，修 bug 缺回归测试按原缺陷级别定级；Lean/YAGNI（多余抽象、死代码、可复用已有实现）一律归 P3 记入「已知后续」永不拦合并；已用 `shortcut:` 标明上限的权衡在未越过预期负载时不报发现。其余一律 P3 不拦合并，但须登记在 PR 描述的“已知后续”。必然变红的测试按 P1 拦；重试、并发、进程中途退出算正常使用；拿不准时按最现实场景定级，举不出现实场景的定 P3。复审以核对上一轮修复为主，但满足三条件的问题不论哪一轮发现都拦。同一 PR 同时只许一方审阅和合并：审阅前先在 PR 上占位，他人已占位就停止，合并只能由占位者按审过的提交执行。完整说明见控制面仓库 multiagent-autoloop 的 docs/review-severity.md。

初始化新项目时，项目的 AGENTS.md、调度契约、规则模板与调度提示词都要独立携带这四项；验收时用一个新项目夹具断言模板含六类门禁、工程不 ask、open 卡去重和只读契约错配改派。

初始化新项目时，审阅规则模板与项目 AGENTS.md 同样独立携带上面的【审阅分级·初始化原则】，不写成“见某文件”的引用。

### 卡片退回调度与语言质量门（2026-11-17）

- 所有开放卡片提供独立「退回调度处理」动作，不改原 options 顺序与答案。
- 退回是事务：先创建调度事件（含卡片编号、项目、标题、正文、选项与最小上下文），Hub 接受后才结案原卡（reason：已退回调度处理）；事件失败原卡保持开放，重试复用同一幂等键，不重复产生 Hub run。
- 调度仍需人类时创建 `revision+1` 新卡并链接原卡、补齐证据与产品语言，不原样重发同一卡；同一链往返有冷却与循环检测。
- 调度轮次被取消（多为会话启动前失败，如项目资料缺失）不得当「处理完」静默收口：控制台按台账自动重派（换幂等键 `:retryN`、补项目资料，上限 2 次）；重派用尽或项目仍无法确定时记 `failed`，在「待代理决策」浮出失败原因一周（2026-12-08 主人定）。
- 卡片语言质量门检查决策问题标题、产品语言背景、待决原因与不决定后果、每个选项的收益与代价、推荐理由；缺项、裸选项、技术黑话产生可测试的质量错误，不合格卡退回调度方重写，不静默删除、不自动作答。

## 待我处理卡片陈述规则（2026-11-15 主人定）

用户是产品经理，靠卡片做决策。卡片写不好等于把工程问题重新推回给用户，违反本节的
卡片应由生成方重写后再发，控制台只负责如实呈现。

1. **背景用产品经理能听懂的话**：发生了什么（从用户/业务视角说）、现在需要决定什么、
   不做决定的后果是什么。**禁止出现函数名、内部文件名、目录路径、堆栈、接口名、
   技术黑话**；绕不开的技术概念，用一句业务后果解释（例如"这一步会让服务在半夜重启"
   而不是"修改 supervisor 的 restart policy"）。
2. **每个选项必须注明收益和代价**：各一句话，代价要包含金钱、时间或风险中至少一项；
   只给选项不给利弊的卡片视为不合格，不得发出。
3. **有推荐项时必须说明推荐理由**（为什么是它而不是其它选项），推荐理由同样用产品语言。
4. **标题是一句完整的决策问题**（例如"责任闭环是继续补齐剩余四项，还是拆到后续节点？"），
   不是技术短语或文件名。
5. 卡片归属项目优先使用卡片上报的项目字段，否则归属创建它的调度规则的工作目录，
   控制台按此分组呈现；生成方不得伪造项目字段。

## 通道-写意图契约校验（2026-11-16 机制事故加固）

控制台保存规则时校验契约错配：提示词出现明确写意图信号（写动词紧邻 state.nodes、写动词紧邻
serial.json 台账、落地补丁、直接修复、修改 rules.json/补丁——「读取/只读提述」不计）、
落地补丁、直接修复、修改 rules.json/补丁）而目标 Agent 为只读通道时拒绝保存，提示改选可写
Agent 或改写成只读提示词。否定豁免只认紧邻动词的禁止（「不要修改 rules.json」类），跨逗号/桥接词的否定（「别犹豫，把授权写入台账」）仍判写意图——这是启发式边界。编辑存量规则时整表校验（含未改动的提示词）：带写意图词的旧规则须先修复错配或改走 detour 换 Agent，此为本校验的刻意约束。背景：2026-11-14/15
「调度自愈处理」「执行波门禁处理」提示词要求写文件却绑只读 codex 通道，运行期死锁并连续 13 张
工程卡打扰店主；事故后运行时改派 codex-full/workbuddy 可写通道，本条为工具层防复发。

## 串行链收口（2026-11-17）

无模型收口巡检（控制台服务端，5 分钟一轮，`AUTOLOOP_CLOSEOUT=0` 可关）：

1. `*-serial.json` 全部节点 `done` 且文件 30 分钟无写入，判定收口；
2. 暂停该链**独占**的 cron 规则（中台 `pause`，不动 rules.json，`agent-autoloop resume <规则>` 可恢复）；被其他在途链共享的 cron 规则绝不暂停；事件规则不处理（无事件源自然不触发）；
3. 链文件原位归档为 `<文件名>.done-<yyyymmdd>`，进度面板随之撤下；
4. 动作记入 `<运行目录>/closeouts.jsonl`，控制台 `GET /api/closeouts` 可查；
5. 中台暂停失败则不归档，下轮重试；链若复活（同名文件重建），不自动 resume，由调度方按审计记录里的命令恢复。

同一巡检顺带清「幽灵排队轮次」（2026-11-20 补，起因 #5222/#7762 两条永远无法归档的排队 run）：
被无限期暂停（`until: null`）规则的 `queued` run 永远不会被领走，却一直计入「等待重试」。
暂停时刻与 run 排队时刻都满 1 小时宽限（给手滑暂停/恢复留窗口），且未被 claim、非 stopping 的，
调用 Hub `POST /v1/runs/<id>/cancel` 取消并记入 closeouts.jsonl（字段 rule/run/reason，无 chain）。
有截止时间的暂停（until 非空）不处理——到期会自动恢复派发。

## 节点进度上报（2026-11-15）

串行推进编排器维护 `<AGENT_AUTOLOOP_HOME>/<链名>-serial.json`（既有约定），控制台总览
"项目任务进度"面板据此渲染任务条与整体百分比。编排器必须：

1. 顶层写 `project`（被调度项目绝对路径），供控制台归组；
2. 按执行序维护 `plan: ["节点id", ...]`；缺省时控制台按写入顺序展示，可能不准；
3. 节点状态沿用既有词表（done / pending / dev_dispatched / external_in_progress / blocked 等），
   当前节点尽量写 `part`（如"审阅返工"）与 `percent`（0–100 整数），不写时控制台按状态默认值显示；
4. 每个节点写 `title`（业务标题，说明这个节点交付什么功能或服务）与 `summary`
   （产品语言的一句话进展，控制台节点浮层全文展示）。

## 模型派发规则

- 调度会话必须根据任务复杂度、失败成本和审阅风险选择最具性价比的平台/模型。
- 独立审阅和资金、数据、安全相关任务优先保证可靠性，不得为省钱降低资金、数据或安全审阅质量。
- 控制台只展示实际发现的模型；实际费用只使用 Hub 上报。Codex OpenAI Standard API 官价估算是独立字段，明确标「官价估算」，不得覆盖实报值或声称等于自定义 provider 账单。
- 频限绕行（2026-11-15 主人定）：会话因模型频限被拦下时，调度方可以派发其他模型、甚至迁移宿主平台继续推进；这不视为违反派发规则，也不需要升级用户。
- 绕行必须留痕并核实恢复：记录被拦模型/宿主、拦下时间与频限证据（错误码或提示原文）、替代方案；对被拦模型按冷却节奏做最小成本核实，不得靠反复全量派发试探恢复。
- 核实恢复后回归正常派发规则：恢复原模型/宿主为默认派发，绕行模型不沉淀为新的派发偏好；长期未恢复则维持绕行并保留记录，核实通过时自动回归。
- DAG 节点自动分档（2026-11-19 主人定，2026-12-27 重定）：控制器保持三档 `TIERS = ['light', 'standard', 'heavy']`（`src/dag-tier.mjs`），绝不自动进入 `xhigh`。开发与审阅均覆盖 `light / standard / heavy` 三档；取消按文件数推档，改按显式 `complexity`、风险/敏感路径底线与换打法升档判定；同一节点满 3 次失败换打法时默认升一档（封顶 `heavy`）。
- 平台与模型（2026-11-19 主人定，2026-12-27 更新，管理后台维护）：控制台「管理后台 › 平台与模型」是人维护这套配置的唯一入口（`src/platform-models.mjs`）。
  - 平台 = 宿主程序（Codex、Claude Code、每个 ACP 程序如 WorkBuddy、Easy Code），不是执行者（2026-11-19 主人定）：同一程序上的多个执行者（如 `codex`、`codex-full`、项目专用的 `liuxue-heal`）合并为一个平台；脚本与通知渠道类（command、feishu、webhook 等）不算平台。新程序登记后自动出现。每个平台选一个「模板执行者」复制出分档执行者：可写优先，其次工作分配在用、与程序同名、被规则引用更多；已保存的平台 id 保持稳定。每个平台各配便宜档/中档/高档三个模型（`TIERS`），未配齐的新平台只用它自己的默认模型、不进入工作分配；此外逐平台可在 `TIERS` 外独立选填专家档 `xhigh`（存于 `platform-models.json` 的 `platforms.<id>.xhigh`，留空或省略均可正常保存，**绝不**写入任何自动开发/审阅执行者或 `rules.json` 规则）。
  - 工作分配与会话默认档位：开发、审阅、调度会话各设主/备平台（即 `detour-policy.json` 的 `defaults`，频限绕行共用），频限时切备用平台的**同一档**。会话默认档位为 `design = xhigh`（所选平台未配 `xhigh` 时默认回退 `heavy`）、`normal = standard`、`coord = light`（调度会话只认 `light / standard / heavy` 三档）。设计/普通会话可选 Codex、Claude Code、WorkBuddy 与 Easy Code 等已登记的 ACP 执行者（`src/platform-models.mjs` 的 `SESSION_USES` 口径）；后几者没有 Codex 那样的只读/工作区写沙箱，安全靠控制台权限矩阵——设计会话固定规划模式、普通会话 `default`，越出预授权范围的请求由权限矩阵处置，需要主人裁定的出会话内决策卡（部分请求可能被实现直接取消，不保证全部出卡）（与安装 Playbook 的 WorkBuddy 会话模式口径一致，2026-12-03 修正既有矛盾表述）。Easy Code 的规划模式由 `_dvcode/plan/set` 开启并以 `_dvcode/session/status` 回读；其 default 之外的 yolo/bypass 模式不得启用。
  - 单次显式会话档位（2026-12-27）：`POST /api/scheduling-sessions`、`POST /api/mobile/sessions` 与 `sessionLaunch` 支持单次显式 `tier`（`light / standard / heavy / xhigh`），并在会话旁车中持久化，贯穿新建、续接（`/continue` / `continueSession`）与会话内切换平台（`/switch-platform` / `switchPlatform`）。`scheduling` 会话传 `tier`、未知档位、未开启分档或所选平台未配 `xhigh`（及所选显式档位模型）时，接口与 `sessionLaunch` 必须明确返回 **400** 错误，严禁静默降档为 `heavy` 或落到平台默认模型。
  - 保存（状态锁内、先中台校验、先备份 `rules.json.bak-<时间>-platform-models`）：生成 `<平台>-tier-<档>` 执行者（仅 `light / standard / heavy`，不含 `xhigh`）、同时为 DAG 开发/审阅、PR 审阅/返工、只读审阅者与跨平台换打法生成低/中/高三档执行者与规则（均含 `light` 审阅）、更新接线校验（`assertDagConsumers` 校验开发与审阅三档齐全），调度会话规则指向对应档位执行者；原规则保留作兜底。有进行中的频限绕行涉及分档或调度会话规则时不再拒绝保存，而是在同一把状态锁内对账：被拦执行者的模型被本次保存更换（或执行者消失、再生成后的规则不再经过它）时绕行前提已不存在，随保存关闭并记入历史；模型未变时把改派重放到再生成后的规则上（快照同步更新），绕行继续生效，核实/回归仍走 detour verify 原节奏；保存结果返回 `detours.closed/kept` 供页面提示。关闭开关即清掉生成物并让调度会话规则回到主平台。
  - DAG 派发事件类型只在开关开启**且** rules.json 确有规则接收 `dag.<项目>.<角色>.<档>` 时才带档位后缀，否则回落 `dag.<项目>.<角色>`；事件 detail 始终记录 `tier`。

## 事件链不变量

- 事件分支按真实依赖连接。可并行的部署、开发和审阅不得互相阻塞。
- 特别地，NAS 或其他部署结果不得成为检查远端代码、启动开发或审阅的前置条件。
- 事件 `subject` 使用无空格的稳定 ASCII 标识，例如 `<owner>-<repo>`；自然语言放 `summary` 和 `detail`。
- 外部轮询应先确认候选状态稳定，再发完成事件，避免把一次中间状态当成最终推送。
- 重试必须保留失败原因和尝试次数；调度方处理后要验证并关闭对应异常，而不是只隐藏卡片。
- 频限绕行属于待核实恢复事项：核实通过并回归原派发后才算关闭，不能只隐藏卡片。

## 控制台展示契约

| 区域 | 必须展示 |
| --- | --- |
| 正在运行 | 最近 5 条规则标题、所属项目、概要、状态和模型 |
| 等待重试 | 最近 5 条标题、所属项目、失败概要、尝试次数和模型 |
| 今日完成 | 最近 5 条标题、所属项目、概要、模型和计费信息 |
| 待调度处理 | 最近 5 条开放卡片、所属项目、失联或停止任务概要 |
| 调度规则 | 当前 Agent、实际发现的模型、权限、触发方式和工作目录 |
| 调度会话 | 当前本地 ACP 会话、状态、所属项目和关闭操作 |

频限绕行的会话在“等待重试”或“待调度处理”中显示“绕行中 · 自动核实 已探测 N 次，约 X 分后下一次”及被拦模型/宿主（数据来自 publicDetour 的 probeCount/lastProbeAt/cooldownMinutes）；核实恢复回归后按正常条目展示。

调度会话展示规则：每个项目同时至多一个进行中的调度会话（服务端按项目查重）；项目进度相关视图每项目只取当前最新会话，不展示历史会话；异常退出的会话保留在列表中供诊断，直到被关闭或替换。

项目进度展示规则：同一项目存在多条串行链文件（`*-serial.json`）时，只显示最近更新的一条链（按链文件 `lastEventAt` 比较），旧链让位，不并排显示。

项目进度链行同时显示整条链的累计用量：自链相关规则（链文件词干前缀匹配）首次运行以来的累计输入/输出 Token、Hub 实报费用与独立官价估算。只有官价估算时仍明确标「官价估算」，不改写实报费用字段。

链/项目累计的取数口径（2026-11-18 定稿）：Hub 规则行 `totals.usage` 只是当日窗口（按天重置），不能当累计。真·累计由控制台服务端翻页读取 `/v1/state` 的 runs 历史（`?before=<id>` 向前翻，runs 只增不删），逐轮累加进运行目录 `chain-usage.json` 台账：

- 只计已开始且已终态的轮次（有 `finishedAt`，且 `claimedAt` 或 `usage` 存在），与中台 §6.2 spending 口径一致；从未开跑就取消的轮次不计入轮数。
- 费用缺失的轮次计入「未上报」计数，`cost` 保持 null，不用零冒充上报。
- 已见 run id 去重，重复读取、翻页重叠、并发路由共享扫描都不会重复计费。
- 单次刷新翻页预算用满时把断点写进台账，下一轮从断点续翻；没翻到底之前结果带「历史补全中」标记并在界面如实标注，绝不把部分覆盖冒充全量。
- 未完成轮次一律不阻塞扫描前沿：中台把全部 queued/claimed/unknown 轮次并入第一页，控制台对在册未完成轮次用 `?before=<id+1>` 做定向核实（每轮限额，超额顺延不丢账），因此它哪怕很久以后才完成、且完成时已掉出首页窗口，照样被补计，费用不丢。
- 在册数量有上限，超出部分记为「长期未完成未计入」轮数并在界面如实标注，不静默丢账。
- 扫描调度与结果缓存分离：只有真实扫描会推进下次扫描时刻，本地重建结果不续期调度，否则双路由（链进度与项目用量的签名不同）持续轮询会把台账冻结在首扫那一刻。
- 中台不可用或处于失败退避期时：已落盘台账按当前链集合与规则表本地重建，路由照常 200（不把项目进度面板打成 502）；进程内首次扫描就失败且没有任何台账时，界面显示「暂无用量 · 历史补全中」，不回到规则行今日窗口冒充累计。
- 稳态零写入：本轮没有任何新入账或游标推进时不重写台账文件，避免外置盘上的常态化写放大。
- 台账只写本模块（逐页 tmp+rename 原子落盘，收尾写入复用状态锁；状态锁被占用不算中台故障）。

项目累计同口径（`/api/project-usage`）。

任务概要必须展示该任务所属项目；项目优先使用任务上报的项目标识，其次使用调度规则工作目录。无法识别时如实显示“未识别”，不得编造。

计费展示：Hub 实报费用照原样显示；支持的 Codex 运行可以并列显示独立「官价估算」；只有 Token 时仍说明实际费用未上报。不得按配置默认模型猜测，只有实际模型与 Token 证据、且官方费率及计费类别都明确时才估算，否则不报估算值。

计费来源与口径（2026-11-16 主人确认，2026-12-04 补充）：Hub 上报的费用与 Token 仍按 Agent 插件原值采信；Claude Code 按 Anthropic API 牌价上报 `total_cost_usd`，WorkBuddy 两者都不报。Codex 轮次可额外按 OpenAI Standard API 文本 Token 官价计算独立「官价估算」供比较；它不表示自定义 provider 的实际账单，不覆盖或回写 Hub `usage.cost`。因此累计视图分别保留 Hub 实报费用与官价估算，不能将估算混入实报合计。

输入框抗打断的已知限制：持有焦点的会话卡片与答案卡片在后台刷新（每 2 秒）时整棵复用旧 DOM 节点，避免节点替换打断输入法组词；钉住期间该卡片内容暂停更新到失焦或提交为止，卡片上的状态徽标、流式输出与按钮可能过期（持续至失焦或提交）。对过期状态的操作由服务端（Hub）拒绝并提示，不造成数据损坏；请勿把钉住期间的停滞当作刷新故障上报。

## 当前实现与运行时能力的边界

当前公开仓库实现上述状态展示、规则管理和受限操作 API。原试点中的异常扫描、远端轮询、部署和平台包装脚本包含真实运行目录或目标项目配置，因此不作为通用实现直接公开。

这些运行时能力在本契约中保留为明确要求；后续入库必须先泛化配置、去除秘密和私有业务语义，并把现有行为测试一并迁移。文档存在不代表相应运行时脚本已经由本仓库提供。

频限绕行的通用运行时机制已由本仓库提供：`src/detour.mjs` 维护运行目录下的 `detours.json` 登记（被拦 Agent/模型、证据、替代方案、冷却节奏），`scripts/detour.mjs` 提供 record/verify/verify-all/revert/status；verify 执行登记时给定的探测命令，通过即把 rules.json 原子回归原派发（登记与回归各留带标识的 `.bak`，已离开替代 Agent 的规则不强拽）；登记、核实、回归与控制台规则表单保存共用状态锁互斥；登记写失败自动回滚 rules.json；改坏的 detours.json 留档隔离而不卡死核实。探测命令按 Agent 而异，由登记时显式给出，仓库不提供具体 Agent 的探测实现。自动侦测脚本 `scripts/quota-scan.mjs`、路由政策表 `src/detour-policy.mjs` 与 cron 模板见 §12。

## 12. 额度绕行机械化（自动侦测 / 政策路由 / 定时探针）

本节落实 AGENTS.md §4.12：额度耗尽才绕行，探针探到恢复自动切回，全系统通用而非单会话专用。
机制不升级用户、不计入重试纪律的失败次数，也不改变"恢复后原平台重新成为默认"的口径。

### 12.1 路由政策表（代码配置 + 文档）

主人定死的默认表（`src/detour-policy.mjs` 的 `DEFAULT_POLICY`）：

| 工作类型 | 主 Agent | 备选 Agent | 说明 |
| --- | --- | --- | --- |
| dev（开发） | workbuddy | claude | 额度耗尽才由 workbuddy 切 claude |
| review（审阅） | claude | codex-full | 独立审阅仍优先可靠性，不因省钱降档 |

- 可按项目覆盖：运行目录放 `detour-policy.json`（属本机运行状态，不入库），结构
  `{"defaults":{...},"projects":{"<项目 cwd>":{"dev":{"primary":"...","fallback":"..."},"review":{...}}}}`；
  以最长 cwd 前缀匹配的项目条目为准，逐类型覆盖全局默认。
- 只有在被拦 Agent 是该类型的**主** Agent 时才自动改派到备选；已经处于备选时 `resolveFallback` 返回空，
  不再自动往下绕，留给调度会话按第 9/10 条处理。判不出工作类型（如纯扫描规则）不自动登记。

### 12.2 自动侦测 `scripts/quota-scan.mjs`

两条独立扫描通道共用同一连续计数与裁定：
- **worker 轮次**：只读 `<AGENT_AUTOLOOP_HOME>/worker/runs/<轮次号>-<尝试号>/` 最近 `window` 个（默认 200），
  从 `stdout-*.log` / `stderr-1.log` 的 `error` 原文与退出码判定失败；Agent/模型取自 `entry.json` 的
  `job.agent.id` / `model`，缺失时按命令里的 `--model` 等特征推断；工作类型按规则名（开发/dev、审阅/review）判定。
- **Hub 调度回合**（2026-11-19 主人定）：只读 `<AGENT_AUTOLOOP_HOME>/hub.db` 的 `runs` 视图（用系统 `sqlite3 -json`），
  `error` 或 `summary` 命中额度模式的 run（含仍在 `queued`/`claimed` 排队重试的）也算失败轮次；
  `done`/`nothing` 打断连续命中。Hub 里一个任务重试 N 次只有一行，命中次数按该行 `attempts`（至少 1）累计，所以同一任务反复撞限也能达到阈值。`attempts` 记的是总尝试次数，不区分每次的失败原因，按最近一次错误文本是否命中额度模式整体计入；同一 run 号在 Hub 与 worker 日志两处都有时以 Hub 为准，不重复计数。工作类型按规则名（coord/调度会话、dev、review）判定；命中后按政策表绕行到**同一档**的备选平台执行者。
- 额度拒绝模式可配：默认 `429, refusal, 配额, quota, 额度, rate.?limit, exhausted, too many requests`，
  `--patterns` 整体替换。编译失败、网络错误等**非额度失败不触发**，并打断同一 agent+model 的连续命中。
- 同一 agent+model 连续 3 次额度命中（`--threshold` 可配）才自动登记：调 `recordDetour`，
  经 `withStateLock` 原子改派备选、失败回滚 `rules.json`，写穿 `detours.json` 留 `.bak`；
  控制台 `/api/detours` 可见（展示经 `publicDetour` 剥掉探测命令）。同一执行者兼做多类工作时，
  按 `coord/review/dev` 分别登记、分别核实和回归；已有某一类在途绕行只跳过它已覆盖的规则，其他类仍补登。
- §12 必填字段全部由证据自动写入：`origin: auto-scan`、被拦 agent/model、`blockedAt` 时间、
  `evidence`（命中模式 + 各轮 `run <id>「证据原文」` + 最近命中时间）、被改派规则及原派发。
- 探测命令按 Agent 而异：显式 `--probe` 优先；未传时按 `scripts/detour-probe.mjs` 的
  `probeCommand(agent)` 自动拼接——`acp`（去掉 `--acp` 追加 `-p <ping>`）、`claude`/`codex`（追加 `-p`/`exec` ping 与 `--model`）。
  拼不出（无 command/program 或未知 use）时登记仍成功但不带探测命令，定时核实时该项会跳过并要求人工回归。
- `--dry-run` 只报候选不写文件；`--json` 输出机器可读摘要。

cron 规则模板 JSON（`to` 用 `command` 类无模型执行者，prompt 只汇报，不自行改规则）。
**启用前必须先在 `agents` 里登记同名执行者**（如
`"quota-scan":{"use":"command","command":["sh","-c","AGENT_AUTOLOOP_HOME=<root> node <repo>/scripts/quota-scan.mjs --json"],"access":"read"}`，
`"detour-verify":{...detour.mjs verify...}`），否则 rules.json 保存校验会因 `to` 未注册而失败。

```json
{
  "name": "额度拒绝自动侦测",
  "when": { "cron": "*/15 * * * *" },
  "to": "quota-scan",
  "cwd": "<AGENT_AUTOLOOP_HOME>",
  "prompt": "无模型扫描：连续额度拒绝自动按政策绕行，只汇报；除该脚本外不改 rules.json、不改 detours.json、不手工 revert。非额度失败不要登记。",
  "resume": false
}
```

### 12.3 自动回归（定时探针 + 退出码）

- `node scripts/detour.mjs verify-all [--json] [--timeout 120000]` 批量核实**所有**到期登记：
  对每条执行其探测命令；探到恢复即 `markProbeResult(ok)` 原子回归原 Agent（跳过已离开备选的规则），
  记录 `probe-ok`/`reverted` 并写穿 `detours.json`；未恢复的继续绕行，等待下一冷却窗口。
  这是全系统通用行为：任一会话、任一 cron 轮次探到恢复都会切回，不依赖原会话是否还在。
- 退出码约定（cron 据此判断是否告警）：`0`=核实完成或无到期项；`1`=至少一条探测未通过或处理出错；
  `2`=用法或配置错误（如 `--timeout` 非法）。`--json` 输出 `{due,ok,failed,errors,skipped,results,notes,exitCode}`。
  没有探测命令的登记计为跳过而非失败（提示用 `revert` 人工回归），不把跳过伪装成"已通过恢复"。
- 旧 `verify` 保持兼容语义：只有处理出错才退出 1，探测未通过仍退出 0。中台的 `command`
  执行者会把非零退出记为整轮失败，因此中台规则模板使用 `verify`，让“额度尚未恢复”保留为正常等待；
  需要按未恢复状态告警的系统 cron 才使用 `verify-all`。

cron 规则模板（每 30 分钟，提示词只调用 verify 并汇报，不手工改规则）：

```json
{
  "name": "绕行定时核实",
  "when": { "cron": "*/30 * * * *" },
  "to": "detour-verify",
  "cwd": "<AGENT_AUTOLOOP_HOME>",
  "prompt": "无模型核实：只运行 detour.mjs verify；探到恢复就自动回归，尚未恢复则保持绕行并正常结束；不要手工改 rules.json 或 detours.json，也不要跳过探测直接 revert。",
  "resume": false
}
```

对应的系统 cron 模板（与上面的规则模板二选一；`<REPO>`、`<AGENT_AUTOLOOP_HOME>` 为部署时替换的占位符）：

```cron
*/15 * * * * cd <REPO> && AGENT_AUTOLOOP_HOME=<AGENT_AUTOLOOP_HOME> node scripts/quota-scan.mjs --json >> <AGENT_AUTOLOOP_HOME>/logs/quota-scan.log 2>&1
*/30 * * * * cd <REPO> && AGENT_AUTOLOOP_HOME=<AGENT_AUTOLOOP_HOME> node scripts/detour.mjs verify-all --json >> <AGENT_AUTOLOOP_HOME>/logs/detour-verify.log 2>&1
```

### 12.4 边界

- 自动侦测与核实只在运行目录内读写 `rules.json` / `detours.json`，复用与控制台表单保存、人工登记同一把状态锁；
  不把真实项目配置、凭据或路径写进本仓库，模板中一律用占位符。
- 绕行登记与回归都有留痕和备份；恢复后按政策表回到主 Agent，不把备选沉淀为新的默认偏好。

## 13. DAG 节点卡住发现（无模型，2026-11-19）

### 13.1 状态变化即唤醒（2026-11-19）

卡住只能发现"出错了没人管"，发现不了"需要调度会话动手但没人叫它"。
控制器每一轮 tick 只记录**需要调度会话接手**的变化——节点进入 `blocked` / `gated`，以及整条链完成（根 run 变 `done`，记为 `__root__ → done`）——
合并成一条 `scheduling.message`（subject=`scheduling:dag:<runId>`）投给调度会话；
**正常推进（`dev` / `review` / `accepted`）不叫醒**：控制器自己会往下走，叫醒只会让调度会话空转一轮。
2026-11-19 实测：开放全部状态变化时 17 次唤醒里大半只回"正常中间进展"，故收窄。
瞬时错误（中台超时等）、持续报错、claimed 过久、gated 过久仍归卡住巡检兜底。

- **合并**：一轮内所有节点的变化合一条，不逐条发；同链复用同一事项。
- **去重**：事件 ID `console:dag-progress:<runId>:<sha1(progress)[:12]>`——同一批变化重投幂等，换一批变化即新事件；进程内按 ID 去重，中台对重复 ID 不重复执行兜底。
- **失败不阻断**：投递失败只记日志，不影响本轮推进与持久化。
- **出口**：仍是中台原生 `POST /v1/events`（来源密钥），不加新规则、不改协议字段。
- 调度会话收到的 `detail` 除 `project,text` 外还带 `progress` 明细，便于直接接手下一轮动作。

背景：DAG 控制器把节点推进错误只写在 `dag-runs/*.json` 的 `publish.nodes.<id>.lastError`，每轮重试时覆盖；
中台异常扫描只看卡片与 run，看不到这里。2026-11-19 device-binding 推送因凭据缺失连续失败，链停摆而无人发现。

- **记账（`src/dag-controller.mjs`）**：每轮末与上一轮比较节点错误——同一错误保留 `errorSince`（首次时间）并累计 `errorCount`；换了错误重新计时；无错误清掉两个字段。不改推进逻辑。
- **发现（`src/dag-stall.mjs`，控制台进程内每 5 分钟）**：非终态 DAG 中同一错误持续 ≥10 分钟的节点即为卡住；
  经中台原生 `POST /v1/events`（来源密钥）投 `scheduling.message`，`subject=scheduling:dag-stall:<runId>`，
  `detail={project,text}`，由现有「调度会话执行」规则接住，同一条链复用同一事项会话。
- **去重**：普通停靠事件 ID `console:dag-stall:<runId>:<nodeId>:<errorSince>`，中台对重复 ID 不重复执行，同一次卡住最多唤醒一次。`patchWait` 补丁等待超过短宽限后，无论是否已登记补丁，均沿用 30 分钟冷却持续提醒，ID 追加 `:reminder:<序号>`；正文注明提醒次数、停靠时长与当前补丁 PR 状态（控制器最近一次核实的 `statusReason`），连续提醒 3 次仍无进展标注需要换打法。已投递 ID 与唤醒历史持久化，重启保留冷却；投递失败下轮重试，不消耗提醒序号。
- **处理**：唤醒文本要求调度方定位根因、工程问题自行修复或派 worker、修好后由控制器自动重试；只有用户掌握的凭据/授权才提问；文本以「核实后本轮结束」收尾，防止单轮空转。
- **唤醒路由与前情摘要（2026-12-15，#995）**：
  - `progress` 与 `stall` 唤醒优先解析根 run 的 `publish.authorizationBasis.sessionId`（复用 `src/dag-runtime.mjs` 口径），仅当该调度会话存活（未关闭，或在控制台重启后仍存在未关闭的有效 `.hub.json` 旁车可续接）时，使用 `subject=scheduling:<sessionId>` 直投回创建该 DAG 的调度会话，`detail` 内带 `runId`、节点与原因，不另起一次性孤儿会话。
  - 会话不存在、已关闭/异常或存活判定抛错时，fail-closed 退回原 run 级 `subject`（`scheduling:dag:<runId>` / `scheduling:dag-stall:<runId>`），并在 `detail.recentWakes` 与正文前情摘要中附同 run 近 5 次唤醒的去敏原因摘要，不丢唤醒。
  - 持久化唤醒历史保存在 `dag-runs` 旁的 `*-wake-history.json`（与 `*-wake-sent.json` 同口径，不写入 `dag-runs/` 目录内），由进度唤醒与卡住巡检共享。
- **同因重复故障显式标注（2026-12-15，#995）**：
  - 同一节点同一失败签名（verify 失败用例集合排序去重，或 worker 回执/报错原因去时间戳、runId、耗时、临时路径与 SHA 归一）连续出现 ≥2 次时（跨唤醒历史或跨连续失败子 run），唤醒文案显式标注「`重复原因（第 N 次）：<归一摘要>，先定位根因，勿原样重派`」；不同签名不标注。
  - 原有按事件 ID 去重与 30 分钟链级冷却不变，不新增模型调用，不改 Hub 内核与规则表。
- **安全**：错误原文与前情摘要进中台前抹掉 URL 凭据、GitHub token、API key 与 Bearer 凭据，正文截断并确保 `detail` 不超 4000 字节。
- **开关**：`AUTOLOOP_DAG_STALL=0`（或 `AUTOLOOP_DAG=0`）关闭。不新增中台规则、不改协议字段。

- **claimed 过久（疑似挂住）告警的核实口径（2027-01-02，AI视频工作区 ep1 实案）**：worker 活动探针（`src/dag-stall.mjs` `createWorkerActivityProbe`，`WORKER_ACTIVITY_WINDOW_MS = 15 * 60 * 1000`）只看 `<home>/worker/runs/<轮次>-<尝试>/` 下最新文件的 mtime；长视频生成等「等 Colab / 等远端」的长活常有 16–19 分钟无文件写入，就会被判「worker 最后一次输出在 N 分钟前（疑似挂住）」。同一节点 `generate-and-review-shots-v2` 2027-01-01/02 连报 4 次（`claimed 137/314/43/86 分钟`）全部是误报：worker 存活并在告警后 1 分钟内正常交回 `outcome=waiting`。核实顺序：① `worker/runs/<轮次>-1/stdout-1.log` 是否还在增长（`ls -l` 隔几秒看字节数）；② `pgrep -fl hub-acp-worker` 是否活着；③ `hub.db` runs 的 `seen_at` 是否在刷新；④ `dag-runs/<runId>.json` 的 `publish.nodes.<nodeId>` 是否已转 `waiting`/`done`（已转就不是卡住，不需要 `dag.revive`）。告警时 worker 已自行交 waiting 的，本轮只需记录、不发任何调度命令；同签名重复不改变结论时要写明根因（探针 15 分钟窗口对长活过紧），不要原样重派。

### 13.2 链终结收口被取代的非终态 run（2026-11-20）

背景：复活/换打法时 `createAttempt` 先生成新 run（`queued`），再由 prepare/send 派发；
派发中途失败（如推送凭据缺失）留下的 `queued` run 没有 hubRunId 也永远等不到回执。
它已非终态且被更新的 attempt 取代，占着「每项目一条活跃 DAG」的名额——2026-11-19
device-binding 链已 `done` 却留着一个 gen2att1 `queued` 孤儿。

- **时机（`src/dag-controller.mjs` tick 末尾）**：根 run 本轮进入终态（done/cancelled）后调
  `closeoutSupersededRuns`；终态后不再有 tick，只在这一次收口，天然幂等。
- **判定（`src/dag-stall.mjs` `findStaleNonTerminalRuns`）**：同 project+planId+nodeId+role 存在
  generation/attempt 更高的 run（与 STALE_RUN 同一条「已被取代」判定；取代者查全集，含已终态）。
- **动作**：只收尾 `status === 'queued'`、无 `hub.hubRunId`、无 `slot` 的孤儿——从未派发成功、
  Hub 侧无对应 run，`store.cancel` 记 `cancelReason: superseded-by-later-attempt`。
  `claimed` 及以上的被取代 run 不动（worker 可能活着），留给调度方核实；
  未被取代的非终态 run 不动。
- **无模型**：不唤醒调度会话、不投事件，只写 `[dag-closeout]` 日志；单个收尾失败记日志不阻断其余。

## 验收示例

1. **部署失败但代码已推送**：开发调度仍继续；部署卡片独立处理，不阻塞开发。
2. **连续重试**：无模型扫描发现异常并冷却去重，调度 Agent 读取原因、修复、验证和恢复。
3. **缺少 NAS 凭据**：调度方不自行扩权，向用户说明缺失项和恢复路径。
4. **WorkBuddy 只有 Token 无费用**：今日完成显示 Token 与“费用未上报”，不显示估算美元金额。
5. **目标任务并行开发**：每个 worker 使用自己的目标项目 worktree，控制面仓库不出现目标业务文件。
6. **无 HOME 的公开环境**：模型标签显示默认文案，不读取任何固定个人账户目录。

## 14. DAG 执行授权：默认由调度会话创建（2026-11-20）

此前 `create_dag` 一律禁用，DAG 只能由用户在控制台确认页手工创建；调度会话收到「该开 DAG 了」只能把步骤念给用户，会话里没有后续。现改为：

- **默认路径**：调度会话经回执 `sched.command` 的 `dag.create` 动作创建（`src/sched-action.mjs` → `POST /api/dag-runs`）。控制台「新建 DAG（执行授权）」页面保留为**兜底入口**，调度提示词里的入口说明同步标注「仅兜底」。
- **会话必须先做**：读计划（`GET /api/dag-plan`）→ 用用户话在会话里出示执行范围（节点、授权动作、收益/代价）→ 用户在本会话明确同意 → 再提交 `dag.create`。该约束是提示词层面的纪律，不是机械门禁。
- **机械边界（服务端/执行器强制）**：
  - `planDigest` 由服务端与计划重算比对，对不上即拒绝；调度会话无法伪造授权快照。
  - 必须带 `confirmedActionIds`；`selectedOptionalActions` 恒为空——可选高风险动作（部署、发布、生产数据等）只能由用户在控制台确认页逐项勾选，带了直接拒绝。
  - 同一事件幂等，不重复创建；旧名字 `create_dag` 仍永久禁用。
- **非目标**：不放开可选高风险动作；不改变 DAG 创建后的控制器行为。

## 15. 设计会话产物契约（2026-11-21 主人定）

- 调度会话接手任何计划前，只认两个来源：`docs/dag-plans/<plan>.json`（节点、依赖、波次）与本仓库 GitHub Epic/issues（节点级验收与 PR 回写）。聊天记录、未落盘的口头条目一律不作为调度输入。
- 设计会话在用户确认计划后必须立即完成落盘与登记（契约见 AGENTS.md §10）；两者不齐 = 设计会话未交付。调度会话退回设计会话补齐，不替它补设计、不凭空派发。
- 发现计划文档状态与事实不符（如写着「待确认」但已在实现），由发现方（调度或设计会话均可，不互相等待）按最新事实直接修正，并在文档状态行加注日期与 commit 留痕。
- 修改现有界面的设计清单统一采用 `schema: 2`：每个 surface 声明 `change`（`modify` / `new`），`modify` 必须提供基于生产真实截图的改动前/改动后单文件对照 HTML（`comparisonPath` 且纳入 `artifacts` hash）并同步导出 ≤5MiB PDF 供控制台确认卡使用，缺失在发布、计划预检与新建 DAG 三处按 `DESIGN_COMPARISON_MISSING` 统一拒绝（上线前已批准的 `schema: 1` 计划与已冻结快照继续兼容）。

## 16. 会话沉淀闭环（2026-11-28 主人定）

调度/设计会话中主人拍板的事项（决策、否决、范围确认），当轮必须落账：在项目台账 `docs/fix-ledger.jsonl` 追加 `type=decision` 条目（写明决策出处 `decisionRef`，必要时更新既有条目），沉淀完成才算该轮闭环。跨项目可复用的协作模式教训另走统一知识库 admission（`knowledge-admission` 流程）。

- 责任在调度会话；worker 子会话只消费沉淀结果（资料包「修复台账/已定决策」一节与派发按写范围注入见前文），不跑对齐门、不写台账；其修复交付由审阅/调度方在合并时登记 `fix` 条目。
- 台账条目合法性：`type=decision` 必须有 `decisionRef`（PR/issue/commit/会话日期），`type=fix` 必须有仓库内相对路径 `regressionTest`，非法条目不得落账。
- 下一轮开局必须读台账，已定事项不再重复提问、不重复引入被否决方案、不把已修复当待修复重做。
- 本闭环是提示词层面的纪律（落在 AGENTS.md §4.13 与调度会话 prompt 模板），不改变乔哈里技能的对齐门语义，不新增硬门禁。

## 17. DAG dev 回执长时等待（waiting）语义（2026-12-01，#455）

背景：采样/观察类节点的合同本就是「首次派发登记窗口起点后如实 blocked，到期复活」。但 dev 回执曾只认
done/failed——worker 如实报「DEV-BLOCKED：窗口未满，到期 X」没有合法 advance 通道，被记
`no-valid-advance` 失败，满 3 次自动 gate 成 `outcome:failed`，总览误显示「等待人工决策」，
实际没有任何事等用户决定（run dagrun-mx3c18v6 / n4-sampling-14d 实证）。

- **回执契约**：dev 回执 `outcome` 增加 `waiting`，`detail` 带 `anchor`、`dueAt`（ISO 或 `YYYY-MM-DD`，
  也可 epoch 毫秒）与 `reason`。仅 dev 角色开放；review 契约仍只有 accepted/rework，审阅写 waiting 按既有
  无法识别 outcome 口径收敛。
- **锚点闸（2026-12-07 #711）**：`anchor` 必填，枚举 `time-window`（窗口未到）/ `quota-reset`（配额重置）/
  `upstream`（上游节点或外部服务）/ `owner-decision`（等主人卡片）/ `external-event`（其他可核验外部事件）。
  缺 anchor，或理由自述的是 worker 自助动作（推送远端/分支、开 PR、git push、提交代码、补配置、权限不足等；
  `owner-decision` 豁免）→ 不按 waiting 受理，降级 failed（原因 `waiting-unverifiable:<具体问题>`）烧 attempt
  走重试/换打法——waiting 仅限可核验外部等待，环境/权限/推送类问题本就该报 failed 附错误原文。
  背景：远期 dueAt + 不可核验理由的等待曾静默拖住整条链 24 小时，靠主人肉眼发现（tjfund 事故）。
- **节点语义**：节点转 `waiting`（等待到期）——不计失败、不烧 attempt 预算、不触发 gate；槽位照常释放
  （WIP 保全 fail closed）。`waiting` 班从「满 3 换打法 / gate」判定中扣除（`effectiveAttempt`），
  attempt 编号仍单调递增可追溯。
- **到期自动复活（挂点：控制器 tick 内 `reviewWaiting`，与 blocked 证据复查并列）**：巡检到 `dueAt` 到期即写
  revive 待办（reason `waiting-due`），由 runTodo 以新 attempt 重派——等价调度会话手工 `dag.revive`，
  复活动作写节点 `waitHistory`（`auto:true`）并记日志；调度会话手工 revive（`blocked-resolved` /
  `change-approach`）仍可用，手工复活记 `auto:false`。缺 `dueAt` 的等待不自动复活：
  节点停靠并唤醒调度会话人工接手。
- **唤醒口径**：已约自动复活的等待不叫醒调度会话（无需动手）；缺 `dueAt` 的等待进入时叫醒一次。
- **兼容口径（取舍）**：历史写法 `DEV-BLOCKED` / `blocked`（大小写、连字符/下划线变体）归一为 `waiting`，
  与事故现场的工人用词兼容；未给 `dueAt` 的旧写法停靠并唤醒，不烧失败次数。
- **总览文案**：`waiting` 节点显示「等待到期（已约自动复活 <日期>）：<原因>」，不再显示
  「等待人工决策：outcome:failed」；gate 文案区分「真失败满次（worker 回报 failed）」与
  「无合法回执满次（worker 汇报未按回执格式被收下），请查看 worker 汇报原文」。
- **派发提示**：dev 回执模板给全三版（done / failed / waiting），并明确 waiting 不计失败、到期自动复活，
  防止 worker 为等待自造词汇或误报 failed 烧重试。
- **防重派循环两道闸（2026-12-01 复审 P2-1 加固）**：tick 内 park→reviewWaiting→runTodo 同圈完成，
  过去的 dueAt 会同 tick 立即复活（date-only 到期日早上窗口未满即触发无限重派，waiting 不烧 attempt 永不 gate）。
  故：① 过去的 dueAt 冷却到 `now + WAIT_MIN_PARK_MS`（4 小时）最小停靠；② 连续「dueAt 未推进」
  （报告到期时间不晚于上一次停靠）满 `WAIT_STALL_LIMIT`（3，与重试纪律同构）次 → 转调度会话接手，
  不再排自动复活（进 waiting 时唤醒 + dormant 兜底），dueAt 有推进则计数重置。waitHistory 审计有界（20 条）。
- **远期停靠核实（2026-12-07 #711）**：到期时间距今超过 `WAIT_MIN_PARK_MS`（4 小时）的等待，即便受理也标
  `needsReview`，由 dag-stall `findDagWaitingNeedsReview` 15 分钟后叫醒调度会话核实等待理由——把「已过期才
  review」推广为「过期或远期都 review」；4 小时内到期的合法等待不打扰。
- **决策卡经「退回调度」重问（delegate 车道）后不会自动复活（2027-01-02 ep1 实证）**：`reviewOwnerDecision`
  （`src/dag-controller.mjs:1338`）三级候选 = exactRun（卡 `run_id` == `waiting.hubRunId`）/ `cardId` 命中 /
  `laneCardsOf` 只认 `dag-<nodeId>` 车道。决策卡被退回后由调度会话在 `scheduling:card-delegate:<原卡号>` 车道
  重发（新卡 `run_id` = 调度会话轮次 ≠ 原 `hubRunId`），三级全不命中 → 主人答复后节点不会自动复活，只能等
  `dueAt`（可能 24 小时后）。处置口径：① 答复轮若见 `about` 涉及 DAG 停靠节点，执行完须在回执里发
  `dag.revive`（blocked-resolved）；② 停靠节点的远期等待告警核实若发现「答复轮正在同一槽位工作树里作业」，
  不要当场 revive（会复用同槽位并发抢跑），改为把 `waiting.dueAt`/`dueAtMs` 提前到预计收工之后（带
  `dag-runs/.<runId>.node-state.lock` 原子改写并留备份），走 waiting-due 自动复活。
- **槽位 state 释放后 worktree 被未跟踪缓存判脏 → `SLOT_DIRTY` 死循环（2027-01-02 ep1 实证）**：节点转 `waiting`
  时 `releaseSlotWorktree`（`src/dag-wip.mjs:54-59`）`delete state[slot]` 并 `restoreWorktree`（只收跟踪文件，
  未跟踪且未忽略的文件留在 worktree），slots.json 变空；此后 waiting-due 复活（或换节点）时
  `dag-slots.mjs:120-126` `prepare` 见 `state[slot].nodeId !== nodeId` 视为「换节点」→ `dirty(slot)`
  （`src/git-safe.mjs:82-107`，`git ls-files --others --exclude-standard` 有输出即脏）→ 每 tick 抛
  `SLOT_DIRTY`「槽位 N 有未保存改动（脏），换节点前必须先保存 WIP 再释放」。本例：收尾轮在槽位 worktree 跑
  pytest 留下 `.pytest_cache/`，仓 `.gitignore` 只忽略 `__pycache__/` 与 `*.pyc`，连报 56 次 / 14 分钟。
  处置口径：① 核实槽位 `git status --porcelain`——唯一脏项是工具缓存（`.pytest_cache/`、`.ruff_cache/` 等）
  而非源码时，把该目录移到 `worker/runs/<轮>-1/` 备份（不删代码、不 `git reset --hard`），下一 tick 即自愈并
  自动派发；② 根因修复 = 目标项目 `.gitignore` 补齐工具缓存；③ 该次复活建的 dev 轮 `prepare` 会刷新到新
  `origin/main` 并建新分支、worktree 重置，上一轮已推成果只在原分支上（`git branch -r | grep dag-<runId>`），
  而复活提示里没有旧分支指引——值班处置须把这层接续信息写进项目 `docs/fix-ledger.jsonl` 与续跑须知。
- **静默停靠兜底（2026-12-01 复审 P2-2 加固）**：无自动复活计划的 waiting（缺 dueAt / 已转人工）唯一通知是
  进入时一次边沿唤醒，notifyProgress 失败或重启即丢。dag-stall 新增 `findDagWaitingDormant`：
  「waiting 且无 dueAtMs 且持续超 `WAITING_DORMANT_THRESHOLD_MS`（1 小时，与 blocked dormant 同口径）」
  唤醒调度会话，since 取持久化的 `waiting.at`，重启不丢、同一段停靠只报一次。

## 18. 会话收口自检与催办升级（2026-12-02，parity-closeout n2 + n11）

背景：会话「太监」——任务做完但尾巴没扫（本地提交没 push、合并后 worktree 没回收、合并了 PR 没补台账），
依赖会话恰好醒着才会补，一周三起事故。收口巡检用无模型扫描兜底，本节规定被唤醒会话怎么自愈、怎么汇报、催不动怎么升级。

- **巡检只查机器痕迹**（`src/session-closeout.mjs`，cron 每 5 分钟）：最近 busy→idle 会话的
  ① 未推送提交（本地分支领先同名远端）② 分支已随 PR 合并但 worktree 未回收 ③ 会话开始后合并的 PR 在
  `docs/fix-ledger.jsonl` 无条目 ④ 到期 followup（接口预留）。不读聊天内容、不猜承诺。
- **调度会话豁免**：当前关联 DAG 未全部完成或关联无法核实时不巡检、不催办；同项目尚未终结的旧 DAG 也可能被接手，保守豁免。
- **自检清单注入**：有欠账时经 `/api/scheduling-sessions/:id/messages` 直达会话，消息列机器证据（分支/提交/PR 号/路径）
  与逐项自愈步骤（补 push / 回收 worktree / 补台账）。工程类问题按 §4.10 自行处理，不请示；只有需要主人决定的
  产品、资金、隐私、对外影响事项才升级。
- **汇报口径（只写转录，不推送）**：被唤醒会话处理完，回复一段 `【收口汇报】` 开头的汇报，逐项写「已处理（做了什么）」
  或「不需要处理（原因）」。这段按 `closeout` 角色写进会话转录，不触发「会话新回复」推送、不另发通知；
  其余普通回复照旧推送。每次汇报先列会话主任务状态和证据或未完成缺口；主线未完成、待核实或缺失时不得提议关闭。
- **催办与升级**：同一事项最多催 2 次（间隔 `RENUDGE_INTERVAL_MS`，10 分钟）；事项键带状态（如分支头提交），
  状态一变即新事项、可再催。催满 2 次仍未收口，投 `session.closeout.escalate` 升级事件，由调度会话按现有卡片机制
  向主人发升级卡（卡片写清是什么事、影响、需要主人做什么，并附机器证据）。已升级或催办间隔内不重复催；
  重启后催办计数与忙闲基线落盘，不重催。
- **边界**：巡检失败只记日志、退出码 0、下轮重试，不阻塞控制台主流程；升级卡只走既有卡片通道，
  扫描器不直接造卡、不扩权。

## 19. PR 审阅链回传、作者归属与版本自检（2026-12-15，#1058 / #778）

背景：#1058 实证两类漏回传根因：① 确认卡续跑（`card.answered`，`subject` 为空）的审阅 run（如 run 11061/11067，其中 11067 输出 `MERGED: #15`）无法通过 `prNumberFromSubject` 匹配 PR 被静默跳过；② run 11055（`subject=pr-15`、`APPROVE-PENDING-CONFIRM`）在 v1.9.8 巡检中路由本身正常，但审计扫描把调度轮 worker 会话误记成作者并生成无 repo 重复条目 `#<branch>` 覆盖了正确会话，导致唤醒返回 404（巡检 run 11063/11071 输出：`已登记 PR #15（会话 af36a02c）`、`回传失败：调度会话不存在`），`reported` 未落盘。另巡检规则仍指向旧发行版（如 v1.9.8）存在版本漂移隐患，因此增加启动版本自检。

- **run → PR 追溯（`src/pr-review-sweep.mjs` `resolveRunPr`）**：回传与自愈统一按以下顺序解析 run 所属 PR（供后续返工/定时复查节点复用）：① `run.events[]` 的 `subject`、事件 ID（`console:pr-review:` / `console:pr-rework:`）、`detail` 与 `summary`；② `card.answered` 关联卡片（按 `answer_event` / `cardId` 查卡片的 `events`、`run_id`、`about`、`title`、`text`）；③ 父 run / 续跑 session 链；④ `worker/runs/<runId>-<attempt>/context.json`（含 `events`、`answers`、`decided`、`open`、`timers`、`waiting`）；⑤ `MERGED: #<n>` 首行兜底。对应不到 PR 的审阅/返工规则 run 跳过并写明原因。
- **结论回传与调度会话投递收窄（2026-12-24 修正版方案 1，替代原调度会话聊天回落口径）**：普通作者会话（非 `kind: 'scheduling'`）回传保持原样：`MERGED`、`needs-owner`、`CHANGES`、`BLOCKED` 等均叫醒登记时的作者会话（保留 2.5.0 门检依赖的审阅跟踪回传契约），瞬时/不可用失败按原重试语义处理。凡目标是调度会话（含 worker `parentSession` 归并结果）或作者会话缺失/已关闭/不可续接时，**一律不再向任何既有调度会话发送聊天消息，也不回落到其他活跃调度会话**：`merged`、普通 `changes`、`needs-owner`（仅靠审阅 worker 既有 Hub 确认卡片）、`unparsed`、`rework-empty` 只写 `reported` 与 `channel=skipped` 审计结案、不写唤醒评论标记；仅 `blocked`（含 3 轮耗尽）、`over-limit-changes`、`review-stuck`、`merge-stuck` 且没有可用普通作者会话时，投 `pr-review-wake-<PR号>` 独立 Hub `scheduling.message` 任务事件接力（同一 `eventId` 幂等去重，重试与空路由重投机制不变）。
- **CHANGES findings 回传兜底（#778）**：审阅提示词模板（`src/pr-review-chain.mjs`、`src/pr-review-wiring.mjs`）均要求先写 PR 评论再释放占位并输出 `VERDICT: CHANGES`；回传作者会话文案与投出的返工事件 `detail` 同时附带审阅轮输出正文中的 `findingsSummary`（截断至 1200 字），防止旧提示词或未写评论路径导致 findings 丢失。
- **作者归属与无 repo 去重**：从调度轮登记的 PR（`scripts/pr-review-register.mjs` 与审计扫描共用 `resolveAuthorSession`）将调度轮临时 worker 会话解析为控制台调度会话 ID，不再将 worker 会话记成作者；审计扫描、CLI 登记与外部表合并（`mergeExternalTables` / `dedupeTrackedPrs`）统一归并无 repo 的 `#<branch>` 重复条目。
- **DAG 节点 PR 归属去重**：根 run 非终态（非 `done`/`cancelled`/`abandoned`）且命中 `publish.nodes` / `nodes` 自身分支或 `prUrl` 的 PR 归 DAG 节点审阅负责；PR 独立审阅链不再重复登记 `gh pr create` 审计项，也不再对 `state.prs` 中已跟踪的同节点 PR 触发回传、返工、唤醒、自愈重投或补合并事件。DAG 终结后仍未合并/关闭的节点 PR 自动回落独立 PR 审阅链。补丁修复 PR（非节点分支）与仅出现在 `dagRun.prs` 关联列表的非节点 PR 不受此排除影响。`dagRunMatchesPr` 原有的作者归属解析口径不变。
- **启动版本自检（`checkSweepVersion`）**：`scripts/pr-review-sweep.mjs` 启动时比对自身 `package.json` 版本与运行目录当前发行版（`releases/current`、`current`、`console`、`releases/*` 或控制面规则指向版本）；不一致时在 `--json` 输出（`versionCheck` / `warnings`）与错误日志里明确告警，不自动改写真实 `rules.json`。

## 20. PR 返工/审阅复查约束、超限复审与审阅僵死活性判定（2026-12-15，#1055 / #823）

背景：#1055 现场中，PR 达 `MAX_REVIEW_ROUNDS`（3 轮）`CHANGES` 后，返工 `timer.due` 轮在复查里修复并推送提交、输出 `REWORK-DONE: 1`，随后连续 7 次空查均报 `REWORK-DONE: 0` 并在回执自设 `later`，中台空转 3.5 小时无人复审；另 #823 中 `STUCK_REVIEW_MS` 固定 20 分钟且只看接单时长，导致仍在跑全量单测与浏览器回归套件的正常审阅被误判僵死取消。

- **返工/审阅规则禁止自设定时复查（沿用调度轮剥离口径）**：
  - 规则生成器（`src/pr-review-chain.mjs` `generatedPrRules`）与 `src/console-acp-worker.mjs` 在 `PR独立审阅`、`PR返工` 及其 `·<项目>` / `·pr-tier-<档>` 变体提示词中明确禁止在回执自设 `timers` / `later` 定时复查闹钟（PR 审阅与返工闭环由控制台 0 Token 巡检事件驱动）。
  - `src/console-acp-worker.mjs` 对 PR 审阅/返工轮（含对应事件类型及 `timer.due` / `card.answered` 续跑）沿用 `stripSchedulingTimersFromReceipt` 自动剥离 `timers` 与非 `cancel: true` 的 `later` 条目，同时保留 `cancel: true` 与合法 `events` / `ask` / `resolve`。
  - 返工轮输出 `REWORK-DONE: 0` 且 PR 真实 head 未前进时，巡检不触发复审，对同一 head 最多通知一次项目调度会话（不形成空查循环）。
- **超限复审口径（达 `MAX_REVIEW_ROUNDS` 后）**：
  - PR 达轮次上限并产出 `CHANGES` 后，若后续 PR 真实 head 相对最后一次审阅的 head 前进，或作者侧任一返工轮（含 `timer.due` 定时复查轮，经 `resolveRunPr` 追溯关联 PR）报 `REWORK-DONE: n>0`，巡检发起一次「超限复审」审阅事件（`detail.overLimit=true`，事件 ID 按真实 head 幂等，同一 head 不重复派审）。
  - 若超限复审结果仍为 `VERDICT: CHANGES`，巡检将结论与 `findingsSummary` 交给项目调度会话，并标记停止自动循环（不再自动派返工或后续超限复审）；若超限复审通过合并（`MERGED`）或 `CLEAN`，按既有终态/合并宽限路径收敛。
- **真实 `reviewHead` 待补与重试**：
  - 返工完成与自愈路径不再使用 `rework-<runId>` 占位，也不再在查不到真实 head 时将既有 `reviewHead` 置空。
  - 查 PR / 真实 head 失败时记入错误、保留 `reviewHeadPending: true` 且不派审（返工 run 不写 `reported`），下一轮取到真实 head 后清除待补标记，并与最后审阅 head 比较决定是否复审。
- **唤醒回落兜底**：目标作者会话不存在、已关闭或不可续接时，依次回落至 PR 所属 DAG 的 `authorizationBasis.sessionId` → 同项目活跃调度会话 → 若均不可用则发一次 run 级 `scheduling.message` 事件并保留不可用原因。
- **审阅僵死活性判定（#823）**：
  - 审阅僵死默认阈值放宽至 `DEFAULT_STUCK_REVIEW_MS = 45` 分钟（覆盖全量单测、浏览器回归套件与 CI 核验耗时），支持 `PR_REVIEW_STUCK_MS` 环境变量覆盖；静默窗口 `DEFAULT_REVIEW_SILENCE_MS = 15` 分钟（与 `dag-stall` `WORKER_ACTIVITY_WINDOW_MS` 一致），支持 `PR_REVIEW_SILENCE_MS` 覆盖。
  - 接单超过阈值后，不再仅凭时长取消，须同时满足「Hub run 无心跳且 `worker/runs/<runId>-<attempt>/` 无输出增长超过静默窗」或「worker 进程 PID 已不存在」才执行取消、释放占位与重投；连续僵死重试上限（2 次）与升级唤醒文案维持不变。

## 21. 调度会话受控取消 DAG run（2026-12-30，主人授权）

主人授权调度会话自行取消**其负责项目**的 DAG run，单次取消不再向主人询问；授权只免逐次确认，不移除主体归属核验、审计与控制台既有取消状态机。现场拒绝点：调度会话权限矩阵本就禁止任意 shell / curl / URL 网络请求，自写 HTTP 调用取消必然被拒；用户截图中的具体操作仍未从审计中确证，不据此虚构其它根因。

- **入口 1：回执 `sched.command` 事件 `action: "dag.cancel"`**，`subject` 必须是 `scheduling:<session-id>`，`params` 仅 `runId`。由 `scripts/sched-action.mjs` 的 `dagCancel` 处理：会话须为同项目、活动中的调度会话，目标须为 root run，且为 `publish.authorizationBasis.sessionId` 沿可信同项目续跑链解析出的当前会话，随后只调用固定端点 `POST /api/dag-runs/<runId>/cancel`（`src/sched-action.mjs` 的 `cancelEndpoint` 构造，runId 经 `[A-Za-z0-9_-]{1,128}` 白名单）。`dag.cancel` 不进入 `src/sched-action.mjs` 的 `ACTION_TYPES`。
- **入口 2：`autoloop-hub` MCP 工具 `dag_cancel`**（参数仅 `runId` 与可选 `reason`，其它字段一律拒绝）。会话身份只认宿主注入的可信绑定（进程内 `deps.session` 或子进程环境变量 `AGENT_AUTOLOOP_SCHEDULING_SESSION=scheduling:<id>`）；无绑定时 `tools/list` 不广告、直接调用 fail closed。`buildHubMcpServer` 在调度会话启动时绑定控制台会话 ID，Hub 调度 worker 的新建和热续跑均绑定已核验的父调度会话 ID，不使用底层 ACP 线程 ID 或普通 worker ID；无可信父会话时不广告取消工具。归属校验与入口 1 复用同项目续跑链口径。权限矩阵仍仅对调度会话放行 `autoloop-hub.dag_cancel` 且 runId 合法，否则 deny。
- **失败口径**：跨项目、非 root run、会话不存在或非活动、归属无法证明、runId 非法一律拒绝且不触达控制台。重复取消幂等：MCP 入口以 `<home>/mcp-dag-cancel/<runId>.json` 台账跨进程去重（进程重启后仍命中，不重复 POST），同进程并发共用一次请求；超时、连接失败（可重试）与非 2xx（永久）都不报成功，台账记 `failed`，下次调用重新走归属校验。取消中/已取消状态以控制台状态机为准。

## 22. 结构化验证失败分流、瞬态超时完整复跑与上下文/缓存纪律（2027-01-01，#1590）

- **结构化优先失败分流（`src/dag-approach.mjs` `classifyFailure`）**：验证失败归类优先依据结构化字段（`timedOut`、`signal`、`exitCode`、`receiptDiag`），仅在结构化信号不足时才回落文本扫描；文本回落规则必须排除单测断言失败行（如 `Expected 200 !== 401`）与测试名称/堆栈噪声（如 `context window limit`），防止误判 `auth` 或误触发 `capability_gap` 升档。结构化瞬态字段（`verifyResult`/`timedOut`/`signal`/`exitCode`）在控制器分流与 `src/dag-stall.mjs` 失败签名归一（stall 汇总/唤醒/连续同错判断）之间端到端透传，不得中途丢失；瞬态超时/信号终止在 stall 侧归一为与 tail 文本噪声无关的稳定 `verify:transient:*` 签名，不被普通文本误导、不误归为无关错误。
- **分档底线不变**：完整保留 `src/dag-tier.mjs` 的敏感/审阅 `heavy` 底线，以及「仅 `capability_gap` 允许升档且封顶 `heavy`、永不自动进 `xhigh`」契约；任何失败分流改动不得放松。
- **瞬态超时单次无模型完整复跑（`src/dag-controller.mjs`）**：`verify-failed` 在消耗模型重试/换打法前，若验证回执明确为瞬态超时或信号终止（`timedOut === true || Boolean(signal)`，严格口径、不扩大到普通 `exitCode`），必须在**同一提交**上自动执行**至多 1 次目标验证档的完整复跑**（同验证档、同 commit、同参数）并写入 `verifyRerun` 复跑轨迹（commit、reason、rerunCount、首跑/复跑退出码与时间）；**严禁用单文件测试通过替代整档通过**。复跑通过直接放行且不消耗模型重试；仍失败则如实收口轨迹（`ok:false`）并交回正常模型重试/换打法流程，同 commit 永不循环复跑。复跑启动前先落盘启动标记，控制器在复跑进行中重启时不再启动，按复跑中断（`interrupted:true`、`ok:false`）交回同一流程。分流只使用本次 run 自己那次验证的结构化结果，上一轮遗留的超时信息不得影响后续失败归类。
- **严禁空 ping 保活提示词缓存**：不得为保活提示词缓存发送空请求、心跳或空对话内容的保活提示词；缓存保温只能靠真实工作轮次在 5 分钟 TTL 内自然衔接，禁止制造无信息量流量。
- **冷交接元数据边界**：跨轮/冷交接只记录轻量字节数与元数据观测（文件大小、行数、路径、校验和等），不得把大块实现正文塞入交接材料，也不得靠无实证前缀重排虚构缓存收益。

## 23. 工作会话时长上限与长活派发前核对（2027-01-01，AI视频工作区 ep1 实案）

背景：调度器对每个工作会话有默认上限——`app/worker/worker.ts` 的 `TIMEOUT_MINUTES = 180`，到点即按「超过 N 分钟还没结束，已停止」强行结束（`:345` `const limit = (entry.job.agent.timeout ?? TIMEOUT_MINUTES) * 60_000;`）。唯一的覆盖入口是**执行者级** `timeout`（单位分钟，`rules.json` 的 `agents.<name>.timeout`；规则本身没有该字段）。2027-01-01 本机 Colab 看门狗 3 次停机里 2 次由此诱发：worker 跑满 180 分钟被掐死 → 心跳停 180 秒 → 看门狗按 `heartbeat_idle_timeout` 停 Colab、结算 CU。看门狗按设计工作（`OpenMontage/tools/_colab_h3/watchdog.py` 的 `heartbeat_timeout_s=180`、`hard_deadline`、`job_cu_cap` 三条触发都是止损），不改；要改的只是派发侧的时长核对。

- **派发前必查（调度会话，建 DAG 计划或派长活时）**：先算这一轮的预计单会话时长（单件耗时 × 本轮件数 + 余量），再查目标规则 `to` 指向的执行者有没有 `timeout`；不够就别派。
  - 触发清单：驱动远端长作业（Colab / 生成式视频等）、整片渲染与合成、全量测试套件、批量配音与转写。
  - 阈值：预计 > 120 分钟（默认上限 180 分钟的三分之二）必须换带 `timeout` 的执行者；预计超过现有 `timeout` 必须拆轮（每轮计划量 ≤ timeout 的三分之二）。
- **配置方式（零代码）**：在 `rules.json` 复制一份执行者并加 `timeout`（分钟），把该规则 `to` 指向它。现成样例：`coord-acp-codex-full-tier-heavy-long`（`timeout: 420`），目前只被 `DAG·AI视频工作区·dev·heavy` 一条规则引用；全机 1080 条规则 / 70 个执行者里只有这一个带 `timeout`，其余都是 180 分钟默认。
- **不一次放开**：不给全部 heavy 执行者加 `timeout`——长会话会让跑飞的重活多占槽位与额度；按规则、按需一条一条加。
- **心跳超时不是看门狗的问题**：看门狗看到的是「跑作业的本机房进程 180 秒没报活」；处置方向是回头查上游 worker 为什么没了（会话时长、被掐、崩溃），不是放宽阈值。
- **配套要求**：长活流水线必须按件落盘进度（样例：`projects/H02-jerusalem-ep1/reviews/shots_state.json` 每镜一存），会话被掐只损当前一件、可断点续跑，不整批重来——这样即使估错时长，损失也有上界。

- **2027-01-02 补：换打法路由同样要带 `timeout`**：`DAG·AI视频工作区·dev·heavy` 已指向 420 分钟的长会话执行者，但节点换打法后走的是 `DAG·换打法·dag.ai.dev.heavy.via-f0d485f4e88411eb`，当时仍指向无 `timeout` 的 `coord-acp-antigravity-tier-heavy`（默认 180 分钟）；2027-01-02 这一轮该节点实跑 141 分钟（23:01Z→01:22Z）后交 `waiting`。已新建 `coord-acp-antigravity-tier-heavy-long`（复制自 `coord-acp-antigravity-tier-heavy`，`timeout: 420`），把该换打法规则 `to` 指过去（改前备份 `rules.json.bak-selfheal-antigravity-heavy-long-20270102-092751`）。核对口径：同一项目的 dev / 换打法 两类规则都要查，不能只看 `dev.heavy` 一条；改完用 Hub `list_rules` 确认 `agent` 已变（Hub 每次现读 `rules.json`，无需重启）；实案：改完 11 秒后主人回答卡片 867，复活出的 `dagrun-mydqskrc-11196625`（gen2 att3，hub run 107528）派发目标立刻变成 `coord-acp-antigravity-tier-heavy-long`，`worker/runs/107528-1/entry.json` 里 `timeout: 420` 生效。

## 24. gated 审片节点被「上游已 accepted 的成品」卡死（2027-01-02，AI视频工作区 ep1-v2 实案）

背景：`dagrun-myaueqc2-7e1d3d7c` 的审片节点 `full-review-v2` 连跑 6 个 attempt（gen1 antigravity×3，满 3 次换打法 → gen2 claude×3）全部 `outcome:failed`、`failureCategory=approach`，随后转 `gated`（`gateReason=outcome:failed`）。审片报告 `verdict=rework_required`、p0=0 **p1=6** p2=3 p3=4，6 条 P1 全部 `upstream_node=generate-and-review-shots-v2`（已 `accepted`、PR #83 已合）——即「审片不放行，但需要改的东西在上游的已验收节点里」。

**为什么此时无路可走（三项机制事实，先核过再动手）**

- **accepted 节点不可重开**：`src/dag-controller.mjs:172-178` 的 `REVIVE_REASONS` 只给 `blocked/gated/waiting/dev` 配 reason，`accepted` 无任何合法 reason（`reviveNode` 抛 `REVIVE_REASON_REQUIRED`）；`src/sched-action.mjs:15` 的 `ACTION_TYPES` 只有 `dag.revive/dag.create/run_rule/pause_rule/delegate`，没有 `dag.reopen`；§20 的「整合审阅返工补丁」口径（`dag.register_patch` + rework worktree）只适用 `integration_review:true` 的节点，不带此标记的审片节点套不上。
- **对 gated 审片节点 revive 是空转**：gated 的合法 reason 只有 `gated-resolved` / `change-approach`，两者都是「新 generation 再跑一遍同一审片」，输入（同一份成片）没变就只会得到同一结论；本轮 6 次 attempt 已经跨平台复读过 6 遍同一结论。
- **计划里没有回镜头的边**：plan `docs/dag-plans/2026-12-31-jerusalem-ep1-v2.json` 的 9 个节点是单向链，没有「审片打回→重做镜头」的返工边；v1 的先例是主人另确认一条返工 DAG 计划（`docs/dag-plans/2026-12-30-jerusalem-ep1-rework.json`）。调度会话不能自己 dag.create。

**处置口径（gated 审片类节点唤后）**

1. **先核实审片证据是不是真的**：逐条读 P1，确认是具体可复现的画面问题（镜头号 + 事实依据），不是模板套话或误判；是误判就按 §13.1 处理并 revive `gated-resolved`。
2. **确认为真且要改的是上游 accepted 产出**：不要 revive（空转烧 attempt 与额度）、不要改审片报告数字过门、不要把已 accepted 的交付当没问题。算出「重做什么、走哪些通道、要多少额度」和「本集 cap 余量」的缺口。
3. **缺口跨财务门 → 发 ask 卡**（六类门里的「财务」+「换打法满 3 次仍失败」）：写给主人看的话=30 镜几过几退、最要紧的一条是什么（例：SH20 把耶路撒冷画成城门起火，违「前 701 年耶路撒冷幸存」史实与旁白）、剩余额度不够重做；选项=追加额度全量重做 / 只重做最要紧的 / 按现状收片。`about` 里留：6 镜 P1 明细与通道（哪几镜 local_3d 不花钱、哪几镜走 vids/h3 各几秒几 CU）、本集余量与账户月池余量、allowed 的 sched.command 只有 `dag.revive/run_rule/pause_rule`（不能 dag.create，返工链要主人确认计划）。
4. **同轮把不花钱的 P2 修掉推 main**（脚本误杀、审批记账），让主人一旦批额度，返工链的预验收就是干净的。
5. **别把 rework_required 的新报告留在未推的槽位分支上**：本轮 `full-review-v2` 的槽位分支 `feat/dag-dagrun-myaueqc2-7e1d3d7c-full-review-v2`（3 个未推提交）承载着新报告，而 `origin/main` 上 `qa/full_review_report.json` 仍是旧的 `verdict=passed` 版——主人答卡前不要合该分支，也不要在报告里引用 main 上的旧 verdict。

**2027-01-02 实案数字**（AI视频工作区 ep1-v2，root `dagrun-myaueqc2-7e1d3d7c`）

- 审片：30 镜 24 过 / 6 退回 = SH04（local_3d，低模沙盘）、SH25（local_3d，重复鼓包土丘）、SH13（vids）、SH20（h3）、SH22（h3）、SH23（h3）；另 P2 三条（verify 脚本 v1 同场单通道误杀、SH01 审批记账、远景现代建筑穿帮）与 P3 四条。
- 本集 cap 余量：vids 10s、h3_cu 4.33、colab_3d_cu 2.57、flow 55、cash 0（账户月池仍有余：vids 2500s/月已用约 292、colab 500CU 已用 36、flow 10000 已用 0——缺的是**本集上限**，靠 `owner_budget_extensions` 追加）。
- 同轮修掉的两条 P2：v2 `contract/shotlist.yaml`（`schema: 2`）同场混通道被 v1 单通道锁误杀 → `scripts/verify_jerusalem_series.py` 的 `_check_stage_artifacts` 只在 `sl_schema < 2` 才跑 chan_map 校验 + 回归测试 `tests/test_jerusalem_verify.py`（commit `0b6a8ab`）；`generation_manifest.json` 的 SH01 按卡 847 追加理由原文（已含「SH01 重提 3 秒」）补 `owner_approved_retry`（commit `0ddea15`）。
- 预验收脚本 `MAIN_WS` 硬编码主 checkout，核别的工作树必须传 `--workspace`，否则报 missing 16。

**gated 告警的频次与接续（2027-01-02 同日补，勿误判为死循环）**

- gated 节点的「卡住」告警由 `src/dag-stall.mjs:736` `findDagGated` 产出：以 `gateAt` 为起点过阈值（10 分钟）报一次，事件 id 含 `since`（`console:dag-stall:<runId>:<nodeId>:<gateAt>`），中台按 id 去重 → **同一 gateAt 只报一次，不是每轮重试的死循环**（与 `lastError/errorSince` 的 `findDagStalls` 不同，别把 gated 的一次性提醒当「控制器每轮自动重试没进展」）。告警正文里的「同一错误已连续出现 1 次」「重复原因（第 2 次）」是把上一轮 `dag-progress`（gated 迁移的进度事件）算进了同签名重复计数，不代表第二次告警。
- 接到 gated 告警时：先看 `context.open` 与 hub.db `cards` —— **同一阻塞已有 open 卡（或卡已 `decided`）就不要再发卡、不要 revive**；节点状态（state/gateAt/slot/todo）没变就核实后直接结束本轮，写「没事可做：…」即可，别为了「做点什么」去 revive 烧 attempt。
- **卡被主人答复后，接续不是靠 gated 节点自己**：答复事件会另起一条同一 lane（`scheduling:<会话id>`）的排队 run（本轮实例：卡 873 于 06:40:59.564Z 被答复，同一时刻生成 run 108112 queued，`answers` 由那一轮读入）。hits 同 lane 串行 → 正在跑的告警核实轮看到卡已 `decided` 时**不要抢做接续轮的事**（算额度、起草返工计划等），收尾让出即可。
