# Spec：NotebookLM 研究助手插件（实施规格与契约）

> 配套文档：
> - PRD：`nbplugin-prd.md`（五话题与已拍板范围）
> - 交互总览原型：`nbplugin-design.html`
> - schema 2 设计清单：`nbplugin-design-manifest.json`（`designDigest = 0eaa72d3c973491e0507b9338885a5668622e2d54e48d8f3de700e8b63b7773a`）
> - 对照 HTML：`nbplugin-comparison-modify.html`；确认用 PDF：`nbplugin-design-baseline.pdf`（约 1.05 MB，< 5MiB）
>
> 本 Spec 基于对 NoMoTo 仓库实际源码的只读核对编写（`src/session-plugins.mjs`、`src/server.mjs`、`public/session-plugins.mjs`、`src/design-baseline.mjs`、`scripts/release.mjs`、`desktop/scripts/build-dmg.mjs`）。实现会话若发现源码已更新，以“不破坏既有安全/超时/门禁契约”为原则调整并汇报差异。

## 1. 架构总览与文件落点（最小完备复用）

复用 NoMoTo 现有标准插件底座，**不新造插件控制面、不新增 npm 依赖**：

| 层 | 方案 | 说明 |
|---|---|---|
| 插件类型 | 本机 **stdio MCP** 服务器 + **MCP Apps `ui://notebooklm/panel`** 面板 | 直接挂在现有 `src/session-plugins.mjs` 生命周期下，启用后工具通过 `loadEnabledAcpMcpServers` 注入会话 |
| 插件 ID | 固定 `notebooklm` | 符合 `PLUGIN_ID_RE`（`^[a-z0-9][a-z0-9._-]{0,63}$`），不在 `RESERVED_IDS`（当前仅 `autoloop-hub`）内 |
| 浏览器控制 | **Node 24 原生 `WebSocket` + `fetch` 实现极简 CDP 客户端** | 连接插件自己启动的本机 Chrome 的 `--remote-debugging-port=127.0.0.1:<动态端口>`；**不依赖 devDependencies 的 `@playwright/test`**（生产 `npm ci --omit=dev` 无此包） |
| 状态与 Cookie 位置 | 默认 `<os.homedir()>/.local/share/nomoto-notebooklm/`（可经非秘密环境变量 `NOTEBOOKLM_DATA_DIR` 覆盖） | 目录 `0700`，内部子目录：`profile/`（Chrome user-data-dir，`0700`）、`settings.json`（0600，风险同意+5 开关）、`jobs/`（0600，任务状态与报告正文） |
| 与 `plugins.json` 的关系 | 只在“添加内置插件 / 总开关启用停用”时写 `plugins.json` | 面板内修改能力开关只写插件私有 `settings.json`，**绝不改写 `plugins.json`** |

### 代码与文件清单（建议，可在同层内微调命名但职责不混）

