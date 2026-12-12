# Spec：第 4 条 DAG 技术规格（Revision 5 · Epic #921）

## 1. 优化编排冻结快照工作区（`opt-frozen-snapshot-workspace` · #924）

### 现状
- `src/opt-chain-sweep.mjs`（含 #912 换平台/断点续棒与 #932 后台异步初始化）仍在目标项目活工作区运行三棒，`snapshotOptWorkspace` 扫描活工作区脏文件与大文件。

### 设计
1. **建快照**：链初始化基线时（后台异步或同步启动），控制器用 `src/git-safe.mjs` hardened git 在目标项目 `.worktrees/opt-<chainId>` 建 detached worktree（基于主工作区 `HEAD`）：
   - 若主工作区存在已跟踪文件的未提交改动（或已暂存新文件），用 `git diff --binary HEAD` 生成补丁 apply 进快照；
   - 对 `design-challenge` 显式关联的会话内小体积未跟踪文档产物（`chain.lockedFiles`，仅限项目内 `docs/**`、单文件 `<= 5MB`、跳过 `IGNORED_TRANSIENT_PREFIXES` 且禁止符号链接越界），一并拷入快照；未跟踪缓存（如 `.source-cache/`）一律不带入；
   - 在快照内以控制器身份提交为 `snapshotCommit`，并取 `snapshotTree = git rev-parse HEAD^{tree}` 作为 `chain.baseline`（树对象哈希与提交时间戳无关，保持 #912 `recoverCheckpoint` 同代码树断点续棒兼容）。
2. **运行与护栏**：三棒会话 `cwd` 指向快照路径；每棒前后只校验快照 `HEAD === snapshotCommit` 且 `git status --porcelain` 为空（按 `IGNORED_TRANSIENT_PREFIXES` 忽略运行时瞬态目录），不再哈希主工作区。
3. **回收与兼容**：链终态（`done`/`failed`/`cancelled`/超时）调用 `removeWorktree` 回收快照；巡检发现 `.worktrees/opt-*` 无对应非终态链时自动回收（回收失败记审计不影响链结论）；旧链无 `snapshotPath` 按旧逻辑收尾一次后不再续派；保持 #932 异步初始化契约不回退。

### 文件与验收
- 文件：`src/opt-chain-sweep.mjs`、`src/opt-chain.mjs`、`test/opt-chain-frozen-snapshot.test.mjs`、`test/opt-chain-async-start.test.mjs`、`test/opt-chain-isolation-resume.test.mjs`、`test/opt-chain-split.test.mjs`、`test/opt-chain-wiring.test.mjs`。
- 验收：`node --test test/opt-chain-frozen-snapshot.test.mjs test/opt-chain-async-start.test.mjs` 与 `npm test` 全绿。

---

## 2. Mac 客户端体验与显示修复（Revision 2–5 · #927 #928 #929）

- **`mac-notify-and-badge`（#927 / #904，设计面 `mac-notify-permission`）**：`desktop/native/notify-permission.swift` 原生通知权限探针（随 `build-dmg.mjs` 编译签名）；顶栏与菜单栏如实显示「已授权 / 未授权 / 无法确认」并支持一键打开系统通知设置；菜单新增带声音「发送测试通知」；本地记录最近 200 条通知触发与投递结果（脱敏不含正文隐私）；启动首轮对仍未作答的待办汇总提醒一次；角标与页面共用同一「尚未作答待办」口径（已 `decided` 等待会话接手的卡片不计入未作答角标，也不在启动汇总重复提醒），轮询偶发失败保留上次角标不归零。
- **`mac-download-panel`（#928 / #905，依赖 `mac-notify-and-badge`，设计面 `mac-download-panel`）**：处理 Electron `will-download`；标签栏右侧下载图标（进行中显示环形进度），点开弹出 Chrome 式下载列表（文件名、来源控制台、进度条、大小/速度、下载中/完成/失败/已取消/文件已删除/空列表，取消、重试、打开、在 Finder 中显示、打开下载文件夹、清除列表保留进行中项）；默认保存到系统「下载」目录且重名加 `(1)(2)`；跨重启保留最近 100 项、30 天；下载完成走统一通知中心提醒。
- **`dag-fallback-and-utf8-stream`（#929 / #907 #926，设计面 `dag-node-fallback`）**：`public/dag-views.mjs` 在旧控制台节点详情 404 时优先从 `run.mobileSummary.ring.nodes` / `progress.nodes` 读取已上报的 `agent`、`model`、`usageText`，缺失字段独立兜底「未上报」；排查并修复 ACP 流式分段切坏多字节 UTF-8 汉字根因（项目内流统一 `StringDecoder` / `TextDecoder({ stream: true })`，第三方 `@agentclientprotocol/claude-agent-acp` 若切字节则以锁定补丁或升级修复，禁止在展示层掩盖 `U+FFFD`）。

