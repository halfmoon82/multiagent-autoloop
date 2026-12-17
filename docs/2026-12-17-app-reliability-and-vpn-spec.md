# NoMoTo 客户端待办闭环、输入语音保活、官方内嵌应用级 VPN（含同 Wi-Fi 6 位码与无相机粘贴绑定）、决策卡硬门槛、100 倍破框双轨重塑与新登记控制面缺陷合批 Spec

状态：已确认（2026-12-17，主人在界面确认计划并放行落盘；已吸收跨平台设计挑战 `opt-e4aa9344b153fdc3f264d20e` 全部轨 A 工程边界补漏与远端新登记 6 项控制面开放 Issue `#1147`、`#1146`、`#1139`、`#1136`、`#1128`、`#1125`，对应原生 DAG 计划 `docs/dag-plans/2026-12-17-app-reliability-and-vpn.json` 置 `status: "confirmed"`）。

- 配套 PRD：`docs/2026-12-17-app-reliability-and-vpn-prd.md`
- 配套开放 Issue 扫描分流与节点映射：`docs/2026-12-17-app-reliability-and-vpn-issues.md`
- 唯一采用的可交互设计基线：`docs/2026-12-17-app-reliability-and-vpn-design.html`（4 个设计面，2026-12-17 主人确认）
- 目标原生 DAG 计划 ID：`2026-12-17-app-reliability-and-vpn`
- **代码基线约束（吸收挑战前提）**：计划以最新主干 `origin/main`（含 `desktop/**`、`card-routing` 默认激活、`opt-chain` 与项目扫描接线）为唯一冻结基线；放行落盘与 `createDagBounded` 均基于最新 `origin/main` 提交树执行。

---

## 1. 并行 DAG 拓扑与零隐性依赖写范围（7 个业务节点 + 1 个只读整合审阅节点，Wave 1 五路并发）

在原有 4 设计面拓扑基础上，将新扫出的 6 项本仓控制面开放 Issue 按模块写范围与 UI 设计门禁规则（`src/dag-plan.mjs` `isUiNode` + `assertDesignCoverage` 每个设计面恰好唯一 owner）零碰撞嵌入：
- 新增 **Wave 1 纯后端并发节点 4 `dag-revive-mirror-and-patchwait`**（独占 `src/dag-controller.mjs`、`src/dag-stall.mjs`，一次性解决 `#1125`、`#1128`、`#1139`，零 UI 文件）；
- 新增 **Wave 1 纯后端并发节点 5 `design-dispatch-reliability-and-acp-flake`**（独占 `src/scheduling-session.mjs`、`src/hub-scheduling-session.mjs`、`src/prd-guide.mjs` 与 `test/fake-acp.mjs`，一次性解决 `#1146`、`#1147` 后端核心与 `#1136` ACP 假超时，零 UI 文件）；
- 将 `#1146`/`#1147` 的设计会话顶栏派发状态/幂等补投展示（同属会话顶栏 `.session-action-bar`）与 `#1136` 的 `test/browser-challenge-audit.spec.mjs` 浏览器 2 秒等待修复自然并入 **Wave 3 `hundred-x-challenge-and-leap-audit`**（唯一拥有 `Surface 4: hundred-x-challenge-and-card-gate`）。

**Wave 1 五个节点写范围两两交集严格为 `∅`；4 个已确认 UI 设计面保持 1:1 唯一节点归属（零漏项、零重复 owner）：**