- `src/plugins/notebooklm/server.mjs`：stdio JSON-RPC MCP 服务入口（协议版本 `2025-06-18`，换行分隔 JSON；工具发现 `tools/list`、调用 `tools/call`、资源 `resources/list` / `resources/read`）。stdout 只写协议消息，任何调试日志写 stderr 且先脱敏（严禁输出 Cookie、完整 prompt 敏感内容、本机私密字段给 stdout 非协议流）。
- `src/plugins/notebooklm/panel.html`：MCP Apps 沙箱面板（`resources/read` 以 `mimeType: "text/html;profile=mcp-app"` 返回全文 HTML，大小控制在 100KB 内）。因它是 `.html` 文件，修改它的实现节点必须挂 `contract.design.surfaceIds = ["notebooklm-mcp-app-panel"]`。
- `src/plugins/notebooklm/cdp-client.mjs`：极简 CDP 客户端（`Target.createTarget` 或浏览器级 WebSocket + `Target.attachToTarget` flatten sessionId 模式、Page/Runtime/DOM/Input 域命令、`Runtime.evaluate` 返回值、上传文件用 `DOM.setFileInputFiles`、下载/页面打印不依赖扩展）。超时/断线自愈，关闭时断开自身 socket。
- `src/plugins/notebooklm/browser-manager.mjs`：专用 Chrome 探测与生命周期（macOS 常见路径 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`、`open` 不用于抢默认实例而是直接 spawn 二进制；Linux/Windows 常见安装路径；启动参数：`--user-data-dir=<profileDir>`、`--remote-debugging-port=<freePort>`、`--no-first-run`、`--no-default-browser-check`、`--disable-background-timer-throttling`、`--disable-renderer-backgrounding`、不挂代理篡改用户配置）。登录窗口可见模式由用户点击显式触发；常规任务在后台标签页执行，避免抢鼠标/切前台。闲置 10 分钟无任务且队列空时关闭浏览器；`stop()` 杀自己 spawn 的进程组（先 SIGTERM，超时 5s 后 SIGKILL）。
- `src/plugins/notebooklm/jobs.mjs`：持久化任务队列与状态机（`queued → running → succeeded | failed | waiting_login | cancelled`），单 worker 串行消费，状态落 `jobs/<jobId>.json` 原子写（临时文件 + rename，0600），记录 `jobId`、`kind`、`originSessionId`、`capability`、`createdAt`、`startedAt`、`finishedAt`、`deliveredAt`、`status`、`errorCode`、`summaryText`、`reportPath`、`notebookUrl`、`title`。进程重启后遗留 `running` 且无心跳的任务恢复为 `failed`（`code: INTERRUPTED_BY_RESTART`）或安全重排为 `queued`（标注一次恢复原因，绝不无限重跑）。
- `src/plugins/notebooklm/notebook-page.mjs`：Notebook 页面 DOM 自动化步骤（按第 7 节实测选择器/完成标志实现，封装超时、错误分类、截图留证仅保存到本地 jobs 目录供诊断且不自动外发）。
- `src/plugins/notebooklm/policy.mjs`：`requireConsent()`、`requireCapability(kind)`、`assertSafeSourceInput(input)`（URL 仅 `http:`/`https:`，YouTube 链接合法性、本地路径仅白名单文档/音频/图片/文本后缀且单文件 ≤ 100MB（遵循页面限制）、拒绝 `.env/.key/.pem/.p12` 等秘密文件）等纯函数，方便无浏览器单测。
- 修改 `src/session-plugins.mjs`：在合适导出位置增加 `buildBuiltinPluginInput(builtinId, context)`（或独立 `src/session-plugins-builtin.mjs` 导出后由 `session-plugins.mjs` / `server.mjs` 引用），生成 `{ id: 'notebooklm', name: 'NotebookLM 研究助手', description: '...', transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('./plugins/notebooklm/server.mjs', import.meta.url))], enabled: true, hasPanel: true, panelUri: 'ui://notebooklm/panel', plainEnv: { NOTEBOOKLM_DATA_DIR: ... } }`。`plainEnv` 只放非秘密目录路径（不放 Cookie/Token）。
- 修改 `src/server.mjs`：`POST /api/session-plugins` 增加对 `{ builtin: 'notebooklm' }` 的支持（白名单仅 `'notebooklm'`，忽略浏览器传来的任何 `command/args` 防篡改），并在 `GET /api/session-plugins` 返回项或列表顶层标记 `builtinAvailable: ['notebooklm']`（方便前端判断未添加时的展示）。如需服务端自动回传后台任务结果，新增一个轻量插件任务投递桥（见第 4 节）。
- 修改 `public/session-plugins.mjs`：列表渲染时按设计清单 `session-plugins-list-builtin` 在 `.plugin-list` 顶部渲染内置卡（未添加时显示「添加并配置」；已添加后渲染 `state.plugins` 中正常行，但 meta 文案显示 `内置插件`）。点击「添加并配置」→ 调 `POST /api/session-plugins`（`{ builtin: 'notebooklm' }`）→ 刷新列表并直接调现有 `openSandboxPanel('notebooklm')` 打开面板。

### 打包守门（务必遵守，已核对源码）

1. `scripts/release.mjs` `ROOT_DIRS` 包含 `src`；`desktop/scripts/build-dmg.mjs` 会把 `src` 整体 `cpSync` 进包。**不要把插件放到根目录新建的 `plugins/` 下**（不会进 release tarball，除非再改 `ROOT_DIRS` 和测试）。
2. `release.mjs` 的 `KERNEL_PATH = /(^|\\/)app\\//` 会拦截包含 `app/` 路径段的内容——**子目录命名禁止用 `app`**（用 `src/plugins/notebooklm/...` 安全）。
3. `release.mjs` 的 `CONTENT_RULES` 扫描文件内容，**命中私钥头、`ghp_`/`sk-`/`AKIA` 等密钥样式、或 `/Users/xxx` / `/home/xxx` 绝对本机路径会直接构建失败**——源码注释和测试夹具里也不要写真实本机绝对路径（测试用 `mkdtempSync` 运行时构造，不要硬编码 `/Users/macmini` 或 `/Users/xxx`）。设计参考文档若放到 `docs/` 提交，注意 `docs/prd` 发布包 `ROOT_DIRS` 不含 `docs/`（只含 `docs/install`），不会进 tarball，但也别写密钥样式字符串触发其他审计。
4. 在现有 tarball 冒烟测试（如 `test/release-runtime-smoke.test.mjs`）中补充断言：解压 tarball 后 `src/plugins/notebooklm/server.mjs`、`panel.html`、`cdp-client.mjs` 存在，且能 `node server.mjs` 在 stdio 下完成 `initialize` + `tools/list` 握手。

## 2. 工具清单与 `_meta.ui` 授权矩阵（对齐 `callTool` 的 `panelOnly` 规则）

仓库 `session-plugins.mjs` 的 `panelOnly` 放行条件（已核对源码）：
`tool.name` 匹配，且 `(uri == null || uri === plugin.panelUri)`，且 `_meta.ui.visibility` 若存在则必须包含 `'app'`。注意：**如果不写 `visibility`，只要 `resourceUri` 匹配或没有 `uri`，面板也能调用它**！所以模型专用工具必须显式写 `visibility: ['model']`，防止面板越权调用。

