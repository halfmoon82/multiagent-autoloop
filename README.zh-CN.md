<div align="right">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</div>

# NoMoTo

**AI Agent 开发环境（ADE）与本地 Agent Harness 控制面——让 AI Agent 跨项目、跨会话持续推进工作，经过复审，直到形成可核验的交付。**

NoMoTo 协调你已经在用的 Codex、Claude Code、WorkBuddy、Antigravity 等工具。它**不是另一个模型客户端**，也不替代上游 Agent Autoloop 运行时。

![NoMoTo 网页控制台总览](docs/homepage-assets/overview.jpg)

<p align="center"><em>NoMoTo 网页控制台 · 总览 · 生产界面截图，使用测试数据</em></p>

[English](README.md) · [安装指南](docs/install/playbook.md) · [架构说明](docs/architecture.md) · [调度契约](docs/scheduling-contract.md)

## 从一个需求到可交接的成果

NoMoTo 面向的不只是单个 Agent 窗口里的任务，而是需要跨 Agent、跨项目持续推进的工作；每个 Agent 仍在目标项目自己的工作区中执行。

```mermaid
flowchart LR
    A[明确目标] --> B[拆解有依赖关系的任务]
    B --> C[派发到项目工作区中的 Agent]
    C --> D[独立复审]
    D -->|发现问题| C
    D --> E[带着状态与产物完成交付]
```

| 协调 | 跟进 | 交付 |
| --- | --- | --- |
| 调度规则、运行轮次、重试、调度会话与有依赖关系的 DAG 任务 | 进度、阻塞、决策、复审状态、Token 用量和已上报费用 | 复审结论、完成报告和会话产物；目标项目仍由自己的工作区负责 |

### 看看真实界面

以下截图来自 NoMoTo 生产界面，使用测试数据，不是概念稿，也不包含用户真实生产记录。截图来源见[界面基准记录](docs/2026-12-21-harmony-v7-before-after.md)。

<table>
  <tr>
    <td width="50%"><img src="docs/homepage-assets/dag.jpg" alt="NoMoTo 真实界面中的 DAG 依赖任务视图"><br><sub>DAG 任务流 · 生产界面，测试数据</sub></td>
    <td width="50%"><img src="docs/homepage-assets/run-detail.jpg" alt="NoMoTo 真实界面中的运行详情"><br><sub>运行详情 · 生产界面，测试数据</sub></td>
  </tr>
</table>

## NoMoTo 能做什么

- **协调多个 Agent 与平台**：在本地控制台查看规则、运行中和排队中的任务、重试及调度会话。
- **按依赖关系组织工作**：将较大的工作拆分为 DAG 节点，跟踪执行，并协调并行工作与集成。
- **跨轮次保持工作可见**：查看结果、失败原因、会话链接、阻塞和进度，而不是依赖单个 Agent 窗口。
- **把复审与交接纳入流程**：跟踪复审、返工、决策卡、完成报告和产物。
- **让项目执行留在正确的位置**：NoMoTo 是控制面；目标项目的代码、测试、Git 历史和发布决定仍属于其自身工作区与仓库。

## NoMoTo 在哪里

| | Agent 工具（Codex、Claude Code、WorkBuddy 等） | NoMoTo |
| --- | --- | --- |
| 主要职责 | 在一个 Agent 会话中执行任务 | 跨 Agent、项目和运行轮次协调工作 |
| 关注重点 | 当前会话及其工具 | 调度、依赖、进度、复审和交接 |
| 两者关系 | 提供任务执行平台 | 使用已配置的平台，不替代其模型或运行时 |

## 架构与边界

```mermaid
flowchart LR
    U[你 · 浏览器或客户端] --> N[NoMoTo 本地控制面]
    N --> H[Agent Autoloop Hub]
    H --> A[已配置的 Agent 平台]
    A --> W[目标项目工作区]
    W --> R[测试 · 复审 · 交付]
```

- 本仓库包含控制台与控制面增量，**不包含完整的上游 Agent Autoloop 运行时**。
- 运行时配置、凭据、规则与项目代码保留在本机环境中，不作为仓库数据公开。
- 控制面负责协调执行，不替目标项目授权部署、公开发布或修改生产数据。

## 快速开始

### 推荐：交给本机 Agent 引导安装

Windows 可使用原生启动器：把仓库放在固定目录后运行 `NoMoTo.cmd`。首次安装与启动会分别确认，不需要 WSL。支持范围与检查步骤见 [Windows 安装说明](docs/install/windows.md)。

macOS 或 Linux 用户可以在克隆目录中打开 Claude Code、Codex 等本机 Agent，并让它按安装指南操作：

> 阅读 `docs/install/playbook.md`，一步一步帮我安装 NoMoTo。需要密钥时提醒我在本机终端输入。

Playbook 会检查环境、安装依赖、引导配置本机运行目录、启动控制台并完成自检。只有经你同意后才会获取上游运行时。**不要把 API Key 或其他密钥粘贴到聊天中。**

- 本机控制台：`http://127.0.0.1:50761`（端口可配置）。
- 可选远程通道与手机 App 绑定方式见配置指南。

### 手动启动：macOS / Linux

需要 Node.js 24+，以及已经配置好的本机 Agent Autoloop 运行目录。

```bash
npm ci
AGENT_AUTOLOOP_HOME="$HOME/.agent-autoloop" AUTOLOOP_CONSOLE_PORT=50761 npm start
```

打开 `http://127.0.0.1:50761`，按 Ctrl+C 停止。如果没有设置端口，控制台会选择可用端口。`AGENT_AUTOLOOP_HOME` 应指向现有运行时数据目录（通常为 `~/.agent-autoloop`），不要另建副本。目录至少应包含 `config.json`、`rules.json` 和已安装的 `app/bin/agent-autoloop.ts`。

配置、项目发现和平台检查方式见[配置指南](docs/setup.md)。

## 安全边界

- 默认仅监听 `127.0.0.1`。**默认配置没有远程认证，不要通过端口转发直接暴露或开放到公网。**如需远程访问，必须额外配置 HTTPS、设备级凭证，以及私有网络/VPN 或等效保护。
- 上游 owner key 只在服务端使用，不会发送到浏览器。写请求受本机来源校验与固定上游路径约束；不启用 CORS。
- 保存规则前会由已安装的 `agent-autoloop check` 校验；校验失败时不会替换原有规则文件。
- 规则权限沿用所选 Agent 平台；NoMoTo 不在单条规则上定义 `access`。

扩展集成前，请阅读完整的[架构说明](docs/architecture.md)和[调度契约](docs/scheduling-contract.md)。

## 验证

```bash
npm test
npm run test:browser
```

浏览器测试使用临时 profile 和假 Hub，不会调用真实模型。CI 使用 Node.js 24 运行这些检查。

## 项目文档

- [安装 Playbook](docs/install/playbook.md) · [Windows 安装](docs/install/windows.md) · [配置指南](docs/setup.md)
- [架构说明](docs/architecture.md) · [调度契约](docs/scheduling-contract.md) · [审阅分级](docs/review-severity.md)
- [为什么要在 Agent Harness 之上再建一层？](docs/2026-12-15-nomoto-harness-article.md)
- [开发与贡献](AGENTS.md) · [开源协议](LICENSE)

---

<p align="center"><sub>让 Agent 工作持续向前的本地优先编排控制面。</sub></p>
