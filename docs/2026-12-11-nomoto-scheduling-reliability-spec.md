# NoMoTo 调度可靠性、既有界面费用抓准、双端发布与通知类型标识技术规格（Spec）

**状态**　2026-12-11 已确认（对应已确认 PRD：[2026-12-11-nomoto-scheduling-reliability-prd.md](2026-12-11-nomoto-scheduling-reliability-prd.md)）
**适用基线**　`origin/main`（`aad5eea`），Node.js 24+，Agent Autoloop v1.8.1 控制面契约。

---

## 1. 架构分层与三条独立 DAG 编排约束

本迭代全部改动位于 NoMoTo 控制面、桌面端（`desktop/`）、移动端（`mobile/`）及仓库发布脚本（`scripts/`），不改写上游 Agent Autoloop 内核语义，不触碰任何被调度业务项目工作区。

因控制面 `createDagService` 强制执行**每项目同时最多 1 条活跃 DAG**（单条 DAG 内最多 5 路并行节点），本规格按高内聚模块边界拆解为**三条可独立预检、独立整合审阅、按序建链推进的原生 DAG**：

1. **DAG 1：`2026-12-11-nomoto-scheduling-reliability`**（覆盖 R1–R5、R9、R10，含 UI 设计基线 `docs/design/2026-12-11-scheduling-reliability/`）
   - 先行落地调度建链、派发前校验、Hub 后台自愈、设计挑战隔离与断点续棒、原 run 整合审阅返工、工程卡 `active` 路由、终态报告产物归属、新回复通知会话类型小标题，以及网页/Mac 全宽可收起左栏与手机 App 会话插件左右横滑切换；完成后直接供 DAG 2、DAG 3 实证复用（构成 `#865` 跨链验收证据）。
2. **DAG 2：`2026-12-11-nomoto-usage-accuracy`**（覆盖 R6 · `#862`，纯后端与数据汇总精度修复，零 UI 文件写范围，无 `design` 块）
   - 严守「界面布局与既有文字表述完全不动」红线，仅修复各平台原生/`hub-acp` 用量回执落库断点与跨页归集、失败/取消已生用量入账、共用 Hub 轮次去重、规范化项目根路径归属。
3. **DAG 3：`2026-12-11-nomoto-dual-release-landing`**（覆盖 R7–R8，含 UI 设计基线 `docs/design/2026-12-11-dual-release-landing/`）
   - 落地单版本流式增量双端镜像、全站零明文 IP（`HMAC-SHA256`）独立下载去重统计与静态 HTML 回写、十段式 GEO/SEO 落地页、新旧仓库名双向等价归一，以及遵循严格 CSP 的三端自有双源更新（含旧版 Android 兼容与网页后端保留去串链「交给会话处理」入口）。

---

## 2. DAG 1 模块契约（调度闭环、挑战隔离、通知标识与全宽横滑工作台 · R1–R5, R9, R10）

### 2.1 口令预检、幂等建链与派发前工作区核验（节点 `passphrase-and-dispatch-guard` · #858, #860）

- **拥有文件**：`src/dag-service.mjs`、`src/scheduling-session.mjs`、`src/dag-wiring.mjs`、`test/dag-passphrase-precheck.test.mjs`、`test/dispatch-workspace-guard.test.mjs`
- **接口与行为**：
  1. **同范围口令免重弹执行授权卡（R1）**：绑定已知项目根的 `kind === 'scheduling'` 会话收到指向已落盘 `status === 'confirmed'` 原生计划的口令时，服务端一次完成「项目根一致性、`loadNativePlan`、`planDigest`、UI 设计基线摘要、DAG 消费者规则存在性（`assertDagConsumers`）与同项目在途 run/creations」核验；匹配已确认计划范围且 `selectedOptionalActions` 为空时直接记录授权依据创建唯一根 run（超过 `20s` 返回 `202` 进度），相同 `(project, planId, planDigest)` 口令重放幂等复用在途/已建根 run。
  2. **越界与变更拦截**：错项目、`planDigest` 不符、请求未批准 `optionalHighRiskActions`、普通会话（`kind === 'normal'`）或非明确口令文本一律不建链并给出可读原因。
  3. **派发前双阶段校验（R2 · #860）**：首派、答卡、退卡、重派与续接在入队前分别解析并校验「规则启动 `cwd`、目标业务项目 Git 根、槽位/隔离 `.worktrees/` 路径」，拒绝将控制台安装目录误作业务项目；排队期间状态变化由 worker 实际启动时二次复核兜底，合法容量满载正常排队不报错。

