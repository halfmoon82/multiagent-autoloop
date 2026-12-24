# Multiagent Autoloop

Agent Autoloop 本地化运行环境（上游内核跟随最新版本，不锁定具体版本号）的跨平台控制台与调度控制面。提供总览、调度规则、执行轮次和人工卡片，并把具体项目任务留在各自隔离工作区。

本仓库不包含 Autoloop 上游完整内核，也不保存真实规则、模型凭据、运行数据库或目标项目代码。

> 长文：[为什么有了 Claude Code、Antigravity WorkBuddy 和 Codex 之后，还要自己做一套 NoMoTo](docs/2026-12-15-nomoto-harness-article.md)——论 Harness 之上的 Harness。

## 功能

- 总览：运行、排队、重试、失联、待调度处理、Token、费用和最近五条概要。
- 规则：表单新建/编辑、模型与权限展示、立即运行、暂停和恢复。
- 调度会话：通过 ACP 在本项目中启动 Codex 调度会话，展示状态并支持关闭。
- 轮次：结果、失败原因、会话链接和停止。
- 卡片：选项或文字回答；只有真正需要用户决策的门禁才升级给用户。
- 今日完成：按实际上报显示费用、Token 或“费用未上报”。

当前版本 **v1.8.0**（tag `v1.8.0`；`v1.0.0` 是首个成型基线与回滚基线）。本仓库只含上游内核的
控制台/调度控制面增量，宿主平台的运行目录、密钥与真实规则留在本机；
外部用户配置引导见 [docs/setup.md](docs/setup.md) 与 [examples/](examples/)。

架构和调度边界见 [架构说明](docs/architecture.md) 与 [调度契约](docs/scheduling-contract.md)。

## 快速安装：交给你的 Agent

**Windows 本机版**：把完整目录放在固定位置，双击 `NoMoTo.cmd`。首次安装和启动分别确认，不需要 WSL。支持范围、停止方式及自检见 [Windows 本机版说明](docs/install/windows.md)。以下命令按 macOS / Linux 书写。

不想手工配置？用本机的 Agent 工具（Claude Code、Codex 等）打开本目录，对它说：

> 读 `docs/install/playbook.md`，按步骤帮我装好。

Agent 会完成环境检查、依赖安装、运行目录与配置生成、启动和自检；只在需要你授权或输入密钥时找你（本机版最多 4 次）。密钥由你在自己的终端窗口里输入（屏幕不显示），**不要把任何密钥发到聊天里**。

- 阶段一（无需域名）：本机网页控制台 `http://127.0.0.1:50761`。
- 阶段二（有自己的域名 + Cloudflare 账号）：公网 HTTPS 访问（邮箱登录保护）+ 手机 App 扫码绑定。

上游内核不随本项目分发，Agent 会给出上游 GitHub 地址并在你同意后获取。完整步骤见 [安装 Playbook](docs/install/playbook.md)。

## 环境与安装

需要 Node.js 24 或更高版本，以及一个已经配置好的 Agent Autoloop 运行目录。

```bash
npm ci
AGENT_AUTOLOOP_HOME="$HOME/.agent-autoloop" AUTOLOOP_CONSOLE_PORT=50761 npm start
```

`AGENT_AUTOLOOP_HOME` 用上游内核的数据目录（默认 `~/.agent-autoloop`），不要另建一份。打开 `http://127.0.0.1:50761`。不设置端口时使用随机空闲端口。按 Ctrl+C 停止。

`AGENT_AUTOLOOP_HOME` 应至少包含 `config.json`、`rules.json` 和当前安装版 `app/bin/agent-autoloop.ts`。这些文件属于本机运行状态，不从公开仓库获取。
所选 Git 仓库根目录保存在 `config.json.projectRoots`，重启后仍用于项目发现；`AUTOLOOP_PROJECT_ROOTS` 仅作兼容补充。平台选择、精确模型 ID 与登录/会话能力状态见安装手册和本机 doctor。

## 安全边界

只监听 `127.0.0.1`。Autoloop 密钥仅在 Node 服务端使用，不进入浏览器。写操作要求本机 Host、同源、自定义请求头和 JSON，不启用 CORS；上游地址与操作路径采用固定配置和允许列表。

当前没有远程认证，不应通过端口转发直接暴露。远程启用前必须另加 HTTPS、设备级凭证和私网/VPN 或等价保护。

规则权限沿用所选 Agent；Autoloop 不把 access 定义在单条规则上。规则保存先以当前安装版 `agent-autoloop check` 校验草稿，失败不会替换正式文件。

## 验证

```bash
npm test
npm run test:browser
```

浏览器测试使用临时 profile 和假 Hub，不调用真实模型。CI 使用 Node.js 24 和 `npm ci` 重复这些检查。

## 开发与交付

修改前阅读 [AGENTS.md](AGENTS.md)。功能在分支上开发，行为修改先写失败测试；PR 经独立 reviewer 按 [审阅分级口径](docs/review-severity.md) 审阅，P0–P2 清零且验证通过后 squash 合并。

合并不自动部署、不重启本机服务、不修改真实调度规则，也不授权目标项目发布。