| MCP 工具名 | `_meta.ui` 设置 | 面向 | 单次返回时限 | 作用与参数摘要 |
|---|---|---|---|---|
| `notebooklm_panel_state` | `{ ui: { resourceUri: 'ui://notebooklm/panel', visibility: ['app'] } }` | 面板 | < 0.5s | 返回 `consentGiven`、`loginStatus`（`unknown`/`ok`/`login_required`/`expired`）、`capabilities`（5 布尔值）、`queueStats`、`jobs`（最近 20 条，每条含 id/kind/title/status/createdAt/finishedAt/deliveredAt/summaryPreview/reportPath/notebookUrl/errorMessage） |
| `notebooklm_set_consent` | 同上 `['app']` | 面板 | < 0.5s | `{ agree: boolean }`：`agree:true` 必须显式传 `acknowledged:true` 才写入 `consentGiven=true`（记录 `consentAt`、`consentVersion: 1` 到 `settings.json` 0600）；`agree:false` 撤销同意并把 5 开关置 false、停止排队新任务（运行中的任务标记取消并在安全步骤停止） |
| `notebooklm_set_capability` | 同上 `['app']` | 面板 | < 0.5s | `{ capability: 'sourceQa'\\|'fastResearch'\\|'deepResearch'\\|'studioMindmap'\\|'studioReport', enabled: boolean }`：只写插件 `settings.json`（**不改 `plugins.json`**）。`enabled:true` 时若 `consentGiven=false` 返回拒绝 |
| `notebooklm_open_login` | 同上 `['app']` | 面板/模型 | < 3s（发起后立即返回） | 启动/唤出插件专用可见 Chrome 窗口到 `https://notebook.google.com/`（或登录页），立即返回“已在本机打开登录窗口，请你手动完成登录”；不读取或打印密码 |
| `notebooklm_check_login` | 同上 `['app']` | 面板/模型 | < 3s | 在专用 profile 下做无侵入状态检查（打开或复用一个轻量标签访问 `https://notebook.google.com/`，检查是否跳 `accounts.google.com`、是否有登录态标识/头像菜单），更新缓存 `loginStatus`，返回状态与说明 |
| `notebooklm_clear_local_login` | 同上 `['app']` | 面板 | < 3s | 先要求确认参数 `confirm: true`（前端面板弹二次确认，明确说会关闭专用浏览器并删除 `profile/` 目录）；停止自己启动的浏览器、清空 profile 后重建空目录，任务记录不动。本地删除由用户显式点击确认触发 |
| `notebooklm_source_qa` | `{ ui: { resourceUri: 'ui://notebooklm/panel', visibility: ['model'] } }` | 模型会话 | < 2s 返回 `jobId` | `{ notebookUrl?: string, sources?: Array<{type:'url'\\|'youtube'\\|'text'\\|'file', value:string}>, question: string, originSessionId: string, autoSummary?: boolean }`（`originSessionId` 也可由宿主会话上下文自动注入而非模型瞎填，见第 4 节） |
| `notebooklm_fast_research` | 同上 `['model']` | 模型会话 | < 2s 返回 `jobId` | `{ topic: string, notebookUrl?: string, question?: string, originSessionId: string }` |
| `notebooklm_deep_research` | 同上 `['model']` | 模型会话 | < 2s 返回 `jobId` | `{ topic: string, originSessionId: string, deliver?: boolean }`（默认 `deliver:true`） |
| `notebooklm_studio_artifact` | 同上 `['model']` | 模型会话 | < 2s 返回 `jobId` | `{ kind: 'studioMindmap' \\| 'studioReport', notebookUrl: string, topicHint?: string, originSessionId: string }`（复用同一入口但服务端按 `kind` 分别查 `studioMindmap` / `studioReport` 开关） |
| `notebooklm_job_status` | 同上 `['model']` | 模型会话 | < 0.3s | `{ jobId: string }`：查询任务当前状态、结果摘要或错误原因（模型需要主动查时调用，秒回） |
| `notebooklm_poll_updates` | `{ ui: { resourceUri: 'ui://notebooklm/panel', visibility: ['app', 'model'] } }`（或内部专用宿主函数） | 宿主后台投递器/面板 | < 0.5s | `{ since?: string, limit?: number }`：返回**已完成但尚未被投递标记**的任务（或由宿主端调用 `notebooklm_mark_delivered` 配合）；不阻塞等待新任务 |

补充：面板工具返回 JSON 时，统一放在 `structuredContent` 并在 `content:[{type:'text',text: JSON.stringify(summaryObj)}]` 提供简短文本（`StdioMcpClient` 最大 RPC 负载 `MAX_RPC_PAYLOAD_BYTES = 2MB`——**绝不在单次 MCP 返回里塞 >1MB 的报告**；长报告正文落 `jobs/<jobId>.md` 并在会话产物允许时复制/链接，工具只返回 ≤ 12,000 字符的重点摘要 + 本地文件路径 + 原 Notebook URL）。面板收到 `result.structuredContent || JSON.parse(result.content[0].text)` 解析。

## 3. 面板 MCP Apps 沙箱通信契约（已逐行核对 `public/session-plugins.mjs` 与 `src/server.mjs`）

### 宿主页面对面板强制施加的 CSP 与 iframe 限制

- 响应头 CSP：`sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`。
- iframe 属性：`sandbox="allow-scripts"`（**没有 `allow-same-origin`、没有 `allow-popups`**）。
- 因此面板 HTML **必须遵守**：
  1. CSS、JS 全部内联；图标用内联 SVG 或 `data:` 图片；不能 `fetch`/XHR 任何地址（`connect-src 'none'` 直接拦截）。
  2. **不要写 `<a target="_blank">` 或 `window.open()` 试图弹出新标签**——`allow-popups` 未开，会被沙箱拦截；`form-action 'none'` 也禁表单跳转。原笔记本链接的查看方式：在面板展示链接文本（可随任务完成消息自动发到会话，用户点会话消息里的 Markdown 链接），或在面板提供“填入会话输入框”按钮（走 `ui/message`）。
  3. 所有通信只能走 `window.parent.postMessage` JSON-RPC 2.0，`targetOrigin` 用 `'*'`（沙箱 opaque origin `'null'`，宿主只接受 `event.origin === 'null'` 且 `event.source` 为当前 iframe）。

### 白名单方法（`ALLOWED_BRIDGE_METHODS` 实测支持 5 个）