### 2.2 Hub 后台自愈、挑战同仓隔离与断点续棒（节点 `hub-self-heal-and-opt-isolation` · #813, #865）

- **拥有文件**：`src/dag-stall.mjs`、`src/console-acp-worker.mjs`、`src/opt-chain.mjs`、`src/opt-chain-sweep.mjs`、`scripts/opt-chain-sweep.mjs`、`.gitignore`、`test/hub-self-heal-loop.test.mjs`、`test/opt-chain-isolation-resume.test.mjs`
- **接口与行为**：
  1. **关闭会话后的后台独立闭环**：Hub 后台巡检不依赖交互会话存活。保留 `initialFailure` 与 `recoveryFailure` 双轨字段；续接被拒（含无已完成档案、槽位目录已回收 `#825/#861`）时零模型先核对 worktree/PR/交付证据——确认未开始则开新会话，已交付仅缺回执则补回执推进；确需模型判断时启动最小资料短轮（只带项目、根 run、节点、attempt、错误摘要与证据路径，不带长聊天历史）。
  2. **动作轮真实结果回查**：`sched.command` 动作轮 `done` 后强制解析动作返回体（如 `dag.revive` 返回 `ok:false` 或 `conflict`），未真正恢复时禁止停留在“命令已发出”，继续按重试纪律换处置或写入可核验 `waiting` 条件。
  3. **只读挑战/体检三项根治（R2）**：
     - **启动即自动恢复巡检**：`createOptChainSweeper.register`（及服务端启动挑战/体检入口）检测到 Hub `优化编排巡检` 规则处于 `paused` 时自动调用 resume 恢复，杜绝发出第 1 棒后断棒；
     - **设计与实现物理隔离（井水不犯河水）**：`.gitignore` 新增 `.review-artifacts/` 与 `.release-staging/`；废弃对共享主工作区全量未跟踪文件算总哈希的脆弱熔断，改为仅对「Git `HEAD`（或隔离只读 worktree）+ 本设计会话自身归属产物与 `focus` 焦点文件」采用流式分块 SHA-256（单文件上限对齐 `300MB`）建立只读防篡改基线——同仓库隔壁开发/打包会话往 `docs/`、`apk/` 写入任何无关产物文件均不触发误中断；
     - **已落盘棒次断点续跑**：同一 `(session, project, effectiveDigest)`（或焦点文件哈希未变）的前序挑战链为 `failed` 时，再次启动自动扫描并校验已落盘的 `opt-chains/<eventKey>.result.json` 与 `evidence[]`，直接从首个未完成棒次（如 `stage: 'falsify'` 或 `'verify'`）接力续跑，绝不重跑已完成的第 1 棒。
     - **单棒失败换平台、不空等（2026-12-11 主人追加，实证根因）**：Antigravity 设计会话 `01161297` 发起的挑战 `opt-f0208fef` 第 1 棒执行方首个动作调用平台自带的 MCP 大纲工具，被只读权限层拒绝后整轮没有文字结论（「优化核验没有返回结论」），Hub 按退避静默重试 3 次（每次都一样被拒），巡检只认终态，空等满 30 分钟后判「单棒等待超过上限」，期间从未换平台。此前 4 条挑战链里 3 条死于同仓脏改动熔断、1 条死于超大脏文件基线（由上两项覆盖），所以三棒从未跑完。修复：① 棒次提示词写明只可用原生读取/搜索与只读检查命令且必须以文字结论收尾；② 工具被拒后会话空结论时，同一会话追问一次要求基于已读内容给出结论；③ 仍无结论或启动失败属确定性失败，`runOptChainStage` 写失败结果并正常退出，不交给 Hub 原样退避；巡检读取 Hub 轮次的 `attempts/error`，重试中报错即判当棒失败，按名册换下一个可用平台重跑同一棒（每棒最多换一次），换后仍失败才整链失败，失败原因写明各棒平台与真实报错。验收：重放「第 1 棒首个工具被拒、无文字结论」，同会话追问补出结论，或在一个巡检周期内换平台重跑，假平台下三棒全部跑完并回传。

