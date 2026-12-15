# App 插件面板隔离、DAG 暂停文案、远程一键导入与项目显式登记表技术规格（Spec）

状态：已确认（2026-12-15）。机器可读节点、依赖与设计归属以 `docs/dag-plans/2026-12-15-plugin-and-dag-gate-ui.json` 及 `docs/design/2026-12-15-plugin-and-dag-gate-ui/design-manifest.json` 为准。

## 1. 架构与非重叠边界

本计划待当前统一计划 DAG 完成后，与 `docs/dag-plans/2026-12-15-pr-chain-callback.json` 一并由调度会话 `66388ce2` 派发。为避免并行或先后合并冲突，本计划全部业务节点的 `contract.files` 与 `2026-12-15-pr-chain-callback.json` **完全零重叠**：
- 不修改 `src/dag-controller.mjs`、`src/dag-service.mjs`、`src/dag-runtime.mjs`、`src/project-create.mjs`、`src/session-permission.mjs`、`src/console-acp-worker.mjs`、`src/pr-review-*`、`mobile/src/core/billing.mjs`、`docs/scheduling-contract.md`、`AGENTS.md`。
- 新建项目自动写入显式项目登记表在 `src/server.mjs`（`POST /api/projects`）与 `src/mobile-write.mjs`（`POST /api/mobile/projects`）调用 `createProject` / `retryProjectRemote` 返回处完成；`src/console-acp-worker.mjs` 既有 `discoverGitProjects({ ..., exclude: [config.root] })` 调用经 `src/projects.mjs` 直接命中显式登记表，无需改动调用方文件。
- 计划内部有共享文件的节点按波次串行：`dag-gate-wording-ui` 与 `mobile-plugin-panel-bridge` 在 Wave 1 并行；`remote-plugin-local-import`（共享 `mobile/src/features/session-plugins/index.mjs`、`sessions.css`）在 Wave 2 依赖 `mobile-plugin-panel-bridge`；`approved-projects-registry`（共享 `src/mobile-write.mjs`、`desktop/src/device-view.mjs`、`sessions.css`）在 Wave 3 依赖 `remote-plugin-local-import`；`integration-review` 在 Wave 4 只读核验全部合并结果。

## 2. 分节点技术契约

### 2.1 `dag-gate-wording-ui`（#766 界面部分，三端共用）
- **单一词表**：在 `mobile/src/core/contract.mjs` 新增并导出 `gateText(reason)` 与 `formatGateSummary(gateReason)`（`public/dag-model.mjs` 复用并重导出 `gateText` 保持向后兼容）：
  - `outcome:rework` → `'连续返工达上限已暂停（待项目调度会话整理审阅意见并换打法续跑）'`
  - `outcome:failed` → `'真失败满次（worker 回报 failed）'`
  - 其他 `outcome:<x>` → `'执行未通过达上限已暂停（待项目调度会话排查并换打法续跑）'`
  - `no-valid-advance` → `'无合法回执满次（worker 汇报未按回执格式被收下），请查看 worker 汇报原文'`
  - `verify-failed`（含前缀 `verify-failed:`） → `'本地验证连续未通过已暂停（待项目调度会话排查并换打法续跑）'`
  - `nothing-to-publish` → `'连续多轮无有效提交可发布已暂停（待项目调度会话核实并续跑）'`
  - `design-deviation` → `'设计还原校验连续未通过已暂停（待项目调度会话对照设计基线修复）'`
  - `quarantine` → `'工作区超时隔离达上限已暂停（待项目调度会话排查并释放续跑）'`
  - `cancelled` → `'任务轮次连续被取消已暂停（待项目调度会话排查并续跑）'`
  - `waiting-unverifiable`（含 `:detail`） → `'外部等待缺少可核验条件已暂停（待项目调度会话补齐）'`
  - `auto-escalated`（含 `:detail`） → `'重试次数已满需换打法（待项目调度会话调整方案续跑）'`
  - `sensitive-path` → `'触及敏感路径，需本人确认授权后继续'`（归类为 `等待人工决策`，其余工程类前缀均为 `调度处理中`）
  - 未命中的自定义中文原因保留原文。
- **状态作用域收紧（复活/合并零残留）**：
  - `public/dag-model.mjs` `buildDagNodes`：仅当 `state === 'blocked' && saved.blockedReason` 时生成 `阻塞：…`，仅当 `state === 'gated' && saved.gateReason` 时生成 `formatGateSummary(saved.gateReason)` 并输出 `gateReason`；`state` 为 `dev`、`review`、`accepted`、`pending`、`cancelled` 时回落到节点 `产出契约：…`，绝不读取历史 `saved.gateReason` / `saved.blockedReason`；
  - `src/dag-model.mjs` 与 `src/overview-progress.mjs` 仅在 `node.state === 'gated'` 时向环形投影透传 `gateReason`；
  - `mobile/src/features/dag-ring/progress.mjs`（`buildDagRunRingView`、`buildAggregatedDagRingView`）仅在 `state === 'gated'` 时保留 `gateReason` 并用 `formatGateSummary` 归一摘要，非 `gated` 态不保留旧暂停原因。