| 方法 | 参数 / 返回 | 实现要求 |
|---|---|---|
| `ui/initialize` | 请求 `{jsonrpc:'2.0',id:1,method:'ui/initialize',params:{}}` → 响应 `result.hostContext`（含 `theme`、`sessionId`、`pluginId`），`protocolVersion:'2026-01-26'` | 页面加载后立即发一次；收到 `id` 匹配的 result 后再发初始化完成通知 `{jsonrpc:'2.0',method:'ui/notifications/initialized'}`，随后立即调 `notebooklm_panel_state` 拉真实状态。未收到握手回复前用安全骨架加载态，不得卡在假数据 |
| `ui/notifications/size-changed` | 通知 `params: { height: <px> }`（宿主钳制在 `240–960`） | 用 `ResizeObserver` 在内容高度变化 >20px 时上报 `Math.min(960, scrollHeight)`；长任务列表在卡片内做内部滚动，避免面板高度超 960 被截断 |
| `tools/call` | 请求 `params: { name: '<tool>', arguments: {...} }`，`id` 自增唯一（用字符串 UUID 或数字均可，自己维护 pending map） | 调上面标了 `visibility` 含 `'app'` 的面板工具；超时前端 UI 30s 自恢复并提示重试；收到 403 `PLUGIN_TOOL_NOT_ALLOWED` 时提示“插件配置已更新，请刷新面板” |
| `ui/message` | 请求 `params: { text: '<要填入会话输入框的文本>' }`（上限 4000 字符） → 返回 `{ accepted: boolean }` | 面板按钮文案必须准确写 **「填入当前会话输入框」**（宿主行为是把文本放进输入框，不是自动发送！宿主 toast 也是这么提示的）。若无活动会话 `accepted:false`，面板显示提示“请先选择一个活动会话” |

面板轮询：仅在面板打开时（页面加载后及收到 visibility 事件）每 3–5 秒调一次 `notebooklm_panel_state` 刷新任务列表，**不得使用无限长轮询**；页面隐藏或面板关闭后停止轮询（`setInterval` 清理）。

## 4. 异步任务化与“完成自动回传会话”机制（关键架构，避免踩 10 秒超时）

### 4.1 硬约束（源码事实）

- `src/server.mjs` 实例化 `createSessionPluginService` 时**没有传 `timeoutMs`**，默认 `DEFAULT_TIMEOUT_MS = 10000`（10 秒）。
- `StdioMcpClient.requestRaw` 超时后不仅 reject，还会调用 `this.close()` **杀掉并关闭 MCP 子进程连接**！所以**任何** `tools/call` 超过 10 秒都会导致插件崩溃重连。面板 `panelOnly` 调用也是同一 client。
- 上游 Cloudflare/反代长连接也有分钟级总时长限制（知识库已验证原则：会跑几分钟的接口必须任务化 + 轮询）。

### 4.2 推荐实现：宿主侧非阻塞投递器（只消耗 0 模型 Token 做后台检查）

把投递责任放在 NoMoTo 服务端（通用逻辑，仅对已启用且登记为内置的 `notebooklm` 插件生效，不带任何个人账号配置），不要靠模型反复轮询：

1. **MCP 工具层全部秒回**：
   - 模型调 `notebooklm_source_qa` / `fast_research` / `deep_research` / `studio_artifact` 时：服务端 `policy` 先查插件私有 `settings.json` 的 `consentGiven` 与对应 `capability` 开关（关闭则立即返回错误结果，不让模型继续编造）；再检查 `originSessionId` 非空；把任务写入本地持久队列后立即返回 `{ jobId, status: 'queued', notebookUrl, message: '已加入本机后台队列，完成后会自动发回本会话；中途无需反复查询。' }`。
   - 模型收到该返回后只需向用户简短说明“已在后台开始研究，完成后会自动发回结果”，**结束当前回合**，不循环调用 `job_status`。
2. **任务执行与结果落盘（插件进程内）**：
   - 单 worker 串行取出任务（队列上限例如 20 条，满了返回 `QUEUE_FULL` 提示稍后再试）；无浏览器则启动专用 Chrome（持久 profile）；执行对应页面流程；
   - 完成后把全文报告/导图说明写到 `jobs/<jobId>.md`（0600），`jobs/<jobId>.json` 更新为 `status:'succeeded'`、`summaryText`（≤4000 字精华摘要 + 核心要点）、`reportPath`、`notebookUrl`、`finishedAt`。
   - 遇到登录墙/验证码：停止该任务，置 `status:'waiting_login'`、`errorCode:'LOGIN_REQUIRED'`、`errorMessage`（人话提示去面板点“打开本机登录窗口”），后续队列任务**暂停**直到 `check_login` 恢复 `ok`（避免后续任务连续撞登录页刷出 20 条失败）。
3. **宿主投递器（在 `src/server.mjs` 装配或独立小模块 `src/notebooklm-job-delivery.mjs`，约 80–120 行，可注入 `sessionPlugins` 与 `schedulingSessions` 便于测试）**：
   - 每 5 秒检查一次（不阻塞 HTTP 请求）：仅当 `sessionPlugins` 里 `notebooklm` 处于启用状态、且存在未投递终态任务（或在内存维护 active 计数避免空转调用）时，调用 `sessionPlugins.callTool('notebooklm', { name: 'notebooklm_claim_deliverables', arguments: { limit: 5 } })`（宿主内部直接调，不走 `panelOnly`；工具在 <0.5s 内从本地 job store 原子取出待投递任务并先打 `deliveryClaimId` 防重，投递成功再确认 `deliveredAt`，投递异常释放 claim）。
   - 对取回的每条结果调用 `schedulingSessions.send(originSessionId, messageText, { interrupt: false })`（`SchedulingSessionManager.send` 在 `src/scheduling-session.mjs` 已核实存在；实现会话先核对它在会话 busy 时的排队行为并写测试）：
     - `messageText` 采用清晰前缀（如 `【NotebookLM 研究完成】` + 任务标题 + 类型 + 耗时 + 核心摘要 + 原笔记本 Markdown 链接 + 完整报告文件位置），让会话模型能把结果整理成自然回复；若 `summaryText` 本身已经是可直接展示给用户的成品摘要，也可走不消耗模型轮次的系统通知通道（若仓库已有通知卡机制，优先用现成通知/产物方式；选用 `send` 时注意别形成自我触发循环——在文本里明确“这是后台研究任务完成结果，请直接整理交付给用户，不要再次调用插件发起新研究”）。
     - 目标会话不存在 / `closed` / `closing` / `error` 时：不抛未捕获异常，记录任务 `deliveryState = 'session_unavailable'`，保留报告供用户在面板查看（可用面板按钮 `填入当前会话输入框` 发到新会话）。
   - 去重：以持久化 `deliveredAt` / `deliveryState` 保证每个 jobId 最多成功投递一次（进程重启也不会重发）。