### 2.3 原 DAG 整合审阅两阶段多补丁返工闭环（节点 `in-dag-rework-merge` · #857）

- **拥有文件**：`src/dag-controller.mjs`、`src/dag-run.mjs`、`scripts/sched-action.mjs`、`test/dag-integration-rework.test.mjs`
- **接口与行为**：
  1. **保持上游 `accepted` 吸收态不变**：不回退已合并业务节点状态，不取消原根 run。
  2. **解耦普通同提交 CI 等待与跨 PR 补丁等待**：普通同一提交等待远端 CI 转绿保持既有唤醒条件，不被 `anchor='upstream'` 锁死。
  3. **两阶段 `patches[]` 登记与合并唤醒**：`integration-review` 发现 P0–P2 进入补丁等待时写入 `waiting: { anchor: 'upstream', reviewedBase, patches: [] }`；调度侧在隔离 `.worktrees/rework-<runId>-<nodeId>` 默认派回原开发者（不可用时改派并记录 `reassignedReason`）开出 1..N 张修复 PR，通过受控动作 `dag.register_patch` 写入 `patches: [{ targetNodeId, prNumber, prUrl, originalDeveloper, assignedDeveloper, reviewedHeadSha, state }]` 并关联活跃项目调度会话完成 `pr-review-register`；**仅当 `patches.length > 0` 且全部活跃登记修复 PR 均按各自受审 `reviewedHeadSha` 合入主干**后，才将修复 PR 挂入根 `run.prs[]` 并触发原 run `integration-review` 复审收口（主干无关提交绝不误唤醒）。

### 2.4 正式环境 `active` 工程卡路由与新回复会话类型小标题（节点 `card-routing-and-reply-badge` · #859, R9）

- **拥有文件**：`src/card-routing.mjs`、`src/push-dispatch.mjs`、`src/notifier.mjs`、`public/notify-banner.mjs`、`mobile/src/features/notifications/contract.mjs`、`test/card-routing-active.test.mjs`、`test/session-reply-kind-badge.test.mjs`
- **UI 设计合同**：`surfaceIds: ["session-reply-kind-badge"]`
- **接口与行为**：
  1. **工程卡路由正式 `active`（R4）**：默认与升级迁移状态持久启用 `active`（支持显式 `rollback` 回退），合格工程故障卡按 `(project, rule/node, rootCauseKey)` 合并留痕、自动退回调度并在退回事件落盘成功后结案；六类人工门禁、未知/冲突及穷尽 3 次换打法升级卡评测集误退回率必须为 `0`。
  2. **新会话回复类型小标题（R9）**：映射 `{ normal: '普通', design: '设计', scheduling: '调度' }`（缺省按 `normal` 兜底），手机推送 `session-reply` 首行前缀统一为 `【<控制台>】【<项目>】【<普通|设计|调度>】`，Mac 原生通知与网页实时横幅副标题统一为 `<控制台> · <项目> · 【<普通|设计|调度>】`，先走 `redactSecrets` 再按华为 `4096B` UTF-8 预算做字素安全截断（不拆代理对）。

### 2.5 DAG 终态完整报告与显式会话产物交付（节点 `final-report-delivery` · #864）

