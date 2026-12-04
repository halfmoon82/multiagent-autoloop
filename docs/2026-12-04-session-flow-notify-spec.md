# Spec：会话授权白名单、默认普通会话、审阅走调度链、通知随已读消失、收口巡检降噪

- PRD：docs/2026-12-04-session-flow-notify-prd.md（PR #598）
- 状态：已确认。四个设计面已于 2026-12-04 经主人确认（docs/design/2026-12-04-session-flow-notify-baseline/design-approval.json）；DAG 计划已落盘并登记 Epic #605、子 Issue #606–#614。
- 标记：`verified` 已读代码核实；`unverified` 要在对应节点开工第一步验证，结果写回本文件。

## 1. 现状核实（决定方案的事实）

| 事实 | 位置 | 状态 |
|---|---|---|
| 工作区外写入一律 `ask`，没有受信目录概念 | `src/session-permission.mjs` 的 `toolKind==='edit'` 分支 | verified |
| 新建会话类型：显式 kind 优先，否则 `classifySessionRequest(prompt)`；前端新建页也调 `/api/session-classify` 做推荐 | `src/server.mjs:697`、`src/session-classify.mjs`、`public/app.mjs:844`、`mobile/app/www/pages/sessions.mjs:1799` | verified |
| 续接会话沿用原会话 kind，不能换类型 | `src/scheduling-session.mjs` 的 `continueSession` | verified |
| 普通会话首轮提示由 `BRANCH_DISCIPLINE_PROMPT`、`ARTIFACT_OUTPUT_PROMPT`、乔哈里三块组成；其中「PRD 引导触发」只有模糊的「跨模块新能力」说法 | `src/scheduling-session.mjs:165`、`:751` | verified |
| 只有调度会话挂载 Hub MCP（`mcpServers`），普通会话传空数组 | `src/scheduling-session.mjs:718` | verified |
| 推送通知 `tag` 只是通知类型，不含会话 id；`data` 里有 `key`，其中会话回复的 key 含会话 id | `src/push-dispatch.mjs:114`、`mobile/src/features/notifications/contract.mjs:167` | verified |
| App 端 `AutoloopNotify.cancel(id)` 存在，但 `www/` 里没有任何调用点 | `mobile/app/native/.../AutoloopNotifyBridge.java:68` | verified |
| 收口扫描在会话 busy→idle 后立刻进入核查窗口（30 分钟），查整个仓库级痕迹，对所有类型会话生效 | `src/session-closeout.mjs` 的 `trackSessionTransitions`、`defaultCollect` | verified |
| 权限审计日志按会话记录每条 shell 命令（含 `gh pr create`、`git push`），可作为「这个会话留下了什么」的证据 | `permission-audit.jsonl` | verified |
| 调度会话与它派发的 DAG run 的对应关系在哪里记录 | — | unverified |
| HMS 系统推送在 App 被杀时展示的通知，App 能否按 tag 撤销 | — | unverified，需真机 |

## 2. 设计面与节点归属

| 设计面 | 节点 | 范围 |
|---|---|---|
| 受信写入目录 | trusted-write-paths | 权限矩阵增加受信目录 |
| 新建会话页 | session-type-first-turn | 去掉首句推荐，默认普通会话；首轮 S1 提示；升级为设计会话 |
| 审阅走调度链 | review-via-chain | 普通会话禁止自行派发审阅并等待；PR 创建后由控制台派发 |
| 通知随已读消失 | notify-clear-on-read | 推送 tag 带会话 id；App 已读/决策后撤销系统通知 |
| 收口巡检分流 | closeout-gating | 按会话类型豁免/限定；普通会话只查自己的事项；静默 30 分钟才催 |
| 收口后询问关闭 | closeout-ask-close | 汇报全部处理完后发「是否关闭会话」决策卡 |

## 3. 各节点方案

### trusted-write-paths
- 在 `decideByKind` 的 edit 分支：路径全部落在受信目录内按「受信目录内编辑」放行；其余工作区外写入仍 `ask`。
- 受信目录来自配置项 `trustedWritePaths`，默认两项：`~/Documents/knowledge-base`、`~/.claude/projects/*/memory`（按 `*` 匹配单层目录名）。**不含 `/tmp`**（PRD Q1）。
- 判定前对路径做 `realpath`，拒绝 `..` 穿越和指向受信目录外的符号链接；受信目录本身不存在时不放行（不为不存在的目录创建豁免）。
- 只放行 `edit`（写文件）。受信目录下的 shell 命令仍走原来的 execute 分析，不扩大。
- 适用普通会话与设计会话；调度会话仍只能写 `AGENT_AUTOLOOP_HOME/scripts`，不变。
- 验收：矩阵测试加三组——受信目录内写放行且审计无 `asked`；`..` 穿越与符号链接逃逸出卡；`/tmp` 仍出卡。

