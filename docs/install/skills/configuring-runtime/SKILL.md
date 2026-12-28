---
name: configuring-runtime
description: Use when 用户要选择或安装宿主 CLI 平台（Codex、Claude Code、WorkBuddy/CodeBuddy、Easy Code、Gemini CLI、OpenCode、Qwen Code）、完成或核实 CLI 登录、确认精确模型 ID 与三档/工作分配/会话配置一致性、处置账号受限模型（personal_free_user 等），或要升级上游内核、配置控制台开机自启时。
---

# 配置运行时（configuring-runtime）

## 概述

核心原则：**平台身份先于登记，证据分层不越级**。先判定要装的是哪个产品、哪个可执行文件，再按「已安装 → 协议握手 → 目录清单 → 认证证据 → 精确模型实跑 → 真实任务验收」的阶梯逐层取证；下层证据永远不能冒充上层结论。

本技能是 [安装 Playbook](../../playbook.md) 的判断层：Playbook 给步骤与命令，本技能回答「证据算什么、配置必须怎么一致」。执行动作回到 Playbook 对应步骤。平台身份（WorkBuddy 三个产品）以 Playbook 1.1a 为准，下表只作速查。

新装/升级还必须执行 [会话与 DAG 完整接线教程](../../session-wiring-guide.md)：该教程给出 `migrate-session-wiring.mjs` 的输入来源、零写预览、离线维护应用、中断恢复、预期文件及失败修复。`configure-scheduling` 只装消息/动作两条规则，不代表已接通项目开发/审阅事件或跨区许可。会话选定项目必须是实际进程/ACP/权限主工作区，不靠提示词要求 Agent 自行切目录。默认持久化 worker.capacity=4，保留已有显式有效容量；同一会话仍顺序处理。

## 何时使用 / 何时不用

**使用**：
- 用户要安装、升级宿主 CLI 平台，或问「装哪个、怎么登录、登录态还有没有效」；
- 模型被拒（`personal_free_user` 类账号限制）、目录标价与实际不符、别名找不到精确 ID；
- `selectedPlatforms`、基础默认、三档、角色、会话平台、项目根需要对齐；
- 内核升级、控制台登录自启（完整 runbook 见 [runtime-lifecycle.md](runtime-lifecycle.md)）。

**不用**：
- 阶段二（公网 HTTPS、Cloudflare、手机 App）：只走 Playbook 阶段二章节。手机 App 的设备令牌扫码绑定与浏览器侧 Access 邮箱认证是两条独立链路；本技能不新增、不改变任何登录邮箱、域名或移动端决策。
- 产品功能开发、真实调度规则修改、部署发布：需独立授权，不在本技能内。

## 输入与非目标

- 输入：用户明确选择的平台清单、用户明确确认的 Git 项目根目录、既有 `AGENT_AUTOLOOP_HOME` 运行目录。
- 复用既有运行目录（与上游内核同目录），**绝不另建第二套**：另建会多出第二份密钥、第二个系统服务并抢占端口。先只读盘点再动第一刀；写文件一律「备份 + 临时文件 + rename」，保留 0600/0700 权限；保留用户已有 agents/rules/roles/projects，**不做整体重装或重新 `init`**。
- 非目标：不扫描、不登记用户主目录下的每个 Git 仓库——用户选择的 `projectRoots` 是所有项目选择器的唯一来源；不自动登录、不采集任何密钥；不替用户购买套餐、升级账号或切换身份。

## 平台身份：WorkBuddy 三个产品不要混

| 产品 | 形态/可执行 | 用途 | 本控制台登记？ |
| --- | --- | --- | --- |
| WorkBuddy 桌面版 | 桌面应用 | 桌面端使用 | 否，不作为执行端登记 |
| `@workbuddy/cli-vnext` | `workbuddy` | API/OAuth CLI | 否，不是编码 CLI，不登记为 `codebuddy` |
| `@tencent-ai/codebuddy-code` | `codebuddy` | 编码 CLI | **是**：配置目录 id `codebuddy`（`selectedPlatforms`），rules 登记执行者稳定 id 常为 `workbuddy`；命令 `codebuddy --acp` |