- **拥有文件**：`src/node-events.mjs`、`src/dag-runtime.mjs`、`src/artifacts.mjs`、`public/views.mjs`、`test/dag-final-report.test.mjs`
- **UI 设计合同**：`surfaceIds: ["dag-final-report-view"]`
- **接口与行为**：
  - 根 run 进入真实终态（`done` / `cancelled` / `abandoned` / `blocked_unknown`）时，按 `runId` 幂等生成 `docs/<date>-<runId>-report.md`（含计划与根 run ID、起止时间、各节点状态与 PR/审阅 SHA/测试摘要、调度自动自愈动作的「触发原因 → 执行动作 → 真实结果」、未完成项、已知 Token/费用及主工作区可见约定交付物路径与 `.sha256` 校验值）；
  - 在 `src/artifacts.mjs` 增加按会话 ID 的**显式产物登记清单**（与轮次快照差并集去重，校验相对路径在主工作区 3 层白名单内且无符号链接逃逸），使闲置或已关闭的绑定调度会话重开「产物」页即可直接预览终态报告；同时向项目调度会话投递幂等收口消息（记录投递状态，中断可补投）。

### 2.6 全页面横向铺满、左侧会话管理可收起与手机 App 插件左右横滑切换（节点 `session-fullwidth-and-mobile-swipe` · R10）

