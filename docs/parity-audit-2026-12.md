# 双端内容/渲染差异审计（parity-audit，2026-12）

- 日期：2026-12-02 ｜ 计划：[docs/dag-plans/2026-12-02-parity-closeout.json](dag-plans/2026-12-02-parity-closeout.json) 节点 n1 parity-audit
- 设计基准：[docs/design/2026-12-02-parity-closeout-baseline/](design/2026-12-02-parity-closeout-baseline/)（对齐三原则 + App 独有功能保护清单 + 各 surface 基准）
- 审计对象：本仓库 `main` 基线 `e5f086b`（网页 `public/`、App `mobile/`、服务端投影 `src/`、测试 `test/`）
- 审计方式：静态代码走查（下钻到函数级）+ 既有双端 parity 测试盘点；**未做真机截图级像素比对**，像素/间距差异不在本清单内（见 §7）
- 本文只读事实与归属判定，不修改两端实现；施工分别归 n7–n10（详见 §5）

## 0. 结论摘要

1. **环等待指针（点名项①）已修好**：#471 已让两端（含 App 渲染器）对 `waiting/gated` 都画指针且措辞分家，`test/ring-waiting-pointer.test.mjs` 11 例守门。n7 只剩「清单余项」：**App 环缺扇区分隔线**（网页有），以及回归验证。
2. **网页附件（点名项②）真缺**：App 已有附件（≤4 个、图片预览、base64 上送）；网页无文件入口，且**服务端网页消息路由根本没透传 `attachments`**（`src/server.mjs:572`）——n8 只改 `public/` 做不出可用附件，必须扩范围到服务端。
3. **运行状态（点名项③）真缺**：同一条 `/api/state` 已返回 `turnStartedAt` 与 `activity`（工具调用标题），网页已渲染「Agent 正在响应 · 正在调用工具：… · 已运行 mm:ss」；App 的会话投影把这两个字段**整个丢掉**（`mobile/src/features/sessions/projections.mjs:52` 白名单无此二字段），页面也没有对应行——n9 的阻塞点在投影层，不在页面层。
4. **总览顺序（点名项④）不一致且不止顺序**：App 现为「今日用量 → 四类计数/最近 5 条 → 项目任务进度 → 最近动态」，网页为「四类计数 → 项目任务进度 → 四类概览 → 接下来待复查」；且两端**四类计数的第 4 格语义与取值源都不同**（网页是「需要您处理=开放卡片数」，App 是「待调度处理=失联/已停止 run 数」；网页用 Hub `totals` 聚合，App 用 `runs` 现算），App 总览还没有「接下来待复查」区块——n10 需同时整理顺序、计数口径与缺失区块。
5. **steer（点名项⑤）两端已是同口径**：默认发送都排队（`interrupt:false`），只有显式点「打断」才 `steer`；网页另有队列芯片「立即发送这条」、App 有「立即引导」。n8 的 steer 部分只需补守门测试，不要改行为。
6. **三个范围缺口**（按现计划 files 直接施工会做不成或做不全）：n8 缺 `src/server.mjs` 附件透传；n9 缺 `projections.mjs`/`views.mjs`；n10 缺 `pages.mjs`/`snapshot.mjs`/`shell.mjs`（及可选的 delegated 条目来源）；n7 补分隔线还缺 `mobile/app/www/styles.css` 与现有 parity 测试的断言反转。明细见 §5.6。

## 1. 对齐三原则（照抄设计基准，不改写）

1. **谁缺补谁**：一端缺失的能力/内容，向拥有端补齐；禁止以「对齐」为名回退任何一端已有功能。
2. **双端都有、仅渲染不同**：以网页版为准；仅当评估认定 App 体验明显更优时，**记录决策后**向 App 看齐（决策写入台账 `docs/fix-ledger.jsonl`）。
3. **同名内容取值同源且权威**：同一字段/计数/状态必须来自同一 API 字段与同一计算口径，权威源唯一，禁止两端各自推导。

权威源在本计划内的具体落点：节点状态文案/配色 = `public/dag-model.mjs`；DAG 环投影 = `src/dag-model.mjs`（复用前者）；四类计数 = Hub `/v1/state` 的 `totals`（网页现用）；会话运行状态 = `/api/state` 的 `turnStartedAt`/`activity`。

## 2. 差异清单

优先级：**P1** = 主人点名项或主流程；**P2** = 常见场景一致性；**P3** = 记录/观察，不拦本轮。

