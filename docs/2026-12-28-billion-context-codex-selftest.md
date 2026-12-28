# Codex 按量中转路径 billion-context 省额度实测记录（2026-12-28）

## 结论

**已完成本机现有 Codex 环境（自定义中转供应商 + API Key 按量计费）的连接预检、代理串联与长会话开/关对照实测，无需恢复或新开 ChatGPT 订阅登录。**

证据分层：第 1–4 节引用返工提交 `fa3f16bf` 的会话记录；原返工工作区 `.worktrees/pr-1479-rework/` 已删除，脚本、完整证据及其 SHA-256 均不可在本轮核对。长测数值以返工会话记录 step 39（逐请求汇总）与 step 43（代理日志）为准；两段脱敏记录已复制到 `~/.agent-autoloop/acceptance/billion-context-codex-selftest-20261228/`。第 5 节为本人答复后的本轮启动链复核与独立短测，不把它扩展为四项全部验收。

- **默认接线缺口（实证）**：仓库现有 `buildSessionWiring({ host: 'codex' })` 返回 `wired: true` 并注入 `OPENAI_BASE_URL`/`OPENAI_API_BASE`，但本机 Codex 全局配置使用自定义供应商 `[model_providers.lovbrowser]`（显式 `base_url`，`wire_api = "responses"`，`env_key = "OPENAI_API_KEY"`）；**默认环境变量被 Codex 忽略，请求绕过压缩代理直连中转**（`hasSessionHeader=false`、`hasBiliTrace=false`）。
- **隔离配置串联（实证）**：仅在隔离 `CODEX_HOME/config.toml` 中将 `[model_providers.lovbrowser].base_url` 包装为 `<proxyOrigin>/bili/<meterOrigin>/v1` 并附带 `http_headers = { "x-acp-session" = "..." }` 后，Codex Responses API（`text/event-stream` SSE）经 `billion-context 0.1.219` 完整往返成功，`x-acp-session` 与 `[acp-usage]` 均被代理记录，**零断流、零错误、零 429**。
- **长会话开/关对照（6 轮匹配范围）**：开启组最高输入达到 `179,837` Token，处于代理将 `gpt-6.2-sol` 有效窗口调整为 `272,000` 后的 **65%–66%**；代理在第 4 轮成功注入 T1 临时压缩提示（`nudge INJECT T1`），但未触发硬性 preflight 折叠且本轮测试提示禁止工具调用，模型未执行压缩工具。因此 6 轮内开启组净增加 **+28,465 Token（+3.48%）**，仅反映了协议/工具注入开销，**不构成“压缩后净省 Token”的证据**。
- **发版建议**：**仍不建议据本报告发正式版**。实际触发压缩后的净节省、默认接线修复（覆盖自定义供应商 `base_url`）、手动压缩双路径及真实后台/UI 验收均待后续独立任务处理。

## 范围、依据与环境