| 波次 | 节点 ID | 唯一归属设计面（`contract.design.surfaceIds`） | 覆盖新增 Issue | 前置依赖（`depends_on`） | 独占写入范围（同波次两两交集 `= ∅`） |
| --- | --- | --- | --- | --- | --- |
| **Wave 1** | `inline-prompt-card-gate-and-delegate` | `["inline-dialog-and-card-return"]` | — | `[]` | `src/card-quality.mjs`、`src/card-router.mjs`、`src/card-routing.mjs`、`src/card-delegate.mjs`、`src/sched-action.mjs`、`src/notifier.mjs`、`scripts/card-filter-evaluate.mjs`、`public/dom-stable.mjs`、`public/views.mjs`、`public/app.mjs`、`public/device.mjs`、`public/styles.css`、`test/card-quality.test.mjs`、`test/card-router.test.mjs`、`test/card-routing.test.mjs`、`test/card-delegate.test.mjs`、`test/inline-prompt-web.test.mjs` |
| **Wave 1** | `mobile-input-voice-and-keepalive` | `["mobile-input-voice-and-keepalive"]` | — | `[]` | `mobile/app/www/app.mjs`、`mobile/app/www/pages/core.mjs`、`mobile/app/www/pages/sessions.mjs`、`mobile/app/www/pages/voice.mjs`、`mobile/src/features/voice-input/index.mjs`、`test/mobile-todo-voice-keepalive.test.mjs` |
| **Wave 1** | `vpn-service-and-host-pairing` | 无（纯后端与独立服务包） | — | `[]` | `vpn-service/package.json`、`vpn-service/src/server.mjs`、`vpn-service/src/rate-limit.mjs`、`vpn-service/test/vpn-service.test.mjs`、`src/app-vpn.mjs`、`src/wifi-pair.mjs`、`src/device-auth.mjs`、`test/app-vpn-host.test.mjs`、`test/wifi-6digit-pair.test.mjs` |
| **Wave 1** | `dag-revive-mirror-and-patchwait` | 无（纯后端编排内核） | `#1125`、`#1128`、`#1139` | `[]` | `src/dag-controller.mjs`、`src/dag-stall.mjs`、`test/dag-controller.test.mjs`、`test/dag-stall.test.mjs` |
| **Wave 1** | `design-dispatch-reliability-and-acp-flake` | 无（纯后端会话派发与假 ACP） | `#1146`、`#1147`、`#1136` | `[]` | `src/scheduling-session.mjs`、`src/hub-scheduling-session.mjs`、`src/prd-guide.mjs`、`test/fake-acp.mjs`、`test/session-approve-plan.test.mjs`、`test/design-dispatch.test.mjs` |
| **Wave 2** | `vpn-client-bind-ui-and-playbook` | `["official-app-vpn-connect"]` | — | `["inline-prompt-card-gate-and-delegate", "mobile-input-voice-and-keepalive", "vpn-service-and-host-pairing"]` | `src/server.mjs`、`src/mobile-write.mjs`、`public/index.html`、`public/device.mjs`、`mobile/src/features/vpn-bind/index.mjs`、`mobile/app/www/shell.mjs`、`mobile/app/www/app.mjs`、`mobile/app/www/index.html`、`mobile/app/native/**`、`desktop/**`、`docs/install/playbook.md`、`test/vpn-client-bind-flow.test.mjs`、`desktop/test/desktop-vpn-keepalive.test.mjs` |
| **Wave 3** | `hundred-x-challenge-and-leap-audit` | `["hundred-x-challenge-and-card-gate"]` | `#1146`、`#1147`（顶栏 UI）、`#1136`（浏览器测试） | `["design-dispatch-reliability-and-acp-flake", "vpn-client-bind-ui-and-playbook"]` | `src/opt-chain.mjs`、`src/opt-chain-sweep.mjs`、`src/scheduling-session.mjs`、`src/prd-guide.mjs`、`src/server.mjs`、`src/mobile-write.mjs`、`public/views.mjs`、`public/app.mjs`、`mobile/app/www/pages/core.mjs`、`mobile/app/www/pages/sessions.mjs`、`docs/install/skills/optimizing-with-first-principles/SKILL.md`、`docs/2026-12-09-first-principles-optimization-playbook.md`、`test/opt-chain-100x-dual-track.test.mjs`、`test/browser-challenge-audit.spec.mjs` |
| **Wave 4** | `integration-review` | 无（只读整合审阅） | 复核 17+7 项已合入历史单据供关单 | 上述全部 7 个业务节点 | `[]`（`integration_review: true`） |

---

## 2. 分节点精确工程契约（逐项闭合挑战发现）

### 2.1 `inline-prompt-card-gate-and-delegate`（Wave 1 · Surface 1 + 卡片质量门 + 控制面退回）