- **拥有文件**：`public/index.html`、`public/styles.css`、`public/app.mjs`、`public/session-plugins.mjs`、`src/mobile-write.mjs`、`mobile/app/www/pages/sessions.mjs`、`mobile/app/www/pages/sessions.css`、`mobile/src/features/session-plugins/index.mjs`、`test/session-fullwidth-and-mobile-swipe.test.mjs`
- **UI 设计合同**：`surfaceIds: ["session-fullwidth-collapsible-layout"]`
- **接口与行为**：
  1. **网页端与 Mac 桌面端横向全宽 + 左栏自由收起**：
     - 移除 `public/styles.css` 中 `.topbar`、`.navigation` 的 `(100vw - 1240px)/2` 居中夹边及 `main { max-width: 1240px }` 上限，改为 `width: 100%; max-width: none; padding-inline: clamp(16px, 2vw, 28px)` 横向占满视口；
     - 为 `#session-sidebar`（搜索会话、普通/调度/设计分类、会话列表与已归档折叠）增加 `⇤ 收起` 按钮与收起态侧边唤醒窄轨 `#session-sidebar-rail`（展示 `⇥` 与活跃/待决会话数，`aria-expanded` 无障碍同步，`localStorage` 记忆收起状态），`.session-layout.is-sidebar-collapsed` 与 `#session-workspace.has-plugin-pane` 正交组合支持四态（左栏+对话、纯对话全屏、对话+插件双大屏、超宽三栏全开）。
  2. **手机 App 端设备鉴权插件通道与「有面板即左右滑动切换」**：
     - 在 `src/mobile-write.mjs`（自包含设备鉴权路由，不改 `src/server.mjs`）新增 `/api/mobile/session-plugins`（列表、启停、探测、加载面板 HTML/沙箱 CSP 注入、白名单 `tools/call` 与重连），手机端采用 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="...">` 注入内联 `default-src 'none'; connect-src 'none'` 严格沙箱头，兼容随包 Android WebView 与同源移动网页且绝不触碰控制台令牌；
     - 在 `mobile/app/www/pages/sessions.mjs` 顶栏「产物」旁增加紧凑 `🔌` 插件管理入口；当不存在已启用且 `hasPanel === true` 的插件时保持单页对话不武装横滑；**一旦存在已启用的带面板插件**，在会话详情内启用复用 `createSwipeGesture` / `isHorizontallyScrollable` 的 `对话 ↔ 插件面板` 双页横滑（自动放行横向代码块/表格滚动，且因详情态 `stack.depth > 0` 与外层底栏切 Tab 零冲突），并在面板上方同步渲染 `[ ● 对话 ｜ ○ 🔌 插件 ]` 双页指示胶囊（支持在胶囊顶栏区右滑、点击切回对话及响应手机返回导航，防止沙箱画板内部拖拽吞掉返回手势；切回对话后复原 `fitDetail()` 软键盘高度与输入草稿）。

---

## 3. DAG 2 模块契约（既有界面费用与 Token 精准抓取 · R6 · #862）

> **界面不变铁律**：本 DAG **严禁修改 `public/` 或 `mobile/` 下的任何界面布局与既有文字表述模板**，仅通过修复后端采集回执与服务端统一结算数据，使既有文字槽位（总览「今日完成」、项目「今日 / 累计」、任务链/DAG「本次运行」、已归档与节点用量）展示真实抓准、逐层对账的数字。

### 3.1 多平台原生与 `hub-acp` 用量回执采集加固（节点 `usage-receipt-pipeline`）

- **拥有文件**：`src/provider-usage.mjs`、`src/official-cost.mjs`、`src/hub-acp-usage.mjs`、`test/usage-receipt-pipeline.test.mjs`
- **接口与行为**：
  - 逐一补齐 Codex、Claude Code、Antigravity、WorkBuddy 在原生 CLI 启动器与 `hub-acp` / `console-acp` 桥接轮次结束时的 Token（`input`、`output`、`cached`，按供应商语义归一化：已包含在 `input` 内的缓存命中不二次累加）与实报费用提取，确保终态回执可靠写回 Hub `usage` 与本机计费探针日志；
  - 提供只读诊断聚合函数（按平台/通道统计总轮次、有 Token 轮次、有计费状态轮次与缺失率），对确实不返回用量的协议帧保持诚实标注，绝不编造金额。

### 3.2 全页去重结算、取消已生用量入账与规范化项目根归属（节点 `usage-settlement-accuracy`）

- **拥有文件**：`src/project-usage.mjs`、`src/chain-usage.mjs`、`src/archive-usage.mjs`、`src/usage-settlement.mjs`、`src/server.mjs`、`test/usage-settlement-accuracy.test.mjs`
- **接口与行为**：
  1. **全页同日归集 + 失败/取消已生用量入账**：`/api/state` 今日汇总与 `/api/project-usage` 今日汇总统一合并翻页持久化结算台账与首页最新终态轮次（按配置时区，默认 `Asia/Shanghai` 的轮次结算日期归属），纳入同日第 2 页及更早页轮次，并纳入 `failed` / `cancelled` 但已产生实测 Token 或费用的轮次，彻底消除「总览今日 `$0.02` 低于同日第 2 页单节点 `$0.20`」。
  2. **共用 Hub 轮次去重**：按 `hubRunId`（及可区分尝试身份）全局去重——`withHubUsage` 与 `archive-usage` 对同一 DAG 内多个 `nodeRuns` 引用同一 `hubRunId` 时，仅首条有效记录计入 run/归档汇总（其余标 `sharedHubRunOf` 避免 `sumUsage` 双倍累加）。
  3. **规范化项目根路径建账**：`project-usage.mjs` 改以 `realpath` / `path.resolve` 规范化项目根路径作为唯一主键（替代 `path.basename` 尾名建账；仅在同名尾目录并存时将展示 `name` 格式化为 `<parent>/<basename>`），确保同名尾目录的两个独立仓库绝不混账，且既有文字数字在「节点 → run / 归档 → 项目 → 总览」逐层严格对齐。

---

## 4. DAG 3 模块契约（双端流式发布、三端更新与 GEO/SEO 落地页 · R7–R8）

### 4.1 单版本流式双端镜像、零明文 IP 全站去重统计与十段式 GEO/SEO 落地页（节点 `oss-mirror-and-geo-landing`）

- **拥有文件**：`scripts/oss-release-mirror.mjs`、`scripts/lib/oss-release-mirror.mjs`、`scripts/lib/oss-download-stats.mjs`、`scripts/lib/nomoto-site/index.html`、`scripts/release.mjs`、`test/oss-release-mirror.test.mjs`、`test/oss-download-stats.test.mjs`、`test/nomoto-public-overview.test.mjs`
- **UI 设计合同**：`surfaceIds: ["public-landing-summary"]`
- **接口与行为**：
  1. **单版本流式校验增量发布**：解除 `feat/oss-release-mirror` 将全历史版本一次性读入 `512MB` 内存的限制，改为按单个批准 tag（支持 `v<semver>`、`app-v<semver>`、`desktop-v<semver>`，单资产上限 `300MB`）流式计算/核对 SHA-256 与相对上一同前缀正式版的「新增 / 修复」非空说明，双端（GitHub Releases + `https://nomoto.socialmore.net/`）回读核验一致后才原子更新 `catalog.json` 与稳定别名；单端失败保留状态支持幂等重跑补发。
  2. **零明文 IP 全站独立下载去重与静态回写**：解析 OSS/CDN 访问日志中状态码 `200`/`206` 且路径匹配 `/releases/(?:app-|desktop-)?v\d+\.\d+\.\d+/[^/?#]+\.(?:apk|dmg|tar\.gz|tgz|zip)$` 的正式包下载记录及日志 `[timestamp]` 起止时间窗；使用本机 `0600` 32 字节密钥计算 `HMAC-SHA256(secret, "global\0" + normalizedIp)` 写入不随单版 `seal(tag)` 删除的 SQLite 表 `global_sources(id PRIMARY KEY, first_seen TEXT)`（**严禁在数据库落盘明文 IP**），跨版本、跨平台、跨分段重试全站只计 1 次；统计刷新后将累计独立 IP 数、覆盖起止日期与更新时间静态注入 `index.html` 原子发布（未接入日志时如实渲染「暂未接入」）。
  3. **十段式 GEO + SEO 落地页固化**：以已批准原型 `docs/2026-12-11-nomoto-public-overview.html` 为基准固化 `scripts/lib/nomoto-site/index.html`（含 JSON-LD `SoftwareApplication` + 8 问 `FAQPage`、`tabindex="0"` 无障碍对比表、四层架构、六大量化治理机制、三端与自举实证、三条可带走治理实践、两阶段部署与诚实边界、3 分钟 Agent 自助安装、以 `releases/<tag>/<asset>` 为主直链并附 GitHub 备用的下载卡及「★ 在 GitHub 打星」按钮；自动化测试扫描确保 0 内部截图、0 私有项目名、0 个人路径、0 凭据）。

