# billion-context 真机省额度自测记录（2026-12-28）

## 结论与证据边界

**真实长会话对照尚未执行，省额度未定论，不建议据本报告发正式版。** 两个宿主都停在“只能使用现有订阅、不得按量付费或新登录”的前置检查，未发起宿主模型生成请求。完成的是上游真实包的隔离安装、代理启动/回收、本地替身转发，以及补充回归；这些结果不等于宿主真机验收。

- 任务依据：[Spec §6.2](plugin-marketplace-spec.md#62-上线前真机省额度自测门禁开发合并后正式发版前由我们执行并经主人拍板)、[PRD §0、§6](plugin-marketplace-prd.md)。本轮事件转述卡片 636 已批准只测 Claude Code 与 Antigravity。
- 基线提交：`e1b3317ef60a5171c5278a6b2032a73d42dc0be5`；分支：`feat/billion-context-selftest`。
- 本轮不改产品源码、测试或全局宿主配置，不启动/重启正在运行的控制台，不部署、不发布、不登记台账；Kimi/Codex 按合同留待 2027-01-07 后补测。
- 临时脚本、安装包、npm 缓存与代理数据均放在本工作区 `.tmp/`，不提交。未读取或引用真实对话；报告不含令牌、账号、中转地址或全局配置内容。

## 1. 安装与运行环境

| 项目 | 观测 |
| --- | --- |
| Node.js | `v24.14.0` |
| Claude Code | `2.1.337` |
| Antigravity | 本机 `agy` CLI 存在，`--help` 支持 `--settings` 进程级覆盖；未采集版本，未运行模型 |
| billion-context | 固定安装 `0.1.219`，与当前接线实现注明的上游版本一致，未使用浮动 latest |
| 上游 `dist/index.js` SHA-256 | `826e00febb0d6271c2ac9976f3d49d72960ef5571fc62cfdc74fa71c8fe6da52` |
| 本地探针证据 JSON SHA-256 | `58bed9d630525bb0f0328853228c8bdffe8da4978e9233c34f40a4f115f2a228`（本机 `.tmp/runtime-evidence.json`，关键字段下附） |

安装前已阅读知情同意约束：对话可能在本机明文缓存，禁用上游自动更新，使用专用隔离目录，压缩可能打断缓存复用且短会话不保证省额度，异常回退直连。依据本次明确安装授权，使用 `installBillionContext` 的同意字段，不绕过安装器。

实际步骤：

1. 设置 `AGENT_AUTOLOOP_HOME=<worktree>/.tmp/billion-context-runtime`；npm 的缓存、临时目录及安装子进程的家目录也隔离到 `.tmp/`。
2. 调用 `installBillionContext({pluginDir, consentAccepted:false, version:'0.1.219', env})`，得到 `CONSENT_REQUIRED`，首次拒绝时插件目录不存在。这是门禁反例检查，不是产品缺陷的 RED。
3. 使用 `consentAccepted:true` 经默认安装器安装上游。第一次在默认 120000ms 下载超时，安装器退出且未写已安装配置；保留 npm 下载缓存，第二次把调用级 `installTimeoutMs` 设为 240000 后成功。未改默认产品设置。
4. 安装后的配置原始非敏感字段：

```json
{
  "installed": true,
  "version": "0.1.219",
  "consent": {
    "accepted": true,
    "acceptedAt": "2026-12-28T09:48:07.807Z",
    "version": "v1"
  },
  "enabled": true
}
```

5. 使用 `createProxyManager({pluginDir, env})` 启动真实上游包，使用 `loadConfig` 和 `buildSessionWiring` 构造开/关接线。代理进程的 `HOME`、XDG 配置/缓存/数据/状态目录及 `BILI_SESSIONS_DIR` 全部指向本工作区 `.tmp/`，使用 manager 原有禁自动更新参数，未全局安装。
6. 所有代理操作都在 `try/finally` 中调用 `manager.stop()`，同时关闭本轮本地替身 HTTP 服务。无须浏览器；未假定桌面浏览器连接可用。

## 2. Claude Code

### 步骤与原始观测

1. `claude --version` 返回 `2.1.337 (Claude Code)`。
2. `claude auth status` 返回下列字段；**`oauth_token` 标签本身不能证明消费的是订阅额度**：

```json
{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}
```

3. 将 `CLAUDE_CONFIG_DIR` 仅对进程指向 `.tmp/claude-config` 后重复检查，返回 `loggedIn:false, authMethod:"none"`。测试现有安全存储选择入口仍未得到可复用登录；未新登录、刷新或写入凭据。
4. 为解释差异，只读取既有用户设置的字段名与布尔分类：存在 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 配置；目标为非官方、非本地回环的中转；令牌不具有可识别的 Anthropic 订阅 OAuth 前缀。未输出或复制字段值。前缀检查不是计费鉴定，也不据此断言中转一定按量付费。
5. 当前证据无法确认该中转只扣订阅额度；按硬边界，不通过它提交模型请求，也不改用户设置。长会话埋事实/追问、开关对照、真实中转流式响应和宿主压缩操作均未开始。

### 四项结论

| 验收项 | 结论 | 原因 |
| --- | --- | --- |
| ① 自动触发压缩且关键记忆不丢 | 未测 | 没有真实长会话或压缩事件，不能用替身响应代替记忆验证 |
| ② 现有中转链路无断流 | 未测 | 未向真实中转发模型请求；本地非流式替身成功不证明真实流式链路 |
| ③ 计入缓存重建后净省 Token | 未测，未定论 | 开/关两组实际用量字段均缺失 |
| ④ 后台回执零误判、手动压缩双路径 | 未测 | 仅补充测试/纯函数检查成功；未验证真实宿主后台输出和按钮执行后的模型行为 |

发现的问题：已有“登录”状态不足以说明计费来源；隔离配置没有可直接复用的订阅身份。尚未得到产品缺陷的真机证据。**不建议发版。**

## 3. Antigravity

### 步骤与原始观测

1. 本机 `agy --help` 可运行，支持 `--settings`（仅当前进程生效），不使用正在运行的共享任务或新建模型会话。
2. 只读发现进程环境存在 Gemini API Key、中转地址和企业网关变量；仅记录“存在”，不输出值。为避免按量调用，子进程排除相关变量。
3. 不提供 API Key 时，`agy usage --json` 在本地校验阶段退出 1：

```text
modelProvider is set to "gemini" in settings.json, but the GEMINI_API_KEY environment variable is not set.
```

4. 使用进程参数 `--settings '{"modelProvider":""}'`，只排除凭据而保留网关地址时，退出 2：

```text
Error: usage is not available with an Enterprise LLM Gateway
```

5. 排除子进程的 `AGY_*`、`GOOGLE_*`、`GEMINI*` 与 API/授权令牌变量，并保持上述进程参数，再运行只读 `usage --json`，退出 1：

```text
Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.
```

6. 未执行提示中的登录操作，未发模型生成请求，未修改全局 `modelProvider` 或网关设置。现有登录可能不供本次 CLI 复用；本记录不推断桌面应用是否已登录。长会话开关对照未开始。

### 四项结论

| 验收项 | 结论 | 原因 |
| --- | --- | --- |
| ① 自动触发压缩且关键记忆不丢 | 未测 | 排除 API Key/企业网关后 CLI 要求登录，没有真实会话 |
| ② 现有中转链路无断流 | 未测 | 现有中转的订阅计费属性不明，未调用模型 |
| ③ 计入缓存重建后净省 Token | 未测，未定论 | 无宿主用量与开关两组长会话数据 |
| ④ 后台回执零误判、手动压缩双路径 | 未测 | 本地接线/决策测试不能代替 Antigravity 后台执行、原生压缩及插件折叠 |

发现的问题：当前 CLI 不能在排除 API Key/企业网关后复用订阅登录；不是本轮可通过修改全局配置或新登录解决的事项。尚无产品缺陷的真机证据。**不建议发版。**

## 4. 补充检查：真实上游包、本地替身与回归

以下内容是辅助证据，不能把上面任何一项“未测”改为“通过”。

- 真实上游代理在本地回环监听，manager 健康检查成功。对两个宿主分别调用开/关接线纯函数，关闭时 `wired:false`，开启时 `wired:true`；使用返回的会话请求头向本地替身各发一次 Anthropic 格式 JSON 请求，均返回 200 与 `fixture-ok`。
- 两次请求均是探针主动调用 HTTP，不是启动对应宿主；Antigravity 标签只说明接线分支，不是 Google 协议验收；非流式 JSON 响应不证明流式无断流。两次替身的零 Token 字段是人工 fixture，不能进入费用计算。
- `sanitizeCompressedOutput` 对合成的独立压缩提示行与 `agent-autoloop` 回执做了 2 个断言；`decideManualCompact` 对两宿主分别检查关闭插件返回 `native`、开启返回 `plugin-fold`，共 4 个断言。没有派真实后台任务，也没有操作真实 UI 按钮。
- `readStatsSnapshot(pluginDir)` 返回 `null`。这里只能确认当前没有可供该接口读取的统计，不能推断“压缩 0 次”或“节省 0 Token”，也未验证长期统计映射。

最终本地探针原始非敏感字段（时间为 UTC）：

```json
{
  "kind": "real-upstream-local-fixture-only",
  "version": "0.1.219",
  "health": {"status":"healthy","checkedAt":"2026-12-28T09:51:31.713Z","port":43801},
  "pid": 45257,
  "wiring": [
    {"host":"claude","off":false,"on":true,"sessionHeaderReturned":true,"localFixtureStatus":200,"localFixtureResponse":true},
    {"host":"antigravity","off":false,"on":true,"sessionHeaderReturned":true,"localFixtureStatus":200,"localFixtureResponse":true}
  ],
  "relaySeen": [
    {"method":"POST","path":"/v1/messages","session":"fixture-claude","synthetic":true},
    {"method":"POST","path":"/v1/messages","session":"fixture-antigravity","synthetic":true}
  ],
  "statsSnapshot": null,
  "syntheticReceiptChecks": 2,
  "manualDecisions": [
    {"host":"claude","pluginWired":false,"mode":"native"},
    {"host":"claude","pluginWired":true,"mode":"plugin-fold"},
    {"host":"antigravity","pluginWired":false,"mode":"native"},
    {"host":"antigravity","pluginWired":true,"mode":"plugin-fold"}
  ],
  "stopped": {"managerPid":null,"originalPidAlive":false,"health":"stopped"},
  "globalConfigUnchanged": true
}
```

`globalConfigUnchanged` 只涵盖开工时选取的 6 个常见配置位置（Claude 主配置/设置、Gemini 设置及两个 Antigravity 用户设置位置），按“存在性 + SHA-256”比较；不是整个用户目录审计。本轮没有编辑全局宿主配置。此前启动探针的代理 PID 43178 也已通过 `stop()` 回收且存活探测为 false。

## 5. Token 原始数据与计算口径

| 宿主/分组 | 模型生成请求数 | input_tokens | cache_read_input_tokens | cache_creation_input_tokens | output_tokens | 压缩/缓存重建用量 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude / 关闭 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| Claude / 开启 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| Antigravity / 关闭 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| Antigravity / 开启 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |

补测必须使用同一宿主、同一模型、相同合成事实及长会话步骤，两组分别埋事实并追问，保留每轮宿主/上游实际用量，包括压缩生成、压缩后首轮缓存重建和追问；不能把未上报当零，也不能把“估算压缩字符数”当“实际节省 Token”。

对于明确采用互斥分项的 Anthropic 用量，按每轮 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens` 汇总；开启组须含全部压缩与重建请求。若另一宿主的缓存字段已包含在总输入中，必须先按其实际字段语义去重，不能直接套用相加公式。`净省 Token = 关闭组总量 - 开启组总量`，`节省率 = 净省 / 关闭组总量`。本轮缺少两组实际用量，两个结果都为未知；订阅额度是否采用相同权重亦未测，不能推断净省订阅额度或金额。

## 6. 验证命令、问题与续接

实际执行了 `node .tmp/prepare-selftest.mjs`（首次超时，缓存复用重试成功）与 `node .tmp/runtime-probe.mjs`（最终退出 0；脚本均为本机临时探针，不随 PR 交付）。不改产品代码，本轮不声称完成了产品缺陷修复的 RED → GREEN。

补充回归命令：

```bash
env TMPDIR="$PWD/.tmp" node --test test/billion-context-runtime.test.mjs test/session-context-compact.test.mjs test/worker-receipt-boundary.test.mjs
git diff --check
```

首次回归为 112 项：110 通过、1 失败、1 跳过。唯一失败是 `P2-2a 默认安装器走异步安装，不得阻塞事件循环`：测试在本仓库内的临时目录生成无扩展名 CommonJS 假 npm，继承根目录 `type:module` 后出现 `require is not defined in ES module scope`。只在未跟踪的 `.tmp/package.json` 放入 `{"private":true,"type":"commonjs"}` 隔断测试临时目录的模块继承，再以相同命令复跑；未改测试或产品代码。最终退出 0，112 项中 111 通过、0 失败、1 跳过（`installed upstream accepts repaired bridge receipt without a repair turn` 未启用可选上游集成条件），耗时 46405.614708ms。`git diff --check` 退出 0。

安装时另观测到 npm 提示 `Unknown cli config "--auto-update"`：manager 把禁自动更新参数传给默认 npm 安装器，当前 npm 警告但重试安装成功。按任务范围仅记录，未修改实现。

尚未覆盖：真实自动压缩/事实召回、真实中转流式链路、两组缓存/Token 净额、真实后台回执与 UI 手动压缩、完整 `npm test` 和浏览器回归。报告修改不涉及 UI 或产品行为，不以补充测试代替正式发布门禁。

**续接条件**：由主人恢复可供 CLI 使用的现有订阅登录，或确认现有中转仅消耗已购订阅且无按量费用；之后仅接着执行真实长会话开关对照与缺失验收。沿用本工作区和已安装版本，不重复安装、不重复已完成业务；未确认前不发模型请求。完成后仍须按 PRD 补齐恢复后的 Kimi/Codex，并由主人另行拍板发版。
