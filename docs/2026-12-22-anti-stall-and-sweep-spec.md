# 自动调度（NoMoTo）控制台可靠性与巡检瘦身改造 技术规格（Spec）

- 日期：2026-12-22
- 状态：已确认（与 PRD 同步定稿）
- 关联文档：PRD `docs/2026-12-22-anti-stall-and-sweep-prd.md`；设计主稿 `docs/2026-12-22-anti-stall-and-sweep-design.html`；DAG `docs/dag-plans/anti-stall-and-sweep.json`；设计基线 `docs/design/2026-12-22-anti-stall-and-sweep/design-manifest.json`
- 计划落盘目标：本仓库 `halfmoon82/multiagent-autoloop`；只拆通用能力，不改真实运行态业务规则。

## 1. 顶栏隔离与非协商边界（最高优先级）

1. 原型稿里橙色虚线框①只代表**抽屉面板内容**（一句话主线、勾选清单、已授权直推范围、需主人拍板边界、勾选/编辑交互）；所有顶栏、外层顶部行与工具行外观均为示意背景。
2. **禁止**为实现入口而修改网页或鸿蒙顶栏的高度/样式、顶部合一栏（如 57px 顶部行）、按钮顺序或文案重排、V7 会话分层结构，或改动 `.voice-mic` 等鸿蒙隐藏规则。上述归在途计划 Harmony V7（Epic #1288）的 `harmony-topbar-overview` / `harmony-session-layers` 节点。
3. UI 入口实现方式：基于开发时最新 `origin/main`（若 V7 已合并则基于 V7 结构）在现有会话工具行/操作按钮组/更多菜单中**追加**一个轻量入口按钮（文案形如 `主线 (n/N)`，硬卡点可带待拍板提示），不改原有元素；抽屉展开容器优先复用当时主干已有的抽屉/副栏/内联面板容器，不为本功能重写顶栏或会话骨架。渲染主体独立放在新模块 `public/mission-drawer.mjs`，`views.mjs`/`app.mjs`/`styles.css` 只做最小挂载追加。
4. 鸿蒙端维持零自建语音按钮；四端均无「持续推进开关」。

## 2. 复用现有模块（不新造平行账本/通道）

- 审阅链：`src/pr-review-sweep.mjs`（追踪表读写、权限审计自动登记补登、按规则查运行轮次）、`src/pr-review-chain.mjs`（审阅/返工结论回传与唤醒作者会话）、`scripts/pr-review-register.mjs`（CLI 登记逻辑）。直接送审同步记账与巡检补登**必须复用同一追踪表写入函数**，不新建第二份状态文件。
- Hub 调用：`src/hub.mjs` 的 `hubRequest` 与 `src/config.mjs` 的 `loadConsoleConfig(root)`；规则暂停/恢复沿用 `src/opt-chain-sweep.mjs` 已有的 `POST /v1/rules/<encodeURIComponent(name)>/resume` 模式（暂停对应 `/pause`）；规则名称 URL 编码。暂停状态核实复用 `readHubSnapshotState` / Hub 返回的 `pauses` 与 `rules[].paused` 字段（参考 `ensureSweepRuleResumed`）。
- 优化编排：规则名常量 `OPT_SWEEP_RULE_NAME`（`src/opt-chain.mjs`，值「优化编排巡检」），sweeper 在 `src/opt-chain-sweep.mjs`，默认规则生成在 `src/opt-chain-wiring.mjs`。已有 `ensureSweepRuleResumed()` 在 sweeper 内被调用——本次把恢复动作挂到首棒任务登记启动入口（设计挑战与源码体检首棒启动处，或确保 sweeper 被任何外部拉起时能发现新首棒并 resume；但验收以「平时无在途任务规则暂停、首棒登记启动后规则处于非暂停推进态、终态后自动暂停」为准），并在 sweeper 跑完一轮确认所有在途链进入终态后调用 Hub pause 规则。
- 会话收口：`saveSessionCloseoutSetting(config, value)` 在 `src/config.mjs`（被 `PUT /api/session-closeout-setting` 调用），扫描器 `src/session-closeout.mjs` 与 `scripts/session-closeout-scan.mjs`。

## 3. 后端行为规格（节点 1：review-tracking-and-sweep-slim）

