# NoMoTo / Orca / Mira：基于代码与公开文档的完整对比

- 资料截至：2026-12-13（北京时间）
- 对比原则：NoMoTo 与 Orca 可读代码；Mira 闭源，只按官网/Product Hunt 公开资料写，代码级细节写“公开资料未说明”。
- 结论先说：三家都能跑任务，Orca 的桌面体验、Agent 选择、Bots 连接器和远程能力更强；Mira 的多人协作和多模型统一入口更强；NoMoTo 的优势在**本地自托管 + 代码级权限矩阵 + 独立审阅/合并门禁 + 设计基线门禁 + DAG 无人值守闭环 + 成本/决策台账**。页面不写“它们只能面向智能体、不能做任务”这种绝对句。

## 1. 证据来源

### NoMoTo（本仓库，MIT）

- 调度会话与 ACP：`src/scheduling-session.mjs`、`src/hub-scheduling-session.mjs`、`src/hub-acp-worker.mjs`
- 会话专用 CODEX_HOME 与权限：`src/session-codex-home.mjs`（`prepareSessionCodexHome` 强制 `approval_policy="on-request"`、`sandbox_mode="workspace-write"`）、`src/session-permission.mjs`（`decidePermission` 按 normal/design/scheduling 裁定）
- DAG：`src/dag-controller.mjs`（节点状态、等待锚点、revive）、`src/dag-runtime.mjs`（运行、验证、最终报告）、`src/dag-tier.mjs`（light/standard/heavy、敏感节点、整合审阅）、`src/dag-stall.mjs`（卡住巡检）、`src/chain-closeout.mjs`（链收口）
- 独立审阅与合并：`src/review-claim.mjs`（占座、TTL、按受审 SHA 合并）、`src/pr-review-chain.mjs`（PR 独立审阅/返工规则、最多 3 轮）、`docs/review-severity.md`
- 设计门禁：`src/design-baseline.mjs`（manifest/哈希/一次批准/冻结）、`src/design-verify.mjs`（临时只读 worktree + verifier sha256）、`src/design-publish.mjs`
- 成本与台账：`src/official-cost.mjs`（Codex 官价估算）、`src/project-usage.mjs`、`src/archive-usage.mjs`、`src/chain-usage.mjs`、`src/ledger-review.mjs`、`docs/fix-ledger.jsonl`
- 决策卡质量：`src/card-quality.mjs`、`src/decision-card.mjs`
- 跨端：`public/`、`mobile/app/`、`desktop/src/`

### Orca（stablyai/orca，MIT，只读 clone 2026-12-13）

- 仓库：https://github.com/stablyai/orca（本地只读核对 commit `be74476e`）
- README：`README.md`（Orca Bots、Chat/Terminal、Orchestrate Agents、Run Anywhere、Mobile App、Review AI Output、Git Integration、Parallel Worktrees、Design Mode）
- 编排：`docs/site/content/docs/cli/orchestration.mdx`（Run/Task/Dispatch/worker/decision gate；Task 有 dependencies；实验性；nested workers 默认 4）
- Bots：`docs/site/content/docs/bots/index.mdx`（Slack/Linear/GitHub/schedule；automations；memory；Needs you）
- 权限：`docs/site/content/docs/bots/security.mdx`（Ask for approval/Accept edits/Approve for me/Full access；默认 Full access；权限由 Agent 决定；“None of these settings is a guarantee”）
- 审阅：`docs/site/content/docs/review/github.mdx`（diff/行内评论、GitHub/GitLab PR 审阅、GitHub auto-merge、stacked PR）
- 支持 Agent：`docs/site/content/docs/cli/orchestration.mdx`（Claude、Codex、Copilot、Cursor、Antigravity、Grok、Muse、Pi、OpenCode 等）
- 运行位置：README `Run Anywhere`（本地、远程 Orca Server、SSH、per-worktree cloud VM）；移动端 iOS/Android

### Mira（闭源，官网/Product Hunt）

- 官网：https://mira.pro/
- Product Hunt：https://www.producthunt.com/products/mirasim
- 公开定位：多人协作的 Agent 工作台；一个计划使用多个前沿模型；AI 分诊、跨会话 @ 交接；本机免费空间，团队/云端/额度付费。
- 代码级细节：公开资料未说明。

## 2. 完整对比表

