# NoMoTo 迭代技术规格书（Spec）：插件面板、Mac 客户端、长文通知、双模式挑战编排与会话智能标题

- **状态**：已确认（2026-12-10 主人确认并放行）
- **计划编号**：`2026-12-10-macos-plugin-rich-notify-challenge`
- **基线版本**：NoMoTo v2.0.0（GitHub `main`）
- **关联文档**：
  - PRD：`docs/2026-12-10-macos-plugin-notify-prd.md`
  - 交互设计基线：`docs/2026-12-10-macos-plugin-notify-design.html`
  - 设计清单与批准：`docs/design/2026-12-10-macos-plugin-notify/design-manifest.json`、`design-approval.json`
  - Issues 清单：`docs/2026-12-10-macos-plugin-notify-issues.md`
  - DAG 计划：`docs/dag-plans/2026-12-10-macos-plugin-rich-notify-challenge.json`

---

## 一、架构总览与边界约束

本迭代在既有控制面（`src/`、`public/`、`mobile/`）与新增独立桌面壳目录（`desktop/`）上分 6 个高内聚业务节点 + 1 个只读整合审阅节点推进，严守以下不变量：
1. **安全与秘密隔离**：Autoloop owner key 仅驻留 Node 服务端，绝不进入插件沙箱面板、浏览器、Mac 客户端或安装包；Mac 客户端设备令牌按控制台分域存于系统安全存储（macOS Keychain / Electron `safeStorage`），不同控制台标签使用独立 `session.fromPartition`。
2. **向后兼容**：既有网页控制台、Android App、既有通知去重/已读撤销/角标/凭据脱敏、既有 `opt-chain` Hub 接线均平滑演进，不破坏已运行控制台与旧会话归档。
3. **不越权自动执行**：设计挑战编排全程只读，绝不自动写代码或放行计划；项目后台源码优化体检全程只读，仅在发现高价值存活项时生成「待我处理」确认卡，**必须由主人点批准后**才自动建 DAG 执行。
4. **品牌图标同源无白底**：Mac `.app`（`.icns`）、DMG 窗口图标、绑定页图标严格源自官方 `docs/design/2026-12-03-app-parity-fixes-baseline/assets/original-icons/`（满幅裁边填充、无额外白底或双层边框）；Mac 菜单栏图标使用官方透明单色模板图标 `old-Tr.png`。

---

## 二、模块规格明细

### 2.1 会话首轮智能摘要标题（节点：`session-semantic-title`）
- **问题根因**：`src/session-title.mjs` 现网 `initialTaskTitle` 仅做规则切句并按 `Intl.Segmenter` 截断前 16 字，未做语义理解。
- **目标机制（参考 Codex）**：
  1. 会话创建收到用户首条真实消息后，先剥除 `【会话续跑】`、`【由普通会话升级】` 等包装文本，并用 `redactSecrets` 脱敏。
  2. 创建当刻先落临时占位标题（不阻塞会话创建与首轮对话流式输出）；同时异步触发轻量摘要生成：
     - 若底层 ACP 宿主推送结构化会话标题事件（如 `session_info_update` / `title`），优先采纳经脱敏与长度规范化（8–24 字）后的结果；
     - 否则调用本机已配置可用平台的最低成本 `light` 档（独立无工具、短超时只读调用，不注入项目写入权限）提炼一句准确中文/双语核心任务标题。
  3. **生成即永久锁定**：一旦语义摘要落入 `record.taskTitle` 并写入归档（`console-sessions/`），标记 `taskTitleLocked: true`，后续多轮对话、刷新、续跑均沿用该标题不再改写；同步供网页/Mac/App 会话列表、详情顶栏与系统通知固定摘要使用。
  4. **失败降级**：模型不可用、超时、频限或返回空/疑似凭据文本时，记录脱敏诊断日志并回退本地短语提取兜底，绝不阻塞会话主流程。