### 2.2 `mobile-plugin-panel-bridge`（#906 Android 原生桥顶层隔离与面板解封）
- **Android 原生层**：
  - `mobile/app/native/gradle-dependencies.gradle` 增加 `implementation "androidx.webkit:webkit:1.11.0"`；
  - `AutoLoopPush.java` 与 `AutoLoopNotifications.java` 删除 `addJavascriptInterface(..., "AutoloopPush")` 与 `addJavascriptInterface(..., "AutoloopNotify")`；
  - 经 `AutoLoopBridge`（与 `MainActivity` WebView 接线）检查 `WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)`：支持时用 `WebViewCompat.addWebMessageListener(webView, "AutoloopTopBridge", allowedOrigins, listener)` 注册顶层消息通道，`allowedOrigins` 严格限定为当前宿主顶层 origin（内置壳 `https://localhost` 及 `Bridge` 配置的顶层 HTTPS scheme+authority，严禁 `"*"`），且回调首行强制 `if (!isMainFrame) return;`；
  - 在顶层页面 `injectAll` 时注入 `window.__autoloopBridgeIsolation = { isolated: true }`（若系统 WebView 不支持 `WEB_MESSAGE_LISTENER`，则不注册任何全局 `JavascriptInterface`，仅注入 `{ isolated: false, reason: 'WEB_MESSAGE_LISTENER_UNSUPPORTED' }`），并通过顶层消息通道封装 `window.AutoloopPush`（`start`、启动态缓存的 `takeLaunchRoute` / `currentToken` 及自定义事件回拨）与 `window.AutoloopNotify`（`setReplyContext`、`notify`、`cancel`、`setBadge`、`onReply`、`setActiveSession`、`takeLaunchRoute`）。沙箱 `<iframe sandbox="allow-scripts">` 为 opaque `'null'` origin 且 `isMainFrame === false`，既无 `AutoloopTopBridge` 也无 `AutoloopPush` / `AutoloopNotify`。
- **H5 与面板安全守卫**：
  - `mobile/src/features/push-registration/` 与 `mobile/src/features/notifications/bridge.mjs` 兼容顶层桥同步/异步取值，确保推送 token 上报、冷热启动点击路由、系统通知与通知栏直接回复零回归；
  - `mobile/src/features/session-plugins/index.mjs` 在 `openPanel` 挂载 `<iframe>` 前执行宿主隔离判定：若检测到未带 `window.__autoloopBridgeIsolation?.isolated === true` 却存在 `window.AutoloopPush || window.AutoloopNotify`（旧版 APK 全局桥），或 `window.__autoloopBridgeIsolation?.isolated === false`（系统 WebView 不支持隔离通道），一律 fail-closed 不创建 `<iframe>`，渲染设计稿状态 B 安全提示卡（含文案「当前 App 版本无法安全隔离插件面板」与「返回对话」按钮，点按切回 `selectPage('chat')` 并保留输入框草稿）；普通浏览器/新版隔离壳正常挂载严格沙箱面板。

### 2.3 `remote-plugin-local-import`（#1063 远程端一键导入插件）
- **设备 API（`src/mobile-write.mjs`）**：
  - `GET /api/mobile/session-plugins/scan-local`：调用 `service.scanLocal()`，候选列表白名单脱敏输出 `{ candidateKey, id, name, description, host, hostLabel, transport, hasPanel, envRefs, headerRefs, duplicate, duplicateOf, invalid, invalidReason }`（不回显主机文件路径、命令、参数、服务 URL 或明文密钥）；
  - `POST /api/mobile/session-plugins/import-local`：请求体只允许唯一字段 `candidateKeys`（非空字符串数组，含 `command`、`args`、`url`、`ids` 等任何多余字段一律 400），调用 `service.importLocal({ candidateKeys })`，响应中的 `imported` 与 `plugins` 均经 `pluginSummary` 脱敏，写入设备级审计 `session.plugin.import_local`（失败写 `auditFailure`）；
  - 手工添加路由不向设备通道开放。
- **Mac 客户端与手机 App 界面**：
  - `desktop/src/device-view.mjs` 白名单新增 `['GET', /^\/session-plugins\/scan-local$/, '/session-plugins/scan-local']` 与 `['POST', /^\/session-plugins\/import-local$/, '/session-plugins/import-local']`；`POST /session-plugins` 保持 403；
  - `public/session-plugins.mjs` 在 `deviceMode` 下开放头部「一键导入」按钮与空态「一键导入本机配置」按钮（不显示「＋ 手动添加」），导入后调用 `openList()` 对齐当前控制台可用插件列表，401 时明确提示「设备授权已失效，请重新绑定或解锁控制台后再试」；
  - `mobile/src/features/session-plugins/index.mjs` 在会话插件弹窗内增加「一键导入本机配置」视图，完整覆盖候选勾选列表、无候选空态、导入成功刷新、扫描/导入失败重试、401 设备授权失效禁用提交五态（无手工添加入口）。

