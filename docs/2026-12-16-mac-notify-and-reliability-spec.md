# Mac 通知与菜单栏未读列表、「扫描本地项目」一键导入 NoMoTo、协同缺口修复及开放单据收口 Spec

状态：已确认（2026-12-16，设计会话 `c40957d6-45ff-4f7a-a8e2-06a5f90ef356`，已融合跨平台设计挑战 `opt-110cda1134a8b37dc1a5d4e3` 七项补漏结论与 Playbook 更新要求）。

配套 PRD：`docs/2026-12-16-mac-notify-and-reliability-prd.md`
可交互设计基线：`docs/2026-12-16-mac-notify-and-reliability-design.html`
原生 DAG 计划：`docs/dag-plans/2026-12-16-mac-notify-and-reliability.json`

---

## 1. 架构分层与零重叠并行边界

本计划包含 **5 个 Wave 1 并行业务节点 + 1 个 Wave 2 只读整合审阅节点**，5 个业务节点的写入文件集合两两严格不相交（`∅`），不改动 Autoloop Hub 上游核心：

| 节点 ID | 设计面归属 | 独占写入范围 |
| --- | --- | --- |
| `mac-notify-unread-menubar` | `mac-menubar-unread` | `desktop/package.json`、`desktop/scripts/build-dmg.mjs`、`desktop/src/main.mjs`、`desktop/src/notifications.mjs`、`desktop/src/unread-store.mjs`、`desktop/test/dmg-build.test.mjs`、`desktop/test/desktop-notifications.test.mjs`、`desktop/test/desktop-tabs-binding.test.mjs`、`desktop/test/desktop-unread-menubar.test.mjs` |
| `project-local-scan-and-wiring` | `project-scan-local-import` | `package.json`、`src/projects.mjs`、`src/server.mjs`、`src/mobile-write.mjs`、`public/views.mjs`、`public/app.mjs`、`mobile/app/www/pages/project-filter.mjs`、`mobile/app/www/pages/sessions.mjs`、`docs/install/playbook.md`、`test/approved-projects.test.mjs`、`test/mobile-write-api.test.mjs`、`test/mobile-app-project-create.test.mjs`、`test/browser-approved-projects.spec.mjs` |
| `pr-review-wake-audit-retry` | 无（纯后端） | `src/pr-review-sweep.mjs`、`scripts/pr-review-sweep.mjs`、`test/pr-review-sweep.test.mjs` |
| `dag-waiting-card-revive` | 无（纯后端） | `src/dag-controller.mjs`、`src/dag-run.mjs`、`src/console-acp-worker.mjs`、`test/dag-controller.test.mjs`、`test/console-acp-worker.test.mjs` |
| `service-restart-wrapper-force` | 无（纯后端 + 维护手册） | `src/service-restart.mjs`、`docs/install/skills/configuring-runtime/runtime-lifecycle.md`、`test/service-restart.test.mjs` |
| `integration-review` | 只读核验 | `[]`（只读，依赖上述全部 5 个节点） |

---

## 2. 分节点技术契约

### 2.1 `mac-notify-unread-menubar`（Surface 1 + `#1068`）

1. **Electron 42+ 新通知运行时与打包守门**：
   - `desktop/package.json` 将 `devDependencies.electron` 升级至 `^42.11.18`（已核实 npm `42-x-y` 稳定版），`scripts.test` 补入 `test/desktop-notifications.test.mjs` 与 `test/desktop-unread-menubar.test.mjs`。
   - `desktop/scripts/build-dmg.mjs` 解析实际打包选用的 Electron 版本（`Contents/Info.plist` 或 `version` 文件），主版本 `< 42` 一律直接抛错拒绝打包，防止退回使用已废弃 `NSUserNotificationCenter`（被 macOS `usernoted` 以 `LegacyConnection` 拒绝）的旧运行时；保持 `NSUserNotificationAlertStyle=alert`。
2. **脱敏未读存储（`desktop/src/unread-store.mjs`）**：
   - 持久化至客户端数据目录 `unread-notifications.json`（`0600` 原子 `tmp + rename` 写入，条目上限 200）。
   - 每条记录仅存脱敏元数据：`{ mergeKey, consoleId, consoleName, kind, projectLabel, targetLabel, count, seq, firstAt, updatedAt, route }`；**严禁写入会话回复正文、卡片选项详情或设备令牌**。
   - **合并与种子规则**：同一 `consoleId + sessionId` 合并为一条并递增 `count` 与单调水位 `seq`；待办按 `consoleId + cardId` 归并。每台控制台启动首轮 `seeded` 仅将当前仍 `open` 的待办同步进未读（已存在同 `mergeKey` 时不重复累加），不把历史空闲/归档会话刷成未读；后续轮询若发现待办卡已不再处于 `open` 列表（已在窗口或手机端处理），自动移除对应待办未读；`unbindAndCleanup(consoleId)` 立即清除该控制台全部未读。