### 4.2 仓库双向等价归一、遵循严格 CSP 的三端更新与保留「交给会话处理」（节点 `repo-rename-and-tri-update`）

- **拥有文件**：`src/update-check.mjs`、`src/server.mjs`、`src/pr-review-sweep.mjs`、`src/pr-review-chain.mjs`、`src/review-claim.mjs`、`scripts/pr-review-register.mjs`、`public/update-check.mjs`、`mobile/app/www/update.mjs`、`mobile/app/native/java/cool/autoloop/console/update/UpdateVerifier.java`、`mobile/app/native/java/cool/autoloop/console/update/AutoloopUpdate.java`、`desktop/src/main.mjs`、`desktop/src/preload.mjs`、`desktop/src/shell.html`、`desktop/src/shell.mjs`、`docs/install/playbook.md`、`test/tri-client-update-check.test.mjs`、`desktop/test/desktop-update-check.test.mjs`
- **UI 设计合同**：`surfaceIds: ["tri-client-update-panel"]`
- **接口与行为**：
  1. **新旧仓库名双向等价归一**：提取统一仓库标识归一工具（`halfmoon82/nomoto` ⇄ `halfmoon82/multiagent-autoloop` 大小写不敏感等价，标准输出 `halfmoon82/nomoto` 并保持在途审阅状态键兼容），供 `pr-review-sweep`、`pr-review-chain`、`review-claim`、`pr-review-register` 与 `playbook.md` 共用，杜绝 GitHub 更名瞬间在途 PR 误报 `BLOCKED: 仓库不符`。
  2. **不放宽 CSP 的分层双源探活（国内默认 OSS）**：保持网页/WebView `connect-src 'self'` 与桌面壳 `connect-src 'none'` 不变——
     - **网页管理后台（`v<semver>`）**：服务端 `/api/update-check` 在 Node 侧按受信 `CF-IPCountry: CN` 或对 `https://nomoto.socialmore.net/catalog.json` `≤1.5s` 探活选定首选源（支持 `?source=oss|github` 手动切源与故障自动回退），**完整保留 `交给会话处理` 主入口（及 Hub 更新的 `交给会话处理`）**；`handoffPrompt` 生成**无 `&&` 串链的分步升级核验指令**且保持主工作区常驻 `main`（不切 detached HEAD、不触发串链权限卡，重启前必须先向用户确认）；
     - **Android App（`app-v<semver>`）**：服务端 `/api/mobile/update-check` 优先读双端同步清单防 `api.github.com` 限流；对未带 `?sources=oss,github` 的存量 `<=2.0.0` 旧版请求，`apk.url` / `apk.sha256Url` 强制返回清单中已核验 `https://github.com/...` 地址（`UPDATE_BAD_URL` 为 0），同时在国内优先态将 `releaseUrl` 指向 `https://nomoto.socialmore.net/#download` 并在 `notes` 首行提示可点「查看 release」高速直连下载；对带 `?sources=oss,github` 的新版（`>=2.1.0`），下发双源地址由 Android 原生层做 `≤1.5s` 探活与互备下载，`UpdateVerifier.java` 用 `URI.getHost()` 精确允许 `nomoto.socialmore.net` 与 GitHub 官方 Release 域名，保持 HTTPS + SHA-256 + 同证书签名校验；
     - **macOS 桌面端 DMG（`desktop-v<semver>`）**：在 `desktop/src/shell.html` `#view-bind-multi` 管理页与顶部应用菜单新增「检查桌面端更新…」，由 Electron 主进程（`desktop/src/main.mjs`）读取 `desktop/package.json` 自身版本、执行 `≤1.5s` 双源探活、流式下载 `.dmg` 并校验 `.dmg.sha256`。