### session-type-first-turn（含界面）
- 服务端：`src/server.mjs:697` 缺省 kind 改为 `normal`，不再调用 `classifySessionRequest`。`/api/session-classify` 保留接口但不再被新建页调用；App 端同一入口 `src/mobile-write.mjs` 的 `/api/mobile/session-classify` 同样处理，现有测试 `test/session-classify-api.test.mjs`、`test/mobile-sessions.test.mjs`、`test/mobile-write-api.test.mjs` 里断言「返回 design/scheduling」的用例随之改写；`session-classify.mjs` 的关键词和 45 字规则删除，只留返回 `normal` 的最小实现，避免外部调用方崩溃。
- 提示词：把 `BRANCH_DISCIPLINE_PROMPT` 里模糊的「跨模块新能力」换成 S1 判断标准（五维 0–5 打分求和；总分 >15 且可并行节点 ≥3 且预计跨会话/跨天，三条都满足才建议开设计会话；拿不准不升级；主人说「走复杂流程」直接升级）。只在建议升级时输出 `S1：<总分>→建议设计会话（理由）`，日常请求不输出评分行。
- 升级路径：主人确认后新建设计会话，并把当前会话的摘要作为首轮上下文带过去。**设计会话新建成功后自动关闭原普通会话**（主人 2026-12-04 选定）：新建失败不关；原会话正在运行一轮时不打断，等该轮结束后再关；关闭走现有关闭接口，转录保留在归档，可从归档续接。`continueSession` 增加可选 `kind` 参数（默认沿用原类型）；换类型时按新类型注入规则（设计提示词、权限矩阵）。
- 界面：新建页去掉「推荐设计会话」文案，类型选择默认普通会话，手动选择始终优先。网页和 App 同口径。需要设计稿。
- 验收：不带 kind 新建恒为 `normal`；带 `kind=design` 仍生效；用 PRD 场景 B 的两个首句回放；升级后的设计会话带有设计提示词。

- 调度口令预选（2026-12-04 主人追加，方案二）：新建页（网页 `public/app.mjs` 与 App `mobile/app/www/pages/sessions.mjs`）在首轮输入变化时做本地的口令识别——命中「计划编号 + `docs/dag-plans/<planId>.json` 路径」或同时出现「派发计划 / 创建 DAG / 子 Issue / 调度会话」这类结构化指令时，把类型**预选**为 `scheduling` 并给一行说明；不自动创建、不自动发送；用户手动改选始终优先；识别不命中时保持默认普通会话。服务端缺省 kind 仍是 `normal`，不恢复关键词自动分类（`session-classify` 保持最小实现）。
- 补充验收：粘贴一段带计划编号与计划路径的派发口令 → 新建页类型被预选为「调度」且给出说明；同段文字手动改回普通会话后按普通会话创建；粘贴普通任务描述 → 仍默认普通会话；不出现设计会话被关键词误推荐。

### review-via-chain
- 核实第一步（`unverified`）：AGENTS.md 规定「PR 创建后自动派发独立 reviewer」，但执行者是调度会话；普通会话的 PR 是否会被派发，要先查调度链现有的 review 节点和 `scripts/review-claim.mjs` 能否复用，结果写回本节。
- 方案方向（按 PRD Q4 已确认的 (b)）：普通会话不自己派发审阅、不在会话里等结果；控制台在权限层看到该会话成功执行 `gh pr create` 后，登记一条「待审阅 PR」事件投给 Hub，由调度链按现有审阅规则派发 reviewer。
- 提示词：在普通会话首轮提示里加一句「开 PR 后不要自己派发审阅或等待结果，控制台会派发；结论出来后会回到本会话」。
- 范围边界：不给普通会话挂载 Hub MCP；不改审阅分级与合并授权口径。
- 验收：普通会话开 PR 后，Hub 出现一条审阅事件；会话内无审阅子进程；审阅结论能回到会话或 PR 评论。

### notify-clear-on-read
- 服务端：`push-dispatch.mjs` 的通知 `tag` 改为 `<kind>:<sessionId 或 cardId 的短摘要>`，长度受华为 tag 上限约束（`unverified`，上限值在本节点第一步查官方文档）。
- App：会话详情打开、决策卡被处理、App 回前台这三个时机，调用原生新增方法按 tag 前缀撤销本应用已展示的通知（`NotificationManager.getActiveNotifications()` 遍历后 `cancel(tag, id)`），再与现有角标口径一致地刷新角标。回前台时以现有的设备同步状态（`processedCardKeys`）为准批量清理已处理项。
- 范围：以手机 App 内打开会话为「看过」（PRD Q3 (a)）；网页端已读不联动。
- 真机验证（`unverified`）：App 被杀时系统推送展示的通知，下次启动时能否被撤销；不能时降级为「回前台时清理」，并在验收清单里如实写明。
- 验收：构造三条会话回复通知，打开其中两个会话，通知栏只剩一条；处理一张决策卡，对应通知同时消失；未读会话的通知不受影响。