### 3.1 合并单审阅单点记账与按单号查回
1. **同步记账**：控制台通过权限审计捕获普通会话 `gh pr create` 并直接投递审阅（以及任何不经过 CLI 的站内直接送审入口）时，投递同一轮内同步写入追踪表（未结案状态），字段至少含：仓库 `repo`、PR 号、当前分支头 `head`、作者会话 ID、本次审阅唯一事件/运行标识（事件单号或投递返回的 run/event ID，若 Hub 异步受理无即时 runId 则登记幂等投递标识并在下一轮立即关联首轮 runId）、轮次 `round`、创建时间。CLI `pr-review-register.mjs` 与直接送审走同一函数，重复触发幂等（同 PR+head 未结案不重复派审，沿用现有幂等口径）。
2. **定向查回**：巡检处理追踪表内未结案条目时：
   - 首选：按已登记的事件单号/关联 runId 定向读取该次审阅/返工 run 的状态与结论（Hub 单 run 查询接口或按 ID 集合过滤），不被其他高频任务运行记录挤掉；
   - 兜底：条目缺单号（历史遗留）或单号对应 run 尚未出现/确认卡续跑时，按该 PR 所在仓绑定的专属审阅/返工规则过滤查询最近 30 轮（规则维度过滤而非全机混合 60 条窗口），匹配同 PR 号与分支/head；
   - 结论回传与合并/返工唤醒沿用现有链路，按 `PR + head + 轮次/事件单号` 记录已处理标记防止同一结论重复唤醒作者会话；原有 45 分钟审阅僵死保护、合并宽限与重试纪律保持不变。

### 3.2 会话收口扫描开关联动（0 空跑 + 15 分钟）
- `saveSessionCloseoutSetting` 在成功写入本地开关后尝试同步 Hub 规则「会话收口扫描」：`enabled=false` 时调用 pause 暂停（规则不存在则忽略并记日志，不阻塞本地开关保存；Hub 暂时不可达时本地保存仍成功、错误写日志并待下次对账补偿）；`enabled=true` 时先确保规则 cron 为 `*/15 * * * *`（通过 Hub 规则更新接口最小修改该规则 `when`，不改动其他规则字段；若现有 Hub 客户端无改 cron 封装则在 `src/session-closeout.mjs` 用 `hubRequest` 实现最小 PUT/PATCH），然后调用 resume。
- 新增导出对账函数（如 `reconcileSessionCloseoutRule(config, deps?)`）放在 `src/session-closeout.mjs`，在 `src/server.mjs` 控制台启动完成 Hub 配置可用后异步调用一次（失败只记日志不影响启动）：按当前全局 `enabled` 对齐规则 paused 状态与 cron（开启时必须 `*/15 * * * *`，关闭时必须 paused）。`scripts/session-closeout-scan.mjs` 若被执行时全局开关为 false，也可直接返回空跑保护（不触发催办）。

### 3.3 优化编排巡检按需休眠
- 无在途（非终态）设计挑战与源码体检编排时，sweeper 完成本轮后自动暂停「优化编排巡检」规则（已暂停则幂等不重复调用）；有非终态在途链时确保规则恢复。
- 首棒启动（设计挑战启动、源码体检首棒启动、从失败断点续启新轮次）登记后立即确保规则非暂停（复用 `ensureSweepRuleResumed` 思路并暴露给启动方调用，或启动方直接调 `hubRequest` resume）。`opt-chain-wiring.mjs` 新建默认规则时与当前在途状态一致（无在途默认 paused，避免重启控制台又把闲置规则拉起）。

## 4. 主线数据、接口与回合末门检（节点 2：session-mission-and-turn-gate）

### 4.1 数据结构与接口
- 存储在会话运行记录 `record.mission` 并随会话存档持久化（重启/继续会话不丢）：
  ```json
  { "goal": "一句话主线", "items": [{ "id": "m1", "text": "子项", "done": false }], "authorizedScope": "已授权直推范围", "ownerBoundary": "需主人拍板边界", "updatedAt": "ISO" }
  ```
- 计数状态 `record.missionAutoContinue = { consecutiveCount: 0 }`（不进 PUT 可写体）。
- 校验上限：`goal` ≤500 字符字符串；`items` 为 ≤50 项数组，每项 `id`（非空字符串，≤64 字符，缺省生成）、`text`（1–300 字符）、`done`（布尔）；`authorizedScope`、`ownerBoundary` 各 ≤2000 字符字符串。PUT 为整体字段替换语义（省略的顶层字段保留原值），忽略额外字段，非法类型返回 400。
- 接口：
  - 会话公开序列化（`src/scheduling-session.mjs` 的公开会话映射 `toPublicSession`）增加 `mission` 字段（无则 `null`），各端轮询会话详情自然拿到最新数据。
  - `PUT /api/scheduling-sessions/:id/mission`（`src/server.mjs` 增加路由并复用既有 `checkWrite`、JSON body 大小限制；若 `src/session-permission.mjs` 有针对该前缀的显式路由/工具允许列表则同步最小放行）。返回 `200 { mission }`；未知会话 404。主人 UI 勾选某项时发送完整 `items` 数组更新该项 `done`。