---

## 3. 三端卡片回答反馈与角标一致性（`card-answer-feedback` · #936 / #931）

- 设计面：`card-answer-feedback`；修改 `public/{app.mjs,views.mjs,styles.css,index.html}`、`mobile/app/www/{app.mjs,styles.css}` 与 `src/server.mjs`（Mac 复用嵌入网页并核验一致）。
- 点击选项立即显示「已提交，等会话接手」；请求确认或轮询读到 `decided` 未 `closed` 显示「已回答：<选项>」，会话接手结案后收起；真实实现不强加原型演示的 3 秒延迟。
- 待处理计数与三端角标统一只计**尚未作答的 `pending` 项**：卡片一旦确认 `decided`，待作答计数立即减 1，卡片自身留在列表展示已答状态直至 `closed`。
- 请求失败回滚并保留明确原因允许重试；超时重试若服务端已决定则明确返回「这张卡已经回答过了」，保留首答案、不覆盖、不重复唤醒。
- 顶部旧报错在下一次成功刷新后自动清除，并支持手动关闭；卡片项目字段取卡片/会话真实项目，未知如实标未知，不用控制台安装目录或 run cwd 猜测。

---

## 4. 控制台轮询性能（`console-poll-performance` · #937 / #909）

- 依赖 `card-answer-feedback`（串行修改 `src/server.mjs`），纯后端无 UI 文件，兼容今日已合入的 `b2cd161`。
- 先在假 Hub 与 50 run × 20 nodeRun 夹具上记录 JS CPU profile 热点；复用 `src/hub-state-cache.mjs`，按源文件 mtime/版本失效或增量读取、合并并发 miss、限制缓存上限，并在服务端缓存预序列化的 `(etag, jsonBuffer)`：
  - 未携带 `If-None-Match` 的既有客户端请求直接 O(1) 返回 `200` + `jsonBuffer`（同样消除主线程重复 `JSON.parse`/`JSON.stringify`，且绝不让未适配空体的客户端因 `304` 调 `res.json()` 崩溃）；
  - 携带匹配 `If-None-Match` 的条件请求返回 `304 Not Modified`，源更新后下次读取立即失效可见，源损坏如实报错不拿旧缓存掩盖。
- 精简 `/api/dag-runs` 默认列表轮询载荷（相对夹具基线减少 ≥70% 字节），完整保留三端在用字段与单条详情接口；三客户端每 10 秒连续轮询 6 轮下控制器最大 tick 延迟 ≤ 配置间隔两倍。

---

## 5. 调度会话连发保序与可折叠定时进展（`scheduling-turn-and-timer-stream` · #941 / #935）

- 依赖 `dag-fallback-and-utf8-stream`（串行修改 `src/scheduling-session.mjs`）与 `console-poll-performance`（串行修改 `src/session-archive.mjs`，并传递依赖 `card-answer-feedback` 以串行修改 `public/views.mjs`、`public/styles.css`）；设计面 `session-timer-progress`。
- **同会话保序与防撞**：
  1. `SchedulingSessionManager` 中 Hub 调度会话不再只存单槽 `hub.lastEventId`：当同一会话有在途 Hub 轮次（`queued`/`claimed`/`running`）时，新发出的用户消息进入会话级有序发送队列 `hub.pendingMessages[]`，等当前轮对账落定后按 FIFO 投递下一条，同时维护 `hub.pendingEventIds[]` 与已对账 `hub.reconciledRunIds[]`，确保外部并发触发的 `card.answered` / `timer.due` 与用户消息全部按完成顺序逐条写入 `record.messages`，绝不互相覆盖或并发争抢同一 ACP 续接线程。
  2. `src/session-archive.mjs` 原子写入临时文件名由 `${file}.tmp-${process.pid}` 改为 `${file}.${process.pid}.${randomUUID()}.tmp`，消除同进程异步并发保存时的临时文件碰撞。
- **定时复查入流与折叠合并**：
  - 对账规则「调度会话执行」下 `subject === "scheduling:" + record.id` 的已完成 `timer.due` run，按 `run.id` 幂等追加至 `record.messages`，附 `meta: { source: 'timer', runId, noChange: boolean }`（无异常/无状态推进的静默巡检标 `noChange: true`）。
  - `public/views.mjs`（含 Mac 嵌入端）与 `mobile/app/www/pages/sessions.mjs` 将 `source === 'timer'` 渲染为紧凑默认折叠条（`定时复查`，点按展开详情），并将连续相邻的 `noChange: true` 条目合并渲染为单行 `定时复查 · 连续 N 次无新变化`。