1. **网页与 Mac 端零 `prompt(` / `window.prompt(` 页内输入条（闭合挑战 F4 / 存活 #3）**：
   - 在已白名单放行的 `public/views.mjs` 导出纯 DOM 页内输入条 `openInlinePrompt(hostEl, { kind, label, placeholder, defaultValue, allowEmpty, confirmText })`（挂载 `[data-inline-prompt="<kind>"]`，Enter 提交、Esc 取消，全 `textContent`）；
   - `public/dom-stable.mjs` `hasLiveInteraction(container)` 新增 `Boolean(container.querySelector?.('[data-inline-prompt]'))`，确保 2 秒轮询绝不销毁展开中的说明输入条；
   - `public/app.mjs`（待办 `resolve` 结案说明、规则 `pause` 暂停原因、设计稿 `design-revise` 修改意见）与 `public/device.mjs`（`rename` 设备重命名）全部改调 `openInlinePrompt`，Wave 1 结束后 `public/` 下 `prompt(` 调用清零。

2. **控制面源卡片归属回溯与无编辑进程安全退回（闭合挑战存活 #1）**：
   - **源会话项目回溯**：`src/card-delegate.mjs` `resolveDelegateProject` 按 `src/hub-scheduling-session.mjs` 真实主题格式 `/^scheduling:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i`（覆盖 `card.lane`、`card.thread`、`hub.db` 卡片投影及源 run 事件 `subject`）只读查 `<root>/console-sessions/<uuid>.workspace.json` 与 `<uuid>.json` 中的 `project`；若命中合法已登记 Git 项目根，直接返回 `{ project, projectSource: 'session-archive' }`；
   - **真正无项目控制面维护卡的专用接收路径**：当源规则确属控制面规则（`isControlPlaneRule`）且无关联业务项目（如主机隧道/本机运维提醒）时，`resolveDelegateProject` 返回 `{ project: null, projectSource: 'control-plane-maintenance', controlPlaneMaintenance: true, projectLabel: '控制台本机维护', reason: null }`；
   - `delegateOpenCard` 对 `controlPlaneMaintenance === true` 的卡片**绝不投递 `scheduling.message` 去触发 `console-acp-worker`（保持 `resolveWorkerLaunch` 拒绝非登记 Git 仓的硬防线不变）**，而是投递 `type: 'sched.command'`（`subject: delegateSubject(originId)`，`detail: { kind: 'card.delegate.control-plane', cardId, originId, readOnlyMaintenance: true }`）交由无模型控制面动作执行器 `src/sched-action.mjs` 只读核查运行状态、记入 `card-delegates.json` 并在 Hub 确认接收事件后结案原卡（Hub 拒收则保持原卡 `open` fail-closed）。

3. **卡片质量硬门槛、人工门禁优先级与零露出抑制（闭合挑战 F1 / F2 / F3 / 存活 #2）**：
   - **统一字段规范化（零误拦 F1）**：`src/card-quality.mjs` 复用 `realDecisionOptions` 先剔除纯知晓占位按钮（`已处理/知道了/关闭/结案/ok`），强制 **`substantiveOptions.length >= 2`（否则报 `OPTIONS_TOO_FEW`）**；选项对象同时兼容 `benefit ?? gain ?? pros` 与 `cost ?? price ?? cons`；`recommendation` 为字符串时读取同级 `card.recommendationReason ?? card.reason`（并校验推荐值属于选项标签之一），为对象时读取 `recommendation.reason ?? card.recommendationReason`；背景与不决定后果兼容 `card.background ?? card.text` + `card.reason ?? card.decisionReason ?? card.impact`；
   - **黑话词与凭据门禁正交豁免（F2）**：当卡片不含内部源码路径（`.mjs/.js/.ts`）、代码调用（`foo.bar()`）或堆栈（`TypeError/Traceback`）时，凭据/域名门禁必需的用户侧词汇（`API Key` / `API 密钥`、`Token`、`HTTPS`）不触发 `TECH_JARGON`；
   - **严格判定优先级与防吞卡兜底（F2）**：`src/card-router.mjs` 与 `src/card-routing.mjs` 写死顺序：
     1) `isHubFailureNoticeCard` → `scheduler` 自愈；
     2) `HUMAN_GATES` / `isExhaustedEscalation`：若通过 `validateCardQuality` → `human`；若未通过质量门且该 `originId` 累计质量改写退回 `< 2` 次 → 自动退回生成方附 `【人工门禁卡质量退回重写】` 明细要求补齐 `≥2` 真实选项与收益代价；**若已满 2 次改写或遇 `DELEGATE_LOOP` / `PROJECT_UNRESOLVED` → 强制放行 `human` 并附 `[系统兜底呈报：涉及必经门禁保留原卡]`，绝不吞掉凭据/财务/穷尽卡**；
     3) 非门禁卡未通过 `validateCardQuality` → 一律判 `route: 'scheduler', autoRoute: true, qualityRejected: true`，达退回上限后转入调度异常台账，绝不推给主人；
   - **待办与通知双入口同步抑制（F3）**：导出纯函数 `shouldHideCardFromHumanTodo(card, routingState)`，`src/notifier.mjs`（构建待办通知与角标前）与 Wave 2 `src/server.mjs` `enrichStateCards`（`/api/state` 返回前）共用该函数过滤处于质量退回中、退避期或非门禁 `qualityRejected` 的卡片；`scripts/card-filter-evaluate.mjs` 纳入历史真实合规卡样本断言 `humanValidFalseReject === 0` 且劣质单选/裸卡拦截率 `100%`。