### 2.2 双端长文本系统通知升级（节点：`rich-notifications-dual`）
- **问题根因**：`src/push-dispatch.mjs` 硬编码 `const budget = 30 - chars(title).length - 4` 导致正文仅剩数字符；Android `NotifyChannels.java` 未设置 `BigTextStyle`；华为推送未启用 `style: 1` 大文本字段；`contract.mjs` 未把回复正文/待办选项/节点交付详情纳入主体展示。
- **目标契约**：
  1. **`mobile/src/features/notifications/contract.mjs`**：
     - 保留 `redactSecrets` 强制脱敏与 5 类事件分类（`todo`、`permission-request`、`session-reply`、`node-done`、`chain-done`）。
     - 为每类通知输出三层结构：`title`（类型标题）、`subtitle`（`控制台 · 项目 · 类别/编号`，供 Mac 原生副标题）、`shortBody`（折叠首屏摘要）与 `longBody`（完整脱敏长文：会话最新回复正文、待办背景+选项利弊、待允许 toolKind/摘要/原因、节点 PR/commit/测试交付明细、整链摘要，上限按安全字符/字节预算截断且不拆坏 UTF-16 代理对/多字节字符）。
  2. **`src/push-dispatch.mjs`**：
     - 彻底移除 30 字预算限制；按华为 Push Kit 4096B 消息体硬上限动态计算安全字节预算（保留 `click_action`、`tag`、`badge`、`data` 与 JSON 转义开销，按 Unicode 码点安全截断，永不超 4096B 拒收）。
     - 在 `android.notification` 中启用大文本样式：`style: 1`、`big_title`、`big_body`；保持 `category: 'WORK'`、点击直达路由、来源摘要 `tag` 与已读撤销语义不变。
  3. **Android 原生通知（`NotifyChannels.java` / `AutoLoopPushService.java`）**：
     - 对所有本地与前台转发通知启用 `NotificationCompat.BigTextStyle().bigText(longBody)`；保留待办 `RemoteInput` 锁屏直复与点击定位。
  4. **Mac 通知契约与 `src/notifier.mjs`**：
     - `notifier.mjs` 消费 `subtitle` + `longBody`（安全清洗后不再硬截 180 字）；同时输出统一结构化通知事件流（供 Mac 桌面客户端多控制台监听、权限关闭提示与点击路由）。

### 2.3 会话管理接入行业标准插件与隔离面板（节点：`session-mcp-plugins`）
- **标准路线**：全面采用行业公开标准 **MCP（stdio / HTTP）** 与 **MCP Apps** 隔离交互面板，不自建私有插件标准，不逆向宿主私有 GUI。
- **配置存储与一键导入（`src/session-plugins.mjs`）**：
  - 用户插件配置原子持久化在 `AGENT_AUTOLOOP_HOME/plugins.json`（不入公开仓，权限 `0600`），每项含 `id`、`name`、`transport`（`stdio` / `http`）、`enabled`、`hasPanel`、`panelUri`、`source`（手动/导入自某宿主）。
  - **一键只读导入**：只读扫描本机 Codex、Claude Code、Antigravity 标准 MCP 配置文件，展示可导入清单与重复跳过项；确认后仅复制标准连接配置进 `plugins.json`，**严禁修改原宿主配置文件**；凭据类环境变量仅按显式引用管理，不回显明文密钥到前端。
- **跨宿主注入与审批（`src/scheduling-session.mjs`）**：
  - 创建/恢复会话时，将已启用的标准插件经 ACP `mcpServers` 注入底层宿主（Codex / Claude Code / Antigravity / WorkBuddy 通用）；工具调用继续经过现有权限审计与审批规则。
- **隔离沙箱面板（`public/session-plugins.mjs` + `src/server.mjs`）**：
  - 网页与 Mac 会话页新增插件入口按钮、插件列表（区分「带面板」与「无面板 · 仅对话调用」）、一键导入弹窗与桌面分栏/窄屏抽屉面板。
  - 面板内容通过受限沙箱 `iframe`（严格 `sandbox="allow-scripts"`、独立 origin/null origin、严禁 `allow-same-origin` 访问控制台 Cookie/DOM、禁止访问控制台 owner key）承载，仅通过受白名单校验的 `postMessage` 桥与服务端 MCP 代理通信。
  - 插件启动失败、超时或断线时在面板区给出错误与重试入口，左侧会话对话流、历史与输入框草稿完全不受影响。

### 2.4 双模式挑战编排拆分：设计挑战按钮 + 项目后台源码体检（节点：`challenge-and-source-audit`）
- **统一异构底座（`src/opt-chain.mjs` / `src/opt-chain-sweep.mjs`）**：
  - 复用既有 1/2/3 平台弹性选阵、频限跳过、最多 2 轮有界对质与只读护栏；扩展 `mode: 'design-challenge' | 'source-audit'`。
- **模式 A · 设计会话「启动设计挑战」一键按钮（网页 / Mac / App 三端同步）**：
  - 按钮与「确认计划 · 放行落盘」并列展示在设计会话顶部操作栏。
  - 服务端纯函数 `evaluateDesignChallengeReadiness(session, env)` 输出 `{ ready, color: 'green'|'grey', reason, digest, platformMode }`：
    - **变绿条件（全部满足）**：会话已产出成型方案（含 PRD/设计稿产物或 `product-spec` 块）+ 无未决产品决策卡 + `planApproved !== true` + 无进行中的设计挑战 + 当前方案摘要 `digest` 尚未完成过挑战 + 本机至少 1 个可用平台。
    - **任一不满足即呈灰色**并显示精准原因文案；运行中显示三棒实时进度（破框质疑 → 异构挑刺 → 拆解复核）。
  - 挑战提示词明确聚焦「需求边界、交互漏项、与现网源码/台账约束冲突、拆解粒度与可测试性」，全程只读，完成后把结构化结论回传原设计会话，绝不自动改代码或自动放行。
