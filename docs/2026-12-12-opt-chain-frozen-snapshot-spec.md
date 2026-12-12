# Spec：第 4 条 DAG 技术规格（Revision 7 · Epic #921）

## 1. 优化编排冻结快照工作区（`opt-frozen-snapshot-workspace` · #924）

### 设计
1. **建快照**：链初始化基线时，控制器用 `src/git-safe.mjs` hardened git 在目标项目 `.worktrees/opt-<chainId>` 建 detached worktree（基于主工作区 `HEAD`）：
   - 已跟踪文件的未提交改动与已暂存新文件用 `git diff --binary HEAD` apply 进快照；
   - `design-challenge` 显式关联的会话内小体积未跟踪文档产物（`chain.lockedFiles`，仅限项目内 `docs/**`、单文件 `<= 5MB`、跳过 `IGNORED_TRANSIENT_PREFIXES` 且禁止符号链接越界）一并拷入快照；未跟踪大缓存一律不带；
   - 在快照内提交为 `snapshotCommit`，取 `snapshotTree = git rev-parse HEAD^{tree}` 作为 `chain.baseline`（保持 #912 `recoverCheckpoint` 同代码树断点续棒兼容）。
2. **运行与护栏**：三棒会话 `cwd` 指向快照；每棒前后只校验快照 `HEAD === snapshotCommit` 且 `git status --porcelain` 为空，不再哈希主工作区。
3. **回收与兼容**：链终态与孤儿巡检调用 `removeWorktree` 回收快照；保持 #932 异步启动契约不回退。

---

## 2. Mac 客户端体验与显示修复（#927 #928 #929）

- **`mac-notify-and-badge`（#927 / #904，设计面 `mac-notify-permission`）**：`desktop/native/notify-permission.swift` 原生权限探针；顶栏与菜单如实显示「已授权 / 未授权 / 无法确认」并一键打开系统通知设置；带声音「发送测试通知」；本地记录最近 200 条投递结果；启动首轮对仍处于未作答 `pending` 的待办汇总提醒一条；角标与页面共用「未作答 `pending` 待办」口径（已 `decided` 等接手不计角标、不重复提醒），轮询失败不归零。
- **`mac-download-panel`（#928 / #905，依赖 `mac-notify-and-badge`，设计面 `mac-download-panel`）**：处理 Electron `will-download`；标签栏右侧环形进度图标与 Chrome 式下载列表（下载中/完成/失败/取消/文件已删除/空列表，取消、重试、打开、在 Finder 中显示、打开下载文件夹、清除列表保留进行中项、重名加序号、保留 100 项 30 天、完成提醒）。
- **`dag-fallback-and-utf8-stream`（#929 / #907 #926，设计面 `dag-node-fallback`）**：`public/dag-views.mjs` 旧控制台 404 兜底优先读 `run.mobileSummary.ring.nodes` / `progress.nodes` 的 `agent`、`model`、`usageText`，缺失字段独立兜底「未上报」；修复 ACP 流式分段切坏多字节 UTF-8 汉字根因（`StringDecoder` / `TextDecoder({ stream: true })` 或锁定适配器补丁）。

---

## 3. 三端卡片回答反馈、角标一致性与 Mac/网页会话状态计时防卡死（`card-answer-feedback` · #936 / #931 #943）

- 设计面：`card-answer-feedback`；修改 `public/{app.mjs,views.mjs,styles.css,index.html}`、`desktop/src/device-view.mjs`、`mobile/app/www/{app.mjs,styles.css}` 与 `src/server.mjs`。
- **卡片即时反馈（#931）**：点击即显示「已提交，等会话接手」；请求确认或轮询读到 `decided` 未 `closed` 显示「已回答：<选项>」并立即从待作答角标计数扣减，会话接手结案后收起；失败回滚保留原因；重复提交明确返回「这张卡已经回答过了」；下次成功刷新或手动关闭清除顶部旧报错；卡片显示真实所属项目名。
- **Mac DMG / 网页会话状态与「已运行 mm:ss」计时防卡死（#943）**：
  1. **本地独立每秒跳字**：`public/app.mjs` 的 1 秒定时器对当前运行中（`turnStartedAt` 非空）会话直接本地调用 `syncComposerStatusLine(selected)` 按 `Date.now() - Date.parse(turnStartedAt)` 原地更新「已运行 mm:ss」，不再依赖网络轮询往返才能跳秒。
  2. **活跃会话独立轻量轮询 + 响应体超时与挂死接管（对齐 App 端 `refreshActive` + `#619`）**：将会话活跃状态拉取（`GET /api/scheduling-sessions`）从全站 10 接口 `Promise.all` 单锁 `refresh()` 中解耦独立刷新；`public/app.mjs` 的 `api()` 为 `fetch` 与 `response.json()` 统一加客户端超时保护，并在轮询侧加 12 秒在途挂死强制接管闸（旧挂起请求迟到结果丢弃），防止慢 `/api/state` 或 `/api/project-usage` 锁死会话状态。
  3. **左侧会话列表状态就地同步**：`#session-items` 因文本选区或输入框聚焦被 `stableReplace` 跳过整块替换时，对已存在的 `.session-item[data-session]` 原地同步状态文字与活跃指示。
  4. **Mac 协议桥 JSON 防断流挂死**：`desktop/src/device-view.mjs` 转发 JSON 接口时在同一超时信号保护下读完响应体返回，避免半截流让渲染进程 `response.json()` 永久挂起。