### 2.2 `mobile-input-voice-and-keepalive`（Wave 1 · Surface 2）

1. **手机端待办页内结案说明、语音口述与 DOM 节点原地钉住（闭合挑战存活 #3 / #4）**：
   - `mobile/app/www/pages/voice.mjs` 暴露 `ctx.hooks.isVoiceActive(el)`（`listening` 或 `transcribing` 态为 `true`）；`mobile/app/www/pages/core.mjs` 在待办回答区挂载 `🎤 语音口述` 按钮绑定 `ctx.hooks.attachVoice(textarea)`，并为手机端待办「结案」与规则「暂停」补齐与网页一致的页内可选说明展开条（`[data-inline-prompt]`）；
   - `core.mjs` `renderTodos` 与 `sessions.mjs` `renderQuestion` 改为按卡片 ID 键控原地复用：当卡片内存在 `document.activeElement` 聚焦、IME `compositionstart..compositionend` 组词、`isVoiceActive === true`、展开中的页内说明条或指针按压中时，**整棵保留原 DOM 节点不替换**（仅更新其余卡片与角标；若另一端已将该卡结案，待用户失焦或点提交时走既有 409 `idempotent` 温和提示收口，绝不在打字/口述中途抽走节点）。
2. **软刷新草稿暂存与断网不藏主界面（闭合挑战 F7 / 存活 #4）**：
   - 待办草稿与已选选项按 `nomoto-todo-draft:<consoleOrigin>:<cardId>` 同步写穿 `sessionStorage`（提交成功、409 幂等已办结、切换控制台或解绑时立即清除）；离线点提交失败时原样保留草稿并就地提示「网络暂未恢复，草稿已原地保留，恢复连接后点一次即可发出」；
   - `mobile/app/www/app.mjs` 在已解锁且曾完成首屏渲染（或存在本地缓存/未提交草稿）后，即便 `view.unreachable === true` 也**始终保持 `contentEl.hidden = false`**，仅在顶栏下显示紧凑非阻塞重连横幅（`[data-keepalive-banner]`，含「立即重试」与「切换控制台」），网络恢复触发 `reloadAfterReconnect` 时静默同步最新列表而不破坏正在编辑的钉住卡片。

### 2.3 `vpn-service-and-host-pairing`（Wave 1 · 纯后端独立服务与加密局域网配对核）

1. **官方免账号应用级 VPN 轻量服务端（`vpn-service/**`，闭合挑战 F6 / 存活 #5）**：
   - 独立包 `vpn-service/package.json`（配独立测试脚本 `npm --prefix vpn-service test`，零重型第三方运行时依赖：基于 Node 24 原生 `node:http` / `node:https` / `node:http2` / `node:crypto` 及 `http.Server` `'upgrade'` 标准 RFC 6455 帧实现多路复用中转与信令服务），端口与数据目录与 `push-service/` 完全物理隔离，支持同机合住一台阿里云轻量服务器；
   - 控制台首次启用生成 Ed25519/X25519 密钥对与稳定 `peerId`（`0600` 存于 `$AGENT_AUTOLOOP_HOME/vpn-host-key.json`）；服务端按 `peerId` 与 `deviceInstallId` 独立令牌桶限流，JSON/状态流无感优先转发，`/download` 或 `> 5MB` 响应流走兜底中转时自动施加单设备流式速率上限（默认 `512 KB/s` 可配）。