4. **测试替身**：宿主投递器在单元测试里注入 fake `sessionPlugins`（返回固定完成 job）与 fake `schedulingSessions`（记录 `send` 调用参数），断言：只发给 `originSessionId`、不中断（`interrupt` 非 true）、成功一次后不再重复发、目标会话关闭时不抛异常且任务保留。

> 实现会话也可以评估更轻的原生事件/定时器通道（如上游 Hub `timers` 唤醒），但**禁止**采用“让模型每 20 秒自己调一次状态工具直到 15 分钟”的方案（烧模型 Token 且易超 MCP/反代限制）。若改换其他投递机制，必须保证上述“秒回工具 + 恰好一次 + 不打扰活跃会话 + 关闭面板仍送达”四条验收不变。

## 5. 5 个能力开关与权限拦截矩阵（服务端硬校验）

配置对象 `settings.json`（插件私有目录，`0600` 原子写）：

```json
{
  "schema": 1,
  "consentGiven": false,
  "consentAt": null,
  "consentVersion": 1,
  "capabilities": {
    "sourceQa": true,
    "fastResearch": true,
    "deepResearch": true,
    "studioMindmap": true,
    "studioReport": true
  }
}
```

规则：
- 未同意风险（`consentGiven === false`）：5 个开关**在存储值里虽可为 true，但 UI 显示为关闭禁用态**（`checked = consentGiven && value`），服务端工具一律先返回 `CONSENT_REQUIRED`。
- 面板勾选并保存同意后：`consentGiven = true`，5 个开关按默认 true（或用户之前预设值）亮起。
- 用户关闭任一开关后：
  - 对应 MCP 模型工具立即返回业务拒绝（MCP 层 `isError: true` 或结构化 `errorCode: 'CAPABILITY_DISABLED'`，正文清楚说明“已在 NotebookLM 插件面板关闭此项能力”）；
  - 已排队但尚未开始执行的同能力任务**取消并标记 `cancelled_by_policy`**（面板显示“因开关关闭已取消”）；正在执行的任务安全终止当前步骤并关闭临时页面标签，已写入的来源不删原用户笔记本；
  - 面板任务列表里历史已完成记录保留可查看。
- 开关映射：MCP 工具与开关一一对应（`studio_artifact` 根据参数 `kind` 检查 `studioMindmap` 或 `studioReport`）。模型层提示词/工具描述里也要写明“用户可在面板关闭单项能力；收到 CAPABILITY_DISABLED 不要重试该工具，改告知用户或经用户同意换用已开启的能力”。

## 6. 浏览器控制实现要点（零新 npm 依赖的 CDP）

1. **极简 CDP 客户端**：Node 24 原生 `WebSocket`（已实测 `node v24.24.0` 下 `typeof WebSocket === 'function'`）。步骤：
   - `fetch('http://127.0.0.1:<port>/json/version')` 拿 `webSocketDebuggerUrl`（或 `/json/list` 拿 page 目标 ws URL）；
   - 用页面级 WebSocket 最省事（每个任务/页面直接连对应 target 的 `webSocketDebuggerUrl`，无需复杂 sessionId 路由；新建标签页用 `PUT /json/new?about:blank` 或浏览器 ws `Target.createTarget` 后 `/json/list` 找到它再连页面 ws——注意较新 Chrome `/json/new` 要求 `PUT` 方法，用 `fetch(..., {method:'PUT'})`）；
   - 发送 JSON-RPC `{id, method, params}`，`Runtime.enable`、`Page.enable`；执行 DOM 脚本用 `Runtime.evaluate({expression, awaitPromise:true, returnByValue:true})`；点击用 `Runtime.evaluate` 里 `el.click()`（ trusted 事件足够触发 Angular 按钮；若遇输入不触发 Angular 绑定，用原生 setter + dispatch `input`/`change`/`blur` 事件，或 `Input.dispatchKeyEvent`）；
   - 文件上传：页面点击上传打开隐藏 `<input type="file">`（不弹系统对话框的情况下找 `input[type=file]`，用 `DOM.getDocument` + `DOM.querySelector` 拿 nodeId 后调 `DOM.setFileInputFiles({files:[absPath], nodeId})`）。
2. **profile 安全**：`<dataDir>/profile` 权限 `0700`；启动参数**禁止**把 profile 放 `/tmp` / `os.tmpdir()`（孤儿 Chrome 回收器每 10 分钟会扫系统临时目录下 45 分钟未活跃 headless 实例，且 `finally` 在崩溃时不执行）。插件自己负责退出清理。
3. **网络代理**：不强行改写系统代理；Chrome 默认继承系统代理。若用户直连无法访问 Notebook，面板如实显示连接失败并提示检查本机网络，**不在插件里内置代理绕过或硬编码代理地址**。
4. **串行队列**：实测并发连同一 Chrome 调试端口出现过 WebSocket 握手超时；插件任务严格 1 并发。浏览器空闲 10 分钟关闭后下次任务再拉起（持久 profile 保留登录 Cookie）。