3. **菜单栏渲染与双入口水位线清除（`desktop/src/main.mjs`）**：
   - `updateTrayMenu`：顶部 `tray.setTitle` 显示总未读数（无未读为空或单色图标）；未读 > 0 时在菜单前部列出可点击未读项（如 `▤ 2  项目 · 调度会话`）及「全部标为已读」，无未读时显示置灰的「当前无未读通知」。
   - **定位确认与 `upToSeq` 水位线**：`dispatchNotificationRoute`（含冷开标签等待 `did-finish-load` 后执行 `executeRouteInView`，带超时保护）读取页面 `window.__nomotoRouteNotification` 的结构化返回：
     - 返回 `{ found: true }` / `{ located: true }`：调用 `unreadStore.clearUpTo(mergeKey, { upToSeq })`——若点击期间 `current.seq > upToSeq`，仅扣减点击前 `clickedCount` 并保留新到达计数；否则移除该条。
     - 控制台离线（`offline: true` / 加载失败 / 超时）、客户端未解锁（`APP_LOCKED`）或未绑定（`CONSOLE_UNBOUND`）：**保留未读不清除**，并通过 `emitRouteNotice` 展示原因提示。
     - 控制台在线且快照已加载，明确返回 `{ found: false }`（目标会话已结束/归档或待办已结案）：清除该条失效死项并透出页面原因提示，避免永久滞留菜单栏。
   - 设计校验器边界：Electron 原生 `NSMenu` 由 `desktop/test/desktop-unread-menubar.test.mjs` 断言菜单模板结构，主/备设计 verifier 校验交互标记与窗口提示契约，不以浏览器 DOM 选择器测原生 `NSMenu`。

### 2.2 `project-local-scan-and-wiring`（Surface 2 + `#1090` + Playbook 更新）

1. **有界安全本地扫描（`src/projects.mjs`）**：
   - `scanProjectCandidates` 扫描源：① 配置 `projectRoots` 与 `projectsRoot`（默认深度 4）；② 本机用户主目录下安全代码目录 `Projects`、`Developer`、`Code`、`Workspace`、`Workspaces`、`repos`、`src` 及 `Documents` 下的子目录（深度上限 3；**硬排除 `~/Desktop`、`~/Library`、`~/Downloads`、`~/Pictures`、`~/Movies`、`~/Music`、`~/.Trash`、`~/Library/Mobile Documents` 及未显式配置的外置卷**）；③ 既有 `rules` 中的有效 Git `cwd` 与可读的本地编码工具工作区记录（`~/.codex`、`~/.claude/projects` 中指向真实有效本地 Git 根的目录）。
   - **硬预算与非阻塞**：单次扫描最多访问 `MAX_SCAN_DIRS = 400` 个目录、最长耗时 `MAX_SCAN_MS = 800` ms，进程内同源扫描单飞复用；遇到 `EPERM` / `EACCES` / `ENOENT` 立即跳过并计入 `skippedPermissionCount`；触达目录或时间上限立即停止并返回 `{ candidates, truncated: true, scanStats }`。
   - **仅列未纳入仓库与锁外预解析**：候选结果过滤掉 `alreadyRegistered === true` 的已纳管项目、`.worktrees` 派生工作区、`AGENT_AUTOLOOP_HOME` 及临时目录；进程内存保留短效 `candidateKey -> realPath` 映射（如 TTL 10 分钟、上限 1000 条），`registerApprovedProjects` 在 `withStateLockAsync` 锁内只对目标 `realPath` 做 `isValidGitWorkspace` 与排除校验，**绝不在状态锁内重跑 400 目录遍历**。
2. **新建/导入统一自动接线与零远端副作用「补齐规则接线」（`src/server.mjs`、`src/mobile-write.mjs`）**：
   - 抽出共用的项目规则接线执行器，覆盖四个入口：`POST /api/projects`、`POST /api/mobile/projects`、`POST /api/projects/import-candidates`、`POST /api/mobile/projects/import-candidates`。
   - **新建项目接线失败**：项目已创建且写入 `approved-projects.json` 后若 `ensureProjectDagRoutes` 失败，网页与移动端统一返回 `503` `{ error, kind: 'wiring', code: 'wiring-failed', retryable: true, project, remote }`（不映射成 `remote`，防止触发 `retryProjectRemote` 重推 GitHub）。
   - **批量导入返回结构**：`{ added, skipped, wiringFailed: [{ id, name, reason, retryable: true }], projects }`；接线失败的项目依然保留在 `added` 与 `approved-projects.json` 中。
   - **独立补接线动作**：`POST /api/projects` 与 `POST /api/mobile/projects` 支持 `{ name, retryWiring: true }`（以及 `POST /api(/mobile)/projects/retry-wiring` 接受 `{ project }` 已登记项目标识），**仅对已登记本地项目执行 `ensureProjectDagRoutes`，远端 Git 调用严格为 0 次**。