### 4.3 工程通知卡自愈分流与退回调度项目解析（节点 `card-selfheal-and-delegate-project` · #917，2026-12-12 主人追加）

- **根因（2026-12-12 实证）**：① Hub 内核「连续 N 次自动处理没跑完 / 不再自动重试」只带「已处理」的工程通知卡路由为 unknown，留在「待我处理」（卡 322 停留 9 小时）；② 调度会话写给主人的决策卡正文含「测试全过」，被关键词特征 eng:test 判工程卡，自动退回并结案（卡 327、333），主人看不到；③ 退回时卡无 project，`resolveProjectFromRunCwd` 取源 run cwd，而「调度会话执行」规则 cwd 是控制台安装目录，worker cwd 守卫拒绝，失败 3 次又生成新通知卡，形成循环。#895 只覆盖派发前工作区核验，没有覆盖这条路径。
- **修复**：项目解析依次取源 run 触发事件 `detail.project` → 卡片 project → 包含 cwd 的已登记项目根，拒绝安装/发布目录与未登记目录，解析不到 fail closed（不派发、不出卡、只审计）；无代价收益的通知卡不进「待我处理」，立即转调度自愈，按根因合并并设冷却；「穷尽」升级只认调度会话带真实选项的重新升级；调度/设计会话线程中带 ≥2 个真实选项的决策卡不被关键词特征自动退回。
- **非目标**：不改 Hub 内核与真实规则，不部署、不重启控制台。

---

## 5. 非目标、安全边界与验收命令

- **非目标与独立授权门禁**：不改动网页与 App 既有费用界面结构；不放宽任何前端 CSP；代码合并不自动触发 GitHub 仓库线上改名、`nomoto.socialmore.net` 生产 DNS/OSS 正式上线、生产 `rules.json` 改写、本机服务重启或正式发版打 tag。
- **统一验收命令**：
  ```bash
  npm test
  npm run test:browser
  npm --prefix desktop test
  ```