## 7. 本轮已实测通过的 Notebook 页面操作锚点（给实现者的黄金笔记）

以下每一步都在 `notebook.google.com`（旧 `notebooklm.google.com` 会 301 到这里）中文 PRO 账号实测通过，可直接写进自动化函数并配失败诊断截图（存本机 job 目录）：

| 操作 | 实测有效步骤与精确选择器 | 成功判定 / 超时建议 | 踩过的坑（别再犯） |
|---|---|---|---|
| 新建笔记本 | 列表页点含文本 `新建笔记本` 按钮 → 等 URL 变为 `/notebook/<uuid>` | URL 匹配 `/\\/notebook\\/[0-9a-f-]+/`（30s） | 旧首页地址可能重定向到 `https://notebook.google.com/`，以最终 URL 为准 |
| 重命名笔记本 | `input.title-input` → click、fill（或原生 setter+input 事件）、`Tab` 失焦 | 2–3s 后 `input_value()` 等于新名 | CSS 选择器 `[value="旧名"]` 不可靠（Angular 改 property 不改 attribute），用 `input.title-input` |
| 打开添加来源面板 | 若按钮 `复制的文字` 不可见，先点含文本 `添加来源` 的 `button` | 出现来源选项按钮 | 来源面板会自动折叠；按 Escape 后会收起，别在收着时直接找 `复制的文字` |
| 加 YouTube / 网页 URL | 点 `添加来源` → 点含 `网站` 的按钮 → 填 `textarea[aria-label="输入网址"]`（值为 YouTube URL 或普通网页 URL）→ 点 `插入` | 来源列表出现新条目标题/摘要 | 该输入框同时接受网页与 YouTube 链接；来源索引完成前不要立刻提问 |
| 加粘贴文字 | 来源面板展开时点含 `复制的文字` 的按钮 → 填 `textarea[aria-label="粘贴的文字"]`（class 含 `copied-text-input-textarea`）→ 点精确文本为 `插入` 的启用按钮 | 来源列表条目增加 | 千万别把内容填进 `textarea[aria-label="基于输入的查询发现来源"]`（那是搜索新来源的框！） |
| 验证来源数量 | 读取左侧来源列表 `.source-list-item` 或来源条目 DOM 数（实现时先用 DOM 探针确认当前类名） | 条目数 ≥ 预期新增数（30s） | 侧栏/底部标题上的“N 个来源”文案更新有延迟，曾出现条目已加但顶部仍显示旧数字 |
| Fast Research 自动找资料并导入 | 来源面板模式下拉按钮（含 `Fast Research`）默认即 Fast Research → 在 `textarea[aria-label="基于输入的查询发现来源"]` 填题目 → 点含 `arrow_forward` 的提交按钮 → 等结果列表出现 `导入` 按钮（约 8s）→ 点 `导入` | 新来源标题出现在左侧来源列表（40s） | 下拉菜单里还有 `Deep Research`，别点错；`导入` 按钮会触发批量导入异步完成 |
| 提问并取带引用回答 | 填 `textarea.query-box-input`（或 `textarea[aria-label="查询框"]`）→ 按 Enter | 等待页面文本出现 **`回复已就绪`** 或最后一条回答出现 **`保存到笔记`** 按钮（常规 15–30s，上限 120s） | 不要只用“6 秒文本没变”判完成（模型长思考停顿会误判提前抓取半截答案）。取最后一条回答容器 innerText，引用编号保留；也可顺带提取引用按钮计数 |
| Deep Research 提交与完成 | 模式下拉选 `Deep Research`（菜单项含 `Deep Research`）→ 同一来源搜索 textarea 填研究题目 → 点 `arrow_forward` | 启动出现 `正在规划…随时可以离开`；随后 `正在研究网站…`（**无需人工点确认计划**）。完成标志：源面板顶部出现 `Deep Research 深度研究已完成！` 与 `expand_content` 按钮（实测约十几分钟） | 长任务必须后台轮询（每 45–60s 重开或刷新检查一次，关闭页面不影响后台任务）；`stop` 按钮消失且完成卡片出现才算完成 |
| Deep Research 读取全文 | 点包含 `expand_content` 的展开按钮（或报告标题文字，**绝不点卡片旁的 `删除` 按钮**）→ 等弹层/面板出现大段正文 | 在 `[role="dialog"]` / 报告容器中找到含标题且最长的 innerText（实测 12,811 字符） | 报告放在左侧“来源发现”的独立卡片里，不在主聊天消息末尾；25 个检索来源在报告卡旁的 `导入` 按钮未点前不会全并进笔记本，如产品希望自动并入可再点一次 `导入`（实现前对报告卡做一次确认） |
| Studio 思维导图 | 点 Studio 区 `思维导图` 按钮 → 弹层显示 `AI 用量` 与 `稍后生成 / 立即生成` → 点 `立即生成` | 先出现 `正在生成思维导图…`，后台约 5–8 分钟后完成；重开页面后“正在生成”消失，Studio 区出现完成卡片（带标题、`2 个来源 · X 分钟前`、`未读`） | 必须显式点 `立即生成` 才真正跑；不要点弹出的浏览器通知权限按钮（遇到通知弹层点 `以后再说` 或关掉） |
| Studio 研究报告 | 点 Studio 区 `报告` 按钮 → 读取弹出配置面板按钮文案 → 确认生成 | **本轮未实测 Studio 报告生成**；实现会话第一次必须先用小样本真实运行记录确认按钮文本和完成卡片特征，再写死选择器 | 未标定前不得按思维导图按钮名硬猜报告完成标志；把选择器集中在 `notebook-page.mjs` 一处便于后续改版修补 |
| 登录态失效识别 | 打开 `https://notebook.google.com/` 后 URL 跳到 `accounts.google.com` 或页面出现登录表单/验证码挑战 | 返回 `LOGIN_REQUIRED` | 绝不自动填密码、绕验证码或连续重试撞墙 |

