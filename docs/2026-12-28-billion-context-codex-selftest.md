# Codex ChatGPT 订阅路径省额度实测记录（2026-12-28）

## 结论

**本轮未通过认证前置门禁，未开展长会话对照。** 本轮后台进程按仓库既有入口找到的 Codex CLI 登录使用 API Key；隔离 `CODEX_HOME` 复用同一认证文件并限定 ChatGPT 登录后，`codex login status` 返回未登录。没有使用该 Key 发起模型请求，也没有新登录或改写全局配置。

模型生成调用 **0** 次，压缩代理启动 **0** 次，代理用量记录 **0** 条。四项真机指标均未验收，净省 Token、订阅额度窗口变化及金额节省均为未知；不能据本报告发正式版。该观测仅覆盖本轮后台 CLI 可见的认证入口，不能推断桌面应用、其他入口的登录状态或用户是否拥有订阅。

## 范围与环境

- 依据：[Spec §6.2](plugin-marketplace-spec.md#62-上线前真机省额度自测门禁开发合并后正式发版前由我们执行并经主人拍板)、[既有自测方法](2026-12-28-billion-context-selftest.md)及决策 `decision-billion-context-selftest-codex-now-20261228`。本轮单独测 Codex ChatGPT 订阅路径，不替代 Kimi 路径的后续验收。
- 基线提交：`9fdc5f0284915bfbb242f88e9b8c4388cef9b9b5`；隔离分支：`feat/billion-context-codex-selftest`。
- 观测时间：2026-12-28 19:09–19:12（Asia/Shanghai）；Node.js `v24.14.0`；Codex CLI `0.175.0`。
- 原配置中模型为 `gpt-6.2-sol`，本轮未调用，故没有实际响应模型证据。
- billion-context 固定隔离安装 `0.1.219`，上游 `dist/index.js` SHA-256：`826e00febb0d6271c2ac9976f3d49d72960ef5571fc62cfdc74fa71c8fe6da52`，与既有报告一致。
- 仅新增本报告；不修改产品代码、测试、规则或台账，不接管现有任务、不重启控制台、不部署、不发布。无需网页步骤，未使用或假定桌面浏览器连接。

## 操作与认证证据

1. 把前轮证据目录中的脚本和证据复制到本 worktree 的 `.tmp/previous/`，安装脚本复制到 `.tmp/prepare-selftest.mjs` 后执行。npm 缓存、安装目录、安装子进程 HOME 和临时目录均留在本 worktree 的 `.tmp/`；沿用固定版本与禁自动更新约束。
2. 安装前的拒绝分支返回 `CONSENT_REQUIRED`，插件目录尚不存在；随后按本轮明确授权隔离安装成功。这仅验证安装同意门禁，不代表压缩功能的 RED → GREEN。
3. 按 `src/session-codex-home.mjs` 的 `defaultUserCodexHome` 确认当前入口；本轮未设置其他用户级 `CODEX_HOME` 覆盖。调用 `prepareSessionCodexHome` 创建独立目录，`auth.json` 是指向既有认证文件的软链，未复制凭据内容。
4. 仅在隔离配置中保留模型，设置 `forced_login_method="chatgpt"`、文件认证存储、只读沙箱及 `on-request` 审批。不继承全局自定义供应商、hooks 或 MCP。初版探针尝试设置内置 `model_providers.openai` 的重试参数，被当前 CLI 的保留名称校验拒绝；移除该段后继续本地检查，没有发模型请求。
5. 当前全局 CLI 的 `codex login status` 退出 **0**，输出分类为 **API Key 登录**；只记录认证文件的结构分类：`auth_mode="apikey"`、无 `tokens` 对象，不记录 Key、账号或其他内容。
6. 隔离配置的 `codex login status` 退出 **1**，返回 `Not logged in`。这与全局认证分类一致，未取得 ChatGPT 登录证明。未尝试重新登录、刷新、轮换或读取其他身份存储。
7. 到此停止：未启动代理，未提交真实生成请求，未执行自动/手动压缩、流式测试或长会话。没有调用 `buildSessionWiring`；也没有把 `wired:true`、健康检查或替身零用量当作真实接线证据。

本轮非敏感证据摘录：

```json
{
  "globalLoginExit": 0,
  "globalLoginReportsApiKey": true,
  "globalLoginReportsChatgpt": false,
  "authMode": "apikey",
  "chatgptTokenObjectPresent": false,
  "isolatedLoginExit": 1,
  "isolatedChatgptLogin": false,
  "isolatedAuthIsSymlink": true,
  "sourceUnchanged": true,
  "modelCalls": 0,
  "proxyStarts": 0,
  "proxyUsageRecords": 0
}
```

## 四项指标与用量口径

| 验收项 | 本轮结果 | 缺失的实证 |
| --- | --- | --- |
| 自动压缩且关键事实召回 | 未测 | ChatGPT 认证未成立，没有相同合成事实的开/关两组长会话或自动压缩事件 |
| 链路流式无断流 | 未测 | 没有代理请求、SSE 流或 websocket 握手；保活注释行兼容性及 websocket 传输均未验证 |
| 计入摘要与缓存后净省 Token | 未定论 | 两组实际输入、输出、缓存、摘要和重建用量全部缺失，不能把未采集当 0 |
| 手动压缩与后台回执 | 未测 | 未执行原生压缩或插件折叠，未检验真实后台回执解析及消费结果 |

预设规模上限为：连接预检最多 2 次生成；连接成立后长会话两组累计最多 16 次生成；总转发最多 24 个请求；单请求最多 1.5MB；每次调用超时 60 秒；遇频限或额度告警立即停止。认证门禁提前结束了本轮，这些后续请求守卫未进入执行或得到实证，续测前仍须在探针中落实。

续测沿用前轮的合成事实 `project=Cedar-47`、`owner=Lian`、`approved_count=37` 与相同 A/B 档案及追问顺序。开/关组须同一宿主、同一模型、同一工作负载；开启组必须计入外部摘要、缓存重建及所有实际生成请求。Codex 若将缓存读取包含在输入总量中，应仅作输入的分项披露，不重复相加。字段语义无法核实时保留未知。

`净省 Token = 关闭组总量 - 开启组总量`；`节省率 = 净省 / 关闭组总量`。本轮两组总量都未采集，因此不能计算。订阅额度不等同 Token 数，本轮没有采集额度窗口前后值，也不据此计算金额或套用前轮 Claude 的节省率。

## 验证、清理与续接

实际执行：

```bash
node .tmp/prepare-selftest.mjs
node .tmp/auth-preflight.mjs
node .tmp/finalize-evidence.mjs
git diff --check
```

- 安装脚本退出 **0**；认证预检在修正配置后退出 **1**，是认证前提不成立的结果，未修复或伪造成功状态。本任务无产品代码变更，不声称完成产品缺陷的 RED → GREEN。
- 证据收口脚本退出 **0**，**9 个断言通过**，核对认证分类、隔离软链、固定上游版本及配置未变；这些断言证明观测一致性，不能替代四项真机验收。文档空白检查 `git diff --check` 退出 **0**；未运行产品单元或浏览器回归。
- `.tmp/codex-selftest-evidence.json` SHA-256：`d9ae4e27154a54669b9b838745d56ba3e838ad4af68b6f31095e2a081707073b`。脚本、完整本地证据及安装文件均不提交；报告不含账号、凭据或真实对话。
- 以存在性和 SHA-256 比对，Codex 全局配置与认证文件、前轮脚本抽查的 6 个其他宿主配置位置均未变；不是全用户目录审计。认证文件不修改、不删除；前轮脚本副本与隔离安装保留在忽略目录便于复核。
- 本轮没有启动代理或模型 worker，无代理进程需要停止；安装子进程已结束。现有控制台和其他任务未操作。

剩余步骤：由本人恢复可供本轮 CLI 复用的 ChatGPT 订阅登录后，重新做最小认证预检；确认无误再启动本轮专用代理，以真实请求在代理日志中取得用量记录，随后才进入长会话开/关对照和四项验收。只接着做未完成部分，不重做已完成的安装与报告证据整理；如需重新执行，以当前认证、依赖及配置状态重新核验为准。不得回退到 API Key 按量请求来替代本任务。
