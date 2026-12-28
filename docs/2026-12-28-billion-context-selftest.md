# billion-context 真机省额度自测记录（2026-12-28）

## 结论与证据边界

**按量续测已完成：Claude 单次合成长会话中，计入外部摘要调用与缓存分项后，成功请求已上报 Token 从 949811 降至 686846，减少 262965（27.69%），压缩后三个事实均正确召回。实际金额节省仍未定论，不建议据本报告发正式版。** Antigravity 的现有按量 Gemini 路径绕过压缩代理；Claude 插件手动压缩尝试被拒绝/无操作，未完成成功折叠验收。两宿主门禁尚未齐备。

初测报告 [PR #1476](https://github.com/halfmoon82/multiagent-autoloop/pull/1476) 已合入。之后主人明确纠正本机使用按量计费，并同意继续测 Token 节省；本次沿用现有中转凭据、隔离安装和工作区补测，没有要求恢复订阅登录。**第 1–6 节保留初测当时的历史观测，其中的“未测”和续接限制不代表当前状态；最新结果以第 7 节为准。**

- 任务依据：[Spec §6.2](plugin-marketplace-spec.md#62-上线前真机省额度自测门禁开发合并后正式发版前由我们执行并经主人拍板)、[PRD §0、§6](plugin-marketplace-prd.md)。本轮事件转述卡片 636 已批准只测 Claude Code 与 Antigravity。
- 基线提交：`e1b3317ef60a5171c5278a6b2032a73d42dc0be5`；分支：`feat/billion-context-selftest`。
- 本轮不改产品源码、测试或全局宿主配置，不启动/重启正在运行的控制台，不部署、不发布、不登记台账；Kimi/Codex 按合同留待 2027-01-07 后补测。
- 临时脚本、安装包、npm 缓存与代理数据均放在本工作区 `.tmp/`，不提交。未读取或引用真实对话；报告不含令牌、账号、中转地址或全局配置内容。

## 1. 安装与运行环境

| 项目 | 观测 |
| --- | --- |
| Node.js | `v24.14.0` |
| Claude Code | `2.1.337` |
| Antigravity | 本机 `agy` CLI 存在，`--help` 支持 `--settings` 进程级覆盖；初测未运行模型，按量续测见第 7 节 |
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

## 2. Claude Code（初测历史）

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

## 3. Antigravity（初测历史）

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

## 4. 补充检查：真实上游包、本地替身与回归（初测历史）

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

## 5. Token 原始数据与计算口径（初测历史）

| 宿主/分组 | 模型生成请求数 | input_tokens | cache_read_input_tokens | cache_creation_input_tokens | output_tokens | 压缩/缓存重建用量 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude / 关闭 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| Claude / 开启 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| Antigravity / 关闭 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| Antigravity / 开启 | 0 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |

补测必须使用同一宿主、同一模型、相同合成事实及长会话步骤，两组分别埋事实并追问，保留每轮宿主/上游实际用量，包括压缩生成、压缩后首轮缓存重建和追问；不能把未上报当零，也不能把“估算压缩字符数”当“实际节省 Token”。

对于明确采用互斥分项的 Anthropic 用量，按每轮 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens` 汇总；开启组须含全部压缩与重建请求。若另一宿主的缓存字段已包含在总输入中，必须先按其实际字段语义去重，不能直接套用相加公式。`净省 Token = 关闭组总量 - 开启组总量`，`节省率 = 净省 / 关闭组总量`。本轮缺少两组实际用量，两个结果都为未知；订阅额度是否采用相同权重亦未测，不能推断净省订阅额度或金额。

## 6. 验证命令、问题与续接（初测历史）

实际执行了 `node .tmp/prepare-selftest.mjs`（首次超时，缓存复用重试成功）与 `node .tmp/runtime-probe.mjs`（最终退出 0；脚本均为本机临时探针，不随 PR 交付）。不改产品代码，本轮不声称完成了产品缺陷修复的 RED → GREEN。

补充回归命令：

```bash
env TMPDIR="$PWD/.tmp" node --test test/billion-context-runtime.test.mjs test/session-context-compact.test.mjs test/worker-receipt-boundary.test.mjs
git diff --check
```

首次回归为 112 项：110 通过、1 失败、1 跳过。唯一失败是 `P2-2a 默认安装器走异步安装，不得阻塞事件循环`：测试在本仓库内的临时目录生成无扩展名 CommonJS 假 npm，继承根目录 `type:module` 后出现 `require is not defined in ES module scope`。只在未跟踪的 `.tmp/package.json` 放入 `{"private":true,"type":"commonjs"}` 隔断测试临时目录的模块继承，再以相同命令复跑；未改测试或产品代码。最终退出 0，112 项中 111 通过、0 失败、1 跳过（`installed upstream accepts repaired bridge receipt without a repair turn` 未启用可选上游集成条件），耗时 46405.614708ms。`git diff --check` 退出 0。

安装时另观测到 npm 提示 `Unknown cli config "--auto-update"`：manager 把禁自动更新参数传给默认 npm 安装器，当前 npm 警告但重试安装成功。按任务范围仅记录，未修改实现。

尚未覆盖：真实自动压缩/事实召回、真实中转流式链路、两组缓存/Token 净额、真实后台回执与 UI 手动压缩、完整 `npm test` 和浏览器回归。报告修改不涉及 UI 或产品行为，不以补充测试代替正式发布门禁。

**当时的续接条件（现已由按量测试答复替代）**：等待澄清计费方式后，再沿用本工作区和已安装版本执行缺失验收。主人已澄清本机按量使用，后续执行结果如下；不再等待订阅登录。Kimi/Codex 仍按合同留待 2027-01-07 后补测，发版仍需另行拍板。

## 7. 按量续测（最新结果）

### 7.1 方法、范围与停止条件

使用真正的 Claude Code / `agy` CLI、上游 `0.1.219` 和仓库原有 manager/wiring。凭据只从现有环境传给子进程，不写入临时凭据文件，不新登录、不改密钥。HOME、宿主配置目录、应用数据、代理状态和临时脚本均隔离在本工作区 `.tmp/`。Claude 禁用宿主工具、hooks/MCP 与持久会话记忆；Antigravity 使用 `--no-server`、独立目录和 plan 模式，并在提示中禁止工具操作；两者只使用合成内容。未操作正在运行的控制台或浏览器。

计量 HTTP 服务串在 billion 代理之后、既有中转之前，转发原请求并采集上游响应的 usage；关闭组直接经过相同实现的计量服务，最终开启组为后续独立运行，并非同时执行。它同时计量代理自行发出的非流式摘要调用，而非只信任 CLI 的单轮汇总。流式用量按同一响应的最终字段合并，不把开头/结尾重复出现的字段相加；最终探针支持 gzip/deflate/br 解码，关闭组成功响应均已采得 usage。未改变压缩阈值或上游默认策略。

Claude 固定 `--model haiku`，实际响应模型为 `claude-haiku-5-5`。为隔离插件效果，两组均禁用 Claude 原生自动 compact；原生手动 `/compact` 另测。每组设置 CLI `--max-budget-usd 0.50`，但它是调用后的软检查，不能作为硬扣费上限；另外设置每次运行最多向上游发起 24 次请求、单请求 1.5MB 和轮次超时。频限后最后开启组采用请求间隔 10 秒，未通过更换凭据绕行。

相同前六条用户提示依次为：埋入三个事实、档案 A、档案 B、结束档案审阅、保留事实、JSON 事实追问。字节数为 `[215, 266251, 266251, 47, 100, 100]`，两组提示 SHA-256 逐一断言相同；每份档案由 2200 条可重复生成的合成维护记录组成。事实是 `project=Cedar-47`、`owner=Lian`、`approved_count=37`。结果只适用于这一个样本；不是十亿 Token 压力测试或任意业务质量保证。

### 7.2 Claude 自动压缩与原始用量

关闭组完成前六轮并正确召回三个事实。最终开启组在第 3 轮转发前自动 preflight 压缩，日志显示默认窗口判定为 200000、早期范围被折叠成一个块；之后第 6 轮仍正确召回三个事实。事实追问前没有发送手动压缩命令。CLI 模型元数据给出 1M 窗口，而代理按 200k 触发，这是本次实际环境的差异，不据此推断所有模型都会在该点触发。

以下为上游成功响应的最终互斥用量字段。`I=input_tokens`，`CW=cache_creation_input_tokens`，`CR=cache_read_input_tokens`，`O=output_tokens`。思考 Token 已含在 O 中，不重复计入。

| 分组/用户轮次 | 请求类型 | I | CW | CR | O |
| --- | --- | ---: | ---: | ---: | ---: |
| 关闭/1 | 普通 | 78 | 0 | 754 | 5 |
| 关闭/2 | 普通 | 104922 | 50 | 754 | 5 |
| 关闭/3 | 普通 | 209815 | 53 | 804 | 5 |
| 关闭/4 | 普通 | 209838 | 53 | 857 | 5 |
| 关闭/5 | 普通 | 209877 | 56 | 910 | 5 |
| 关闭/6 | 事实召回 | 209911 | 56 | 966 | 32 |
| 开启/1 | 普通 | 184 | 0 | 7718 | 5 |
| 开启/2 | 普通 | 105101 | 90 | 7718 | 35 |
| 开启/3 | 外部摘要，非流式 | 109492 | 0 | 0 | 1082 |
| 开启/3 | 压缩后普通响应 | 105770 | 86 | 7718 | 76 |
| 开启/4 | 普通 | 105820 | 157 | 7718 | 5 |
| 开启/5 | 普通 | 105931 | 86 | 7875 | 63 |
| 开启/6 | 事实召回 | 106037 | 86 | 7961 | 32 |
| **关闭合计：6 次成功请求** | | **944441** | **268** | **5045** | **57** |
| **开启合计：7 次成功请求** | **含摘要** | **638335** | **505** | **46708** | **1298** |

计算：关闭 `944441 + 268 + 5045 + 57 = 949811`；开启 `638335 + 505 + 46708 + 1298 = 686846`；差额 `949811 - 686846 = 262965`，比例 `262965 / 949811 = 27.6860%`。其中摘要本身消耗 `109492 + 1082 = 110574`，已包含在开启组；压缩后首轮及后续缓存写入/读取也已逐请求计入，不再叠加一笔估算的“缓存重建费”。

此处是**成功请求已上报 Token 的净减少**：匹配范围内关闭/开启各有 4/6 次无 usage 的上游错误响应，不能把错误的未知计费用量视为零，因此不能声称完整账单已净省。各类 Token 单价不同，CLI 显示的价目估算也不是中转账单。更早一次开启组的上游理论账本还出现负的 `netSaved`/回本估算，它采用假定缓存基线，不能代替上述实际开关对照，也不能用上述 Token 比例覆盖它。

短会话也不保证省量：两组均正确返回 `SELFTEST_READY`，关闭为 `I29/CW754/CR0/O11`，开启为 `I135/CW7718/CR0/O11`，显示本次注入协议的额外开销。

### 7.3 Claude 回执与手动压缩

自动压缩后的第 7 轮实际模型输出为 `SELFTEST_DONE`，随后是独立 fenced `agent-autoloop` 块，JSON 为 `{"later":[]}`。以这份真实输出在本地回放 `sanitizeCompressedOutput` 和 `ConsoleWorkerRequests.finish()`，3 个断言确认文本不变、worker 边界保留和 JSON 可解析；使用假 manager，没有投递真实中台事件。只能判定这个样本未误判，不能宣称所有后台业务回执“零误判”。

原生路径另开关闭插件的会话：埋事实、12000 字符合成档案、`/compact`、事实追问。4 个 CLI 结果均为 success，compact 当轮结果文本为空，但计量层捕获了摘要调用（`I2160/CW4683/CR804/O1096`），并非零消耗。原生 compact 前一普通响应输入分项合计 5450，compact 后追问输入分项合计 1803，三个事实仍全部正确。没有操作控制台 UI 按钮。

插件路径在最终开启组第 8 轮发送生产 `buildPluginFoldPrompt({language:'en'})`。上游确实收到两次 `compress`：第一次日志为 `REFUSED ... no net shrink (net delta=-389 tok)`，第二次为 `no-op ... 0 blocks`（近期保护区内无可折叠内容）。模型如实说明未折叠，第 9 轮仍召回三个事实。因此**插件手动成功折叠验收不通过**；拒绝本身不足以认定产品实现有错，也不能用自动折叠成功替代手动路径。未扩大负载继续付费追求成功样本。

### 7.4 Antigravity：按量链路成功，压缩接线未覆盖

保持现有 `modelProvider:gemini`，仅在隔离进程中复用既有 Gemini Key 与中转地址。首次选择的模型名不被 CLI 接受，模型请求为 0；按 CLI 实际目录改用 `Gemini 3.8 Flash (Low)` 后，开/关各一次真实调用成功，均返回 `SELFTEST_READY`，CLI 退出 0。

| 分组 | input_tokens | output_tokens | cache_read_tokens | total_tokens |
| --- | ---: | ---: | ---: | ---: |
| 关闭 | 18074 | 4 | 0 | 18078 |
| 开启 | 18081 | 4 | 0 | 18085 |

**接线缺口**：`buildSessionWiring(host:'antigravity')` 开启时改的是 `CLOUD_CODE_URL`，返回 `wired:true`；实际 Gemini provider 使用的 `GOOGLE_GEMINI_BASE_URL` 仍指向原中转计量入口。两个请求都直接以 generateContent 到达计量服务，代理日志中 `[acp-usage]` 数量为 0，没有压缩工具注入。现有接线的“已开启”不能证明此按量路径已串入代理。本轮只记录，不修产品。

因此停止该路径的长会话付费试验：短请求成功只能证明原有直连中转可用；不能拿它验收压缩串联、自动压缩、净节省或手动折叠，也不能将两次短请求的差额当作压缩效果。

### 7.5 最新四项结论与发版建议

| 验收项 | Claude Code | Antigravity 现有按量 Gemini 模式 |
| --- | --- | --- |
| ① 自动压缩且关键记忆不丢 | **通过（本次合成样本）**：真实自动折叠，三个事实召回正确 | **未测**：请求绕过代理，未做无效长测 |
| ② 既有中转串联无断流 | **通过（成功流式样本）**：能经代理完成响应；另有频限错误，不能声称全程无错误 | **不通过**：原中转直连成功，压缩串联未成立 |
| ③ 计入重建后净省 Token | **通过（成功请求已上报范围）**：含摘要/缓存减少 27.69%；失败请求计费、实际金额未知 | **未测、未定论**：无有效压缩对照 |
| ④ 后台回执零误判、手动双路径 | **不通过（完整门禁）**：单份真实回执本地回放正常，原生 compact 成功；插件手动未折叠，真实后台业务/UI 未验收 | **未测**：未进入压缩路径 |

**仍不建议发正式版**。已得到 Claude 这个样本的 Token 减少证据，尚不能推出订阅额度节省、真实账单省钱、两宿主全路径兼容或正式后台业务可用。待补边界是 Antigravity provider 接线、插件手动成功折叠、真实后台/UI 验收，以及合同要求后续补测的 Kimi/Codex；缺陷修复须另立任务，不在这次报告中实施。

### 7.6 诊断消耗、清理与证据索引

下表包含诊断/中断消耗，不能只展示最终获选的样本。CLI 金额列为各组最后一个 `total_cost_usd` 的累计价目估算之和，不是中转实付，也不能覆盖代理隐藏摘要及未知错误的全部费用。

| 本地运行名 | 上游成功响应 | 其中缺 usage | 上游错误响应 | 本地 guard 拦截 | Claude CLI 价目估算 USD |
| --- | ---: | ---: | ---: | ---: | ---: |
| claude-smoke | 2 | 0 | 4 | 0 | 0.001086400 |
| claude-long | 9 | 0 | 15 | 8 | 0.631147720 |
| claude-long-ononly | 9 | 1 | 1 | 0 | 0.320874555 |
| claude-long-ononly-final-manual | 12 | 0 | 10 | 0 | 0.429204705 |
| claude-native | 4 | 0 | 14 | 0 | 0.002175155 |
| agy-smoke（模型名不支持） | 0 | 0 | 0 | 0 | 不适用 |
| agy-flash-smoke | 2 | 0 | 0 | 0 | 不适用 |

Claude CLI 累计价目估算为 1.384488535 USD，实际总账单未知。首次长测关闭组第 7 轮已产生响应后触发 `error_max_budget_usd`（该组累计估算 0.57787199 USD），所以匹配比较止于成功完成的第 6 轮，而非隐藏该轮消耗。随后首次开启组两轮后被频限/请求 guard 中断，保留证据并回收进程；独立开启重试曾因非流式响应解码缺口漏记一次摘要 usage，未用于完整对照。修正本地计量探针后才形成第 7.2 节的最终开启数据，未修改产品。

另观察到一次冷启动健康探针先返回 503，代理随后约 20ms 进入监听就绪。该次无模型调用且已回收；后续探针保留初始失败证据，只对已启动子进程延迟 1 秒再 `checkHealth()`。这里只记录启动就绪时序，不宣称已修复。

所有运行结束时计量服务器均关闭、自己的 CLI 子进程均记录退出、manager PID 为 null、原代理 PID 存活探测均为 false；全局配置抽样存在性/SHA 对比均未变化。Claude 的 143 退出来自测试结束主动 SIGTERM，不是把 CLI 长驻误报为已回收。范围仅限本轮进程及前述抽样配置，不是整个系统审计。

本机原始证据保留在未跟踪的 `.tmp/<运行名>-paid-evidence.json`，包含实际 usage、提示 hash 与退出/清理状态。报告仅摘录脱敏数据，不提交可能含中转错误细节的原始文件。关键 SHA-256：

| 证据 | SHA-256 |
| --- | --- |
| 关闭长测（claude-long） | `82acae4c2d01a4f1666cd0ce93410869e802072ee83db63e5827962c1b20a8aa` |
| 最终开启长测及手动路径 | `0daed6e9738dbded4bc79db054412dfab837c303136045e82b19d117d4937eaf` |
| 原生 compact | `9ac09c68cb11bfcb6d57b8d4b5e46467fa9912f3a00357908f4eb0f208439fc8` |
| Antigravity Flash | `6090cca65eeac6cf1bf51c476516b3e65108aae989319fb4e4625d003428a717` |

实际补测命令为 `node .tmp/paid-selftest.mjs <运行名>`（上表七组）、`node .tmp/analyze-paid.mjs`（相同提示 hash、成功用量完整性及求和断言）、`node .tmp/replay-paid-receipt.mjs`（3 个本地边界断言）；均在本工作区执行，脚本不作为产品交付。报告续测没有产品实现变更，不把实验中的失败/成功包装成产品修复的 RED → GREEN。

续测后再次运行第 6 节同一组回归命令：退出 0，112 项中 111 通过、0 失败、1 跳过，耗时 48855.264583ms；跳过项仍为未启用条件的可选上游回执集成。另执行 `git diff --check`、报告敏感值扫描及四份关键原始证据 SHA-256 对照，均无异常。仅报告进入提交；未运行完整 `npm test` 或浏览器回归。本地辅助算力连接失败后由主 Agent 完成报告与终验，没有扩展产品修改范围。