## 8. 列表页（modify）实现细节对齐设计清单

对照设计清单 Surface 1（`session-plugins-list-builtin`）与 PDF 里的改动点 M1–M3 / 完整保留：

- 位置：`public/session-plugins.mjs` 列表分支 `list = el('div', 'plugin-list')` 渲染处（`state.plugins` 非空分支和空分支都要考虑：未添加 `notebooklm` 时在列表顶部插入内置卡；若列表原本为空，也让内置卡可见，`plugin-empty` 空提示放在内置卡下方或隐藏空提示改为“下方为你的其他插件（暂未配置）”——建议保留提示但放在内置卡之后，改动最小且不挡内置入口；此行为细节已属于新增内置卡合理组成，测试断言覆盖）。
- 若 `state.plugins` 已有 `id === 'notebooklm'`：只渲染正常插件行（复用现有 `plugin-row` 渲染循环），meta 文本里 `手动配置` 改为 `内置插件`（前端局部判断 `plugin.id === 'notebooklm'`），保留现有 `已启用/已停用` 总开关、`打开面板`、`检测`、`删除` 按钮。
- 添加按钮行为：禁用期间防重复点击（复用 `state.busyId`），调用 `POST /api/session-plugins` 传 `{ builtin: 'notebooklm' }`，成功后 `state.plugins` 刷新并调用 `openSandboxPanel('notebooklm')`。不要在前端硬编码 Node 路径或 `server.mjs` 绝对路径。
- 手机 390×844：沿用 `.plugin-row` 现有响应式布局（换行/折行不溢出，查看设计稿 PDF 中的手机前后对照图）。

## 9. 测试与验收计划（开发会话必须执行）

### 自动测试（全部离线可跑，不需要 Google 账号）

1. `policy` 与设置状态单测：
   - 未同意时 5 个能力工具全部返回 `CONSENT_REQUIRED`；同意但未勾选 `acknowledged` 拒绝写同意；
   - 关闭任一开关只拦截该开关对应工具；`studio_artifact` 对 `studioMindmap` / `studioReport` 分别查各自开关；
   - `panelOnly` 工具标记核对：用仓库真实 `session-plugins` 的 `tools/list` + `callTool(panelOnly:true)` 跑一遍，断言模型专用工具被面板调用返回 `PLUGIN_TOOL_NOT_ALLOWED`，面板工具调用成功且不修改 `plugins.json` `updatedAt`（重点回归项！）。
2. 任务队列与持久化单测：入队秒回（模拟 5 分钟长流程也不阻塞工具返回）、1 并发串行、队列满拒绝、进程重启遗留任务恢复、长报告超 12k 字符截断摘要并写 `.md` 全文、登录失效暂停后续队列。
3. 投递器单测：只发 `originSessionId`、`interrupt` 不为 true、成功恰好一次、会话关闭/不存在不抛异常、任务不重复投递。
4. 本地假 Notebook 页面浏览器测试（参考仓库 `test/browser-session-plugins.spec.mjs` 用 `createConsoleServer` + 假页面/路由拦截 `page.route` 模拟 `notebook.google.com` DOM）：
   - 驱动 `cdp-client.mjs`（或注入执行器）跑通“加粘贴文字、加 URL、提问等待回复已就绪”的 DOM 流程，遇到跳 `accounts.google.com` 返回 `LOGIN_REQUIRED`；
   - 真实沙箱 iframe 下加载 `panel.html`：CSP `connect-src 'none'` 下界面正常渲染，`ui/initialize` 握手成功、调用 `tools/call` 改开关、调 `ui/message` 文本进入活动会话输入框，且读不到 `window.parent.document` / `localStorage` / `cookie`（复用现有测试断言模式 `SANDBOX_ISOLATED_OK`）。
5. 发布与打包测试：跑 `scripts/release.mjs`（含 release 守门自检）生成 tarball，在干净临时目录解压做 `npm ci --omit=dev`（或离线已有缓存最小检查），确认 `src/plugins/notebooklm/*.mjs` 和 `panel.html` 都在包内，`server.mjs` stdio 握手与 `tools/list` 正常且**没有加载任何 devDependencies**。
6. 仓库最小验证：`npm test` 及相关浏览器测试 `node test/browser-session-plugins.spec.mjs`（以及新增测试）全绿；设计门禁校验（见第 10 节）绿。

### 真实账号验收（须主人在场/明确授权后做，费用 0）

在新开发会话完成后，经主人同意在主人本机跑一次小样本（每类 1 次，控制规模，不碰主人已有笔记本、全部新建专用测试笔记本）：
- 风险未同意拦截 → 同意后 `notebook.open_login` 登录 → `fastResearch`（8–60s）→ `source_qa`（YouTube + 粘贴文字混合 1 题）→ `studioMindmap` 1 次（后台完成回传）→ `deepResearch` 1 个小主题（后台完成回传）→ `studioReport` 首次标定 1 次；关闭其中一项开关后再调用对应工具确认被拒。
- 验收完在 NoMoTo 会话里给出耗时、截图与回执；云端测试本与 Gemini 测试对话如需删除先向主人列出清单确认。

## 10. `design` 块与服务端设计门禁（避免 `DESIGN_BASELINE_MISSING`）

