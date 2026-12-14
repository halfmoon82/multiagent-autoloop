# 竞品资料与口径（NoMoTo / Orca / Mira）

- 资料截至：2026-12-13（北京时间）
- 用途：NoMoTo 公开落地页的 ADE 同类对比引用与存证
- 规则：只写公开资料能支持的事实；查不到的写“公开资料未说明”；不写会过期的排名；页面注明“以官网为准”。

## 1. NoMoTo

- 仓库：https://github.com/halfmoon82/multiagent-autoloop
- 许可：MIT（仓库 `LICENSE`）
- 定位：本地优先的 ADE（Agent Development Environment，智能体开发环境）类产品；以任务合同和交付链为默认工作单位。
- 公开能力（来自仓库 README、控制台页面与已合并代码）：
  - DAG 节点并行、隔离 git worktree、独立审阅、合并门禁。
  - 事件驱动规则、后台无模型自愈、失败重试与升级纪律。
  - 网页 / macOS / Android 三端查看与决策卡。
  - 本地运行，默认只监听 127.0.0.1；密钥不进入前端。
- 适合：愿意自己装 Node.js 24+ 和上游 Agent Autoloop，重视本地数据与无人值守闭环的开发者/技术负责人。
- 边界：需要本机常开；服务端支持 macOS/Linux；无 iOS 原生客户端；模型费用由所用工具/额度承担。

## 2. Orca（欧卡）

- GitHub：https://github.com/stablyai/orca
- 许可：MIT（GitHub 仓库）
- 平台：macOS / Windows / Linux 桌面端；另有移动端伴侣与远程 runtime（以 GitHub README 为准）。
- 定位：开源桌面 ADE；以 Agent 编队为默认工作单位。
- 公开能力（GitHub README、公开介绍文章）：
  - 在同一桌面里并行运行 Claude Code、Codex、Gemini CLI 等命令行 Agent。
  - 每个 Agent 在独立 worktree 里工作，可看 diff、终端和状态。
  - 支持 automations、脚本化/CLI、浏览器与桌面应用控制。
  - 开源、可自行查看和修改代码。
- 价格：软件开源免费；模型费用由用户自己的订阅/额度承担（以 GitHub 与官网为准）。
- 注意：Orca 公开资料也把 worktree 当 task，也有 automations；不能写“Orca 只能面向智能体、不能做任务”。

## 3. Mira

- 官网：https://mira.pro/
- Product Hunt：https://www.producthunt.com/products/mirasim
- 许可/开源性：闭源商业产品；未找到官方 GitHub 开源仓库。
  - GitHub 上另有同名开源项目（如 DimiMikadze/Mira、miracodeai/mira），均不是本产品，页面不得混用。
- 名称：2026-12-02 从 Mirasim 改名为 Mira（官网更新日志）。
- 平台：macOS / Windows / Linux 桌面端；强调多人协作。
- 定位：闭源多模型团队 Agent 工作台；以团队空间和多人协作为默认工作单位。
- 公开能力（官网、Product Hunt）：
  - 一个计划里使用多个前沿模型；统一管理 Claude Code、Codex、Kimi 等 Agent。
  - 多人协作、团队空间、AI 分诊、跨会话 @ 交接。
  - 本机有一个免费空间；团队空间、云端和额度另外收费（具体价格以官网为准）。
- 注意：Mira 支持把任务分给多个并行 agent 会话；不能写“Mira 只能面向智能体、不能做任务”。

## 4. 对比口径结论（2026-12-13 修订）

上一版把 Orca 说成“只面向智能体、不能做任务”，不准确。Orca 公开文档明确有 Orchestration（Run/Task/Dispatch/worker/decision gate，Task 有 dependencies，标注实验性）、Bots（Slack/Linear/GitHub/定时）、并行 worktree、diff 审阅、GitHub auto-merge、远程 server/SSH/cloud VM、iOS/Android。Mira 也支持把任务分给多个 agent 会话。

因此页面改为“三家都能跑任务”，差别写在：

1. **默认工作单位**：NoMoTo 是任务交付链；Orca 是 Agent/工作区（Bots 可接外部渠道）；Mira 是团队空间/多人协作。
2. **无人值守闭环**：NoMoTo 把事件规则、后台自愈、重试上限、升级纪律和链收口写进控制面；Orca 用 Bots/automations，需电脑常开或远程 server；Mira 用云端/团队空间。
3. **独立审阅/合并门禁**：NoMoTo 有非作者 reviewer、P0–P3、review-claim 占座、按受审 SHA 合并、最多 3 轮返工；Orca 有 diff 审阅和 GitHub auto-merge，但公开资料未强调这套独立审阅/占座合并；Mira 公开资料未说明。
4. **权限/安全**：NoMoTo 是代码级权限矩阵、强制 on-request + workspace-write、专用 CODEX_HOME、权限审计；Orca 的聊天权限默认 Full access，权限由 Agent 决定，官方明确“不是保证”。
5. **设计与成本**：NoMoTo 有设计基线门禁和成本/决策台账；Orca 有 Design Mode 和 usage tracking，但公开资料未强调设计批准哈希门禁/按任务成本台账。
6. **我们的边界**：无 Slack/Linear 连接器、无内置远程 VM、无 iOS、Agent 目录较窄、团队协作弱于 Mira。

完整对比与代码/文档证据见 [2026-12-13-competitor-comparison.md](2026-12-13-competitor-comparison.md)。