| 维度 | NoMoTo | Orca | Mira |
| --- | --- | --- | --- |
| 定位与默认工作单位 | 本地优先的 ADE 类控制面；默认单位是**任务交付链** | 开源桌面 Agent IDE/ADE；默认单位是 **Agent/工作区**；Bots 可接 Slack/Linear/GitHub | 闭源多模型团队 Agent 工作台；默认单位是**团队空间/多人协作** |
| 执行层 | ACP + CLI：Codex、Claude Code、Antigravity、WorkBuddy；Hub worker 后台 ACP；每会话专用 CODEX_HOME | 支持 Claude、Codex、Copilot、Cursor、Antigravity、Grok、Muse、Pi、OpenCode、Gemini、Droid 等；Chat/Terminal 可切换 | 统一多模型/Agent 入口；Claude Code、Codex、Kimi 等；执行细节公开资料未说明 |
| 编排 | DAG 是核心：依赖、串行链、最多 5 路 worktree、节点分档、卡住巡检、收口、整合审阅 | Orchestration：Run/Task/Dispatch/worker/decision gate；Task 支持 dependencies；**实验性**；nested workers；parallel worktrees | AI 分诊、跨会话 @ 交接、团队空间；是否 DAG/依赖公开资料未说明 |
| 无人值守 | 事件规则、Cron、Hub 后台自愈、频限绕行、重试上限、升级纪律、链收口 | Bots 可定时/事件触发（Slack/Linear/GitHub/cron/RRULE）；automations；需要电脑常开或远程 server | 云端/团队空间，AI 分诊和交接；定时/事件细节公开资料未说明 |
| 独立审阅/合并 | 非作者独立 reviewer、P0–P3 分级、review-claim 占座、按受审 SHA 合并、返工最多 3 轮 | Diff 审阅、行内评论、GitHub/GitLab PR 审阅、GitHub auto-merge；**公开资料未强调**非作者独立审阅/分级/占座合并 | 公开资料未说明 |
| 权限/安全 | 控制面代码级权限矩阵：normal/design/scheduling；强制 on-request + workspace-write；专用 CODEX_HOME；权限审计 | 聊天权限模式（Ask for approval/Accept edits/Approve for me/Full access）；**默认 Full access**；权限由 Agent 决定，官方明确“不是保证”；bot 安全建议 Ask for approval | 团队/云端权限；代码级细节公开资料未说明 |
| 设计/交付门禁 | 设计清单、哈希冻结、一次批准、verifier、批准后才拆 DAG；PRD/Spec/issues 契约 | Design Mode 可点选元素复制 HTML/CSS；**公开资料未强调**设计批准哈希门禁 | 公开资料未说明 |
| 成本/台账 | 按轮次/节点/项目对账；Codex 官价估算；未上报如实标注；fix-ledger 决策台账 | 用量百分比、账号自动切换、usage tracking；**公开资料未强调**按任务成本台账 | 订阅/额度/团队计费；细节以官网为准 |
| 客户端与协作 | Web + macOS DMG + Android APK；产品语言决策卡；本地单机/小团队，团队多人协作弱于 Slack/Mira | macOS/Windows/Linux + iOS/Android；Slack/Linear/GitHub Bots；团队可达 | macOS/Windows/Linux + 移动端；多人协作/团队空间 |
| 跨端/团队 | Web + macOS + Android；产品语言决策卡；本地单机/小团队 | macOS/Windows/Linux + iOS/Android + 远程 server/SSH/cloud VM；Slack/Linear/GitHub bots；团队可达 | macOS/Windows/Linux + 移动端；多人协作/团队空间 |
| 开源/部署/价格 | MIT；本地自托管；软件免费，模型费用自带 | MIT；开源桌面，可自托管/远程；软件免费，模型费用自带 | 闭源；本地免费空间 + 团队/云端/额度付费 |
| 适合谁 | 重视本地数据、硬权限、独立审阅/合并门禁、无人值守闭环的开发者/技术负责人 | 想要开放可改、桌面体验强、Agent 选择多、能接 Slack/Linear/GitHub 的团队/个人 | 想要多人协作、统一多模型入口、少自建的团队 |
| 我们的边界 | 无 Slack/Linear 连接器；无内置远程 VM；无 iOS；需要本机常开；团队协作弱 | 编排仍是实验性；默认 Full access 需自行收紧；独立审阅/台账不是内置重点 | 闭源，代码级不可审计；自托管/权限细节不透明 |

## 3. 我们的优势（代码可指认）