2. **三码同源单次消费与局域网 10 分钟加密 6 位对位码（`src/app-vpn.mjs`、`src/wifi-pair.mjs`、`src/device-auth.mjs`，闭合挑战 F5 / 存活 #5）**：
   - **控制台主服务保持仅监听 `127.0.0.1` 不变**；
   - `src/device-auth.mjs` `createBinding` 每次生成一个 10 分钟有效、单次原子消费的 `bindingId`，同时派生三份同源凭证（任一兑换成功即原子销毁整个 `bindingId`，并发二次兑换返回 `409 BINDING_ALREADY_USED`）：
     1) 二维码载荷；
     2) 完整备用绑定串（启用官方通道时为 `autoloop://bind?route=<encodedRelayOrigin>&peer=<peerId>&fp=<hostPubKeyFp>&token=<64hex>`，自有域名模式保持 `https://<host>/mobile/#bind=<64hex>`）；
     3) 6 位 CSPRNG 数字对位码（仅存于内存配对槽，连续验错满 **3 次**立即销毁该 `bindingId` 并写 `pair.denied` 审计）；
   - **局域网 6 位码零明文令牌交换（`src/wifi-pair.mjs`）**：**仅在活跃 10 分钟配对窗口内**由 `wifi-pair` 开启临时局域网配对端口与私网 UDP 发现应答（严格校验对端源 IP 属于本机同子网私网地址，窗口到期/兑换/错满 3 次立即 `server.close()` 归零端口）；配对握手采用 **X25519 临时密钥 + 以 6 位对位码经 HKDF-SHA256 派生的 AEAD（AES-256-GCM）加密信封**交付 `{ deviceToken, consoleId, lanOrigin, vpnRoute }`，**局域网全程零明文设备令牌**；
   - **回环转发零提权守卫（`src/app-vpn.mjs`）**：本机通道桥将远端/局域网设备请求转发至 `127.0.0.1:<consolePort>` 时，**硬限制路径仅允许 `/api/mobile/*`**，强制附带 `x-app-vpn-forward: 1` 与设备 `x-device-token`，严禁访问 `/api/devices` 等本机管理后台路由；`revokeDevice` 触发时 1 秒内主动断开该设备全部活跃通道流并通知 `vpn-service` 吊销票据。

### 2.4 `dag-revive-mirror-and-patchwait`（Wave 1 · 纯后端 DAG 编排内核修复 `#1125` + `#1128` + `#1139`）

1. **`revive` 与控制器 `tick` 同根互斥 + 落盘前增量合并防覆盖（修复 `#1128`）**：
   - `src/dag-controller.mjs` 将 `reviveNode`、`registerPatch` 等外部状态变更统一串行纳入对应 `runDir` 的 `withRunLock`（与 `tick()` 共用同一把每运行目录异步/文件互斥锁），杜绝 `tick()` 执行中途 `reviveNode` 写盘后被 `tick()` 末尾旧内存快照 `persist()` 覆盖；
   - `persist()` 写盘前额外读取当前磁盘快照做防御性校验：若磁盘上某节点的 `reviveSeq` / `todoUpdatedAt` 或 `waiting.patches` 新于内存快照起始基线，保留更新后的 `todo` 与 `patches` 字段并写审计，配套「`tick` 挂起在 worker 准备期间并发调用 `reviveNode`」回归测试断言 `todo` 100% 保留。
2. **开发与整合审阅节点复活/重派前自动前推 owned 镜像 `main`（修复 `#1125`）**：
   - `src/dag-controller.mjs` 在 `reattempt` / `revive` 准备 `dev` 角色及 `integration-review` 只读审阅 worktree 前，显式调用 `publisher.baseline({ nodeId: id, refreshRemote: true })`（`syncMainHead` 拉取最新 `origin/main` 前推 owned mirror 的 `refs/heads/main`），确保链外合并进 `main` 的热修补丁在复活重跑时立刻进入 worker 基线；
   - `review`（单节点 PR 代码审阅）角色严格保持冻结在待审 PR 的精确提交（`prHeadSha`）不变，不因主干前推篡改被审代码树。