- 编码 CLI 安装：`npm install -g @tencent-ai/codebuddy-code`；官方文档入口：[产品主页与文档](https://cnb.cool/codebuddy/codebuddy-code)（随包 README 所列）与 [Playbook 1.1a](../../playbook.md) 的链接。
- **`codebuddy` 的交互登录入口与沙盒边界**（据 2.188.1–2.192.0 的 `codebuddy --help`、随包源码与实测）：它没有 `auth`/`login` 子命令；不带 `-p` 直接运行 `codebuddy` 进入交互会话，在会话里用斜杠命令 `/login` 登录（CHANGELOG 记载 `/login` 在设置了 `CODEBUDDY_API_KEY` 或 `CODEBUDDY_AUTH_TOKEN` 时会提示冲突，须由本人按提示处理）。这一步必须由本人在**不受沙盒限制的系统原生终端**完成，Agent 不代登录、不读取或转写凭据。`codebuddy --acp` 在 `initialize` 中无论是否已登录都会返回 `authMethods`，客户端不得在 `session/new` 前自动调用 `authenticate`（会先登出已登录态）；登录完成后，可在原生终端经 `scripts/probe-acp.mjs` 发送无推理的 `initialize` + `session/new` 核实（返回 `authStatus: "authenticated"` 与模型清单即凭证可读；若在 WorkBuddy 沙盒内执行或启动控制台，`CodeBuddyExtension/Data/Public/auth/` 会触发 `Brokered file token policy decision: ask` 或 `EPERM` 导致 `unauthenticated`）。桌面版 WorkBuddy 登录与 `workbuddy`（API/OAuth）登录都不能代替它。版本变化后以当前 `--help` 与官方文档为准。
- **一次安装或登录只对这一个 CLI 客户端生效**：桌面版、`workbuddy`、`codebuddy` 的登录态互相独立；一个过期不推断其他也过期，逐个用该 CLI 自己的方式核实。诊断登录问题时，过期 OAuth 状态的处理是走该 CLI 官方流程拿**新的登录入口**，不是让用户翻找旧凭据。
- 不把 `workbuddy` 可执行文件登记为 `codebuddy`、不对它套用 `--acp`/`--permission-mode` 假设，除非当前官方文档加 ACP 握手实证支持。

## 证据阶梯（六层，不越级）

| 层 | 取证 | 结论边界 |
| --- | --- | --- |
| 1 已安装 | `command -v <命令>` + `<命令> --version` | 只证明装了；版本命令仅限 `--version` |
| 2 协议握手 | ACP `initialize` 建连（带超时与进程组清理） | 只证明协议适配；不证明认证、模型可用 |
| 3 目录清单 | 模型元数据可列出 | 只是 CLI 上报文案；`x0.00`/积分不是已核实的免费账单 |
| 4 认证证据 | 有界核验（CLI 状态、凭据存在性等） | 核不了写「需本人核实登录」，不标已登录 |
| 5 精确模型实跑 | `runtimeValidation` `recent-success` | 仅 `end_turn` 有非空文本、请求=回报精确 ID 才记；6 小时 TTL；绑定平台启动配置、可执行文件身份与精确请求模型；配置/CLI 升级即失效；无 HTTP 导入或 worker 自报入口；运行中显示验证中，不保留旧绿灯 |
| 6 真实任务验收 | 最小且获推理授权的真实任务 | 文件编辑、测试、权限回调（批准/拒绝）全链路；优先用户真实维护/开发任务，不做反复无谓 smoke |

- 多档共用同一有权限模型时，一份共享 `recent-success` 只覆盖该共享模型，**不等于逐档独立验证过**；报告时如实写共享口径。
- 探查进程必须带超时与进程组清理（SIGTERM → 短等 → SIGKILL），不留会话进程常驻。本仓库已有的有界实现是 `src/acp-probe.mjs`（`probeAcpMetadata`/`probeClaudeModels`，经 `scripts/probe-acp.mjs` 在独立进程组内执行），不依赖 `timeout`/`pgrep`（macOS 默认没有）。

## 精确模型 ID：发现命令

先走控制台已有的有界目录接口（内部带超时与进程清理，不发推理提示词）：`curl -s --max-time 60 "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/admin/platform-models"`，每个平台的 `models`/`modelOptions`、`authStatus`、`adapterKind`、`evidence` 即第 2–4 层证据。控制台未起时才直接探查，且必须给进程设上限并清理子进程：

| 平台 | 认证核验（只读、不发提示词） | 精确模型发现 |
| --- | --- | --- |
| Codex | `codex login status` | 本机 `~/.codex/models.json` 清单（接口读取同源） |
| Claude Code | `claude auth status`（默认 JSON） | `node docs/install/skills/configuring-runtime/probe-claude.mjs "$(command -v claude)"` 取 SDK `supportedModels()` 的 `resolvedModel`；它走 `probeClaudeModels`，超时后对进程组先 SIGTERM、再 SIGKILL，无需 `timeout`/`pgrep`；探不到时输出 `{"sdkModels":null}` 并退出 1（映射写「未知」）。不从 `sonnet`/`opus` 别名、标签或二进制字符串推映射 |
| WorkBuddy/CodeBuddy（`codebuddy`） | `codebuddy --help` 无 auth 子命令；无消耗的 `scripts/probe-acp.mjs`（`initialize` + `session/new`）可显式区分 `unauthenticated`（`Authentication required`，含沙盒拦截）与 `authenticated`（返回模型清单）；无模型清单但未报认证错时仍记「需本人核实登录」 | ACP `configOptions` / `session/new` 元数据，经 `scripts/probe-acp.mjs`（stdin 传 `{"command":["<codebuddy绝对路径>","--acp"],"metadata":true,"timeoutMs":5000}`，自带超时与进程组清理）或上面的接口；注意 `codebuddy` 使用 `#!/usr/bin/env node`，自启环境需带 `node` 所在 `PATH` |
| Easy Code（`easycode`） | `easycode --help` 有 `--acp`/`--prompt`；ACP 握手后检查 `~/.easycode-user/jwt-token.json` 是否存在且未过期（只查有效期，不读取凭据值），未找到或过期记 `unauthenticated`；模型清单出现非 `auto` 模型也可作为已登录证据 | ACP `session/new` 的 `models.availableModels` / `configOptions`，经 `scripts/probe-acp.mjs`（stdin 传 `{"command":["<easycode绝对路径>","--acp"],"metadata":true,"timeoutMs":5000}`）；登录由本人运行 `easycode --login-browser` 或 `easycode --login <API Key>`，Agent 不读取或转写凭据 |
| Gemini / OpenCode / Qwen | 本控制台尚无会话适配（目录 `adapter: none`）：只做第 1 层，认证与模型写「未知」，不编造命令 | 先读该 CLI 当前 `--help` 与官方文档 |

- 每步检查点与重入断点：`node scripts/doctor.mjs --phase local --json`（只读，可反复跑）。
- 登记与用途变更走 `node scripts/configure-workbuddy.mjs`（先 `--dry-run` 预览，状态锁内原子替换，保留其他执行者）；它不改模型，改模型见下节。
- 版本差异与未知状态如实保留：CLI 命令随版本可能变化，未知写未知，不编造。

## 配置一致性（六处咬合才算配置完）

| 配置 | 取值规则 | 核验 |
| --- | --- | --- |
| `config.json.selectedPlatforms[].model` | = 该平台模板执行者的**基础默认**精确 ID | doctor `selected-platform-*`（比对目录与实际配置） |
| 基础默认（ACP 平台） | 优先级：登记命令 `--model` > agent `model` 字段 > WorkBuddy/CodeBuddy 的 `~/.codebuddy/settings.json` `model`，Easy Code 的 `~/.easycode-user/settings.json` `preferredModel`；管理后台只编辑三档，**不提供基础默认编辑** | 同上 |
| 三档 light/standard/heavy | 每平台要么都填要么都不填；只从已发现目录选精确 ID | 管理后台保存校验 |
| 角色 dev/review/coord 主备 | 已登记平台且配齐三档；开发/调度不得落到只读执行者 | 管理后台保存校验 |
| 会话平台与档位 | 会话可开的可写平台且配齐三档；设计/普通各选一个平台+档位 | 管理后台保存校验 |
| `projectRoots` | 仅用户明确确认的 Git 根；重启后仍生效 | doctor `project-roots` + `GET /api/projects`（重启后复核一致） |

**基础默认被账号限制时的改法**：`defaultModelOf` 的优先级是登记命令里的 `--model` > agent `model` 字段 > `~/.codebuddy/settings.json`，所以只改 settings.json 压不过登记里已有的 `--model`；而 `configure-workbuddy.mjs` 不接受 `--model`，现有受支持的 API 也没有改基础命令模型的入口。用随技能分发的 [set-base-model.mjs](set-base-model.mjs) 一次改两处：登记命令的 `--model` 与 `config.json.selectedPlatforms[].model`。脚本在状态锁内执行，先过 `agent-autoloop check`，写前备份 `rules.json`/`config.json`（`.bak-<时间>-base-model`），保留文件权限，不读不打印任何密钥（JSON 解析失败也只报文件名）。两个文件无法一次原子替换，所以脚本先写事务日志 `.base-model-txn.json`（只含文件名与哈希）：进程在两次 rename 之间被杀后，再次 `--apply` 会在锁内用日志前滚到同一模型；若两处文件在中断后被别人改过，则拒绝覆盖并保留日志与备份，交人工处理。被杀进程留下的状态锁约 60 秒后过期回收，重入会等待它。预览遇到未完成事务只报告不写。`<id>` 取当前账号已实测可调用的精确 ID：

```bash
node docs/install/skills/configuring-runtime/set-base-model.mjs --root "$AGENT_AUTOLOOP_HOME" --agent <执行者id，常为 workbuddy> --model <精确模型ID>          # 预览
node docs/install/skills/configuring-runtime/set-base-model.mjs --root "$AGENT_AUTOLOOP_HOME" --agent <执行者id> --model <精确模型ID> --apply  # 写入
```

两个 id 不同：`--agent` 是 `rules.json` 里登记的执行者稳定 id（`workbuddy`）；`config.json` 的平台目录 id 是 `codebuddy`（脚本 `--platform` 默认值）。写入后：`node scripts/doctor.mjs --phase local --json` 至 `selected-platform-codebuddy` 通过，再到管理后台重存三档（生成的 `<平台>-tier-<档>` 执行者随保存重新生成），在维护窗口重启 Hub 前先过活跃 run 门禁。不为绕开限制手改 `rules.json` 其他字段。

**WorkBuddy 用途保持既有口径**：审计/只读 `read` + `plan`；开发走 `console-acp` + `edit` + `default`；设计会话批准前 `plan`、用户明确批准后才转 `default`；验收场景永远不用 `full`/bypass。

**Easy Code 接入口径**：包名 `easycode-ai`，可执行文件 `easycode`，ACP 命令 `easycode --acp`；默认 ACP 模式是 yolo，控制台在发提示词前强制切到 `default`。设计会话经 `_dvcode/plan/set {active:true}` 开启规划模式并用 `_dvcode/session/status` 回读确认，批准后关闭；暂不提供控制台「完全访问」开关。登录凭据位于 `~/.easycode-user/jwt-token.json`，Agent 只检查存在性与有效期，不读取、不输出内容。

## 账号受限模型

- 症状示例：ACP 只回 `Internal error`，CLI 日志有 `model [...] is not allowed for user type [personal_free_user]`。
- 处置：提取**脱敏**的模型 ID、错误码与原因（不上传含凭据的完整 CLI 日志）；保留该模型未通过的记录；在已授权配置范围内改用当前账号已实测可用的精确模型，并核验改后的基础默认与各档实际派发。
- **不能**靠重启、放宽文件权限或重复请求解决；不购买、不升套餐、不换身份。受限模型的恢复由用户自己恢复账号权限。
- 重试纪律：先定位失败原因再动作，有界重试；换模型须与用户账号兼容且不静默换平台/换模型跑长链。

## 完成汇报

最终报告列出：平台与 CLI 版本、请求与回报的精确模型、三档/角色/会话配置、项目根、逐项检查结果、所有未核实（unknown）项与恢复方向。不含任何凭据或私有路径。

## 常见错误

| 错误 | 现实 |
| --- | --- |
| 把 `workbuddy` 当 `codebuddy` 登记 | 三个产品身份不同；先查身份表再登记 |
| 握手成功就宣称「可用/已登录」 | 握手≠认证≠额度；按阶梯分层取证 |
| 把目录 `x0.00` 当免费凭据 | 只是 CLI 标注，不是已核实账单 |
| 三档填好就宣告全部模型就绪 | 只有实跑过的精确模型算验证过；共享证明不拆成逐档证明 |
| 基础默认受限却只改三档 | `selectedPlatforms` 验收看基础默认；按上文改法同步 |
| 服务自启用临时 worktree 当 cwd | worktree 会被回收；用主 checkout 稳定路径，见 [runtime-lifecycle.md](runtime-lifecycle.md) |
| 升级前不做备份/不查活跃 run | 无回滚点不动工；在途 worker 不重启服务 |

## 内核升级与服务自启

完整 runbook（备份、最新版探测、活跃 run 门禁、绝对 Node 路径与稳定 cwd、私有 env 文件引用、受控崩溃恢复验证）见 [runtime-lifecycle.md](runtime-lifecycle.md)。文档只描述步骤；触碰真实服务须按其前置门禁逐项核实。