1. **硬权限矩阵，不靠提示词**：`session-codex-home.mjs` 每次开会话重写专用 CODEX_HOME，强制 `approval_policy="on-request"`、`sandbox_mode="workspace-write"`；`session-permission.mjs` 按 normal/design/scheduling 三类裁定，无法识别的请求一律取消，并写 `permission-audit.jsonl`。Orca 官方文档明确默认 Full access、权限由 Agent 决定、不是保证。
2. **独立审阅 + 合并门禁**：`review-claim.mjs` 用 PR 评论占座、服务器时间判先后、TTL、按审阅过的 head SHA 合并；`pr-review-chain.mjs` 把 P0–P3 分级、返工、最多 3 轮写进流程。Orca 有 diff 审阅和 GitHub auto-merge，但公开资料没有把这套非作者独立审阅/占座合并作为内置流程。
3. **设计基线门禁**：`design-baseline.mjs` 冻结设计清单和产物哈希，一次批准后不可改；`design-verify.mjs` 在临时只读 worktree 跑 verifier；批准前不拆 DAG。Orca 的 Design Mode 是辅助改 UI 的工具，不是批准哈希门禁。
4. **DAG 是默认执行模型**：依赖、串行链、最多 5 路 worktree、节点分档、卡住巡检、链收口、整合审阅都在控制面代码里；Orca 的 orchestration 明确标注实验性。
5. **成本与决策台账**：按轮次/节点/项目对账，Codex 官价估算与 Hub 实报分离，未上报如实标注；`fix-ledger.jsonl` 记录决策与修复。Orca 有 usage tracking，但公开资料未强调按任务成本台账。
6. **本地优先、无厂商云**：控制面、密钥、项目数据都在本机；不要求把代码交给第三方云。Orca 也本地优先，但同样支持远程/云；Mira 是闭源云/团队。
7. **产品语言决策卡**：`card-quality.mjs` 把卡片问题、选项、影响、推荐写成产品语言；`decision-card.mjs` 与三端联动。Orca 有 Needs you/decision gate，但公开资料未强调卡片质量门与决策台账。

## 3.1 与 Slack 的定位差异

Slack 不是 ADE，但很多团队会拿它当“任务通知/协作入口”的基线。页面要写清边界：

| 维度 | NoMoTo 的 APK / Mac 端 | Slack |
| --- | --- | --- |
| 任务上下文 | 项目、会话、DAG 节点和决策卡在同一上下文；点一下回传 | 需要在频道/私聊里翻上下文，或靠人复制粘贴 |
| 打扰控制 | 只让 6 类真正需要人拍板的事项找人 | 频道消息、@ 和通知多，容易淹没 |
| 多人协作 | 本地单机/小团队；没有频道、权限、搜索和第三方集成生态 | 多人频道、权限、搜索、集成和通知生态更强 |
| 结论 | 单人/小团队“任务拍板”更聚焦 | 多人协作、跨团队沟通更强 |

页面不写“完全比 Slack 更好用”；写“单人/小团队任务拍板更聚焦；团队协作 Slack 更强”。

## 4. 我们的边界（要如实写）

- 没有 Slack/Linear 连接器；Orca Bots 在这块更强。
- 没有内置远程 VM/SSH 编排；Orca 的 Run Anywhere 更强。
- 没有 iOS 原生客户端；Orca 有 iOS/Android。
- Agent 目录比 Orca 窄：当前以 Codex、Claude Code、Antigravity、WorkBuddy 为主；Orca 支持更多 Agent。
- 需要本机 Node.js 24 + 上游 Agent Autoloop，安装比 Orca 桌面安装重。
- 团队多人协作弱于 Mira；NoMoTo 是本地控制面，不是多人团队空间。
- 团队协作也弱于 Slack：没有频道、权限、搜索和第三方集成生态；NoMoTo 的 APK/Mac 端是任务拍板入口，不是通用聊天工具。

## 5. 页面演示脚本（实现节点用脱敏演示项目录制）

- **演示 A：DAG 并行 + 隔离 worktree**。在 `demo` 项目建 3 节点 DAG，展示控制台 DAG 环形进度、3 个 worktree、节点状态推进。录制 8–12 秒，静音循环。
- **演示 B：独立审阅 + 合并门禁**。在 `demo/repo` 开一个 PR，展示 P0–P3 分级、review-claim 占座、按受审 SHA 合并；不出现真实 token、仓库名以外的隐私。录制 8–12 秒。
- **演示 C：手机决策卡**。用移动端打开一张产品决策卡，点选一个选项，展示回复回传；项目名用 `demo-project`。录制 6–10 秒。
- 可选 **演示 D：权限裁定/审计**。展示一次权限请求被控制面按会话类型裁定，并写入审计；不展示真实命令中的敏感路径。
- 所有演示必须：0 真实项目名、0 个人路径、0 token/密钥、0 真实用户数据；录制后人工逐帧抽查，存 `docs/demo/`，页面只引用这些文件。
