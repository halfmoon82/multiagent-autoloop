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

## 4. 对比口径结论

主人的判断“NoMoTo 面向任务，Orca/Mira 面向智能体”方向对了一半，但不能写成绝对。

- “面向绘画”不成立：Orca 和 Mira 都不是绘画/图像工具。若“绘画”指界面上的画布/工作区，Orca 是 Agent 工作区，不是绘画画布；早期同类更多是编辑器、终端管理器或并行会话管理器。
- “它们不能做任务”不成立：Orca 公开资料把 worktree 当 task，也有 automations；Mira 也支持把任务分给多个 agent 会话。
- 可站得住的差别是“默认工作单位 + 闭环程度”：
  1. **默认工作单位**：NoMoTo 是任务合同/交付链；Orca 是 Agent 编队；Mira 是团队空间/多人协作。
  2. **无人值守闭环**：NoMoTo 有事件驱动规则、无模型自愈、失败重试与升级纪律；Orca 强在桌面内驱动 Agent 和自动化；Mira 强在多人协作与模型统一入口。
  3. **独立审阅与合并门禁**：NoMoTo 把独立审阅、分级和合并门禁做成流程；Orca/Mira 的公开资料没有把这一层作为核心卖点（写“公开资料未强调”，不写“没有”）。
- 页面建议句式：
  - “三家都能跑任务；差别在谁负责推进、审阅和收口。”
  - “NoMoTo 把任务合同、隔离 worktree、独立审阅和合并门禁串成一条交付链；Orca 更像开放可改的 Agent 编队工作台；Mira 更像多人协作的 Agent 团队空间。”