### closeout-gating
- 分流在 `createSessionCloseoutScanner` 的 `collect` 之前按会话 `kind` 判定：
  - `design`：直接跳过，不核查不催办。
  - `scheduling`：仅当它派发的 DAG run 全部节点完成才核查；没有派发过 DAG 的调度会话不核查。会话与 DAG run 的对应关系先核实（`unverified`），缺失时降级为「不核查」，宁可少催。
  - `normal`：只核查本会话自己留下的事项。归属证据用权限审计日志里该会话的命令：该会话建的分支、推送的分支、`gh pr create` 的 PR、`git worktree add` 的路径。未推送提交按这些分支查；worktree 回收按这些路径查；台账缺口只查这些 PR。不再查整个仓库。
- 触发时机：计时起点是 agent 最新一条回复结束（会话进入待命，即现有 `idleSince`）。从 `idleSince` 起满 30 分钟且这段时间内没有用户消息，才进入核查并可催办；期间出现用户消息，`idleSince` 随下一次 busy→idle 重置。核查窗口改为 `[idleSince+30 分钟, idleSince+30 分钟+CHECK_WINDOW]`，窗口内同一事项最多催 2 次、间隔 10 分钟、仍未收口升级主人卡片，纪律不变。
- 「太监检测」（`closeout-stall.mjs`）同样走这套按类型分流（假设，见第 5 节待确认）。
- 验收：设计会话回放无催办；DAG 未完成的调度会话无催办；普通会话在 30 分钟内收到用户消息无催办；PR #593、#596 的欠账不会触发对「PRD 讨论会话」的催办；用 fake 时钟测边界（29 分 59 秒、30 分整）。

### closeout-ask-close（含界面）
- 条件：收口汇报（`【收口汇报】`）逐项都是「已处理」或「不需要处理」，且没有未完成事项。
- 动作：复用现有会话内决策卡，发一张「收口已完成，是否关闭本会话」，选项「关闭」「保留」。选「关闭」走现有关闭会话接口；选「保留」本轮不再询问，下一次收口完成再问。绝不自动关闭。
- 界面：沿用决策卡现有样式，只新增这一类卡的文案与两个选项，仍需设计稿确认（每个页面一份稿，网页与 App 各一）。
- 验收：汇报含未完成项不发卡；全部处理完发一张卡；选保留后同一轮不重复发。

## 4. 节点依赖（按写范围重叠串行）

| 节点 | 依赖 | 原因 |
|---|---|---|
| trusted-write-paths | — | 写 `session-permission.mjs` |
| session-type-first-turn | — | 写 `server.mjs`、`session-classify.mjs`、前端新建页、`scheduling-session.mjs` 提示词 |
| notify-clear-on-read | — | 写 `push-dispatch.mjs`、App 原生与 `notify.mjs` |
| closeout-gating | — | 写 `session-closeout.mjs`、`closeout-stall.mjs` |
| review-via-chain | trusted-write-paths、session-type-first-turn | 共写 `session-permission.mjs` 与 `scheduling-session.mjs` 的提示词 |
| closeout-ask-close | closeout-gating | 共写 `session-closeout.mjs` 与 `scheduling-session.mjs` |
| integration-review | 全部功能节点 | 整合审阅 + 全量验证 |
| deploy-live | integration-review | 授权点，默认关闭，需勾选 |

## 5. 已确认事项

「太监检测」（agent 回复以「接下来要做 X」承诺结尾却没有后续动作时的催办）与收口自检共用「会话收口自检」标记，同样会打断你。我假设它和收口自检一起按类型分流、同样满 30 分钟才触发（2026-12-04 主人确认按此执行）。

## 6. 约定与验收命令

- UI 节点实现处写 `design:<交互id>` 标记；网页与 App 同一设计面用同一份文案。
- 部署（deploy-live）默认关闭，创建 run 时勾选才执行。
- 验收命令：`npm test`、`npm run test:browser`。

## 纯部署节点验收（PRD §1.7，节点 deploy-node-no-pr）

**问题**：`onDone()` 对所有 dev 回执一律 `commitPr`，部署类节点没有提交 → `NOTHING_TO_PUBLISH` → 计失败重派，永不可验收（本链 deploy-live 已连续 5 次）。

**方案**：计划节点支持 `producesPr: false`（顶层字段，缺省为 true）。
- 控制器：该类节点 dev 回交 `done` 时跳过 `commitPr`，直接 `state='review'; todo={kind:'review'}`；槽位保留给审阅读证据。
- 验收：审阅 `accepted` 即节点 accepted；根 run 的 `prs[]` 记一条 `{nodeId, state:'deployed', evidence}`，不参与「必须 merged」的收口判断。
- 反例：未声明 `producesPr` 的节点交回 done 但无提交，仍按 `nothing-to-publish` 计失败重派。
- 审阅要求：部署节点审阅必须核对进程与端口、线上版本、产物名与 sha256；任一不符 → rework。

**验收**：`test/dag-controller-no-pr.test.mjs` 覆盖两类节点的分叉；`npm test` 全绿。