3. **`integration-review` 零登记 `patchWait` 主干前推自唤醒与短宽限期催办（修复 `#1139`）**：
   - `parkWaiting` 进入 `patchWait: true` 时记录 `anchorMainSha`（挂起时刻主干 SHA）与 `parkedAt`；当 `patches.length === 0` 时默认设置 `unregisteredGraceMs = 5 * 60 * 1000`（5 分钟短宽限到期时间，替代原先 `dueAt: null` 空等 1 小时）；
   - `reviewWaiting` 每轮 `tick` 先同步检查最新 `main` HEAD：① 若 `mainHeadSha !== anchorMainSha` 且当前无未合入的已登记 patch，立即自动触发 `auto-revive`（`reason: 'upstream-main-advanced'`）在最新 `main` 上重跑 `integration-review`；② 若超过 5 分钟仍既无 `register_patch` 登记、主干也未前推，`src/dag-stall.mjs` 立即产出一次性（带事件去重冷却）唤醒消息通知主调度会话接手补登记或派修，不再静默挂死 60 分钟。

### 2.5 `design-dispatch-reliability-and-acp-flake`（Wave 1 · 纯后端设计派发闭环 `#1146` + `#1147` + `#1136` ACP）

1. **计划状态契约补齐、最新计划优先定位与放行预检兼容（修复 `#1146`）**：
   - `src/prd-guide.mjs`（`PRD_GUIDE_PROMPT` 与落盘契约段）及 `src/scheduling-session.mjs`（`PLAN_APPROVED_NOTIFY_TEXT`）显式写明：`docs/dag-plans/<plan>.json` 落盘时顶层必须写 `"status": "confirmed"`，且业务节点 `>= 2` 时必须包含 `integration-review`（`integration_review: true, files: []`）；
   - 修复 `inferDesignPlanId` 反向遍历排序数组导致选中最旧计划的缺陷：`artifacts` 已按 `mtime` 新→旧排序，改为正向遍历（新→旧），优先匹配 `status === 'confirmed'` 的最新计划；当 `session.planApproved === true` 且最新计划未显式标 `'draft'` / `'cancelled'` 并完整通过 `loadNativePlan` 预检时，兼容视为可派发（同时支持 `dispatchDesignPlan` 接收显式 `planId` 参数精确定位）。
2. **过滤已关闭目标会话、先落主存档再投递与幂等派发记录恢复（修复 `#1147`）**：
   - **严禁投向已关闭会话**：`dispatchDesignPlan` 筛选复用候选调度会话时，同时核验内存态、主存档 `endStatus !== 'closed'` 以及 `<id>.hub.json` 的 `closed !== true`，彻底杜绝向刚关闭的 Hub 会话投递第一发口令又新建第二会话双投；
   - **新 Hub 调度会话先落主存档**：`#startHubSession` 在写 `.workspace.json` 与投递首轮消息前，先把完整会话主存档 `<id>.json` 持久化写穿磁盘（`this.archive.save`），保证网页与 App 会话列表立即可见；
   - **两阶段幂等派发事务**：`dispatchDesignPlan` 先定位/创建并落盘目标调度会话存档 → 按 `planId + specDigest` 幂等创建或复用已有活跃 `dagRun` → **立即将 `{ planId, runId, targetSessionId, deliveryStatus: 'pending' | 'delivered', updatedAt }` 写入 `design-dispatches.json`** → 再向目标调度会话投递启动通知；若 `postTurn` 瞬时失败，绝不丢失已建 `runId` 与 `targetSessionId`，再次点击派发时检测到同 `planId` 已有在途 `runId` 则**仅幂等补投口令、绝不重复创建第二条 DAG**。
3. **`approvePlan` 假 ACP 确定性握手防 CI 偶发超时（修复 `#1136` 第一部分）**：
   - `test/fake-acp.mjs` 与 `test/session-approve-plan.test.mjs` 移除脆弱的 2 秒硬编码竞态窗口，改为基于假 ACP 进程 `ready` / 模式切换事件确认信号 + CI 安全超时（`>= 10s`），消除负载抖动下的假红。

### 2.6 `vpn-client-bind-ui-and-playbook`（Wave 2 · Surface 3 + 双端通道桥 + Playbook）