---

## 6. 审阅终态即释放占位、复审优先续接原审阅与台账自动举证（`review-claim-and-ledger-proof` · #942 / #938）

- 无前置依赖，纯后端与 CLI（无 UI 文件）：修改 `src/{review-claim,pr-review-sweep,pr-review-chain,ledger-review,console-acp-worker}.mjs`、`scripts/{ledger-review,pr-review-sweep}.mjs` 及对应测试。
- **真实持有者终态即时释放**：
  - 修正 `src/pr-review-sweep.mjs` 原先写死 `hub-pr-review-${prNumber}` 导致无法匹配真实占位 `hub-pr-review-<runId>-<attempt>` 的缺陷；
  - 从 PR 当前有效占位解析 `holder`（如 `/^hub-pr-review-(\d+)(?:-\d+)?$/`）：当对应 Hub `runId` 已处于 `TERMINAL_RUN_STATES`（`done`/`failed`/`cancelled`/`canceled`/`timeout`/`error`/`nothing`）但占位仍 `active`，或僵死审阅被取消时，巡检立即以该精确 `holder` 调用 `releaseClaim` 释放占位并写日志审计，无需干等 3 小时 TTL；仍在运行中的 run 照常保护。
- **复审优先续接原审阅上下文**：
  - 第 `N` 轮审阅返回 `CHANGES` 时，`state.prs[key]` 记录 `lastReview: { runId, headSha, summary }`；返工完成派发第 `N+1` 轮复审事件时携带 `priorReview` 线索，优先通过既有 `console-worker-continuations` 续接同一审阅规则与工作区的上一轮审阅会话，聚焦核对 `lastReview.headSha..headSha` 返工增量与上轮问题闭环；
  - 若原会话不可续接（档案过期、频限绕行换模型/换平台），自动无感回退为新开独立审阅会话，并在提示词中注入 `priorReview.summary` 上轮结论；占位持有者按当前审阅 run 标识登记，上一轮已释放故零冲突。
- **台账回归测试安全自动举证**：
  - `src/ledger-review.mjs` 与 `scripts/ledger-review.mjs` 新增基于受信任基线的回归测试自动验证能力：**只从受信任 `baseRef`（默认 `origin/main` 或指定 base commit）读取 active 台账条目及其 `regressionTest`**（严防 PR 分支自行篡改 `docs/fix-ledger.jsonl` 删改 `regressionTest` 绕过门禁）；
  - 兼容既有台账中 `"test/foo.test.mjs"` 与 `"node --test test/a.test.mjs test/b.test.mjs"` 两种格式，严格校验并归一化为工作区内已存在的 `test/**/*.mjs` 相对路径（拒绝任何 shell 元字符、选项注入或越界路径），使用 `execFile(process.execPath, ['--test', ...files])`（无 shell、`TMPDIR` 置于当前 worktree 内临时目录、带超时上限）批量执行；
  - 实跑退出码 0 的条目自动标记 `verifiedByTest: true`（视同有效豁免，支持输出简洁验证摘要供写入 PR 评论，免作者手写几十条机械 `ledger-waiver:`）；无 `regressionTest`（如纯产品 `decision` 条目或 `regressionTest: null`）、测试文件缺失或实跑失败的条目仍维持原规则（需合法手写 `ledger-waiver:` 或按 P2 真实回归阻断）。

---

## 7. 五面设计原型与整合审阅（Revision 5 · #930）

- 离线交互原型：`docs/2026-12-12-mac-client-design.html`、总览图 `docs/2026-12-12-mac-client-design.png`、清单 `docs/design/2026-12-12-opt-chain-frozen-snapshot/design-manifest.json`、主/备验证器 `mac-client.verify.mjs` / `mac-client-fallback.mjs` 与真实浏览器点击验证 `mac-client.browser.mjs`（60 项交互与 390px/1440px 防溢出断言、0 网络请求）。
- 真实 `design-approval.json` 须由主人在会话「产物」页 /「设计稿待确认」卡确认本 5 面原型摘要后生成，系统绝不伪造批准。
- `integration-review`（#930）依赖全部 8 个业务节点、`files: []`、`read_only: true`，只读核对 8 个节点功能、跨节点契约与三套总验收（`npm test`、`npm run test:browser`、`npm --prefix desktop test`）全绿且 P0–P2 清零后收口。