### 2.4 `approved-projects-registry`（#1064 项目显式登记表）
- **持久化登记表（`src/projects.mjs`）**：
  - 存储于 `<AGENT_AUTOLOOP_HOME>/approved-projects.json`（`schema: 1`，共用 `withStateLockAsync`，0600 临时文件 + `renameSync` 原子落盘）；
  - **一次性升级迁移**：当传入有效运行目录（`home` / `exclude[0]` / `AGENT_AUTOLOOP_HOME`）且 `approved-projects.json` 尚不存在时，按既有扫描与规则路径做一次性迁移快照（自动排除 `.worktrees` 链接工作区、运行目录自身与临时黑名单目录），落盘为初始登记项目（`source: 'migrated'`）；文件一旦存在，即便后续列表被主人清空为 `[]` 也不重跑自动迁移；
  - **只读登记表查询**：`discoverGitProjects` 在运行目录存在登记表时只返回登记表中仍有效存在的 Git 仓库（保留 `aliases` / `mobileSummary` 兼容结构），**不再递归收录目录里新出现的仓库，也不再将 `rules[].cwd` 或 DAG `.worktrees` 并入返回结果**；
  - **候选扫描与增删**：新增 `scanProjectCandidates({ roots, home, exclude })`（仅在主人点「添加已有项目」时只读扫描 `roots`，输出不透明 `candidateKey`、`name`、本机路径/远程安全位置提示与 `alreadyRegistered`，排除 `.worktrees` 与运行目录）、`registerApprovedProjects(config, pathsOrKeys, { source })`、`unregisterApprovedProject(config, projectIdOrPath)`（只改 `approved-projects.json`，绝不触碰目标项目磁盘文件、`.git` 或 GitHub 远端）。
- **本机与设备端接口（`src/server.mjs`、`src/mobile-write.mjs`、`desktop/src/device-view.mjs`）**：
  - `POST /api/projects` 与 `POST /api/mobile/projects` 创建项目后（含本地已建好但远端失败待重试的 `error.project`）自动调用 `registerApprovedProjects` 登记为 `source: 'created'`；
  - 本机路由：`GET /api/projects/candidates`（扫描候选并附已登记项目的在途 DAG / 活跃会话计数）、`POST /api/projects/import-candidates`（按 `candidateKeys` 勾选登记）、`POST /api/projects/remove`（检查该项目是否有非终态 DAG run 或未关闭会话；有在途且未传 `confirmActive: true` 时返回 409 与在途计数供前端弹确认提示，确认后取消登记）；
  - 设备路由与 Mac 映射：`/api/mobile/projects/candidates`、`/api/mobile/projects/import-candidates`（仅接受 `{ candidateKeys }`，含 `path` 等任意路径字段一律 400 并记 `auditFailure`）、`/api/mobile/projects/remove`（仅接受已登记项目标识与 `confirmActive`，记录设备审计 `project.import_candidates` / `project.remove`），`desktop/src/device-view.mjs` 同步映射上述三条路由。
- **三端界面**：
  - 网页与 Mac 客户端（`public/index.html`、`public/app.mjs`、`public/views.mjs`、`public/styles.css`）：保留顶栏 `#project-filter` 与 `#new-project-entry`（`＋` 新建项目），旁边新增「管理项目」按钮与管理弹窗，包含已登记项目列表（标注来源与在途任务数、行内「移出列表」）、移出确认框（醒目说明只取消列表登记不删文件/仓库/远端，在途时琥珀色提醒）及「添加已有项目」候选勾选与空态；Mac `deviceMode` 下不暴露任意路径输入且不回显主机敏感绝对路径；
  - 手机 App（`mobile/app/www/pages/project-filter.mjs`、`project-filter.css`、`sessions.mjs`、`sessions.css`）：项目筛选区/会话项目选择区提供「管理项目」面板，支持从主机候选勾选加入、无候选空态、移出确认（含在途提醒）及 401 设备授权失效提示。

## 3. 安全、台账豁免与验收命令

- 设备鉴权（`x-device-token`）、写请求同源/自定义头校验、插件面板 CSP/sandbox 隔离、计划确认与执行授权快照门禁均不放宽。
- 触碰历史台账受保护文件（如 `#898` Mac 插件只读口径、`fix1`..`fix5` 移动端页面模块）的节点 PR 须按 `docs/review-severity.md` 运行 `node scripts/ledger-review.mjs` 并对本次主人新决策取代的条目写明 `ledger-waiver`（引用 `card:443`、`card:444`、`#1064` 对应台账 ID）。
- 验收命令：
  ```bash
  npm test
  npm run test:browser
  npm --prefix desktop test
  git diff --check
  ```
