# NoMoTo 原生鸿蒙独立客户端与华为 Pura X Max 双面 √2:1 阔屏工作台 Spec

- 日期：2026-12-18
- 状态：**已确认**（2026-12-18，主人于 `2026-12-18T12:51:14+08:00` 在控制台界面确认计划并放行落盘；已吸收跨平台只读设计挑战 `opt-bb038c0a31e2fd6018cbd3fa` 全部轨 A 工程边界补漏，对应原生 DAG 计划 `docs/dag-plans/2026-12-18-harmony-pura-x-max.json` 置 `status: "confirmed"`，GitHub Epic `#1187`、子单 `#1188`～`#1191`）
- 配套 PRD（v6）：`docs/2026-12-18-harmony-pura-x-max-prd.md`
- 配套事项清单：`docs/2026-12-18-harmony-pura-x-max-issues.md`
- 唯一采用的可交互设计基线（v6，3 个设计面，`designDigest = 2f5dfc8eb3671075a230f86286d03d7c02ca49d6e2ef52ac2f0abff84ddb8e6a`）：`docs/2026-12-18-harmony-pura-x-max-design.html`
- 目标原生 DAG 计划 ID：`2026-12-18-harmony-pura-x-max`（Epic [#1187](https://github.com/halfmoon82/multiagent-autoloop/issues/1187)）

---

## 1. 基线前置契约与极值架构裁定（逐条闭合挑战 `opt-bb038c0a31e2fd6018cbd3fa`）

### 1.1 代码基线与 `designConfirm` 绑定保护（闭合 Explore §1 & Falsify C1/C5）
1. **唯一建链代码基线**：经只读核实远端 `origin/main`（最新提交 `>= fdf1193`，版本 `v2.3.1`），前置依赖 Epic `#1148`（`vpn-service/`、`src/app-vpn.mjs`、`src/wifi-pair.mjs`、三合一 `autoloop://bind` + X25519/HKDF-SHA256/AES-256-GCM 6 位对位码、`desktop/src/device-view.mjs`、`public/session-plugins.mjs`、`#1163/#1169/#1171/#1175`）**已全部合入 `origin/main`**，当前本仓无冲突在途业务 DAG。本计划放行落盘与后续 `dag.create` 严格以最新 `origin/main` 为唯一基线分支（绝不从旧 `v2.0.0` 本地脏分支分叉开发）。
2. **`designConfirm` 串绑防护（C1）**：`src/design-confirm.mjs`（`readSessionDesign`）取 `docs/dag-plans/*.json` 中 `mtime` 最新且含 `design.manifestPath` 的计划。在本计划尚未获主人放行落盘前，磁盘最新计划仍为 `2026-12-17-app-reliability-and-vpn`——因此主人确认本方案时，**请直接点击会话顶栏「确认计划 · 放行落盘」或在对话中回复「确认设计稿，按此执行」**（切勿点击旧 12-17 确认卡）；放行瞬间本会话立即原子落盘 `2026-12-18-harmony-pura-x-max` 的 `design-manifest.json`、`design-approval.json` 与 `dag-plan` JSON，将设计基线精确锁定到 `docs/2026-12-18-harmony-pura-x-max-design.html`。

### 1.2 10 倍减码同源架构：薄原生鸿蒙 Stage 壳 + `nomoto://console/` 同源复用 `public/`（闭合 Explore §二 & Falsify C2/C3/C4）
- **严禁路线**：拒绝用纯 ArkUI 原生重写 7 大工作区与 SVG `progressRing`（避免 15,000+ 行分叉前端代码与丢失 Playwright 回归保护）；亦拒绝直接改动 `mobile/app/www`（避免破坏安卓 `< 600vp` 6 栏底栏、`max-width: 40rem` 窄屏样式及 `#1150` 安卓语音口述）。
- **采用路线（对标 Mac DMG `desktop/` 已验证同构模式）**：
  1. **原生鸿蒙 Stage 壳（`harmony/`，`< 1,500` 行 ArkTS）**：独立正式鸿蒙包名 **`cool.autoloop.console.hm`**（首日按华为公开上架包名规范命名，不撞车安卓 `cool.autoloop.console` `120051629`，未来原地转正上架客户端零返工）。顶层承载 DMG 同款多控制台标签栏与 `< 600vp` 外屏顶栏控制台快切胶囊（共享同一后台保活池），每台已绑定控制台运行于独立存储分区的 `ArkWeb` 实例，通过自定义协议拦截器 **`nomoto://console/*`** 本地加载 `public/` 静态资源并将 `/api/*` 按与 `desktop/src/device-view.mjs`（`desktopDevicePath`）完全同构的白名单映射至 `/api/mobile/*`（自动注入设备 `x-device-token` 与 `x-console-request: 1`，硬拦截 `/api/devices` 等管理路由）。
  2. **`html[data-shell="harmony"]` 严格样式与行为隔离（安卓与桌面网页 100% 零回归）**：
     - 仅当鸿蒙 `ArkWeb` 注入（或 Playwright 回归访问 `?shell=harmony`）激活 `document.documentElement.dataset.shell = 'harmony'`（并随窗口断点实时同步 `dataset.foldMode = 'outer' | 'inner'`，阈值 `600vp`）时，才启用 Pura X Max 双屏布局、鸿蒙专属 `DAG` 一级导航提升（C4）及全界面隐藏 `.voice-mic` 语音按钮（C3）；
     - 常规浏览器与 Mac DMG（无 `data-shell="harmony"`）保持既有 6 项顶栏导航与全部原有交互；`mobile/app/www` 安卓工程 **0 行修改**。

---

## 2. 并行 DAG 拓扑与独占写范围（3 个 Wave-1 全并发业务节点 + 1 个只读整合审阅节点）

按 `src/dag-plan.mjs`（`isUiNode` + `assertDesignCoverage` 每个设计面恰好唯一 owner + 多节点必配 `integration-review`）设计高内聚 4 节点 2 波次拓扑。**Wave 1 三个业务节点写范围两两交集严格为 `∅`，100% 并行推进：**

```mermaid
flowchart LR
  N1["Wave 1 · harmony-server-push-artifacts-and-update\n服务端鸿蒙 Push v3 / .hap 产物下载 / harmony-v 更新检查"] --> N4["Wave 2 · integration-review\n只读整合审阅（全量单测 + 四视口回归 + 无签名编译校验）"]
  N2["Wave 1 · harmony-stage-shell-and-multiconsole-bridge\n原生鸿蒙 Stage 壳 + 多控制台保活桥 + 两级构建脚本\n(Surface 3)"] --> N4
  N3["Wave 1 · pura-dual-screen-adaptive-workbench\nPura X Max 外屏 5 栏多 DAG + 内屏左竖轨与单行会话顶栏\n(Surface 1 & Surface 2)"] --> N4
```

| 波次 | 节点 ID | 唯一归属设计面（`contract.design.surfaceIds`） | `depends_on` | 独占写入文件范围（Wave 1 两两交集 `= ∅`） |
| --- | --- | --- | --- | --- |
| **Wave 1** | `harmony-server-push-artifacts-and-update` | 无（纯后端与协议适配，`isUiNode = false`） | `[]` | `src/device-auth.mjs`、`src/push-dispatch.mjs`、`src/artifacts.mjs`、`src/update-check.mjs`、`src/server.mjs`、`.gitignore`、`test/push-dispatch.test.mjs`、`test/artifacts.test.mjs`、`test/update-check.test.mjs` |
| **Wave 1** | `harmony-stage-shell-and-multiconsole-bridge` | `["harmony-app-dmg-full-parity-matrix"]` | `[]` | `harmony/AppScope/app.json5`、`harmony/build-profile.json5`、`harmony/hvigorfile.ts`、`harmony/entry/src/main/module.json5`、`harmony/entry/src/main/ets/**`、`harmony/entry/src/main/resources/**`、`scripts/build-harmony.mjs`、`docs/install/playbook.md`、`test/harmony-shell-contract.test.mjs` |
| **Wave 1** | `pura-dual-screen-adaptive-workbench` | `["pura-outer-5tab-multidag-and-plugins", "pura-inner-dmg-multiconsole-and-left-rail"]` | `[]` | `public/index.html`、`public/styles.css`、`public/dag.css`、`public/app.mjs`、`public/views.mjs`、`public/progress-view.mjs`、`package.json`、`test/browser-harmony-pura.spec.mjs` |
| **Wave 2** | `integration-review` | 无（`integration_review: true` 只读整合审阅） | 上述全部 3 个业务节点 | `[]` |

---

## 3. 分节点精确工程契约

### 3.1 `harmony-server-push-artifacts-and-update`（Wave 1 · 闭合挑战 §2A / §2B / §2C）
1. **鸿蒙独立推送平台与 Push Kit REST v3 报文分流（`src/device-auth.mjs`、`src/push-dispatch.mjs`）**：
   - `src/device-auth.mjs`：`PUSH_PLATFORMS` 扩为 `['hms', 'harmony']`，设备登记与推送 token 更新支持 `platform: 'harmony'`，保持既有 `'hms'` 行为与存储结构 100% 兼容。
   - `src/push-dispatch.mjs`：保留现有安卓 `'hms'`（`APP_PACKAGE = 'cool.autoloop.console'`、`message.android`、`#Intent;compo=`）零改动；新增 `'harmony'` 分支读取独立 `huaweiHarmony` 应用凭据（`projectId`、`appId`、`clientId`/`clientSecret` 或服务账号密钥，独立 OAuth 缓存），按 HarmonyOS NEXT Push Kit v3 规范发送：
     - 通知报文（请求头 `push-type: 0`）：`payload.notification`（`category: 'WORK'`、`title`、`body`、`notifyId`/同 `tag` 覆盖、`clickAction: { actionType: 1, action: 'autoloop.intent.OPEN', data: { consoleOrigin, consoleId, route, tag } }`），同样严守 `4000B` UTF-8 预算与双层脱敏；
     - 桌面角标（`BADGE_KINDS` 命中 `todo` / `permission-request` 时附带或发送 `push-type: 6` / `badge.setNum`）；
     - 未配置 `huaweiHarmony` 凭据时仅鸿蒙推送静默降级并在状态接口返回 `{ harmonyPushConfigured: false, harmonySelfClassification: 'unconfigured' | 'pending' | 'approved' }`，供客户端 `⚙ 设备与偏好` 如实提示「未获批华为『工作事项提醒』自分类权益前每日通知受系统频控限制」，绝不阻塞安卓推送与主流程。
2. **`.hap / .app / .sha256` 会话产物与下载弹窗二进制汇总（`src/artifacts.mjs`、`src/server.mjs`、`.gitignore`）**：
   - `DOWNLOAD_EXTENSIONS` 新增 `'.hap'`、`'.app'`、`'.sha256'`；`snapshotArtifacts` / `listArtifacts` / `validateArtifactPath` / `resolveDownload` 均保持 `stat.isFile()` / `entry.isFile()` 校验（天然放行 HarmonyOS 单文件 `.app` 上架包，自动排除 macOS `.app/` 目录包）；
   - 修复跨会话下载汇总：新增或扩展移动端/桌面端下载列表查询参数 `includeFiles=1` 透传 `listSessionArtifacts(..., { includeFiles: true })`，确保内屏顶栏 `↓ 下载内容` 弹窗完整列出根级 `hap/` 下产出的 `.hap` 与 `.sha256`；
   - `.gitignore` 新增 `/hap/`（深度为 2，不在 `EXCLUDED_DIRS` 中，满足会话产物页 3 层以内直出要求）。
3. **`harmony-v` 软件更新检查与内部分发优雅降级（`src/update-check.mjs`、`src/server.mjs`）**：
   - `TAG_PREFIX` 新增 `harmony: 'harmony-v'`，新增 `pickHarmonyAsset` 匹配 `/^nomoto-.*\.(hap|app)$/i` 及同名 `.sha256`；
   - `/api/mobile/update-check` 支持 `?kind=harmony`（默认仍为 `'app'` 保持安卓兼容）：当双源尚无公开 `harmony-v*` Release（本期个人内部分发阶段）时，返回 HTTP 200 `{ ok: true, kind: 'harmony', status: 'no-release', channel: 'internal', currentVersion, hasUpdate: false, message: '当前为个人内部分发构建' }`，绝不抛错或误返回安卓 `.apk`。

### 3.2 `harmony-stage-shell-and-multiconsole-bridge`（Wave 1 · Surface 3 · 闭合挑战 §3 / C2 / C6）
1. **独立正式包名与零麦克风权限 Stage 工程（`harmony/`）**：
   - `harmony/AppScope/app.json5`：`bundleName: "cool.autoloop.console.hm"`；
   - `harmony/entry/src/main/module.json5`：仅声明网络与生物识别必需权限（`ohos.permission.INTERNET`、`ohos.permission.GET_NETWORK_INFO`、`ohos.permission.ACCESS_BIOMETRIC`），**严禁声明 `ohos.permission.MICROPHONE` 或 `ohos.permission.MANAGE_VPN`**；`abilities` 配置 `orientation: "auto_rotation_restricted"`、`supportWindowMode: ["fullscreen", "split", "floating"]` 及 `autoloop.intent.OPEN` Want 路由接收。
2. **多控制台保活池、`nomoto://console/` 协议桥与进程内用户态直连通道（`harmony/entry/src/main/ets/**` + `rawfile/shell.*`）**：
   - `ConsoleTabPool.ets`：维护已绑定控制台保活连接池（热驻留上限 `4` 个活跃 `ArkWeb` 实例，超出按 LRU 冻结滚动锚点与 `sessionStorage` 草稿快照、切回秒级恢复，防止多标签内存溢出；每台控制台按 `consoleId` 独立 Web 存储目录防串令牌）；`< 600vp` 外屏顶栏控制台快切胶囊与 `>= 600vp` 内屏顶层 DMG 标签栏绑定同一 `ConsoleTabPool`，开合屏幕零重连；单台控制台断线仅在该标签内展示 `[data-keepalive-banner]` 非阻塞重试横幅；
   - `NomotoSchemeHandler.ets`：拦截 `nomoto://console/*`，静态资源注入 `data-shell="harmony"` 与当前 `data-fold-mode`，API 请求严格按 `desktopDevicePath` 同构白名单转发至对应控制台的进程内用户态通道（优先同 Wi-Fi 直连 → `vpn-service` 多路复用流 → 自有域名 HTTPS），解绑（`revoke`）时 `1 秒` 内销毁 `asset` 硬件凭据并主动 `RST` 活跃流；
   - **原生桥顶层强隔离（继承台账 #424）**：`PushKit`、`userAuth`（面容/指纹解锁门禁）、`asset`（硬件安全存储）、`scanBarcode`/`photoViewPicker`（扫码与选图识码）与 `wifiPair`（X25519+HKDF-SHA256+AES-256-GCM 6 位对位码握手）JS 桥**仅在 `isMainFrame === true` 且 `origin === 'nomoto://console'` 时响应**，插件无源沙箱 `iframe` 零访问权限。
3. **两级构建核验脚本（`scripts/build-harmony.mjs`）与安装手册（`docs/install/playbook.md`）**：
   - `node scripts/build-harmony.mjs --unsigned-verify`：在无闭源 SDK 的 CI 或主人 Pura X Max 到手前无真机 UDID `.p7b` 的环境下，静态核验 `app.json5` / `module.json5` / ArkTS 源码结构、协议白名单一致性与零麦克风/零全局 VPN 权限；若本机安装了 `hvigorw` 则执行未签名编译打包校验；当 `~/.config/autoloop/harmony-signing.env` 未配置真机 `.p7b` 时输出结构化状态 `SIGNING_PROFILE_PENDING_DEVICE_UDID` 并以 `exit 0` 完成核验（绝不阻塞 worker）；
   - 当主人 Pura X Max 到手将设备 UDID 写入华为后台导出 `.p7b` 配置至 `harmony-signing.env` 后，执行 `node scripts/build-harmony.mjs` 直接产出验签通过的 `hap/nomoto-harmony-<version>-arm64.hap` 与同名 `.hap.sha256`；同步在 `docs/install/playbook.md` 增补原生鸿蒙个人自用内部分发装机与原地转正上架章节。

### 3.3 `pura-dual-screen-adaptive-workbench`（Wave 1 · Surface 1 & Surface 2 · 闭合主人 v2～v5 全部交互定案）
所有改动严格限定在 `html[data-shell="harmony"]`（支持 URL `?shell=harmony` 或原生壳注入激活，监听 `resize` 按 `< 600` / `>= 600` 自动切换 `data-fold-mode="outer" | "inner"`）：
1. **鸿蒙端零语音按钮与输入防打断保活**：
   - `html[data-shell="harmony"] .voice-mic { display: none !important; }` 且前端在 `data-shell="harmony"` 下跳过自建语音按钮挂载；完整保留 `public/dom-stable.mjs` 对输入框聚焦、`compositionstart..compositionend` 系统输入法语音/拼音组词及 `[data-inline-prompt]` 展开态的原地 DOM 钉住保护锁。
2. **`5.4"` 合盖外屏与 `< 600vp` 分屏窄窗（`data-fold-mode="outer"`，Surface 1）**：
   - 底栏固定精简 5 栏：`总览 (overview) / 会话 (sessions) / DAG (dag) / 待办 (cards) / 管理后台 (admin)`（隐藏低频 `rules` 与 `runs`，绝无独立 `产物` Tab）；
   - **多活跃 DAG 零手势冲突视图**：顶部粘性横向活跃 DAG 切换胶囊条（`[data-harmony-dag-capsule]`，点击原地秒切当前活跃/跨项目在途 DAG）+ 单主舞台完整 `RING_BULGE=12` 可点击扇区膨出 SVG 圆环（波次实线/同波虚线、切线节点名、内圈进度弧、实心/空心三角指针）+ 紧邻下方选中节点详情卡 + 最底部已归档任务环折叠；
   - **会话列表 ↔ 会话详情无缝切换**：完整保留 `＋ 新建会话`、搜索、`普通 / 调度 / 设计` 三类切换、已归档恢复，以及会话详情内 `🔌` 插件管理与主机只读扫描一键导入、`[对话 | 插件]` 无源沙箱切换、`📄` 本会话产物、`🔥 100 倍挑战`、放行/派发与页内确认条。
3. **`7.7"` `√2:1` 展开阔内屏（`data-fold-mode="inner"`，`>= 600vp`，Surface 2）**：
   - **左侧深色竖向图标导航轨（`54px` 定宽）**：承载 `总览 / 会话 / DAG / 轮次 / 规则 / 待办 / 管理后台` 7 大工作区，把纵向高度 100% 留给主工作区；右上角独立 `⚙ 设备与偏好` 与 `管理后台` 严格分离；
   - **会话工作区单行 `38px` 不折行顶栏 + 默认收起右侧副栏 + 波次环图标按钮**：
     - 左侧会话列表栏定宽 `212px`（点 `⇤` 收成 `28px` 窄条）；
     - 会话顶栏硬锁 `height: 38px; flex-wrap: nowrap; overflow: hidden`（标题单行省略，右侧紧凑并列 `详情`、`📄`、`🔌`、**SVG 波次环图标按钮 `[data-harmony-progress-toggle]`**、`🔥 挑战` 与 `确认计划 · 放行落盘 / 派发调度会话`，任何视口下绝不掉到第二行）；
     - **默认收起右侧副栏（`currentSubMode = 'none'`，100% 宽度给对话）**：点击波次环图标按钮在右侧 `276px` 定宽展开 **`项目任务进度`**（直接复用真实 `progressRing` 扇区膨出环与四组动态，再点即收起；点 `🔌` 或 `📄` 对应在右侧 `276px` 展开插件无源沙箱面板或本会话产物）；全端杜绝任何设计说明旁白，真实面板标题严格为 **`项目任务进度`**。
4. **双屏开合无缝连续性与四视口自动化浏览器回归（`test/browser-harmony-pura.spec.mjs`）**：
   - 切换 `data-fold-mode`（`1264×1848` ↔ `2584×1828` ↔ `1828×2584` ↔ `440×640`）只切换 CSS 栅格与导航形态，**绝不销毁或重建 `#session-workspace` 与活跃表单节点**，确保当前会话、滚动位置、未发草稿与已选卡片选项 100% 连续保留；
   - 同时在 `test/browser-harmony-pura.spec.mjs` 中断言未带 `data-shell="harmony"` 的常规桌面网页 6 项导航与 `.voice-mic` 原样保留零回归。

---

## 4. 验证与交付门禁

1. **自动化单元测试（Node 24 CI 零闭源依赖）**：`npm test`（含 `test/push-dispatch.test.mjs`、`test/artifacts.test.mjs`、`test/update-check.test.mjs`、`test/harmony-shell-contract.test.mjs` 及 `test/browser-atomic-lint.test.mjs`）。
2. **四视口 + 零回归浏览器测试**：`npm run test:browser`（含 `test/browser-harmony-pura.spec.mjs` 覆盖 `1264×1848` 外屏、`2584×1828` `14:10` 横阔内屏、`1828×2584` `10:14` 竖阔内屏、`440×640` `< 600vp` 分屏窄窗及常规网页零回归）。
3. **鸿蒙工程两级构建核验**：`node scripts/build-harmony.mjs --unsigned-verify`（新机到手前无 UDID `.p7b` 亦 100% 可测；新机到手配置 `.p7b` 后产出 `hap/nomoto-harmony-*.hap` + `.hap.sha256`）及 `git diff --check`。