1. **服务端路由接线与管理后台 Surface 3 界面（`src/server.mjs`、`src/mobile-write.mjs`、`public/index.html`、`public/device.mjs`）**：
   - `src/server.mjs` 接入：(a) `enrichStateCards` 调用 Node 1 `shouldHideCardFromHumanTodo` 与 `控制台本机维护` 显示标签；(b) `x-app-vpn-forward: 1` 请求的 `/api/mobile/*` 严格路由隔离；(c) 管理后台远程通道开关/状态与三合一绑定生成 API；`src/mobile-write.mjs` `cardDelegateRoute` 同步支持控制面维护卡退回；
   - `public/device.mjs` 渲染官方免域名远程通道开关、运行状态、一次性二维码、**同 Wi-Fi 6 位一次性对位码展示区**及**带完整寻址/网址的备用绑定码 + 「一键复制」按钮**。
2. **手机 APK 与 Mac DMG 内嵌用户态通道、统一控制台身份与非阻塞保活（`mobile/src/features/vpn-bind/index.mjs`、`mobile/app/www/shell.mjs`、`app.mjs`、`index.html`、`mobile/app/native/**`、`desktop/**`、`docs/install/playbook.md`）**：
   - **不占系统全局 VPN**：Android 原生插件 `AutoLoopVpnBridge.java`（不调用 `android.net.VpnService`）与 Mac Electron 主进程 `desktop/src/vpn-client.mjs`（不注册系统 NetworkExtension）在应用进程内承担：① 同 Wi-Fi 发现与 6 位码加密握手（绕开 WebView `https://localhost` 混合内容限制）；② 应用内本地回环/自定义协议代理转发（优先同网直连 / WebRTC 或直通探测，受阻自动无缝走 `vpn-service` 多路复用 WSS/H2 中转）；
   - **跨路径统一控制台身份**：`desktop/src/binding-store.mjs` 与移动端 `ConsoleRegistry` 对带 `peerId` 的控制台统一按 `con_${sha256(peerId).slice(0, 16)}` 派生稳定 `consoleId` 与存储分区（纯自有域名无 `peerId` 时保持原 `consoleIdForOrigin` 100% 兼容），确保同一控制台在同 Wi-Fi 直连、官方中转与备用域名间切换时共享同一设备令牌、会话草稿与未读状态；
   - 手机与 Mac 绑定页并列展示「同 Wi-Fi 自动发现 + 6 位码一键绑定」「粘贴备用完整绑定码并连接」「相机扫码 / 选截图」，顶栏与设置如实显示 `点对点直连 / 官方兜底中转 / 目标电脑离线 / 自有域名` 四态；`desktop/src/main.mjs` 标签页同步采用顶部非阻塞重连横幅（自有域名与官方通道均可独立验收不白屏）；同步更新 `docs/install/playbook.md`。

### 2.7 `hundred-x-challenge-and-leap-audit`（Wave 3 · Surface 4 + 顶栏派发状态 UI `#1146`/`#1147` + 浏览器 CI 稳态 `#1136`）

1. **早期愿景期 + 方案期双阶段 100 倍挑战贯通（闭合挑战存活 #6）**：
   - 同步改造 `src/opt-chain.mjs`（`evaluateDesignChallengeReadiness` + `extractDesignChallengeMaterial`）、`src/server.mjs`（`designChallengeAction`）、`src/mobile-write.mjs`、`public/views.mjs`、`public/app.mjs` 与手机端 `mobile/app/www/pages/sessions.mjs`：
     - 当设计会话尚无成型 PRD/设计稿，但已有至少 1 条有效用户需求/痛点描述（`>= 20` 字）且无未决卡、未放行、有可用平台时，判定 `ready: true, phase: 'early-wish'`，`extractDesignChallengeMaterial` 提取用户原始诉求与项目背景物化为 `docs/.opt-challenge-proposal.md` 并计算稳定 `wishDigest`，服务端不再返回 409；进入方案期后计算 `planDigest`，任一版本变更后按钮自动重新变绿；迟到旧轮回执按绑定 `digest` 标记归属版本，绝不误放行计划。
   - **100 倍破框提示词与独立读源码验真 + 双轨证据落盘**：第 1 棒按卡兹克 100 倍极值矩阵疯狂提跨代际产品与架构设想；第 2 棒强制独立回读原始源码、测试与台账去伪存真；最终结构化双轨数据 `{ engineeringFixes, boldProposals }` 完整写入 `$AGENT_AUTOLOOP_HOME/opt-chains/<key>.result.json`（唤醒报文严格控制在 `<= 3900` 字以内，向后兼容无 `dualTrack` 的在途 v1 旧链）：轨 A `engineeringFixes` 由设计会话静默修补进 Spec 零出卡，轨 B `boldProposals` 由 `src/scheduling-session.mjs` 校验后生成规范会话产品决策卡（`decisions[]`）请主人拍板。