本 PRD 涉及的界面改动：
1. **改现有界面**：`public/session-plugins.mjs` 会话插件列表新增内置卡 → Surface `session-plugins-list-builtin`（`change: "modify"`）。
2. **全新界面**：`src/plugins/notebooklm/panel.html`（MCP Apps `ui://notebooklm/panel` 沙箱面板）→ Surface `notebooklm-mcp-app-panel`（`change: "new"`）。
- 会话聊天流本身**不改 DOM 组件**（后台完成结果通过现有会话消息/产物机制呈现），所以聊天消息气泡不计新 UI surface；但如果实现节点在 `public/` 新增聊天专属组件或 CSS 样式文件命中 UI 门禁扩展名，需补充对应 surface 归属再落计划。

### 新开发会话里落盘顺序（口令已给出脚本）

1. 建 feature worktree（建议分支 `feat/notebooklm-plugin`，例如 `.worktrees/notebooklm-plugin`），**所有实现与设计基线文件都放在该 worktree 里**。
2. 把本机交接目录（当前产物所在目录）下的设计基线文件**字节级原样复制**到 worktree 的 `docs/prd/notebooklm-plugin/`：
   - 对照图 JPG（7 张）：
     - `nbplugin-before-plugin-list-1440.jpg`、`nbplugin-after-plugin-list-1440.jpg`
     - `nbplugin-before-plugin-list-390.jpg`、`nbplugin-after-plugin-list-390.jpg`
     - `nbplugin-new-panel-consent-desktop.jpg`、`nbplugin-new-panel-ready-mobile.jpg`、`nbplugin-new-panel-jobs-desktop.jpg`
   - `nbplugin-comparison-modify.html`
   - `nbplugin-design-baseline.pdf`
   - `nbplugin-design-manifest.json`
   （`nbplugin-design-manifest.json` 里的 `artifacts[].path`、`referencePaths`、`comparisonPath` 已经全部写为 `docs/prd/notebooklm-plugin/<同名文件>`，所以**保持文件名不变**复制过去即可，SHA256 全部不变。）
3. 同时把 `nbplugin-prd.md`、`nbplugin-spec.md`、`nbplugin-design.html` 复制进 worktree 的 `docs/`（归档进同一个 PR，便于审阅对照）。
4. **先向主人展示 PDF/设计预览并取得一次明确确认**（如果主人发口令时已明确确认设计，把确认记入会话批准流程）。主人确认后运行下面 3 行 Node 命令生成真实 `design-approval.json`（不要在主人未确认时提前生成）：

```bash
node --input-type=module -e "import { loadDesignManifest } from './src/design-baseline.mjs'; import { writeFileSync } from 'node:fs'; const r=loadDesignManifest({ projectRoot: process.cwd(), manifestPath: 'docs/prd/notebooklm-plugin/nbplugin-design-manifest.json' }); writeFileSync('docs/prd/notebooklm-plugin/design-approval.json', JSON.stringify({ schema: 1, designDigest: r.designDigest, confirmedAt: new Date().toISOString() }, null, 2) + '\\n', { mode: 0o600 }); console.log('approved designDigest', r.designDigest);"
```

   生成后立刻用真实校验器自检（应该打印 `DESIGN BASELINE OK`）：

```bash
node --input-type=module -e "import { loadDesignBaseline } from './src/design-baseline.mjs'; const r=loadDesignBaseline({ projectRoot: process.cwd(), manifestPath: 'docs/prd/notebooklm-plugin/nbplugin-design-manifest.json', approvalPath: 'docs/prd/notebooklm-plugin/design-approval.json' }); console.log('DESIGN BASELINE OK', r.designDigest, r.manifest.surfaces.length);"
```

5. 实施计划 `docs/dag-plans/<plan>.json`（或新会话所用原生规划器的等价计划文件）里必须包含：
   - 顶层 `design` 块：`{ "manifestPath": "docs/prd/notebooklm-plugin/nbplugin-design-manifest.json", "approvalPath": "docs/prd/notebooklm-plugin/design-approval.json" }`；
   - 涉及 Surface 1 的 UI 节点（写 `public/session-plugins.mjs` 或列表浏览器测试）在节点 `contract` 里写 `"design": { "surfaceIds": ["session-plugins-list-builtin"] }`；
   - 涉及 Surface 2 的 UI 节点（写 `src/plugins/notebooklm/panel.html` 或沙箱面板测试）在节点 `contract` 里写 `"design": { "surfaceIds": ["notebooklm-mcp-app-panel"] }`；
   - **两个 surface 必须各归属且只归属一个 UI 节点**（若计划只有一个合并的 UI 节点，就把两个 `surfaceIds` 都放在这唯一一个 UI 节点的 `contract.design.surfaceIds` 数组里，别让另一个 UI 节点空 `surfaceIds` 或重复占用同一 surface）；纯后端节点（`src/plugins/notebooklm/server.mjs`、任务队列、投递器、policy、CDP 客户端——不碰 UI 文件与 HTML/CSS 扩展名）不写 `contract.design`。
6. 落盘前运行计划预检，确认不出现 `DESIGN_BASELINE_MISSING` / `DESIGN_CONTRACT_MISSING` / `DESIGN_APPROVAL_MISMATCH`。

## 11. 其他仓库规则提醒（给新开发会话）

- 本项目是 `halfmoon82/multiagent-autoloop`（NoMoTo）：新开的 PR 由 Hub 的审阅链审阅合并（按仓库规则开 PR 后不要自己派 reviewer、不要空等轮询；或按主人新开 NoMoTo 会话的控制台规则执行）。
- 分支纪律：不直推 `main`，建 `feat/notebooklm-plugin` 分支在独立 worktree 中开发；禁止 force push、禁止删除远端分支；提交前跑仓库要求的测试并自查无本机路径/密钥入库。
- 本地私有配置只落在用户机器的外部状态/私有目录：本 Spec 所有本机路径均通过 `process.execPath`、`import.meta.url` 相对 URL 或 `os.homedir()` 运行时计算。
