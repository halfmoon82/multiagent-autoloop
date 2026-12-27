# 工程规格（Spec）：NoMoTo 插件市场、billion-context 自动压缩插件与会话上下文环形指示器

- **状态**：**已确认（confirmed，2026-12-27）**
- **planId**：`plugin-marketplace-billion-context`
- **对应 PRD**：`docs/plugin-marketplace-prd.md`
- **对应 DAG 计划**：`docs/dag-plans/plugin-marketplace-billion-context.json`
- **设计基线**：`docs/plugin-marketplace-assets/design-manifest.json`（schema 2）+ `docs/plugin-marketplace-assets/design-approval.json`

---

## 1. 架构总览与精简原则

本方案在复用现有 `src/session-plugins.mjs`、`src/scheduling-session.mjs`、`src/server.mjs`、`public/session-plugins.mjs`、`public/views.mjs`、`mobile/app/www/pages/sessions.mjs` 和 `desktop/src/device-view.mjs` 的基础上，新增极简高内聚模块，不引入多余抽象层、不修改 `billion-context` 上游源码：

1. **隔离运行时层**（`src/plugins/billion-context/`）：
   - `manager.mjs`：负责在 `<AGENT_AUTOLOOP_HOME>/plugins/billion-context/` 专用隔离目录原样安装/校验上游包、持久化隐私知情同意与三层开关配置（`0600` 原子写入）、托管本机压缩代理进程生命周期（健康探测、重启、停用/卸载/控制台退出可靠回收、强制关闭上游自动更新、继承出站网络代理）、读取本机只读压缩统计。
   - `wiring.mjs`：纯函数/薄适配层，为 Codex、Claude Code、Antigravity 构造隔离代理接线环境（兼容现有中转地址串联，未支持宿主如 WorkBuddy 返回直连透传；代理不健康或未启用时自动降级直连）。
   - `sanitize.mjs`：纯函数回执文本净化器，过滤 `billion-context` 插入的压缩提示行（如 `📦 [ACP] Compressed …`），保护调度回执、PR 审阅首行结论与 DAG 节点状态解析。
2. **会话上下文窗口与手动压缩层**（`src/session-context.mjs`）：
   - 统一提取普通会话与设计会话的当前上下文占用 `contextUsage`：`{ applicable, usedTokens, windowTokens, ratio, level, source, updatedAt }`。
   - **调度会话（`kind === 'scheduling'` 或 `session.hub`）固定返回 `{ applicable: false }`**，前端不展示圆环与手动压缩入口。
   - 颜色分级硬规则（纯函数单一权威）：
     - `ratio == null` → `level: 'unknown'`（浅灰空环，绝不编造数字）
     - `ratio < 0.60` → `level: 'green'`
     - `0.60 <= ratio < 0.80` → `level: 'orange'`
     - `ratio >= 0.80` → `level: 'red'`
   - 双路径手动压缩调度器：仅允许普通/设计会话且非忙碌（`!busy`、`status !== 'closing' && status !== 'closed'`）时执行；按该会话是否实际启用了 `billion-context` 接线分流：
     - **未装/关闭插件**：向支持原生 `/compact` 的平台（Codex `codex-acp`、Claude Code `claude-agent-acp`、Antigravity `agy acp`）发送原生 `/compact` 命令；不支持平台（如 WorkBuddy）返回 `400` + `COMPACT_UNSUPPORTED`。
     - **已装并开启插件**：向该会话发送明确的自然语言指令，要求模型立即调用 `billion-context` 的 `compress` 工具折叠早期历史消息，避免与宿主原生压缩互相拦截打架。
3. **统一插件市场与全端 UI**：
   - 后端暴露官方市场目录与 `billion-context` 管理路由，并同步穿透到设备端路由（`/api/device/...`）与 Mac 桌面端 `desktop/src/device-view.mjs` 白名单。
   - 网页/Mac 桌面（`public/`）和手机/鸿蒙 App（`mobile/app/www/` + `public/harmony-session.css`）同步改造插件入口为「已安装 / 插件市场」双页签，并在普通/设计会话输入框工具行右侧常驻上下文占用圆环与手动压缩弹层。

---

## 2. 数据模型与持久化契约

### 2.1 `billion-context` 配置文件（`<AGENT_AUTOLOOP_HOME>/plugins/billion-context/config.json`，`0600` 原子写）

```json
{
  "schema": 1,
  "installed": true,
  "version": "0.1.219",
  "consent": {
    "accepted": true,
    "acceptedAt": "2026-12-27T15:00:00.000Z",
    "version": "v1"
  },
  "enabled": true,
  "applyToUserSessions": true,
  "applyToBackgroundTasks": true,
  "updatedAt": "2026-12-27T15:00:00.000Z"
}
```