3. **三端界面与 Playbook 同步（`public/views.mjs`、`public/app.mjs`、`mobile/app/www/pages/project-filter.mjs`、`mobile/app/www/pages/sessions.mjs`、`docs/install/playbook.md`）**：
   - 三端「管理项目」入口按钮统一为 **「扫描本地项目」**；候选页仅展示未纳入仓库，提供 **「全选」 / 「清空」**（全选单批封顶 200 个并提示）与主按钮 **「一键导入 NoMoTo（已选 N 个）」**（严禁出现「一键导入工作台」或「一键导入到工作台」）；`truncated: true` 时提示已达快速扫描上限。
   - 新建项目弹窗（网页 `public/app.mjs` 与手机 `mobile/app/www/pages/sessions.mjs`）识别 `kind === 'wiring'`：保留并采纳新项目到列表，按钮显示「补齐规则接线」并发送 `retryWiring: true`；导入列表或已登记项遇到 `wiringFailed` 同样提供「补齐规则接线」按钮。注意在 `sessions.mjs` 中与 `#1098` 保持兼容（不重新引入会话页重复「管理项目」按钮）。
   - 同步更新 `docs/install/playbook.md`（升级表、新增项目行与 §1.6 项目登记表说明）：将旧文案更新为顶栏「管理项目 → 扫描本地项目 → 多选 → 一键导入 NoMoTo」及「补齐规则接线」口径。
   - 根 `package.json` 的 `scripts["test:browser"]` 追加 `&& node test/browser-approved-projects.spec.mjs`。

### 2.3 `pr-review-wake-audit-retry`（`#1088`）

1. **唤醒投递审计（`$AGENT_AUTOLOOP_HOME/pr-review-wakes.jsonl`）**：每次唤醒尝试追加一行去敏 JSON（`at, repo, pr, runId, verdict, wakeKey, targetSession, channel, ok, fallbackSource, reason, markerOk, markerError`）。
2. **`pendingWake` 与 `item.done` 解耦及 `MERGED/CLOSED` 区分**：
   - `state.prs[key].pendingWake` 按 `wakeKey = <canonicalRepo>#<pr>:<terminalVerdict>` 持久化；即便 PR 已合入置 `item.done = true`（停止僵死/返工自愈），只要 `pendingWake && !pendingWake.deliveredAt` 且未超有界重试预算（最多 12 轮巡检），每轮继续重试唤醒。
   - 当跟踪中的 PR 未收到 `MERGED` 审阅 run 回传却从 open 列表消失时，先查单 PR 真实状态：若为 `MERGED` 则生成补救 `merged` `pendingWake` 唤醒作者会话；若为未合并 `CLOSED` 才静默标 `done`。
3. **稳定投递键与单次 PR 标记**：
   - 会话消息与 Hub 回落事件均携带稳定幂等标识（事件 ID `console:pr-review-wake:<repo>:<pr>:<verdict>`，消息附机器去重尾注），Hub 回落事件须确认未被空路由（若响应带 `routed` 数组则须 `routed.length > 0`）才置 `deliveredAt`。
   - `deliveredAt` 置位后最多向该 PR 追加一次脱敏机器评论 `<!-- autoloop-review-wake:v1 {"pr":<n>,"verdict":"<kind>","at":"<iso>"} -->`；评论失败仅记 `markerError` 与待补标记，**绝不重新触发会话唤醒**。

### 2.4 `dag-waiting-card-revive`（`#1073`）