- **模式 B · 项目级后台「源码优化体检」总入口（免开会话）**：
  - **总入口位置（网页 / Mac / App 三端一致）**：默认首页**「总览 › 项目任务进度」面板右上角**，紧挨「新建 DAG（执行授权）」放置**「源码优化体检」**按钮（联动顶栏项目筛选），点开弹窗选项目与方向（提速/降本/瘦身/全面排查）一键后台启动；同时保留会话内口头提源码优化时的兼容转入。
  - 运行进度直接呈现于「总览 › 项目任务进度」与「正在运行」；完成后：
    - 若筛出高价值存活优化项 → 自动生成结构化体检报告与候选 DAG 草案，并在 Hub 创建一张「待我处理」确认卡（触发手机 & Mac 长文通知）；主人点击「批准并自动建 DAG 执行」后自动创建并启动对应优化 DAG；
    - 若全部候选被证伪或无高价值项 → 静默归档到「项目任务进度 › 体检历史」，不发待办卡、不打扰主人。

### 2.5 Mac 桌面客户端（节点：`macos-desktop-client`）
- **独立目录**：`desktop/`（Electron 桌面壳，不污染服务端运行依赖）。
- **App 式「绑定控制台」页面（消费方）**：
  - 首次未绑定启动直接展示对标手机 App `#bind-card` 的绑定页（官方满幅图标 + 设备名称 + 粘贴完整绑定码 + 从图片/截图识别二维码 + 摄像头扫码 + 备用控制台地址），与网页端「设备授权管理」的发码角色严格区分。
  - 已绑定多台后提供「管理与新增控制台」视图（列表查看在线状态、开新标签/切标签、重连、解绑）。
- **多控制台并行保活标签页**：
  - 顶栏类 Chrome 标签条：每个控制台运行在独立 `WebContentsView` + 独立 `session.fromPartition('persist:console-<id>')`，设备令牌存于 `safeStorage`（macOS Keychain）隔离互不串权。
  - 切换标签仅隐藏/显示视图不重载，完整保留对话流、输入框草稿与滚动位置；点 `×` 仅关闭标签（保留绑定与后台通知），执行「解绑」立即撤销设备授权、关闭标签、清除该分区凭据并停止通知；单台断线仅在对应标签展示重连条，不影响其他标签。
- **菜单栏常驻与 Mac 原生通知**：
  - 点击窗口红色关闭按钮自动隐藏主窗口并驻留顶部菜单栏（使用官方透明单色图标 `old-Tr.png`），后台持续监听全部已绑定控制台的 5 类事件并发出 macOS 原生多行通知（标题 + 副标题 + 长正文）；点击通知立即激活窗口、切到对应控制台标签并直达对应会话/待办/节点。
  - 菜单栏支持查看各台未读数、快速切标签、开机自启开关及「彻底退出（Cmd+Q）」；彻底退出后终止后台监听、不再弹窗。系统通知权限关闭时在界面展示可恢复提示条。

### 2.6 Apple Silicon DMG 构建与交付（节点：`macos-dmg-packaging`）
- `desktop/scripts/gen-mac-icons.mjs`：从官方 `docs/design/2026-12-03-app-parity-fixes-baseline/assets/original-icons/old-o-.png` 自动裁去透明外留白生成满幅 `.icns`（无额外白底/双层框），并复用 `old-Tr.png` 生成菜单栏模板图标。
- `desktop/scripts/build-dmg.mjs`：构建干净的 Apple Silicon (`arm64`) `.dmg`（首版不走付费苹果公证），强制校验体积 `< 300MB`、验证包内不含 `AGENT_AUTOLOOP_HOME` / `rules.json` / 密钥，并生成同名 `.dmg.sha256`。
- `docs/install/macos-dmg-guide.md`：提供 SHA-256 校验、拖拽安装、未公证首次打开 Gatekeeper 放行步骤、双控制台绑定与卸载回退说明。

---

## 三、验收与回归矩阵

| 验证层级 | 命令 / 范围 |
| --- | --- |
| 全量单测与合约测试 | `npm test`（含新增 `session-title`、`push-dispatch`/`notifications`、`session-plugins`、`opt-chain-split`、`desktop-tabs-binding`、`dmg-build`） |
| 浏览器回归 | `npm run test:browser`（含新增 `browser-session-plugins.spec.mjs`、`browser-challenge-audit.spec.mjs`） |
| 桌面端自动化与 DMG 校验 | `npm --prefix desktop test`、`node desktop/scripts/build-dmg.mjs --dry-run`（以及 Apple Silicon 真机 DMG 挂载、SHA-256、首次放行、双台控制台切换、五类通知、插件面板实测） |
| 独立整链整合审阅 | 节点 `integration-review` 只读核对全部 PR、设计基线 6 屏覆盖、测试绿标与真机验收清单，输出验收报告 |