---

## 4. 控制台轮询性能（`console-poll-performance` · #937 / #909）

- 依赖 `card-answer-feedback`（串行修改 `src/server.mjs`），纯后端无 UI 文件，兼容 `b2cd161`。
- 复用 `src/hub-state-cache.mjs`，按源文件变化失效/增量读取、并发 miss 合并、有界缓存预序列化的 `(etag, jsonBuffer)`：无 `If-None-Match` 请求直接 O(1) 返回 `200` + `jsonBuffer`（不触发空体解析崩溃且同样省去重复 `JSON.parse`/`JSON.stringify`），带匹配 `If-None-Match` 返回 `304`；精简 `/api/dag-runs` 默认列表载荷（减重 ≥70%）并保持三端在用字段与详情接口兼容。

---

## 5. 调度会话连发保序、废除耗 Token 轮询闹钟与补齐后台建链失败唤醒（`scheduling-turn-and-timer-stream` · #941 / #935）

- **Revision 6 瘦身（纯后端节点，无 UI 文件、无设计面）**：依赖 `dag-fallback-and-utf8-stream`（`src/scheduling-session.mjs`）、`console-poll-performance`（`src/session-archive.mjs`、`src/dag-service.mjs`）与 `review-claim-and-ledger-proof`（`src/console-acp-worker.mjs`）。
- **同会话消息保序与被动唤醒入档**：
  1. `SchedulingSessionManager` 对同一 Hub 调度会话维护会话级有序发送队列 `hub.pendingMessages[]`、待对账事件队列 `hub.pendingEventIds[]` 与已对账集合 `hub.reconciledRunIds[]`：上一轮在途时新消息按 FIFO 排队接棒，且第一套无模型巡检（如 `dag-stall`、`pr-review-sweep`、`card-delegate`）投向 `subject=scheduling:<sessionId>` 的已完成唤醒轮回复也按序落入 `record.messages`，彻底解决连发两条消息吞前一条回复及后台被动处理结论不进聊天记录的问题。
  2. `src/session-archive.mjs` 原子写入临时文件名改为 `${file}.${process.pid}.${randomUUID()}.tmp`，消除同进程异步并发保存撞名。
- **整体去掉第二套耗 Token 调度轮询闹钟（`timers`）并补齐最后 1% 无模型唤醒闭环**：
  1. `buildSchedulingPrompt` 明确规定：DAG 推进/卡住、PR 审阅/返工、工程卡退回与挑战编排均由控制台第一套 0 Token 纯代码巡检事件驱动唤醒，禁止调度会话在回执中设置 `timers` 定时复查闹钟；
  2. `src/console-acp-worker.mjs` 在调度轮（`scheduling === true`）完成回执出口解析 `agent-autoloop` JSON 块时，若含有自设 `timers` 数组则直接剥离清空并记一行本地日志（不改上游 Hub 内核，从控制面出口阻断 `timer.due` 产生，彻底消除携带全量历史上下文的空轮 Token 消耗）；
  3. `src/dag-service.mjs` 在后台异步 `createNow`（HTTP 202 `creating: true`）进入失败分支（`stage: 'failed'`）时，自动向该项目活跃调度会话投递一条幂等 `scheduling.message`（0 Token 事件触发唤醒自愈），补齐第一套无模型事件驱动机制的最后 1% 漏缝。

---

## 6. 审阅终态即释放占位、复审优先续接原审阅与台账自动举证（`review-claim-and-ledger-proof` · #942 / #938）

- 无前置依赖，纯后端与 CLI（无 UI 文件）。
- **真实持有者终态即时释放**：从 PR 有效占位解析真实 `holder`（`hub-pr-review-<runId>-<attempt>`）中的 `<runId>`，当对应 Hub run 已处于终态或被僵死取消时立即以该精确 `holder` 自动释放占位并留审计。
- **复审优先续接原审阅上下文**：第 2 轮起复审事件携带 `priorReview` 线索，优先通过 `console-worker-continuations` 续接上一轮审阅会话核对增量；不可续接时自动回退新开独立审阅并注入上轮结论。
- **台账回归测试安全自动举证**：`ledger-review.mjs` 只从受信任 `baseRef`（如 `origin/main`）读取 active 台账 `regressionTest`，兼容单文件与 `node --test` 多文件格式，归一化为工作区内 `test/**/*.mjs` 后以 `execFile(process.execPath, ['--test', ...files])`（无 shell、`TMPDIR` 在 worktree 内、有界超时）执行，全绿自动判 `verified-by-test` 免手写几十条机械豁免。

---

## 7. 四面设计原型与整合审阅（Revision 6 · #930）

- 离线交互原型：`docs/2026-12-12-mac-client-design.html`、总览图 `docs/2026-12-12-mac-client-design.png`、清单 `docs/design/2026-12-12-opt-chain-frozen-snapshot/design-manifest.json`（4 个设计面，4 个 UI 节点唯一覆盖）。
- `integration-review`（#930）依赖全部 8 个业务节点、`files: []`、`read_only: true`，核对 8 项业务与三套总测试全绿且 P0–P2 为 0。