### 4.2 每轮置顶注入
- 在 `src/scheduling-session.mjs` 组装发往底层模型的每轮用户输入处（普通新轮与自动续推轮同一入口），若 `record.mission` 存在则在正文前固定插入紧凑文本块：
  `【本会话主线目标卡 · 每轮固定置顶】主线：<goal>；进度：<done>/<total>（逐项列出 [x]/[ ] 文本）；已授权直推：<authorizedScope>；需主人拍板边界：<ownerBoundary>（勿越界，遇边界即停靠）。进度更新接口：PUT /api/scheduling-sessions/<本机 id>/mission。`
- 设计会话同样注入（三类会话都保留主线记忆）。

### 4.3 回合末本地门检（0 额外模型调用）
- 执行位置：本地 ACP 会话一轮回复正常完成、即将转入 idle 收尾的分支（在 `src/scheduling-session.mjs` 内，单测可直接驱动该判定函数）。**只读本地账本与状态，绝不调用模型**。
- 跳过条件（保持 idle 不动）：
  1. 会话 kind 为 `design`（设计会话永不自动驳回或续推）；
  2. 会话 `closing`/`closed`/`error` 或存在未决权限请求 `pendingPermissions`、未决产品决策卡（复用现有 `pendingDecisions`）；
  3. 硬卡点信号：本轮结尾明确在请求主人提供凭据/key、需真机人工操作、或明确询问产品/财务/隐私/对外影响取舍（保守匹配如 `缺少.{0,6}(凭据|密钥|key|token)`、`需要.{0,8}真机`、`【隐藏区互动】`、decisions 代码块等）；**凡不确定是否需主人拍板时一律停靠**；
  4. 已明确完成全部主线项且无未决事项。
- 计数重置：在消息入队/发起用户轮处，凡不是门检自身触发（内部标记 `gateAuto: true`）的主人新发言或真实外部异步回传/事件唤醒消息，均将 `consecutiveCount` 重置为 0。
- 判定顺序（每次最多触发一次原地续推）：
  - **A. 空口等通知**：当轮最终助手文本匹配等待话术（如 `/(等(后台|审阅|合并|远端)|跑完.{0,6}通知|等通知)/` 等），且核对本会话无在途已登记审阅追踪项（追踪表中该作者会话未结案项）、无在途外部唤醒事件登记、无已安排的定时复查任务 → 触发续推，提示语写明「未查到已登记异步回传却声称等待通知，请补齐真实回传登记或现在继续推进可执行步骤」。
  - **B. 客气反问续推**：未命中 A 时，若 `mission.items` 存在 `done=false` 项且 `authorizedScope` 非空（或该会话主线存在未完成的已授权项），且最终助手文本匹配客气收尾反问（如 `/(要不要(继续|现在)|需要我现在|是否继续下一步|要我继续|接下来需要我)/`）→ 触发续推，提示语写明「默认推进已授权未完主线（连续 X/3）」。
- 触发续推时：先检查 `consecutiveCount`：若已 ≥3，则向会话消息流追加一条带 `【回合末本地门检】` 前缀的安全停靠提示（说明已连续自动推进 3 轮仍停在未完成状态、等待主人查看或外部回传后重置），然后保持 idle 不再续推；否则 `consecutiveCount += 1`，向消息流写入一条带 `【回合末本地门检】` 前缀的提示消息（复用普通系统/提示消息写入方式，前端直接显示），并立即以该提示作为内部消息（标记 `gateAuto: true`）启动下一轮。
- 测试必须覆盖：设计会话零自动轮、无回传假等待被拦、有真实审阅追踪不误拦、硬卡点/未决权限/未决决策卡停靠、连续 3 轮后第 4 次不触发、主人新发言与外部回传分别重置计数、计数不调用任何模型。

### 4.4 主线 goal 自动归纳（主人消息驱动 + 低 Token 增量去抖）