1. **精确卡片身份绑定与去重（`src/dag-controller.mjs`、`src/dag-run.mjs`）**：
   - `parkWaiting` 保存 `anchor: detail.anchor || null`、`cardId: detail.cardId ?? null`、`hubRunId: run.hub?.hubRunId ?? null`、`rootRunId: root.runId`、`nodeId: id`、`generation: run.generation`、`attempt: run.attempt`。
   - `reviewWaiting` 对 `anchor === 'owner-decision'`（或关联了本次等待产生卡片）的 `waiting` 节点检查 `cards.list()`：仅当卡片归属本次根 run/节点等待轮次（优先匹配 `card.id === n.waiting.cardId` 或 `card.runId === n.waiting.hubRunId`，否则校验 `laneCardsOf` 且卡片创建/作答时间不早于本次 attempt 启动且不在 `n.revivedCardIds` 中）且已有明确答复（`state !== 'open'` 且含 `answer` 或 `choice`）时，将 `card.id` 记入持久化 `n.revivedCardIds`（上限 50），立即排入 `n.todo = { kind: 'revive', reason: 'blocked-resolved', role: n.waiting.role || 'dev', cardId: card.id, answerText, evidence, at: now(), auto: true }`（下个控制器周期识别排入，实际派发遵守槽位与并发门禁）。
2. **回答原文注入新 attempt 与派发提示词**：
   - `runTodo` -> `reattempt` -> `store.createAttempt(prev.runId, { reason, decisionAnswer })`（同时保存在 `n.lastOwnerDecision`），并在 `prompt()` 构造 worker 提示词时显式输出：`主人决策卡 #<cardId> 已答复（请按此决定继续推进，勿重复发卡）：<去敏并限长 800 字的回答原文>`。
3. **旧停靠轮次续接零进程短路（`src/console-acp-worker.mjs`）**：
   - 在解析/校验任何 slot worktree 及调用 `manager.start` 拉起 ACP 子进程**之前**，先读取 `dag-runs` 中目标 `runId` 状态：若该节点轮次已处于终态（`done`/`failed`/`cancelled`）、已转入 `waiting` 释放槽位或已被更高 `generation/attempt` 取代，立即以 **0 子进程启动** 返回干净的已完成回执摘要（`已由 DAG 控制器接管卡片答复复活，旧停靠轮次安静收口`），绝不抛 `stale` 烧重试，也绝不触碰可能已被其他并行节点复用的 slot worktree。

### 2.5 `service-restart-wrapper-force`（今日实证 + `#874` + `#994` + Runbook 更新）

1. **包装脚本单链识别与 `force` 子进程放行（`src/service-restart.mjs`）**：
   - 保持端口唯一监听者（`listenerPid`）与唯一用户监管单元（`launchd` / `systemd`）严格校验不放宽。
   - 在进程表中构造从 `found.jobPid` 到 `listenerPid` 的父子祖先链 `wrapperChain`：
     - 非强制模式（`force === false`）且 `target === 'hub'`：若 `unitPids(found)` 中所有 PID 均位于 `wrapperChain` 单链上（如 `autoloop-with-secrets.sh` -> `node`），判定为无额外在途子进程并放行；若存在 `wrapperChain` 之外的分支子进程，仍按原安全口径阻止。
     - 强制模式（`force === true`）：`identify('hub', { force: true })` 放行链外额外子进程，并返回这些链外 PID 列表；`preflight` 将它们与在途 Hub runs / 会话一起合入 `interrupted`（即便两源状态为空也记录实际链外子进程）；独立执行者停服前复查（`runRestart`）把新发现的 `interrupted` 项去重合并写回操作记录（最多保留 20 条，超出附 `等共 N 项` 计数）。
2. **校验差异诊断与测试竞态消除**：
   - `verify()` 监管单元或 `cwd` 不符时，错误消息明确输出 `期望 (unit=<old.unit>, cwd=<old.cwd>, 旧pid=<old.pid>) vs 实际 (unit=<actualUnit>, cwd=<actualCwd>, 新pid=<pid>)`。
   - `test/service-restart.test.mjs` 修复脱离执行者用例未等待维护锁目录释放的竞态（收口 `#994`），并覆盖包装脚本单链空闲重启、3 进程 `force=true` 放行与审计合并。
3. **运行维护手册同步（`docs/install/skills/configuring-runtime/runtime-lifecycle.md`）**：
   - 在 Hub 升级与服务重启章节补充包装脚本单链监管支持及主人明确授权中断时的 `--force` 强制重启与中断审计核查说明。

---

## 3. 已知简化权衡与安全边界

- 本地项目扫描只做有界同步目录与配置探测（`<= 400` 目录 / `<= 800ms`），不引入后台常驻文件监听器（`fs.watch` 全盘监听会拖慢系统且耗电，`shortcut:` 显式点按「扫描本地项目」按需触发）。
- PR 机器标记仅作作者会话辅助自查，主事实源为本机 `pr-review-wakes.jsonl` 与 `pr-review-chain-state.json`。
- 所有测试均在临时目录、假 Hub 与隔离桩下执行，不触碰真实运行目录、不调真实模型、不自动替换 `/Applications/NoMoTo.app` 或重启线上服务。