2. **源码体检只报量级跃迁项 + 服务端冻结所勾选子集建 DAG（闭合挑战存活 #7）**：
   - `parseSourceAuditOutcome` 强制校验每条量级发现具备 `{ id, tier: 'leap', title, metricBaseline, expectedLeap, evidenceRef, benefit, risk, files }`；非量级小修（`tier: 'minor'`）计入 `filteredMinorCount` 静默归档，无 `leap` 项时直接 `OPT-AUDIT-STATUS: NONE` 不发卡；
   - `buildSourceAuditCard` 输出带结构化 `{ label, benefit, cost }` 的双选项规范卡片（自身 100% 通过 `validateCardQuality`）；
   - 网页、Mac（`public/views.mjs`、`public/app.mjs`）与手机 App（`mobile/app/www/pages/core.mjs`）支持勾选 `selectedFindingIds`；服务端 `POST /api(/mobile)/source-audits/:id/decision` 严格校验 `selectedFindingIds` 非空且全属已核验 `leap` 项，首次受理即持久化锁定 `chain.approvedFindingIds` 与幂等键（防并发改选，202 重试复用同一锁定子集），并仅按锁定子集运行 `buildSourceAuditDagPlan`、设计门判断与写范围检查（若仅勾选纯后端跃迁项则不误触发 UI 设计门）；同步更新 `SKILL.md` 与 `2026-12-09-first-principles-optimization-playbook.md`。
3. **设计会话顶栏派发状态可视化与源码体检浏览器 CI 稳态（闭合 `#1146`/`#1147` UI 段与 `#1136` 第二部分）**：
   - 在设计会话顶栏操作区（`.session-action-bar`，与「100 倍破框挑战」相邻）：展示当前命中的 `planId`（多计划时默认选中最新有效计划并可核对）；已建 `runId` 但投递待重试时按钮文案显式变为「补投调度会话（已建链 `<runId>`）」直接走幂等补投，派发成功后显示已绑定的 `{ runId, targetSessionId }` 跳转摘要；
   - 修复 `test/browser-challenge-audit.spec.mjs` 中源码体检审批请求的 2 秒脆弱响应超时，改为等待服务端路由完成确定性状态变更并放宽 CI 安全超时（`>= 10s`），配合 `page.evaluate` 原子读写确保连续 10 次运行零偶发红。

### 2.8 `integration-review`（Wave 4 · 只读整合审阅 + 历史已合入开放单据复核收口）
- `files: []`、`integration_review: true`，依赖全部 7 个业务节点；
- 只读逐项核验：① `public/`、`mobile/app/www/`、`desktop/src/` 生产代码 `prompt(` 与 `window.prompt(` 零残留；② 历史合规卡样本误拦率 `0%`、单选/无收益代价卡拦截率 `100%`、人工门禁防吞兜底有效；③ 4 个设计面主/备 verifier 全通过；④ 同 Wi-Fi 6 位码加密零明文、错 3 次销毁、三码单次消费与回环转发零提权；⑤ 早期愿景挑战与源码体检子集锁定测试通过；⑥ 6 项新增控制面 Issue（`#1147`、`#1146`、`#1139`、`#1136`、`#1128`、`#1125`）回归测试全绿且 `playbook.md`、`SKILL.md` 已同步更新；⑦ 只读复核 `docs/2026-12-17-app-reliability-and-vpn-issues.md` 所列已在 `v2.1.0–v2.3.1` 合并上线的历史开放单据证据供统一关单；⑧ 五套验收命令全绿。

---

## 3. 验收命令

```bash
npm test
npm --prefix vpn-service test
npm run test:browser
npm --prefix desktop test
git diff --check
```