- 默认未安装（文件不存在时视作 `installed: false, enabled: false`）。
- 首次安装必须携带 `consentAccepted: true`，否则服务端以 `400 CONSENT_REQUIRED` 拒绝。
- 安装成功后默认置 `enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true`。
- 不持久化任何 API Key、凭据、上游会话原文或控制台 `ownerKey`。

### 2.2 官方插件市场目录条目（`GET /api/session-plugins/marketplace`）

首批返回 2 个官方插件（静态声明 + 运行时安装/健康状态合并）：
1. `notebooklm`：NotebookLM 研究助手（复用现有 `BUILTIN_PLUGIN_IDS` 安装与面板能力，手机/鸿蒙端标明 `desktopLoginRequired: true`）。
2. `billion-context`：billion-context 上下文压缩（`kind: "runtime-proxy"`，附 `installed`、`enabled`、`applyToUserSessions`、`applyToBackgroundTasks`、`proxyHealth`、`supportedHosts: ["codex", "claude", "antigravity"]`、`stats`）。

### 2.3 会话视图 `contextUsage` 字段（普通/设计会话）

在 `SchedulingSessionManager` 返回的会话视图中增加只读字段：
```json
{
  "contextUsage": {
    "applicable": true,
    "usedTokens": 136000,
    "windowTokens": 200000,
    "ratio": 0.68,
    "percent": 68,
    "level": "orange",
    "source": "acp-usage-update",
    "compactMode": "plugin-fold",
    "compactSupported": true,
    "updatedAt": "2026-12-27T15:00:00.000Z"
  }
}
```

- `compactMode` 枚举：
  - `'plugin-fold'`：当前会话已接线并开启 `billion-context`（点击手动压缩将请模型立即调用插件折叠）
  - `'native'`：当前会话未接线插件，且宿主支持原生 `/compact`（Codex / Claude Code / Antigravity）
  - `'unsupported'`：未接线插件且宿主不支持原生 `/compact`（如 WorkBuddy）
- 调度会话固定返回 `{ applicable: false }`。
- 数据源优先级（只读采集，绝不伪造）：
  1. ACP 实时 `usage_update` 通知的 `{ used, size }`（`used >= 0 && size > 0`）。
  2. Codex 会话 `token_count` / `last_token_usage` + `model_context_window`（从既有会话日志/事件增量读取）。
  3. Claude Code / Gemini 单轮回报的 `input_tokens + cache_read + cache_creation`（或 `promptTokenCount`）与已知模型上下文窗口表（只对明确已知模型映射窗口，未知模型置 `windowTokens: null, ratio: null, level: 'unknown'`）。

---

## 3. HTTP API 契约（含设备端与 Mac 桌面端白名单）

所有写操作保持现有 Host/Origin、`x-console-request`、JSON Content-Type 与安全校验；设备端（`/api/device/...`）及 Mac 桌面代理（`desktop/src/device-view.mjs`）同步放行对应白名单路由：

| 方法与路径 | 用途 | 失败/门禁行为 |
| --- | --- | --- |
| `GET /api/session-plugins/marketplace` | 获取官方插件市场目录与各插件安装/运行状态 | 始终返回完整两项官方插件（不因单插件异常整接口报错） |
| `POST /api/session-plugins/billion-context/install` | 校验 `consentAccepted: true` 后在隔离目录安装上游包、写入默认开启配置并启动本地代理 | 未勾选返回 `400 CONSENT_REQUIRED`；安装失败清理半成品并返回清晰错误文案；不污染全局 PATH |
| `PATCH /api/session-plugins/billion-context/settings` | 原子更新 `enabled`、`applyToUserSessions`、`applyToBackgroundTasks` | 未安装返回 `409 NOT_INSTALLED`；关总开关立即停代理或切为直连；开总开关确保代理健康启动 |
| `POST /api/session-plugins/billion-context/restart` | 重启本机隔离压缩代理并重新执行健康检查 | 返回最新 `proxyHealth`；失败不崩溃主服务 |
| `DELETE /api/session-plugins/billion-context` | 停止代理、清理接线配置并卸载隔离目录（可选 `purgeCache: boolean`） | 幂等成功；确保无残留代理子进程 |
| `POST /api/scheduling-sessions/:id/compact` | 在普通/设计会话空闲时触发手动压缩（按 `compactMode` 走原生 `/compact` 或插件折叠指令） | 调度会话返回 `400 COMPACT_NOT_APPLICABLE`；会话忙碌返回 `409 SESSION_BUSY`；未装插件且平台不支持返回 `400 COMPACT_UNSUPPORTED`；已关闭会话返回 `409 SESSION_CLOSED` |

---

## 4. 安全边界、进程隔离与故障兜底（硬约束）