- **触发来源白名单**：仅网页 `POST /api/scheduling-sessions/:id/messages`、设备端 `POST /api/mobile/sessions/:id/messages` 及两者的建会话首轮显式传 `ownerMessage: true`；内部排队项透传该标记并决定该轮 `ownerTurn`。调度台投递、Hub/worker 唤醒、审阅结论、门检 `gateAuto` 续跑等其余入口默认 `ownerMessage: false`，永不触发自动归纳；以 `user` 角色入档的非主人消息也不进归纳增量。
- **收尾去抖（更省档）**：在人类轮（`ownerTurn`）收尾时累积“上次 goal 增量片段”（脱敏、上限 6000 字）并进入去抖器；安静满 5 分钟且会话空闲时执行一次，或从首批增量标记起满 15 分钟（最长顺延兜底，空闲即跑）强制合并一次。归纳运行期间新增的人类轮再排下一次，已完成的归纳结果不因新消息到达而作废重跑。
- **独立一次性轻量归纳器**：复用 `titleCommandArgs` 同款轻量 CLI 参数（`--print --model <light> --tools '' --strict-mcp-config --disable-slash-commands --no-session-persistence --disable hooks`），独立进程执行，绝不向主会话发送归纳隐藏轮、不占用主会话状态或 `liveText`；单次超时 90 秒强杀；输出经 `parseMissionGoalOutput` 容错提取 `goal` 并脱敏。`PUT /mission { autoSummary: true }` 保留为手动/兼容触发入口（忙时排队到空闲执行，同增量内容 30 秒内缓存去重）。
- **关联 PR 与当前状态（代码核实、0 额外模型 Token）**：归纳任务从本地 `pr-review-chain-state.json` 取 `item.session === record.id` 的最近 ≤5 个 PR，经 `gh pr view`（只读、15s 超时，0 模型 Token）核实 `state/reviewDecision/CI`，失败退回本地跟踪状态；合并进 `mission.prs` 随 sidecar 持久化并注入每轮置顶主线卡与抽屉文案，同时作为事实段落喂给归纳器写准 `goal`；不触发归纳的会话不做 `gh` 调用。
- **只合并 `goal`（及代码核实的 `prs`）与失败可恢复**：自动归纳只更新 `goal`（保留 `items`、`authorizedScope`、`ownerBoundary` 及并发手动 `goal` 修改），失败写 `missionSummary: { status: 'error', error }` 并记一行脱敏 `console.warn`，下一条人类消息轮可再次触发。抽屉展开不再由前端自动发送 `autoSummary` 请求（避免开抽屉即烧模型 Token），移动端开着抽屉轮询同步服务端最新 `mission/missionSummary`；移动端手动保存请求带 30 秒 `AbortSignal.timeout`，防挂死 `saving` 锁。

## 5. 前端界面规格（节点 3：mission-drawer-ui-four-surfaces）

- 数据读取：直接用现有会话轮询拿到的 `session.mission` 与消息流中 `【回合末本地门检】` 提示消息，不另起高频轮询定时器。
- 入口：在 4 个界面的**现有**工具区追加 `主线 (done/total) ▾` 按钮（无 mission 时可显示 `主线 (0/0) ▾` 点击后允许主人手动创建/填写主线，或仅在有 mission 时显示入口——本稿规格定为：**有 mission 时显示并点开抽屉；无 mission 时也显示轻量入口，空抽屉提供一句话主线输入框让主人一键建立**），遵循第 1 节顶栏隔离约束。鸿蒙顶栏/工具区里按钮紧凑文字不破坏原有容器样式。
- 抽屉面板（与定稿稿一致）：
  - 一句话主线文本 + 「编辑主线」（就地输入框与保存按钮，调用 PUT）；
  - 可勾选列表（checkbox + 文本，done 项划线弱化；切换即调 PUT 提交完整 items）；
  - 两块边界说明卡（`✓ 已获授权可直接推进的范围`、`⚑ 需主人拍板的边界`；若文本带前缀符号不重复加）；
  - 硬卡点/提示态样式。
- 门检提示：消息流里已有 `【回合末本地门检】` 消息时，渲染为浅绿（安全续推/提示）或浅琥珀（停靠）的细条高亮样式；沿用 textContent/createElement 安全 DOM 构建（仓库禁止拼接不可信 HTML），定时重建列表页面在浏览器测试中按原子规则使用单个 `page.evaluate` 完成定位与点击。
- 浏览器测试新建 `test/browser-mission-drawer.spec.mjs` 并追加进 `package.json` `test:browser`：用临时数据目录与假 Hub 覆盖网页 4 态、安卓 `mobile/app/www` 渲染或入口（可在浏览器直接加载 App 页面或模块单测结合）、鸿蒙 `?shell=harmony` 在 `440x640`（outer）与 `850x601`（inner）下顶栏布局参数与改动前一致（不锁定 38px 具体像素，只断言本节点未改动顶栏高度/样式规则）且主线抽屉可开关勾选、鸿蒙无 `.voice-mic`、无持续推进开关文字按钮。

## 6. 已知上限与非目标

- 门检话术识别采用保守本地正则 + 结构化未决卡判断，不做 NLP 模型理解；拿不准时宁可停靠不空转。
- 本地规则修改（PUT cron/pause/resume）只作用于通用规则名「会话收口扫描」与 `OPT_SWEEP_RULE_NAME`；测试一律用假 Hub，不在测试或设计阶段触碰真实调度规则。
- 不处理健康服务「等待远端推送」与财富「飞书入站守护」两条私有运行态规则（按 PRD 第 8 节运维清单由主人手动处置）。