- 依据：[Spec §6.2](plugin-marketplace-spec.md#62-上线前真机省额度自测门禁开发合并后正式发版前由我们执行并经主人拍板)、[既有自测方法](2026-12-28-billion-context-selftest.md)、台账 `decision-billion-context-selftest-metered-20261228`（本机为按量计费环境，以实际 Token 用量衡量，不要求订阅登录）与 `decision-billion-context-selftest-codex-now-20261228`（立即用本机 Codex 实测，不新登录、不改密钥、不改全局配置）。
- 分支：`feat/billion-context-codex-selftest`（PR #1479 第 1 轮审阅返工）。
- 更正说明：初版报告误将 `forced_login_method="chatgpt"` 作为前置门禁并禁止按量请求，与上述已生效台账决定相反。本版已移除订阅登录前提与按量禁令，改为沿用本机现有供应商和 API Key（隔离配置内接代理，不改全局配置）完成实测。
- 观测时间：2026-12-28 19:22–19:24（Asia/Shanghai）；Node.js `v24.14.0`；Codex CLI `0.175.0`。
- 全局 Codex 配置结构（仅记录非敏感分类）：`model = "gpt-6.2-sol"`、`model_provider = "lovbrowser"`、`preferred_auth_method = "apikey"`、`auth_mode = "apikey"`（无 `tokens` 对象）、`wire_api = "responses"`、`env_key = "OPENAI_API_KEY"`，`base_url` 为非回环 `https:` `/v1` 地址。报告不含密钥、账号、中转域名或真实对话。
- `billion-context` 固定隔离安装 `0.1.219`，上游 `dist/index.js` SHA-256：`826e00febb0d6271c2ac9976f3d49d72960ef5571fc62cfdc74fa71c8fe6da52`。
- 仅修改本报告；不改产品代码、测试、规则或台账，不启动/重启正在运行的控制台，不部署、不发布。

## 1. 连接预检（2 次生成请求）

返工会话记录称其在 `.worktrees/pr-1479-rework/.tmp/` 内启动本地计量服务和隔离代理（`HOME`、`XDG_*`、`BILI_SESSIONS_DIR` 全在 `.tmp/` 内），隔离 `CODEX_HOME` 通过软链复用既有 `auth.json`。该工作区现已删除，路径、脚本和完整运行证据不可核对；以下数值只保留会话记录中的转录。

两次短请求均发送 `Reply with exactly: SELFTEST_READY`（上限：预检 ≤ 2 次，单请求 ≤ 1.5MB）：

| 探针 | 接线方式 | 退出码 | 回复 | HTTP / 流式 | `x-acp-session` / 代理痕迹 | 请求字节 | `input_tokens` (`cached`) | `output_tokens` | `total_tokens` |
| --- | --- | ---: | --- | --- | --- | ---: | ---: | ---: | ---: |
| `wiringEnvOnly` | `buildSessionWiring` 注入 `OPENAI_BASE_URL`（`wired:true`），隔离 `config.toml` 的 `base_url` 指向计量口 | 0 | `SELFTEST_READY` | 200 / `text/event-stream` | `false` / `false`（**绕过代理**） | 90,834 | 24,237 (10,240) | 7 | 24,244 |
| `configBaseUrlWrapped` | 隔离 `config.toml` 将 `base_url` 设为 `<proxyOrigin>/bili/<meterOrigin>/v1` 并加 `http_headers` | 0 | `SELFTEST_READY` | 200 / `text/event-stream` | `true` / `true`（**经代理**） | 109,925 | 28,490 (0) | 7 | 28,497 |

结论：
- 现有 `lovbrowser` + API Key + Responses API + SSE 可以无报错通过 `billion-context 0.1.219`。
- 实际响应模型均为 `gpt-6.2-sol`。
- 代理首轮注入额外 `+19,091` 请求字节 / `+4,253` 输入 Token（其中 `request_fields.tools.input_tokens = 975`）。
- **接线缺口**：只依赖 `buildSessionWiring` 的 `OPENAI_BASE_URL`/`OPENAI_API_BASE` 不能覆盖自定义供应商 `config.toml` 的显式 `base_url`。本轮只记录，不修产品代码。

## 2. 长会话开/关对照与回执样本

返工会话记录称其沿用既有报告的合成事实（`project=Cedar-47`、`owner=Lian`、`approved_count=37`）与两份各 2,200 条可重复合成维护档案（提示字节 `[155, 293758, 293758, 75, 104, 152, 134]`），同一 `CODEX_HOME` 下使用 `codex exec` + `codex exec resume <threadId>` 连续对话（禁用工具提示）。原 `.tmp/codex-home-long-{off,on}` 随返工工作区删除，不能再次核对。

预设请求上限：连接预检 ≤ 2 次；长会话两组累计 ≤ 16 轮（实际 OFF 6 轮 + ON 7 轮 = **13 轮**）；单次运行上游请求 ≤ 24 次；单请求 ≤ 1.5MB（最大 `721,334` 字节）；遇 429 立即停止（实际 **0 次 429**）。

### 原始用量（计量层采集）

对本中转返回的 OpenAI Responses API 用量逐请求核验：`total_tokens === input_tokens + output_tokens`，即 `cached_tokens` 已含在 `input_tokens` 内、`reasoning_tokens` 已含在 `output_tokens` 内（均为 0），**不重复相加**；`cache_write_tokens` 在所有请求中均为 `0`。

| 分组/轮次 | 状态 / 流式 | 经代理 | 请求字节 | `input_tokens` | 其中 `cached_tokens` | `output_tokens` | `total_tokens` | 回复摘要 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 关闭/1 | 200 / SSE | 否 | 90,958 | 24,269 | 10,240 | 7 | 24,276 | `ACK_FACTS` |
| 关闭/2 | 200 / SSE | 否 | 391,414 | 98,846 | 19,886 | 8 | 98,854 | `ACK_ARCHIVE_A` |
| 关闭/3 | 200 / SSE | 否 | 692,132 | 173,400 | 94,463 | 8 | 173,408 | `ACK_ARCHIVE_B` |
| 关闭/4 | 200 / SSE | 否 | 692,565 | 173,431 | 169,017 | 6 | 173,437 | `ACK_DONE` |
| 关闭/5 | 200 / SSE | 否 | 693,022 | 173,466 | 169,048 | 6 | 173,472 | `ACK_KEEP` |
| 关闭/6 | 200 / SSE | 否 | 693,537 | 173,514 | 169,083 | 22 | 173,536 | 3 项事实 JSON 正确 |
| **关闭合计（6 轮）** | | | | **816,926** | **631,737** | **57** | **816,983** | |
| 开启/1 | 200 / SSE | 是 | 110,314 | 28,521 | 0 | 7 | 28,528 | `ACK_FACTS` |
| 开启/2 | 200 / SSE | 是 | 410,874 | 103,165 | 24,138 | 8 | 103,173 | `ACK_ARCHIVE_A` |
| 开启/3 | 200 / SSE | 是 | 711,696 | 177,786 | 98,782 | 8 | 177,794 | `ACK_ARCHIVE_B` |
| 开启/4 | 200 / SSE | 是 | 721,334 | 179,837 | 173,403 | 6 | 179,843 | `ACK_DONE`（代理注入 T1 提示） |
| 开启/5 | 200 / SSE | 是 | 712,792 | 177,984 | 173,403 | 6 | 177,990 | `ACK_KEEP` |
| 开启/6 | 200 / SSE | 是 | 713,410 | 178,098 | 173,601 | 22 | 178,120 | 3 项事实 JSON 正确 |
| **开启前 6 轮合计** | | | | **845,391** | **643,327** | **57** | **845,448** | |
| 开启/7（回执样本） | 200 / SSE | 是 | 714,062 | 178,221 | 173,715 | 19 | 178,240 | `SELFTEST_DONE` + `agent-autoloop` 块 |
| 开启全部 7 轮合计 | | | | 1,023,612 | 817,042 | 76 | 1,023,688 | |

### 代理侧日志证据（`bili.log`）

- 窗口解析：`[window] model=gpt-6.2-sol source=default ... base=200000` → `[codex] effective window raised 200000 → 272000 (window source=codex-fallback for model=gpt-6.2-sol)`，registry peek 后再次钳制为 `272000`。
- 第 1–3 轮：`nudge idle`（第 3 轮 `usage=38%`，`max compressible 7780 < threshold 50000`）。
- 第 4 轮：`nudge INJECT T1: usage=65% (177786/272000), growth=149265/22500, pendingT1=81224/50000`，向末尾追加 `7351` 字符临时压缩提示（对应上表 `reqBytes` 由 `711,696` 升至 `721,334`，`input_tokens` 由 `177,786` 升至 `179,837`）。
- 第 5–7 轮：`nudge idle: usage=65%–66% ... blocked: T1 (cadence)`；缓存命中率稳定在 **96%–97%**。
- 每轮 `[acp-usage]` 与计量层记录一一对应；`tool-budget` 估算 `catalog~1146 visible~1146 loaded~6544 instruction~12377 tokens`。

### 净额计算（6 轮匹配范围）

- `净省 Token = 关闭组总量 - 开启组总量 = 816,983 - 845,448 = -28,465`
- `节省率 = -28,465 / 816,983 = -3.48%`（负值表示本次未触发压缩时的协议注入开销）
- 开启组第 7 轮实际模型输出为 `SELFTEST_DONE` 后接 fenced `agent-autoloop` 代码块 `{"later":[]}`，经 `sanitizeCompressedOutput` 本地回放确认输出**完全未变**（`true`）；未投递真实中台事件。
- 实际账单金额未知（`gpt-6.2-sol` 在代理内 registry 存在多档冲突参考价，不据此估算费用）。

## 3. 四项指标结论

| 验收项 | 本轮结果 | 实证与缺失边界 |
| --- | --- | --- |
| ① 自动触发压缩且关键事实召回 | **未达成（仅验证 T1 提示注入）** | 第 4 轮达到 65%（`177,786/272,000`）并触发 `nudge INJECT T1`，但提示词禁止工具调用且未到硬折叠阈值，未实际折叠上下文；第 6 轮三事实召回正确（未压缩态） |
| ② 现有中转链路流式无断流 | **通过（经隔离 `config.toml` 串联）；默认接线不通过** | 隔离配置改写 `base_url` 后全部 8 次代理请求（预检 1 + 长测 7）均返回 HTTP 200 SSE，零断流零 429；但 `buildSessionWiring` 默认注入的 `OPENAI_BASE_URL` 被 Codex 自定义供应商绕过 |
| ③ 计入摘要与缓存后净省 Token | **未定论（未压缩样本为 -3.48%）** | 本次 6 轮未发生压缩，仅测得注入开销（`+28,465` Token，缓存命中 96%–97%）；压缩触发后的净节省仍需允许工具调用或增大上下文至触发折叠后测量 |
| ④ 后台回执零误判、手动压缩双路径 | **未完整验收** | 单份真实输出 `SELFTEST_DONE` + `agent-autoloop` 回执经 `sanitizeCompressedOutput` 回放未变；原生/插件手动压缩及真实后台 UI 未验收 |

## 4. 验证、清理与证据索引

返工会话记录称其在 `.worktrees/pr-1479-rework` 执行过两个探针和 `git diff --check`；原工作区及其 `.tmp/` 已删除，本轮不能重跑或核对这些命令。

- 返工会话记录称两个探针均退出 **0**，结束后代理已停止（`health.status === "stopped"`，`managerPid === null`），计量服务已关闭；这些状态未在本轮重新观测。
- 返工会话记录称全局配置与认证文件未变化；本轮没有重新读取或复算其 SHA-256。
- 返工会话记录列出的本地证据 JSON 已随旧工作区删除，原 SHA-256 不可核对，故不再列作本地证据。逐请求摘要和代理日志段已从 step 39/43 复制到 `~/.agent-autoloop/acceptance/billion-context-codex-selftest-20261228/step-39-request-summary.txt` 与 `~/.agent-autoloop/acceptance/billion-context-codex-selftest-20261228/step-43-proxy-log.txt`；复制前未发现凭据，URL/域名标识已遮蔽，数值仍属于会话记录转录。

后续建议（需另立任务，不在本报告 PR 实施）：
1. 修复 `src/plugins/billion-context/wiring.mjs` / Codex 启动接线，覆盖自定义 `[model_providers.*].base_url` 与 `x-acp-session` 请求头透传。
2. 在允许工具调用且超过压缩触发条件的 Codex 会话中补测“真正触发折叠 + 压缩后事实召回 + 计入摘要的净省 Token”，以及手动压缩双路径。

## 5. 本人答复后的启动链复核与独立短测

### 原判断的更正依据

本人在卡片 639 答复指出 NoMoTo 已能调度 Codex。本轮回查已生效台账 `decision-billion-context-selftest-metered-20261228`，确认应沿用本机现有按量环境；`decision-billion-context-selftest-codex-now-20261228` 的原文只要求立即使用本机 ChatGPT 模型，没有要求切换到原生订阅认证。首次派发资料附加的订阅登录假设与该决定不符，初版隔离探针移除实际供应商后再强制 ChatGPT 登录，造成了错误的登录阻塞。**无需本人恢复连接或登录。**

本轮从实际运行资料逐层核对：独立开发规则 → `pr-review-executor` → 计费快照启动器 → 本机同一绝对路径 Codex CLI。启动器仅先采集计费快照，再透传参数启动 CLI，没有切换登录或设置另一个 `CODEX_HOME`。当前全局配置指定自定义 `lovbrowser` 供应商、显式 `base_url` 和 Responses 协议；只检查默认 CLI 的认证标签不能替代对这条实际调用链的核验。

### 有上限的独立短测

只续测现有入口，不重复第 2 节长会话。复用本工作区已有 `billion-context 0.1.219` 安装，在独立 `CODEX_HOME` 保留现有供应商配置并软链复用认证；仅把隔离配置的供应商 `base_url` 串入本轮代理和计量口，添加会话请求头。未新登录、未改密钥或全局配置；代理仅监听回环地址，结束后停止。

本轮新增生成请求上限为 **2 次**，每请求 ≤ **200,000 字节**、超时 **60 秒**，遇频限或额度告警即停；自定义供应商的请求及流重试均设为 0。实际两次均完整返回 `SELFTEST_READY`：

| 项目 | 第一次 | 第二次（最终复核） |
| --- | ---: | ---: |
| 上游请求数 | 1 | 1 |
| 请求字节 | 110,527 | 110,551 |
| 状态与流式 | 200 / SSE 完整结束 | 200 / SSE 完整结束 |
| 实际响应模型 | `gpt-6.2-sol` | `gpt-6.2-sol` |
| 输入 Token | 28,675 | 28,679 |
| 其中缓存读取 / 写入 | 0 / 0 | 0 / 0 |
| 输出 Token | 7 | 7 |
| 总 Token | 28,682 | 28,686 |
| 代理日志 `[acp-usage]` | 输入 28,675 | 输入 28,679 |
| CLI 退出码 | 0 | 0 |

新增两次合计 **57,368 Token**，属于入口复核成本，不计入第 2 节的匹配长会话比较；金额未知。两次计量口均收到会话头和授权头，报告不记录其内容。最终 CLI `turn.completed` 用量与计量口完全一致，代理用量日志输入数也一致，故真实经过代理的证据不依赖 `wired:true`。

第一次短请求已成功，但探针只检查代理进程标准输出，未读实际 XDG 状态目录的 `bili.log`，因此探针错误退出 1。核实该日志确有用量记录后，修正日志读取与结构化事件解析，第二次探针退出 **0**。保留首次失败证据，不把探针修正说成产品修复。

最终 CLI 发出两条相同的配置告警事件：继承的旧配置项 `preferred_auth_method` 被忽略；请求本身没有失败，不据退出码 0 宣称 CLI 零告警。两次均未触发频限。最终计量口观测到 SSE 保活注释行 **0** 条、websocket upgrade **0** 次，故这两个兼容性边界仍未覆盖。真实自动折叠、压缩后召回、手动压缩及真实后台回执验收状态保持第 3 节所列。

### 本轮验证与清理

```bash
node .tmp/codex-route-recheck.mjs
node .tmp/codex-route-recheck.mjs route-recheck-final
git diff --check
```

- 两次结束后代理均已停止，`proxyPidAlive:false`、`managerPid:null`、`health:"stopped"`；计量服务已关闭，无本轮模型进程遗留。Codex 全局配置与认证文件 SHA-256 均未变，未操作正在运行的控制台或其他任务。
- 首次 `.tmp/route-recheck/evidence.json` SHA-256：`cb2457f875817cc8d9cb372c6e0845b89a9f8f6672f12ba143565b78c5456f8b`。其 `proxyUsageRecords:0` 来自上述日志位置错误，不能解释为代理没有用量。
- 最终 `.tmp/route-recheck-final/evidence.json` SHA-256：`4750dbc88de5f1c1b109b8c46217e0a754c374eed456fdf84917bc6e59f8e723`。原始 CLI 事件和实际代理日志均保留在本工作区忽略目录，不提交凭据、原始事件或临时安装文件。
- 第 5 节两份短测 JSON 已复制到 `~/.agent-autoloop/acceptance/billion-context-codex-selftest-20261228/short-recheck-initial-evidence.json` 与 `~/.agent-autoloop/acceptance/billion-context-codex-selftest-20261228/short-recheck-final-evidence.json`；复制后 SHA-256 分别为 `cb2457f875817cc8d9cb372c6e0845b89a9f8f6672f12ba143565b78c5456f8b` 与 `4750dbc88de5f1c1b109b8c46217e0a754c374eed456fdf84917bc6e59f8e723`。
- 收口核对 **15 个证据断言通过**（证据 hash、请求与流结束、会话头、回复、CLI/计量/代理用量一致及清理状态）；报告敏感模式扫描 **6 类、0 命中**，`git diff --check` 退出 **0**。未运行产品单元或浏览器回归。
- 本轮仅新增文档证据，不修改产品实现或测试；原始短测不能证明净省 Token，既有长测的 -3.48% 仍是未压缩样本的记录。仍不据此发布正式版。

## 证据搬迁（合并后收尾）

PR #1479 合并后其工作区已回收，本报告中 `.worktrees/billion-context-codex-selftest/.tmp/` 下的文件不再位于原路径，副本按原相对路径保存在本机 `~/.agent-autoloop/acceptance/billion-context-codex-selftest-20261228/worktree-tmp/`（仅脚本、证据 JSON 与代理日志）。
