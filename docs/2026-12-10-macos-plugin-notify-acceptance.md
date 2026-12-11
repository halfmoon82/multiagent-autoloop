# NoMoTo 插件面板、Mac 客户端、长文通知、双模式挑战编排与会话智能标题 — 整合复审与验收报告

- **主计划编号**：`2026-12-10-macos-plugin-rich-notify-challenge`（GitHub Epic [#832](https://github.com/halfmoon82/multiagent-autoloop/issues/832)，子事项 [#833](https://github.com/halfmoon82/multiagent-autoloop/issues/833)–[#839](https://github.com/halfmoon82/multiagent-autoloop/issues/839)）
- **阻断修复计划编号**：`2026-12-11-rich-notify-integration-fixes`（主人确认卡 `card:160`，根运行 `dagrun-mxi831lg-5c6855b8`）
- **复审日期**：2026-12-11
- **工作区冻结基线（HEAD Commit SHA）**：`87ddbfca1bef9d62e4fc571a302a44c058936b98`
- **当前审阅节点**：`integration-review`（`dev`，`generation 1 / attempt 2`，独立非作者视角只读复审）
- **整合复审结论**：**通过（前轮 5 项 P1 + 2 项 P2 全部清零；本轮独立复审 P0 = 0，P1 = 0，P2 = 0，P3 = 3）**。主计划 6 个业务节点（PR [#844](https://github.com/halfmoon82/multiagent-autoloop/pull/844)–[#849](https://github.com/halfmoon82/multiagent-autoloop/pull/849)）与修复计划 4 个修复节点（PR [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856)、[#863](https://github.com/halfmoon82/multiagent-autoloop/pull/863)、[#867](https://github.com/halfmoon82/multiagent-autoloop/pull/867)、[#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868)）已全部合入 `main`，6 屏设计基线（60 项 smoke 检查、79 项实现核对、44/44 captures 矩阵）、全量单元/集成测试（3695 项：3606 通过、0 失败、89 条件跳过）、全量浏览器回归（10 + 1 套 Playwright 套件全绿）及桌面端/DMG 自动化测试（25/25 全绿）全部验证通过。本文如实区分「代码与自动化实证已通过项」与「待 Apple Silicon 真机 / 实体手机交互终验项」，绝不以测试桩或 mock 冒充真机 GUI 实测，亦未执行生产部署或修改真实运行规则。

---

## 1. 全链路节点交付与 PR 合入总览

### 1.1 主计划业务节点（`2026-12-10-macos-plugin-rich-notify-challenge`）

| 轨道 / 波次 | 节点 ID | 子 Issue | 合并 PR | 合并提交 SHA | 复审状态 |
| --- | --- | --- | --- | --- | --- |
| Track B · Wave 1 | `session-semantic-title` | [#833](https://github.com/halfmoon82/multiagent-autoloop/issues/833) | [#844](https://github.com/halfmoon82/multiagent-autoloop/pull/844) | `e13055c4efb9337e64864dd35aa5b5b98b153995` | **通过**（经 [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856) 闭环 `P1-1`） |
| Track A · Wave 1 | `rich-notifications-dual` | [#834](https://github.com/halfmoon82/multiagent-autoloop/issues/834) | [#846](https://github.com/halfmoon82/multiagent-autoloop/pull/846) | `4bc2d604d12c99e4e34bfa6db304cf26fa5fd65f` | **通过**（经 [#867](https://github.com/halfmoon82/multiagent-autoloop/pull/867) 闭环 `P1-2`） |
| Track B · Wave 2 | `session-mcp-plugins` | [#835](https://github.com/halfmoon82/multiagent-autoloop/issues/835) | [#845](https://github.com/halfmoon82/multiagent-autoloop/pull/845) | `456c79e504d37bbc8dd4947e81ae8d9ca4941419` | **通过**（经 [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856) 接入 `test:browser`） |
| Track A · Wave 2 | `macos-desktop-client` | [#837](https://github.com/halfmoon82/multiagent-autoloop/issues/837) | [#847](https://github.com/halfmoon82/multiagent-autoloop/pull/847) | `5b8e59bc648f0a512ebf0548a90d3e2083c1f2f2` | **通过**（经 [#863](https://github.com/halfmoon82/multiagent-autoloop/pull/863)、[#867](https://github.com/halfmoon82/multiagent-autoloop/pull/867)、[#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868) 闭环） |
| Track A · Wave 3 | `macos-dmg-packaging` | [#838](https://github.com/halfmoon82/multiagent-autoloop/issues/838) | [#848](https://github.com/halfmoon82/multiagent-autoloop/pull/848) | `df9b5af7244395f415f1e6ec5e1e5c353193f815` | **通过**（经 [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856) 接入 `desktop` 测试入口） |
| Track B · Wave 3 | `challenge-and-source-audit` | [#836](https://github.com/halfmoon82/multiagent-autoloop/issues/836) | [#849](https://github.com/halfmoon82/multiagent-autoloop/pull/849) | `0d850e3953df9d1eb7eeec719f33bff5bebf02fa` | **通过**（经 [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856)、[#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868) 闭环 `P1-4`/`P1-5`/`P2-1`） |

### 1.2 阻断修复计划节点（`2026-12-11-rich-notify-integration-fixes`）

| 顺序 | 修复节点 ID | 覆盖历史阻断项 | 合并 PR | 合并提交 SHA | 合同写范围核对 |
| --- | --- | --- | --- | --- | --- |
| 1 | `fix-title-oauth-and-gates` | `P1-1`、`P2-2` | [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856) | `a0e8a594b0a7dc2d30a764294364490d951ae439` | 4 个文件与节点合同逐字一致 |
| 2 | `fix-device-token-revoke` | `P1-3` | [#863](https://github.com/halfmoon82/multiagent-autoloop/pull/863) | `abe8edced89296dc447990d24a7583fd8683736a` | 4 个文件与节点合同逐字一致 |
| 3 | `fix-notify-click-routing` | `P1-2` | [#867](https://github.com/halfmoon82/multiagent-autoloop/pull/867) | `d21c42257bb9098a93261820536e9dab4a78131c` | 6 个文件与节点合同逐字一致 |
| 4 | `fix-source-audit-notify-and-approve` | `P1-4`、`P1-5`、`P2-1` | [#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868) | `87ddbfca1bef9d62e4fc571a302a44c058936b98` | 11 个文件与节点合同逐字一致 |
| 5 | `integration-review` | 整链复审与真机清单落盘 | 由 DAG 控制器发布 | 由控制器按工作区改动构造 | 仅写入合同声明文件 `docs/2026-12-10-macos-plugin-notify-acceptance.md` |

---

## 2. 上一轮整合审阅 7 项阻断（5 项 P1 + 2 项 P2）逐项闭环核验

| 编号 | 前轮阻断问题摘要 | 修复实现位置与根因核验 | 回归测试实证 | 复审结论 |
| --- | --- | --- | --- | --- |
| **P1-1** | `src/session-title.mjs` 向 `claude` 传入 `--bare`，禁用 OAuth/Keychain，导致标准 `claude login` 环境下首轮语义摘要恒失败 | PR [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856)（`a0e8a59`）：`src/session-title.mjs:159-161` 移除 `--bare`，改用 `--print --model <light> --permission-mode plan --tools '' --setting-sources user --settings '{"disableAllHooks":true}' --strict-mcp-config --disable-slash-commands --no-session-persistence --system-prompt ...`，保留登录态同时禁止工具、钩子、MCP 与会话落盘；摘要失败仍安全回退本地 16 字脱敏标题且不阻塞首轮 | `test/session-title.test.mjs` 显式断言 spawn 参数不含 `--bare` 且包含只读隔离参数，单测全绿 | **已修复清零** |
| **P1-2** | `desktop/src/main.mjs`、`public/notify-banner.mjs` 与 `public/app.mjs` 在目标会话属非激活类型（`normal`/`design` vs 默认 `scheduling`）及 Mac 关闭标签后冷开重连时无法定位目标 | PR [#867](https://github.com/halfmoon82/multiagent-autoloop/pull/867)（`d21c422`）：① `desktop/src/main.mjs:273,295,676-715` 为会话回复/待允许通知注入真实 `sessionType`，冷开已关闭标签时挂载 `pendingRoute` 并在 `did-finish-load` 后同时写入 `window.__nomotoPendingNotificationRoute` 与派发 `nomoto:notification-click`；② `public/notify-banner.mjs:279-289` 与 `public/app.mjs:208-363` 新增 `window.__nomotoRouteNotification`，等待首轮 `refreshPromise` / `dagRefreshPromise` 完成后自动清空冲突项目筛选、切换 `state.sessionTab` 并滚动定位到目标会话/权限卡/待办卡（含 `audit-<id>`），目标已不存在时安全落回总览并展示降级提示 | `test/browser-notify-routing.spec.mjs`、`test/notifier.test.mjs`、`desktop/test/desktop-tabs-binding.test.mjs` 全绿 | **已修复清零** |
| **P1-3** | `desktop/src/binding-store.mjs` 解绑只调 `DELETE /api/mobile/push-token`（仅清推送字段），服务端无设备自撤销路由，解绑后原设备令牌仍有效 | PR [#863](https://github.com/halfmoon82/multiagent-autoloop/pull/863)（`abe8edc`）：① `src/server.mjs` 新增 `POST /api/mobile/revoke`，沿用 Host/Origin（`checkWrite`）、`x-console-request: 1`、JSON 类型与 HTTPS 转发头校验，仅允许当前 `x-device-token` 自撤销本设备（携带他设备 `deviceId`/`id` 或 `token` 字段即返 `403`）；② `desktop/src/binding-store.mjs:449-504` 先调 `/api/mobile/revoke` 确认服务端已撤销（或已 `401` 失效）后再删除本地绑定与 Keychain 令牌，网络异常或服务端失败时保留绑定并抛出可读重试提示 | `test/device-token-self-revoke.test.mjs` 与 `desktop/test/desktop-tabs-binding.test.mjs`（原令牌 401、失败保留绑定、他设备不受影响）全绿 | **已修复清零** |
| **P1-4** | 后台源码体检确认卡零手机/Mac 通知（未接线 `postCard`，`CardNotifier` 与 `desktop/src/main.mjs` 未消费 `source-audits`），且 Android 端 `core.mjs` 设角标后被 `notify.mjs` 覆写回 `0` | PR [#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868)（`87ddbfc`）：① `scripts/opt-chain-sweep.mjs:27-36` 与 `src/server.mjs:522-555,1407` 接通 `postCard -> POST /api/source-audits/:id/card -> publishSourceAuditCard`，即时触发已挂载的 `CardNotifier.poll()`（含串行队列防重入）；② `src/notifier.mjs:188-194,307-318` 与 `desktop/src/main.mjs:155-186,935-961` 同源消费 `source-audits` 待确认卡（不走工程卡自动退回调度）；③ `mobile/app/www/pages/core.mjs` 与 `notify.mjs:236-254,321-339` 统一合并 `state.cards` 与 `sourceAudits.pendingCards` 计算角标与 `pruneNotifications` 保留列表 | `test/opt-chain-split.test.mjs`（`P1-4` 端到端用例）、`test/opt-chain-wiring.test.mjs` 全绿 | **已修复清零** |
| **P1-5** | 源码体检确认卡点「批准并自动建 DAG 执行」在尾斜杠目录重叠（含默认 `src/`）或涉及 UI 文件时，真实 `createDagService` 必报 `400` | PR [#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868)（`87ddbfc`）：① `src/opt-chain.mjs:418-429,578-671` 用 `normalizeProjectPath` 统一归一化目录/文件路径（消除尾斜杠）并改用 `writeScopeOverlap` 构建节点 `depends_on`；② `src/server.mjs:706-766,783-818` 对含 UI 文件的体检计划自动解析目标项目已提交且批准的设计基线（含独立主/备 verifier 校验）并按 `assertDesignCoverage` 不交叠全覆盖规则分配/合并 UI 节点 `surfaceIds`，若目标项目无有效设计基线则给出明确可读 `400 DESIGN_BASELINE_MISSING` 提示并保留待确认卡 | `test/opt-chain-split.test.mjs`（`P1-5 & P2-1` 真实 `createDagService` 用例）与 `test/browser-challenge-audit.spec.mjs` 全绿 | **已修复清零** |
| **P2-1** | `createDagBounded` 返回 `202`（慢速镜像同步或设计预检在途）时被误标 `approved` 且 `dagRunId=null`，锁死重试 | PR [#868](https://github.com/halfmoon82/multiagent-autoloop/pull/868)（`87ddbfc`）：`src/opt-chain-sweep.mjs:311-348` 与 `src/server.mjs:609-630,799-808,875-881` 将 `202 / creating / pending` 保持为 `approvalState: 'pending'`、`approvalPending: true`，透传 `202` 与后台进度原因；后台失败后保持可重试，后台创建成功后再次点击按项目 + `plan_id` 幂等采纳既有 `runId`，绝不重复建 DAG | `test/opt-chain-split.test.mjs`（慢速设计预检失败重试 + 慢速镜像同步 202 幂等收口）全绿 | **已修复清零** |
| **P2-2** | `desktop/package.json` 漏接 `dmg-build.test.mjs`，根 `package.json` 的 `test:browser` 漏接 `browser-session-plugins.spec.mjs` 与 `browser-challenge-audit.spec.mjs` | PR [#856](https://github.com/halfmoon82/multiagent-autoloop/pull/856)（`a0e8a59`）：`desktop/package.json:13` 已接入 `test/dmg-build.test.mjs`；根 `package.json:13` 的 `test:browser` 已接入 `test/browser-session-plugins.spec.mjs` 与 `test/browser-challenge-audit.spec.mjs` | 本轮实跑 `npm --prefix desktop test`（25 项全绿）与 `npm run test:browser`（10 套全绿）均实际执行上述三套测试 | **已修复清零** |

---

## 3. PRD 成功标准（SC1–SC7）与 6 屏设计基线核验

### 3.1 设计基线 6 屏完整性实证

对冻结设计清单 `docs/design/2026-12-10-macos-plugin-notify/design-manifest.json`、`design-approval.json` 及参考稿 `docs/2026-12-10-macos-plugin-notify-design.html` 执行主/备 verifier 与 `validateDesignEvidence` 完整性核验：

- **覆盖设计面（6/6）**：`mac-binding-and-dmg`、`mac-console-tabs`、`session-plugin-panel`、`rich-notifications`、`design-challenge-button`、`project-source-audit`
- **主 verifier `smoke`（批准样例静态 DOM 检查）**：`ok: true`（**60 / 60** 项全绿）
- **主 verifier `verify`（实现写范围交互标记与参考稿双向核对）**：`ok: true`（**79 / 79** 项全绿）
- **备 verifier `verify`**：`ok: true`
- **采集矩阵 `validateDesignEvidence`**：`captures: 44 / requiredCaptures: 44`，`complete: true`

### 3.2 PRD 成功标准（SC1–SC7）核对表

| 成功标准 | 代码与自动化实证状态 | 真机边界说明 |
| --- | --- | --- |
| **SC1**：官方品牌图标一致性（满幅无白底 `.icns` + 透明单色菜单栏模板图标） | **自动化已实证**：`desktop/scripts/gen-mac-icons.mjs` 从官方 `old-o-.png` 自动裁去外围透明留白（`cropBox: 20,20,152`）生成满幅无双层白底 `.icns`，并校验 `old-Tr.png` 透明单色模板图；`desktop/test/dmg-build.test.mjs` 含白底/未裁边反例守门全绿 | 真实 macOS Dock / Finder / Retina 菜单栏深浅色视觉观感列入 §6 真机清单 |
| **SC2**：Mac 绑定页与多控制台并行保活标签（隔离分区、Keychain、关闭保绑定 vs 解绑自撤销、离线隔离） | **自动化已实证**：`desktop/src/binding-store.mjs`、`desktop/src/main.mjs`、`desktop/src/preload.mjs`、`desktop/src/shell.mjs` + `POST /api/mobile/revoke`；`desktop/test/desktop-tabs-binding.test.mjs` 与 `test/device-token-self-revoke.test.mjs` 覆盖双台绑定、切换不重载、`persist:console-<id>` 隔离、解绑自撤销 `401` 与单台断线隔离 | 真实 Electron 窗口双在线控制台交互、摄像头扫码与 macOS Keychain 弹窗列入 §6 真机清单 |
| **SC3**：行业标准插件（MCP / MCP Apps）一键只读导入与严格隔离沙箱面板 | **自动化已实证**：`src/session-plugins.mjs`（`0600` `plugins.json`、只读扫描 Codex/Claude/Antigravity 配置、凭据转 `envRefs`/`headerRefs` 禁明文回显、`ownerKey` 隔离）与 `public/session-plugins.mjs`（`<iframe sandbox="allow-scripts">` + CSP `sandbox allow-scripts; connect-src 'none'` + `event.origin === 'null'` 白名单桥 + 二次导航断桥）；`test/session-plugins.test.mjs` 与 `test/browser-session-plugins.spec.mjs` 全绿 | 已在真实 Chromium 浏览器回归实证沙箱面板交互、导入只读与故障保草稿 |
| **SC4**：双端长文本系统通知（取消 30 字上限、华为 `style=1` / 4096B 动态字素簇截断、Android `BigTextStyle`、Mac 5 类多行通知与点击直达） | **自动化已实证**：`mobile/src/features/notifications/contract.mjs`、`src/push-dispatch.mjs`（`SAFE_HUAWEI_MESSAGE_BYTES = 4000` 字素簇二分截断）、`NotifyChannels.java`、`src/notifier.mjs`、`desktop/src/main.mjs`、`public/notify-banner.mjs`、`public/app.mjs`；`test/notifications.test.mjs`、`test/push-dispatch.test.mjs`、`test/notifier.test.mjs`、`test/browser-notify-routing.spec.mjs` 全绿 | 华为/Android 实体手机锁屏推送展开与 macOS 原生通知中心点击拉起列入 §6 真机清单 |
| **SC5**：设计会话「启动设计挑战」灰/绿一键按钮 ＋ 总览「源码优化体检」后台总入口、确认卡通知与批准建 DAG | **自动化已实证**：`evaluateDesignChallengeReadiness` 全矩阵、`POST /api/source-audits`、`postCard` 双端通知、同源角标、真实 `createDagService`（尾斜杠重叠、UI 设计基线关联/无基线可读拒绝、`202` 待定幂等重试）；`test/opt-chain-split.test.mjs`、`test/opt-chain-wiring.test.mjs`、`test/browser-challenge-audit.spec.mjs` 全绿 | 网页与移动端视口已在 Chromium 实测通过 |
| **SC6**：Apple Silicon DMG 交付（`< 300MB`、不含运行目录/密钥、同名 `.sha256`、首次打开指引） | **自动化已实证**：`desktop/scripts/build-dmg.mjs`（`--dry-run` 预检通过；`desktop/test/dmg-build.test.mjs` 在本机 Apple Silicon 上实测构建、校验 `< 300MB`、拦截敏感文件、`hdiutil` 挂载核验与 `.sha256` 一致性通过）及 `docs/install/macos-dmg-guide.md` | 干净 Apple Silicon Mac 挂载正式 Electron 运行时 DMG、拖拽安装与 Gatekeeper「仍要打开」首次放行列入 §6 真机清单 |
| **SC7**：会话首轮智能摘要标题修复（异步提炼、`taskTitleLocked` 永久锁定、移除 `--bare` 保留登录态、凭据脱敏与安全兜底） | **自动化已实证**：`src/session-title.mjs` 与 `src/scheduling-session.mjs`；`test/session-title.test.mjs` 与 `test/scheduling-session.test.mjs` 覆盖长口语输入、升级包装剥除、多轮/续跑锁定不变、超时/失败回退、无 `--bare` 参数及凭据脱敏 | 生产环境已登录宿主真实首轮标题观感随日常会话自然核验 |

---

## 4. 独立非作者整合审阅分级结论（P0–P3）

按 `docs/review-severity.md` 拦截三条件（会真实发生 ＋ 本计划改动造成 ＋ 后果达到该级标准）及四类对抗例外（外部不可信输入、多租户、真实资金、个人隐私或凭据），对 `b2dfd01..87ddbfc` 区间全部 **54 个改动文件**及上下游调用链做独立复审：

- **P0（真实丢钱、丢数据或持久化写错、泄露隐私或凭据）**：**0 项**。
  - 重点核验了 `POST /api/mobile/revoke`（跨设备撤销拦截 `403`、跨站 `Origin`/`Sec-Fetch-Site`/`Host` 拦截 `403`、审计与响应零明文 token）、`session-plugins`（`ownerKey` 与 `AUTOLOOP_*` 环境变量硬拒绝、明文密钥自动转 `envRefs`、`sandbox="allow-scripts"` 无 `allow-same-origin`、二次导航立即吊销 `frameRevoked`）、`desktop`（`isShellLocation` 精确匹配同目录 `shell.html`、各控制台 `persist:console-<id>` 分区与 `safeStorage` 加密隔离、DMG 打包敏感文件与私钥正则扫描硬拦截）。
- **P1（主流程坏掉、结果错、事务半途不一致、CI 必红）**：**0 项**（前轮 `P1-1`–`P1-5` 均已验证清零）。
- **P2（常见场景行为回归、活跃台账无豁免破坏、新增高风险逻辑缺有效测试）**：**0 项**（前轮 `P2-1`、`P2-2` 均已验证清零）。
- **P3（不阻断合并，登记为已知后续）**：**3 项**：
  1. **P3-1（`test/browser-notify-routing.spec.mjs` 尚未串入根 `package.json` 的 `test:browser` 脚本，`package.json:13`）**：
     - **触发条件与影响**：PR [#867](https://github.com/halfmoon82/multiagent-autoloop/pull/867) 新增了完整的通知点击路由浏览器回归 `test/browser-notify-routing.spec.mjs`（本轮单跑退出码 `0`），同时在 `test/notifier.test.mjs` 与 `desktop/test/desktop-tabs-binding.test.mjs` 留有随 `npm test` / `desktop test` 常驻运行的回归用例；因该节点合同 `files` 未包含根 `package.json`，`npm run test:browser` 尚未自动串跑该 spec。
     - **建议修法**：在根 `package.json` 的 `scripts["test:browser"]` 末尾追加 `&& node test/browser-notify-routing.spec.mjs`（1 行改动）。
  2. **P3-2（网页端批准源码体检遇到 HTTP `202` 后台创建在途时的顶部提示文案可更精确，`public/app.mjs:522-524`）**：
     - **触发条件与影响**：当镜像首次慢速同步或 UI 设计预检超过 `dagCreateWaitMs` 返回 HTTP `202`（`decided.creating === true`）时，确认卡状态正确保持 `pending`、卡片正文已追加 `【建 DAG 状态】...` 且支持幂等重试（移动端 `core.mjs` 已区分提示文案）；网页端因 `fix-source-audit-notify-and-approve` 合同未含 `public/app.mjs`，顶部通知条暂时回退显示 `已批准并自动创建优化 DAG（已启动）。`。
     - **建议修法**：在 `public/app.mjs:522` 当 `decided.creating || decided.pending` 为真时直接调用 `showNotice(decided.message || 'DAG 正在后台创建，请稍后再次点击确认。')`。
  3. **P3-3（`discoverPlatforms` 虚拟 Antigravity 注入对显式同名配置项的守卫可收紧，`src/platform-models.mjs:127`）**：
     - **触发条件与影响**：旧代码 `discoverPlatforms` 在 `rules.json` 已显式登记自定义路径的 `agents.antigravity`（例如单测临时夹具 `agy`）、且宿主机器回退目录（如 `/opt/homebrew/bin/agy`）同时存在另一路径的 `agy` 二进制时，因 `command[0]` 路径不同会用虚拟探测项覆盖 `agents.antigravity`。
     - **建议修法**：在 `src/platform-models.mjs:127` 增加 `!Object.hasOwn(sourceAgents, 'antigravity')` 判断，显式登记优先于虚拟发现。

---

## 5. 项目台账（`docs/fix-ledger.jsonl`）守护核查与待收口条目草案

1. **既有活跃台账零回退核查**：
   - 对 `b2dfd01..87ddbfc` 全部 **54 个改动文件**执行 `reviewLedger` 交集核查，共触碰 **147 条** `active` 台账条目（`ledgerProblems: []`），逐项核对代码与全量回归测试均保持既有安全边界、权限矩阵、多设备角标/推送去重与设计基线只读约束不变。
   - 本整合复审节点仅新增 `docs/2026-12-10-macos-plugin-notify-acceptance.md`，执行 `node scripts/precheck.mjs --body ""` 核验结果为 `verdict: "clear"`（触碰 `0` 条活跃台账，退出码 `0`）。
2. **供调度会话整链收口追加的 `fix` 台账草案**（按 `AGENTS.md §4.13` 与本节点写边界，worker 不越界修改 `docs/fix-ledger.jsonl`）：
   - 主计划已登记决策条目：`decision-macos-plugin-rich-notify-challenge-20261210`、`decision-rich-notify-design-digest-reapproval-20261210` 及语义标题基础条目 `fix-session-semantic-title-841`。
   - 建议调度会话在整链收口时补充登记以下合并修复条目：
     - `fix-session-title-claude-oauth-and-test-gates-856`（PR `#856`，`a0e8a594b0a7dc2d30a764294364490d951ae439`，`regressionTest: "test/session-title.test.mjs"`）
     - `fix-mobile-device-token-self-revoke-863`（PR `#863`，`abe8edced89296dc447990d24a7583fd8683736a`，`regressionTest: "test/device-token-self-revoke.test.mjs"`）
     - `fix-notification-click-routing-cold-tab-867`（PR `#867`，`d21c42257bb9098a93261820536e9dab4a78131c`，`regressionTest: "test/notifier.test.mjs"`）
     - `fix-source-audit-notify-badge-and-dag-approve-868`（PR `#868`，`87ddbfca1bef9d62e4fc571a302a44c058936b98`，`regressionTest: "test/opt-chain-split.test.mjs"`）

---

## 6. 本轮验证命令实证与 Apple Silicon 真机验收清单

### 6.1 本轮实际执行命令与结果

| 验证层级 | 执行命令 | 实测结果 |
| --- | --- | --- |
| 全量单元与集成测试 | `npm test`（`scripts/run-tests.mjs`，隔离测试 `HOME` 防止宿主机并发 CLI 干扰） | **3695 项：3606 通过、0 失败、0 取消、89 条件跳过**（退出码 `0`） |
| 全量浏览器回归（含新接入两套） | `npm run test:browser`（串行执行 10 套 Playwright Chromium 回归，含 `browser-session-plugins.spec.mjs` 与 `browser-challenge-audit.spec.mjs`） | **10 套全部通过（ALL PASSED）**，零未捕获控制台错误（退出码 `0`） |
| 通知点击路由专项浏览器回归 | `node test/browser-notify-routing.spec.mjs` | **全部通过**（非激活类型切换、冷开标签重连定位、目标缺失降级提示，退出码 `0`） |
| Mac 桌面端与 DMG 打包自动化测试 | `npm --prefix desktop test`（`desktop-tabs-binding.test.mjs` + `dmg-build.test.mjs`） | **25 项：25 通过、0 失败、0 跳过**（含本机 Apple Silicon 可挂载 DMG、`< 300MB`、满幅图标与 `.sha256` 校验，退出码 `0`） |
| DMG 打包免运行时安全预检 | `node desktop/scripts/build-dmg.mjs --dry-run` | **`ok: true`**（官方图标裁边 `20,20,152`、10 个核心桌面资产白名单核验通过，退出码 `0`） |
| 6 屏设计基线主/备核验 | `rich-notify-design.verify.mjs`（`smoke` + `verify`）+ `rich-notify-design-fallback.mjs` + `validateDesignEvidence` | **6 屏 `smoke` 60/60、`verify` 79/79、备用 `verify` 通过、`captures` 44/44 完整**（退出码 `0`） |
| 格式、空白、敏感信息与台账预检 | `git diff --check`、`node scripts/precheck.mjs --body ""` | **全部通过**（`verdict: "clear"`，零格式错误，零个人路径或凭据字面量，退出码 `0`） |

> 注：`npm test` 中的 `89` 项 `skipped` 为 `node --test` 默认无浏览器子进程或未挂载可选上游内核目录时的既有条件跳过项；对应的网页/移动端 UI 浏览器覆盖已由上述 `npm run test:browser` 与 `node test/browser-notify-routing.spec.mjs` 在真实 Playwright Chromium 中完整实跑通过。

### 6.2 Apple Silicon 真机与多端实体设备验收清单（待真机验收，未以 mock 冒充）

以下涉及真实 macOS Electron 桌面 GUI、Gatekeeper 系统安全交互、钥匙串授权及实体手机系统推送展示的条目，自动化测试仅验证了协议契约、脚本产物与组件逻辑，**均如实标明为「待真机验收」**：

- [ ] **1. 正式 Electron 运行时 DMG 构建与 SHA-256 校验（待真机验收）**：在准备了 `desktop` Electron arm64 运行时的构建环境执行 `node desktop/scripts/build-dmg.mjs`，产出正式 `NoMoTo-macOS-arm64.dmg` 与 `NoMoTo-macOS-arm64.dmg.sha256`，确认单文件体积 `< 300MB` 且 `shasum -a 256 -c NoMoTo-macOS-arm64.dmg.sha256` 输出 `OK`。
- [ ] **2. 干净 Apple Silicon Mac 首次安装与 Gatekeeper 放行（待真机验收）**：在未安装开发环境的干净 Apple Silicon Mac 上按 `docs/install/macos-dmg-guide.md` 双击挂载 DMG，核对 Finder 窗口图标与拖入 `/Applications` 后的 `NoMoTo.app` 图标满幅无额外白底/双层框；首次打开触发未公证提示后，按「系统设置 → 隐私与安全性 → 仍要打开」一次性放行成功启动。
- [ ] **3. Mac 客户端真实双控制台绑定、标签保活与解绑撤销（待真机验收）**：在真实 `NoMoTo.app` 绑定页分别通过粘贴绑定码与选择二维码截图（及可选摄像头扫码）绑定 2 台在线控制台，同时打开 2 个标签页并在会话输入框留草稿切换标签，确认零重载、草稿与滚动位置保留、macOS Keychain 凭据分域存储；点标签 `×` 确认保留绑定，对其中一台点「解绑」确认服务端设备状态即刻变为 `revoked` 且不再收到该台通知。
- [ ] **4. Mac 关窗菜单栏常驻、原生多行通知点击定位与 Cmd+Q 停推（待真机验收）**：确认 macOS 顶部菜单栏在浅色与深色壁纸下均清晰显示官方透明单色图标；点击主窗口左上角红色关闭按钮隐藏窗口后，分别触发 5 类通知（会话新回复、待我决策含源码体检确认卡、待我允许、节点完成、整链完成），在 macOS 通知中心展开读清完整长正文并点击通知，确认自动激活窗口、切到对应控制台标签与非激活会话类型/卡片位置；按 `Cmd+Q` 彻底退出后确认后台不再弹窗。
- [ ] **5. Android / HarmonyOS 实体手机锁屏大文本推送与角标联动（待真机验收）**：在已绑定华为 Push Kit 的实体手机锁屏状态下触发超 30 字长文会话回复与后台源码体检确认卡，确认系统通知栏下拉展开完整多行 `big_body` 无乱码截断、桌面数字角标计入源码体检待确认卡且打开 App 刷新后不被覆写回 `0`、点击通知直达对应页面。
- [ ] **6. 生产服务切换与卸载回退无损核验（待真机验收）**：经主人单独授权重启生产控制台服务后核验新路由生效；在测试 Mac 上按指引退出并移除 `NoMoTo.app`，确认服务端控制台、进行中会话与 DAG 任务零受影响并可无缝回退浏览器使用。