1. **上游零改写与目录隔离**：
   - 安装路径严格限定在 `<AGENT_AUTOLOOP_HOME>/plugins/billion-context/`，绝不写入 `/usr/local/bin`、`/opt/homebrew/bin` 或用户全局 `npm -g` 路径，绝不覆盖用户已有同名 `bili` CLI。
   - 仅监听 `127.0.0.1` 随机/专用本地端口，不对外暴露监听。
   - 启动代理子进程时显式传入禁用自动更新与公告的环境变量，并透传系统代理（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 及小写变体），严禁透传 `AGENT_AUTOLOOP_OWNER_KEY`、`AGENT_AUTOLOOP_DEVICE_TOKEN` 等控制台密钥。
2. **故障自动降级原样直连**：
   - 会话启动前做有超时上限（≤ 800ms）的本机健康探测；代理未启动、崩溃或探测超时时，**不阻塞会话启动**，直接跳过代理环境变量走原样直连，并把 `proxyHealth.status` 置为 `degraded`（界面诚实展示「代理异常·已自动跳过直连」与「重启本地代理」按钮）。
3. **并发会话隔离**：
   - 每个接入的手动会话与后台 worker 使用独立会话级上下文标识/专用接入参数，防止并发会话上下文串线；测试中验证两路并发请求不串话。
4. **回执文本净化**：
   - `sanitizeCompressedOutput(text)` 仅剥离 `billion-context` 插入的独立状态提示行（如 `/^\s*📦\s*\[ACP\]\s*Compressed\b[^\n]*(?:\n|$)/gmu`），不改动正文和代码内容；应用于后台调度/DAG/PR 审阅回执解析边界。
5. **零孤儿进程回收**：
   - 控制台 `server.close` / `SIGINT` / `SIGTERM`、插件总开关关闭、卸载或重启时，对代理进程先发 `SIGTERM` 并在宽限后 `SIGKILL` 回收，单测验证关闭后进程已退出。

---

## 5. 全端 UI 规范与设计基线归属

严格对应 `docs/plugin-marketplace-assets/design-manifest.json`（schema 2）中的 5 个已批准 surface：

| Surface ID | 类型 | 归属 DAG 节点 | 关键验收点 |
| --- | --- | --- | --- |
| `session-plugins-marketplace-web` | `modify` | `web-desktop-marketplace-and-context-ui` | 网页与 Mac 桌面抽屉升级「已安装 / 插件市场」双页签，NotebookLM 迁入市场，新增 billion-context 市场卡与已安装态，原有导入/手动添加/既有插件零回归 |
| `billion-context-settings-panel` | `new` | `web-desktop-marketplace-and-context-ui` | 桌面与移动端均呈现首次安装隐私勾选门禁、总开关 + 手动对话/后台任务三级开关、三宿主接线状态 + 未支持宿主直连提示、本机统计、重启代理与卸载 |
| `session-composer-context-ring-web` | `modify` | `web-desktop-marketplace-and-context-ui` | 网页/Mac 桌面普通与设计会话输入框工具行「发送」紧邻左侧常驻上下文圆环（<60% 绿 / 60%–80% 橙 / ≥80% 红 / 无数据灰），点击/悬停弹层显示用量明细与空闲态「手动压缩」按钮；调度会话不显示 |
| `session-plugins-marketplace-mobile` | `modify` | `mobile-harmony-marketplace-and-context-ui` | 手机/鸿蒙弹窗升级「已安装 / 插件市场」双页签，NotebookLM 带“首次登录需在电脑端完成”提示，billion-context 支持隐私勾选与远程安装/开关/重启/卸载 |
| `session-composer-context-ring-mobile` | `modify` | `mobile-harmony-marketplace-and-context-ui` | 手机/鸿蒙普通与设计会话输入框工具行发送键紧邻左侧常驻紧凑上下文圆环，点击在输入框上方弹出上下文详情与「手动压缩」按钮，窄屏不折行不丢草稿；调度会话不显示 |

---

## 6. 验证计划与发版门禁

### 6.1 自动化验收命令（DAG 交付必绿）
```bash
npm test
npm run test:browser
```

- 单元测试与 API 集成测试：全部在临时目录使用假上游命令与假 Hub，绝不访问公网、绝不调用真实模型、绝不操作真实运行目录。
- 浏览器回归测试：覆盖网页/Mac 桌面（1440×900 / 390×844）与手机/鸿蒙（390×844）全部 5 个 surface 的状态与交互，遵守单 `page.evaluate` 原子读写规范（通过 `test/browser-atomic-lint.test.mjs`）。

### 6.2 上线前真机省额度自测门禁（开发合并后、正式发版前由我们执行并经主人拍板）
1. 在本机真实环境分别跑长会话对比验证：**Claude Code**、**Antigravity** 以及 **2027-01-07 额度恢复后的 Kimi（Codex）**。
2. 核验四项指标：① 确实自动触发压缩且关键记忆不丢失；② 串联现有中转链路正常无断流；③ 计入缓存前缀重建成本后，长会话整体确实净省额度/token；④ 后台自动任务回执零误判，手动压缩按钮双路径均按预期生效。
3. 自测结论回报主人并获明确拍板后，再统一对外发布正式版（遵守双端同发与变更说明规范）。