| ID | 现象（用户可见） | 网页现状 | App 现状 | 权威源 | 归属节点 | 验收口径 | 优先级 |
|---|---|---|---|---|---|---|---|
| D-01 | 网页项目进度环的扇区之间有分隔线（同波次虚线、跨波次实线），App 环完全光滑无分隔 | `public/progress-view.mjs:216-217,311-323` 画 `ring-divider node/wave`，样式在 `public/dag.css:55-57` | `mobile/app/www/pages/core.mjs:96-100,192` 只 append segs/innerTrack/innerArcs/pointers/labels，无分隔线；`mobile/app/www/styles.css` 无 `.ring-divider` 规则；`test/mobile-dag-ring-parity.test.mjs:292` 反断言「无节点分隔线」 | 三原则②（渲染差异以网页为准）。注意：`test/mobile-dag-ring-parity.test.mjs:301` 以「设计稿 v3」为由反断言不画分隔线，但该决策**未登记 `docs/fix-ledger.jsonl`**，且本次设计基准未提分隔线；按原则②默认以网页为准（补线），若认为 App 光滑更优，须由 n7 先把决策登记台账再豁免 | **n7 parity-ring** | 两端环分隔线口径一致：默认按网页补线（同位置、同波次虚线/跨波次实线）；若保留 App 无分隔，必须先有台账决策；测试同时断言该口径；`npm test` 绿 | P1 |
| D-02 | 等待节点（等待到期/等待人工决策）在环上没有位置指针；默认选中落到「未开始」 | #471 已修：`RING_WAITING_STATES` 含 `gated,waiting`，空心指针 + 措辞取状态标签 + `external` 进默认选中候选（`public/progress-view.mjs:170-180,289-309`） | #471 已同步（`mobile/src/features/dag-ring/progress.mjs:176-193`、`mobile/app/www/pages/core.mjs:41-51,152-172`） | `public/dag-model.mjs` 状态表 + #471 口径 | **n7**（回归验证，不重写） | `test/ring-waiting-pointer.test.mjs` 11 例绿；真 waiting 节点（如夜间错峰链）两端指针位置与措辞一致 | P1（已达成，n7 复核） |
| D-03 | 网页会话框不能发附件；App 可以 | 无 `<input type=file>`；`public/views.mjs:290-296` 只有 textarea+发送/打断；提交只发 `text`（`public/app.mjs:562`）；网页路由只透传 `interrupt`（`src/server.mjs:572`） | App 有附件：`mobile/app/www/pages/sessions.mjs:320-327,847-881`，随消息上送 `attachments`；服务端校验在 `src/session-attachments.mjs`（≤4 个、单个 5MB、合计 12MB、文本内联 1200 字） | 设计基准 §四「附件：网页版补齐（向 App 看齐），口径一致」；服务端校验为唯一权威 | **n8 parity-composer** | 网页可选文件、显示待发清单、可移除；发送后服务端落盘并注入提示词；超限/失败**可见可重试**且不清空原文；限制（4 个/5MB/12MB/accept 列表）与 App 一致；测试覆盖成功与超限失败 | P1 |
| D-04 | 网页点发送后要等接口回包才清空/上屏，慢时用户以为没发出而重复发 | `public/app.mjs:558-570`：`await api(...)` → 成功后才清空输入并 `refresh()`；失败只弹 notice，输入框原文保留（浏览器行为） | App 乐观上屏：点击即插入「发送中」气泡、清空输入，失败气泡保留原文并可「重试」（同一 `localId` 不重复入账）`mobile/app/www/pages/sessions.mjs:1253-1300`；单测 `test/mobile-composer-ux.test.mjs:36` | 设计基准 §四「两端乐观上屏，失败保留原文可重试（App 已实现，网页补齐）」 | **n8** | 网页点击发送/回车后**立即**出现「发送中」气泡并清空输入（不等回包）；失败回滚为可重试气泡且原文不丢；成功不重复入账；慢网/失败用例有测试 | P1 |
| D-05 | 空输入按回车：App 静默无操作；网页弹浏览器原生「请填写此字段」气泡 | `textarea.required=true`（`public/views.mjs:290`），Enter 走 `requestSubmit()`（`public/app.mjs:518-521`）→ 原生校验气泡 | `updateSend` 用 `canSend` 置灰；Enter 空输入直接 `return`，**不弹错**（`mobile/app/www/pages/sessions.mjs:1234,1238-1245`） | 设计基准 §四 interaction `empty-enter-noop`（明确要求「空输入回车静默」） | **n8** | 网页空输入回车/点击发送均无动作、无报错、无网络请求；测试断言无请求且无错误提示 | P1 |
| D-06 | steer 行为「各说各话」——实际两端都已是显式才 steer | 忙碌时默认发送进队列（服务端 `interrupt:false` 排队）；「打断」按钮 = 空文本 + `interrupt:true`（`public/app.mjs:372-376`）；队列芯片「立即发送这条」显式 steer（`public/views.mjs:266-270`） | 发送/回车均 `sendComposer(false)`；「打断」按钮仅在忙碌时显示、`sendComposer(true)`（`mobile/app/www/pages/sessions.mjs:798-801,1305-1311`）；队列「立即引导」`steerQueued`（同文件 834） | 设计基准 §四「显式点打断才 steer，默认排队」；服务端 `src/scheduling-session.mjs:850` 起 | **n8**（只补守门测试） | 默认发送不透传 `interrupt:true`；显式打断才透传；两端各有测试锁死「默认排队、显式 steer」；**不重写已对齐行为** | P1（已达成，n8 守门） |
| D-07 | App 会话页看不到「Agent 正在运行 / 已运行多久 / 正在调用什么工具」 | 网页渲染「Agent 正在响应 · <最近活动> · 已运行 mm:ss」（`public/views.mjs:228-233`），数据来自 `/api/state` 的 `turnStartedAt`/`activity`（`src/scheduling-session.mjs:212-236`；工具标题在 `activityOf`，同文件 251） | App 投影白名单不含 `activity`/`turnStartedAt`（`mobile/src/features/sessions/projections.mjs:63-95`），页面只有静态提示「当前正在执行：默认排队…」（`mobile/app/www/pages/sessions.mjs:798-800`）与流式气泡 | 同一 API 字段（`/api/state`），网页为展示基准 | **n9 parity-status** | App 会话页在 `busy` 时显示运行中指示 + 已运行时长（格式与网页同：`mm:ss`/`h:mm:ss`）+ 最近活动（工具调用显示「正在调用工具：<标题>」）；数据缺失时如实空态不编造；测试锁定字段来源 | P1 |
| D-08 | App 总览的区块顺序与网页不同，且没有「接下来待复查」 | 顺序：四类计数（summary）→ 项目任务进度 → 四类概览（各最近 5 条）→ 接下来的待复查（`public/index.html:30-37`） | 顺序：今日用量 → 任务概览（四类计数 + 5 条）→ 项目任务进度 → 最近动态（`mobile/app/www/pages/core.mjs:411-414,550-574`）；总览无待复查（只有管理后台 `mobile/app/www/pages/admin.mjs:108-116` 有） | 设计基准 §三（以网页为准）+ manifest `app-overview-order` interactions `section-order-parity/next-review` | **n10 parity-overview** | App 总览 DOM 顺序恰为「四类计数 → 项目任务进度 → 四类概览（各最近 5 条）→ 接下来待复查」；待复查空态如实；顺序有测试（按 section 顺序断言） | P1 |
| D-09 | 四类计数第 4 格：网页显示「需要您处理（开放卡片数）」，App 显示「待调度处理（失联/已停止 run 数）」 | `public/views.mjs:9-16` 第 4 格 = `view.openCards`，标签「需要您处理」 | `mobile/src/core/pages.mjs:57-72` 第 4 格 = `attention`（`unknown/cancelled` runs），标签「待调度处理」 | AGENTS.md §5 + 设计基准 §三：四类 = 正在运行/等待重试/今日完成/**待调度处理**；且「待调度处理 ≠ 待用户处理」 | **n10**（网页侧需同步，见 §5.6 R5） | 两端第 4 格都叫「待调度处理」，计数与「待调度处理」面板同源同值；「需要您处理」只在「待我处理」页/卡片区出现；测试锁标签与数值同源 | P1 |
| D-10 | 四类计数的取值源和公式两端不同，数字可能对不上 | 来自 Hub `snapshot.totals`：运行=`totals.running`；等待重试=`queued+retrying`；今日完成=`totals.doneToday`（`public/format.mjs:9-18`） | 来自 `/api/state.runs` 现算：运行=`state==='claimed'`；等待重试=`queued && attempts>0`；今日完成=本地当天 `finishedAt/createdAt`（`mobile/src/core/pages.mjs:58-60`） | 原则③：同一 API 字段、同一口径，权威唯一；本轮取 `/api/state` 的 `totals`（网页现用，Hub 聚合口径） | **n10** | 两端同数同标签；App 不再自行按 `runs` 推导四类计数；边界（排队 0 次尝试、跨零点、失联 run）用例两端结果一致 | P1 |
| D-11 | 网页总览有「接下来的待复查」，App 总览没有 | `public/index.html:37` + `renderTimers`（`public/views.mjs:23-25`）取 `/api/state.timers` | App 只在管理后台显示待复查（`mobile/app/www/pages/admin.mjs:108-116`，数据 `mobile/src/core/admin.mjs:120-123`），总览无 | 设计基准 §三第 4 段 + `app-overview-order.next-review` | **n10** | App 总览末尾有「接下来待复查」，与网页同字段（规则名/事项/到期时间）、同空态；无定时器时不隐藏区块、如实空态 | P1 |
| D-12 | 网页「待调度处理」面板含「退回调度待结论的卡片」「频限绕行中」条目，App 只有失联/已停止 run | `public/views.mjs:568-571` = `delegatedCardItems + detourItems + splitRunSections.needsAttention` | `mobile/src/core/pages.mjs:62` 仅 `unknown/cancelled` runs（`scheduler` 集合甚至未被页面渲染） | 原则①（谁缺补谁）+ 原则③（同源） | **n10**（P2；需扩范围，见 §5.6 R4） | App 待调度处理条目覆盖三类来源且字段与网页同值；同一事项两端条数与文案一致（可按窄屏折叠，但值同源） | P2 |
| D-13 | 四类概览每条的信息量：网页有状态/模型/计费等等，App 只列标题 | `renderRunSection` 行含 rule/status/agent/model/billing（`public/status-sections.mjs:78`） | App 只渲染 title 列表（`mobile/app/www/pages/core.mjs:554-567`） | 原则②（渲染以网页为准；信息量属「内容」） | **n10**（P2） | App 每条至少带状态与模型（窄屏可折叠细节），值与网页同源；缺数据如实「未上报」 | P2 |
| D-14 | App 独有「今日用量」行与「最近动态」区块，网页没有 | 无（Token/费用在四类计数「今日完成」注释里） | `mobile/app/www/pages/core.mjs:411,551,570-573` | 原则①保护既有功能；设计基准未列这两块 | **n10**（P3，保留不回退） | 两项保留；「最近动态」放在待复查之后（不打断基准四段顺序）；不要求网页补齐 | P3 |
| D-15 | 管理后台「最大会话数」双端都不能查看/修改（服务端已有只读值） | 管理后台无该项；`/api/admin/platform-models` 返回只读 `maxSessions`（`src/server.mjs:291-295`） | App 管理后台同样无该项（`mobile/app/www/pages/admin.mjs`、`mobile/src/core/admin.mjs`） | 设计基准 §六（双端可查看与修改、同源、1–12、默认 6） | **admin-max-sessions**（本计划 n?，非 n7–n10） | 双端可查看与修改；越界/非数拒绝并保留原值；保存即时对新建会话生效；两端同源 | P2（另节点施工，本清单只登记） |

## 3. 逐项说明（证据与判定依据）

### D-01 环分隔线（n7 唯一新增渲染项）

- 网页：`progressRing` 建 `dividers` 组，`index>0` 时画一条从色带内沿到外沿的线，`groupOrder` 变化时类名 `ring-divider wave`（实线 1.6px），否则 `ring-divider node`（虚线 2 3）；选中扇区时外沿跟着膨出。样式 `public/dag.css:55-57`。
- App：`buildProgressRing` 里没有任何分隔线组；`svg.append(segs, innerTrack, innerArcs, pointers, labels, percent, sub)`。`mobile/app/www/styles.css` 也没有 `.ring-divider*`。
- 历史：分隔线是网页 #124（`feat(console): 环上波次配色与节点名、连续分隔线…`）引入；App fix6 #345（`fix6-project-ring-web-parity`）当时选择「扇区铺满整圈、光滑相接、无分隔线」，并在 parity 测试里反断言（`:301` 注释称「设计稿 v3」）。台账 `docs/fix-ledger.jsonl` 的 fix6 条目只写「扇区环、节点标签、点选详情、费用条」对齐，**没有登记「App 不做分隔线」的决策**，所以该豁免证据链不完整。
- 判定：属原则②「双端都有、仅渲染不同」。两条合法路径：①（默认）以网页为准，n7 补分隔线并把 `test/mobile-dag-ring-parity.test.mjs:301` 的反断言改成同口径断言；② 若 n7 评估认为 App 光滑更优，先在 `docs/fix-ledger.jsonl` 登记 `type=decision`，再保留现状并让测试引用该决策。禁止无决策地维持两端不一致。**该测试文件与 App 样式表不在 n7 现有 files 内**（§5.6 R2）。

### D-02 等待指针与默认选中（已达成，n7 只做回归）

- #471 合并于 2026-12-02（commit 7f6bd2c），三端（网页/移动端视图模型/App 渲染器）同步：`RING_WAITING_STATES = {gated, waiting}`，指针位置 = 内圈弧填充末端，`waiting` 用空心样式，`title` 取状态标签（gated=等待人工决策、waiting=等待到期），默认选中候选在 blocked 之后、pending 之前补 `external`。
- 测试：`test/ring-waiting-pointer.test.mjs` 覆盖视图模型透传、指针模式/措辞、两端渲染同位置、默认选中优先级（11 例）。
- 判定：无新增差异；n7 验收 = 跑该测试 + 真 waiting 节点两端口径核对，**不得重写指针逻辑**。

### D-03 网页附件（n8 核心）

- App 现状：`input[type=file][multiple] accept="image/*,text/*,.md,.json,.mjs,.js,.ts,.css,.html,.csv,.yaml,.yml,.xml,.log,.pdf"`；客户端只限 4 个；文件读成 `{name,type,size,dataBase64}` 随 `sendMessage` 上送；图片在待发清单里直接预览；移除按钮。
- 服务端：`saveSessionAttachments` 校验 4 个/单个 5MB/合计 12MB/base64/文件名净化，落盘到运行目录 `session-attachments/<sessionId>/<uuid>/`；`attachmentPrompt` 注入绝对路径 + 文本附件前 1200 字；`MAX_ATTACHMENT_FILES` 等常量在 `src/session-attachments.mjs`。
- 网页缺口：UI 无入口；`submit` 只发 `text`；服务端网页路由 `src/server.mjs:572` 只把 `interrupt` 传给 `sessions.send`，**即使前端发 `attachments` 也会被忽略**。App 走的是 `/api/mobile/...` 路由（`src/mobile-write.mjs:484`），该路由透传 attachments。
- 判定：n8 必须同时改网页 UI、提交体、且**扩范围到 `src/server.mjs` 一行透传**；否则「网页补附件」是假完成。

### D-04 网页乐观上屏（n8 核心）

- 网页提交路径：`const result = await api(...)` → 成功才清空当前输入（且仅当值未被改动）→ `await refresh()` → notice。慢请求期间输入框仍显示原文，用户无法区分「已发出」与「没发出去」。
- App：`sendComposer` 先 `state.messages.push(autogrow.optimisticMessage(text, localId))`、清空输入、`deliver()` 里 `settleMessage(sending→sent/failed)`；失败气泡带 `localId` 供「重试」复用，不重复入账。
- 判定：n8 按 App 的 outbox 模型在网页实现（可简化为单条本地 pending 列表，不引入全局状态机）；失败必须回滚气泡并保留原文。

### D-05 空输入回车（n8 小项）

- 网页 `required` + `requestSubmit` → 浏览器原生校验提示（各浏览器文案不同，且会弹气泡）；App 空输入直接 return、按钮 disabled。
- 判定：n8 让网页空输入 Enter/点击都不发请求、不弹错（可保留按钮 disabled，更可直接 return）；与原「必填」语义不冲突——非空校验仍在服务端。

### D-06 steer 口径（已达成，n8 只做守门）

- 服务端 `send(id, text, {interrupt})`：`interrupt:false` 且忙碌 → 入队并返回 `queuedCount`；`interrupt:true` + 空文本 → 纯停止；`interrupt:true` + 文本 → 注入当前轮。
- 两端默认路径都不传 `interrupt:true`；「打断」按钮在忙碌时可见，走空文本 + interrupt；队列 steer 是独立显式入口。
- 判定：不存在「App 误 steer」；n8 补两端测试断言「默认发送 body 无 interrupt:true」，不改行为。若后续有人把默认发送改成 interrupt，测试应拦截。

### D-07 App 运行状态（n9 核心）

- 网页：`if (!closed && session.turnStartedAt)` 渲染 `agent-working`，文本 `Agent 正在响应{activity ? ' · '+activity : ''}` + `已运行 ${formatElapsed(turnStartedAt)}`；`activity` 由服务端从 ACP `tool_call/tool_call_update` 的 `title` 生成（`activityOf`），非 running 时服务端置空。
- App：`mobileSessionSummaries` 只放行 id/kind/title/prompt/liveText/messages/project/status/agent/model/platform/pendingPermissions/queue/busy 等，**没有 activity/turnStartedAt**；`buildComposerView` 只用 `respondingSince`（本地发送时刻）算轮询节奏，不产出可见文案；页面上忙碌时只有 `sendMode` 静态提示。
- 判定：n9 先在投影层放行两字段，再在会话详情渲染同款一行（`busy` 时）；`formatElapsed` 需与网页同格式（`mm:ss` / `h:mm:ss`），起点非法/未来 → 空串不编造；`activity` 为空时只显示「Agent 正在响应」。

### D-08/D-09/D-10/D-11/D-12/D-13/D-14 总览（n10）

- 网页 DOM 顺序（`public/index.html`）：`#summary`（四类计数）→ `#progress-title` 面板（项目任务进度 + 已归档）→ `#work-grid`（正在运行/等待重试/今日完成/待调度处理，各最近 5 条）→ `#timer-list`（接下来的待复查）。
- App DOM 顺序（`core.mjs:411-414` 的 `makeSection` 依次 append，`makeSection` 见 348-356）：今日用量 → 任务概览 → 项目任务进度 → 最近动态。
- 计数：网页 `formatState` 用 `snapshot.totals`（Hub 聚合）与 `snapshot.cards` 开放数；App `buildOverview` 用 `state.runs` 过滤。第 4 格语义因此完全不同（开放卡 vs 失联/停止 run）。
- 「待调度处理」面板：网页三类来源合并；App 仅 runs。
- 「最近动态」：App 取 `runs` 按时间前 5 条（`pages.mjs:181`），网页无对应区块。
- 判定：n10 施工顺序 = ①先统一四类计数口径到 `totals`（含第 4 格改「待调度处理」，网页 summary 同步改，见 R5）→ ②按基准重排 App 四段并补待复查 → ③（P2）待调度处理条目补 delegated/detour → ④（P2）概览行补状态/模型 → ⑤（P3）保留今日用量/最近动态，最近动态置于末尾。**顺序与取值的测试要断言 DOM 顺序与数值来源，不能只断言「区块存在」。**

### D-15 管理后台 maxSessions

- 服务端 `GET /api/admin/platform-models` 已带 `maxSessions` 只读值 + 校验告警；`SchedulingSessionManager` 已有上限实现（默认 6、1–12）。
- 两端管理后台均无该配置项；属新能力而非「双端漂移」，归 `admin-max-sessions` 节点；本清单只登记，避免 n7–n10 误接。

## 4. App 独有功能保护清单（零回退）

| # | 功能 | App 落地证据 | 回归测试 | 零回退验收方式 |
|---|---|---|---|---|
| 1 | 多控制台选择与切换（console-hub 注册表） | `mobile/app/www/pages/settings.mjs:163-210`（当前控制台区块、添加/切换/移除/改名）；`mobile/app/www/shell.mjs` 注册表与安全存储 | `test/mobile-console-hub.test.mjs` | 改动后该测试绿；网页不新增同类入口也不算回退（该功能是 App 端形态） |
| 2 | 会话/控制台改名 | `mobile/app/www/pages/settings.mjs:6,26,73,120-123`（就地改名、空/超长回退地址、名称优先作副标题） | `test/mobile-nomoto-rename.test.mjs` | 改名入口、保存、校验、持久化仍在；渲染标题优先级不变 |
| 3 | 语音输入（麦克风） | `mobile/src/features/voice-input/`（voice/console-transcribe/views）、`mobile/app/www/pages/voice.mjs`、`app.mjs` 的 `attachVoice` | `test/mobile-voice-input.test.mjs`、`test/mobile-native-speech.test.mjs` | 两处麦克风（会话框/新建会话）仍在；无录音能力时隐藏而非报错 |
| 4 | 推送通知与桌面角标 | `mobile/src/features/push-registration/`（token 登记）、`notifications/`（去重/合并/角标计算 `badgeCount`）、`mobile/src/features/tab-badge/`（Tab 角标） | `test/mobile-notify.test.mjs`、`test/mobile-native-notify.test.mjs`、`test/tab-badge.test.mjs`、`test/mobile-notify-prefs.test.mjs` | 角标计数与通知去重口径不变；token 刷新重传不变；本轮任何改动不得移除 `badgeKey` 逻辑 |
| 5 | 扫码绑定 | `mobile/app/www/scan.mjs`（相机生命周期/一次性载荷校验/兜底文案）、`vendor/qr-decoder`、设备页入口 | `test/mobile-qr-scan.test.mjs` | 扫码与手工粘贴双通道仍在；一次性码不落日志/存储 |

**共同守门建议**（n13 整合审阅执行）：上述 6 个测试文件 + `test/mobile-console-hub.test.mjs` 必须全绿；对 `mobile/src/features/{console-hub 相关,notifications,tab-badge,push-registration,voice-input}` 与 `mobile/app/www/pages/settings.mjs`、`scan.mjs` 做「本计划 diff 为零」检查（`git diff main...<branch> -- <paths>` 为空）。

## 5. n7–n10 施工单（按单施工，无遗漏）

### 5.1 n7 parity-ring

- 必做：D-01（按原则②定口径：默认 App 补分隔线；若判定光滑更优，先登记台账决策，再以测试引用决策）；D-02 回归（不重写指针）。
- 不要做：改指针判定/配色公式/默认选中（#471 已定）；改服务端环投影。
- 测试：`test/ring-waiting-pointer.test.mjs`（既有）+ 环 parity 测试（需反转「无分隔线」断言）；`npm test`。
- 明确产出：两端环在 waiting/gated/active 三态下：指针位置、措辞、默认选中、分隔线类别一致。

### 5.2 n8 parity-composer

- 必做：D-03（网页附件全链路）、D-04（乐观上屏）、D-05（空输入静默）；D-06 只加守门测试。
- 不要做：改 App composer 行为（已达标）；改服务端附件校验阈值（App 现口径即权威）；把附件做成第二套上传协议。
- 测试：网页 composer 行为测试（新/扩展）+ `test/mobile-composer-ux.test.mjs` 保持绿（App 侧不回归）；附件超限/失败用例；`npm run test:browser`（触及 public/ 交互）。

### 5.3 n9 parity-status

- 必做：D-07（投影放行 + 会话详情渲染 + 格式与网页一致 + 窄屏布局）。
- 不要做：改网页运行状态文案；用本地 `respondingSince` 冒充服务端 `turnStartedAt`。
- 测试：投影字段用例（activity/turnStartedAt 透传、缺失为空）+ 渲染用例（busy/idle、工具标题、时长格式）；`npm test`，触及 App 页面样式则补 `npm run test:browser`。

### 5.4 n10 parity-overview

- 必做：D-08（顺序 + 待复查）、D-09/D-10（第 4 格语义 + 统一 totals）、D-11（待复查区块）。
- 应做（P2）：D-12、D-13。
- 保留（P3）：D-14。
- 不要做：删「今日用量」「最近动态」；把项目任务进度环重写（已对齐）。
- 测试：DOM 顺序断言（四段顺序 + 待复查在末尾）+ 计数来源断言（totals 与页面数值一致）+ 空态断言；`npm test`，触及 App 页面补 browser 测试。

### 5.5 n13 integration-review（只读终验）

- 逐项核对本清单：P1 项全部有代码 + 测试；P2 项已做或登记后续；保护清单 5 项测试全绿；两端 `npm test` 基线绿 + `npm run test:browser` 双端回归。

### 5.6 范围缺口（需调度在派发前放宽 files，否则节点做不成）

| 编号 | 节点 | 缺的文件 | 为什么必须 | 建议 |
|---|---|---|---|---|
| R1 | n8 | `src/server.mjs` | 网页消息路由不透传 `attachments`（`:572`），前端做了也无效 | 放宽 n8 files 增加 `src/server.mjs` + 对应路由测试 |
| R2 | n7 | `mobile/app/www/styles.css`、`test/mobile-dag-ring-parity.test.mjs` | 分隔线需要 App 样式；现有 parity 测试反断言「无分隔线」必须改 | 放宽 n7 files 增加这两项 |
| R3 | n9 | `mobile/src/features/sessions/projections.mjs`、`mobile/src/features/sessions/views.mjs`、`mobile/app/www/styles.css` | 投影层丢字段是根因；状态行样式在 styles.css | 放宽 n9 files（至少 projections.mjs） |
| R4 | n10 | `mobile/src/core/pages.mjs`、`mobile/src/core/snapshot.mjs`、`mobile/app/www/shell.mjs`、`src/server.mjs`（delegated-cards 白名单）、`mobile/app/www/styles.css`；测试建议改 `test/mobile-core.test.mjs` | 四类计数/待复查/delegated 条目的数据装配都在 pages.mjs；delegated 不在移动端 API 允许列表 | 先做 P1 所需最小集（pages.mjs + core.mjs）；D-12 若本轮不做，单列后续节点并登记 |
| R5 | n10（或 n13 前） | `public/views.mjs`（或 `public/format.mjs`） | 网页 summary 第 4 格仍是「需要您处理=开放卡片数」，与 AGENTS §5/设计基准「待调度处理」不符；不改网页则两端无法同名同源 | 若确认按基准，放宽 n10 增加 `public/views.mjs`；若保留「需要您处理」，属产品口径变更，需先记录台账决策再改 App |

## 6. 已核对、无差异（避免重复施工）

| 项 | 结论 | 证据 |
|---|---|---|
| 环几何/扇区/标签/中心/选中膨出/内圈进度 | 同参数同画法 | 常量与 `arc()` 两端一致；`test/mobile-dag-ring-parity.test.mjs` 的串行/DAG 逐字段相等用例 |
| 环状态文案/配色 | 同源 | App `mobileSummary.ring.nodes[].statusLabel/statusKind` 由服务端 `src/dag-model.mjs` → `public/dag-model.mjs` 生成；移动端视图模型同公式 `segmentColor(kind,wave)` |
| 串行链环字段（费用条/执行者/模型/摘要） | 同内容 | `test/mobile-dag-ring-parity.test.mjs:146-189` |
| 已归档任务环（计数/摘要/展开） | 同内容 | 同上 226-249 |
| 打断语义（空文本 + interrupt） | 同源 | 网页 `public/app.mjs:372-376`；App `sendComposer`→`stopOnly()`；同一服务端 `send` |
| 队列管理（编辑/上移/下移/删除/清空） | 两端都有 | 网页 `public/views.mjs:242-288`；App `mobile/app/www/pages/sessions.mjs:820-845` |
| 会话搜索/类型筛选/归档展开 | 结构一致（抽查） | 网页 `public/app.mjs` 搜索与 kind tabs；App `sessions.mjs:92-143,207-233,651-690` |
| 附件服务端限制（4/5MB/12MB/文本 1200 字） | 单一权威 | `src/session-attachments.mjs`，两端共用 `sessions.send` |
| 项目进度卡「点扇区切详情」「查看运行详情」 | 同交互 | 两端 `onPick`/`onDagDetail`；parity 测试 205-226 |

## 7. 未覆盖与限制（如实登记）

1. **未做像素级比对**：字号、间距、断点、深色模式、超长标题换行等视觉细节不在本次结论内；需要时由 n13 用双端截图补，或单列节点。
2. **未跑真机**：推送角标、语音、扫码的保护清单结论来自代码与单测，不是真机复验（E2/E4 真机验收属 `badge-e2-e4` 节点，主人配合 10 分钟）。
3. **未穷举所有页面**：本轮覆盖总览、项目进度环、会话列表/详情、会话框、已归档、管理后台配置项；「执行轮次」「产物」「设备授权」「新建会话对话框」只做了结构抽查，未逐字段比对。
4. **运行目录数据未参与**：审计只读仓库代码与测试；线上 `state/` 的真实投影字段（如某 run 的 `mobileSummary` 缺字段）未逐一验证，实施节点应以真实响应补样本。
5. **open PR 未纳入**：审计时远端有 1 个与本计划无关的 open PR（#490 WorkBuddy runtime validation），未纳入；n13 合并前需复核。

## 8. 变更记录

- 2026-12-02：初版（n1 parity-audit，generation 1 / attempt 1）。覆盖主人点名 5 项（D-01/D-02、D-03、D-07、D-08~D-11、D-06）、保护清单 5 项、n7–n10 施工单与 5 处范围缺口。
