# 技术规格 Spec：2.6.3 升级后紧急修复、体验回归与中台空槽即时补位迭代

- **状态**：已确认（2027-01-01，含 `d3`/`d4`/`d5` 最终修订）
- **Plan ID**：`2027-01-01-post-263-regression-fix`
- **Epic Issue**：[#1631](https://github.com/halfmoon82/multiagent-autoloop/issues/1631)
- **对应 PRD**：[2027-01-01-post-263-regression-fix-prd.md](./2027-01-01-post-263-regression-fix-prd.md)
- **执行计划**：[docs/dag-plans/2027-01-01-post-263-regression-fix.json](./dag-plans/2027-01-01-post-263-regression-fix.json)

## 1. 节点拓扑与写范围隔离

遵循最小完备与高内聚原则，拆分为 **8 个业务节点 + 1 个只读整合审阅节点**（同波次写范围 100% 零交集）：

| 波次 | 节点 ID | Issue | 依赖 | UI 表面 | 核心写范围 |
| --- | --- | --- | --- | --- | --- |
| wave-0 | `turn-gate-and-session-reliability` | #1632 | 无 | 非 UI | `src/session-mission.mjs`, `src/session-codex-home.mjs`, `src/scheduling-session.mjs`, `src/platform-models.mjs`, `src/acp-probe.mjs`, `scripts/probe-acp.mjs`, `scripts/console-acp-worker.mjs`, `src/plugins/billion-context/wiring.mjs` + 对应单测 |
| wave-0 | `worker-permission-fixes` | #1633 | 无 | 非 UI | `src/session-permission.mjs`, `test/session-permission.test.mjs` |
| wave-0 | `context-isolation-and-upgrade-paths` | #1634 | 无 | 非 UI | `src/scheduling-context.mjs`, `src/rules-release-paths.mjs`, `docs/install/playbook.md` + 对应单测 |
| wave-0 | `slot-refill-pr-parallel-and-edge-sweep` | #1639 | 无 | 非 UI | `src/capacity-status.mjs`, `src/pr-review-sweep.mjs`, `src/hub-snapshot.mjs`, `scripts/pr-review-sweep.mjs`, `scripts/migrate-pr-rule-parallel.mjs` + 对应单测 |
| wave-1 | `artifact-labels-api-and-ui` | #1635 | `turn-gate-and-session-reliability` | `artifact-labels` | `src/artifacts.mjs`, `src/server.mjs`, `public/views.mjs`, `public/styles.css`, `public/harmony-session.css`, `mobile/app/www/pages/artifacts.mjs`, `test/artifacts.test.mjs`, `test/browser-artifacts.spec.mjs`, `test/post-263-design-evidence.mjs` |
| wave-2 | `session-create-and-harmony-dag-ui` | #1636 | `artifact-labels-api-and-ui` | `session-create-dialog`, `harmony-dag-capacity` | `public/app.mjs`, `public/harmony-dag.css`, `harmony/entry/src/main/ets/NomotoSchemeHandler.ets`, `harmony/entry/src/main/ets/HarmonyTunnelClient.ets`, `test/browser-session-create.spec.mjs`, `test/harmony-shell-contract.test.mjs`, `test/browser-dag.spec.mjs`, `test/post-263-design-evidence.mjs` |
| wave-2 | `dag-immediate-wake-and-idle-backoff` | #1640 | `artifact-labels-api-and-ui`, `slot-refill-pr-parallel-and-edge-sweep` | 非 UI | `src/dag-runtime.mjs`, `src/dag-controller.mjs`, `src/dag-stall.mjs`, `src/mobile-write.mjs`, `src/server.mjs` + 对应单测 |
| wave-2 | `direct-session-today-usage` | #1641 | `turn-gate-and-session-reliability`, `dag-immediate-wake-and-idle-backoff` | 非 UI | `src/scheduling-session.mjs`, `src/provider-usage.mjs`, `src/hub-acp-usage.mjs`, `src/official-cost.mjs`, `scripts/hub-acp-worker.mjs`, `src/usage-settlement.mjs`, `src/project-usage.mjs`, `src/server.mjs` + 对应单测 |
| wave-3 | `integration-review` | #1637 | 全部 8 业务节点 | 只读审查 | `[]`（只读） |

## 2. 分节点技术规格

### 2.1 `turn-gate-and-session-reliability`（#1620 / #1621 / #1622 / #1458）

1. **普通会话回合末门检默认续推（`#1620`，按 `d1` 决策）**：
   - `src/session-mission.mjs`：`evaluateTurnGate` 不再将 `POLITE_CONTINUE_RE` 作为主线未完时的唯一触发器。
   - 保留既有全部安全前置跳过条件：`kind !== 'normal'`、`closed/closing/error/not-idle`、`workerSession`、`pendingPermissions > 0`、`pendingDecisions > 0`、`queueLength > 0`、`empty-reply`、`HARD_GATE_RES`、`mission-complete`。
   - 支持结构化端点状态识别；当 `mission.items` 仍有 `done !== true` 且 `mission.authorizedScope` 非空、且未命中任何硬停条件与已登记外部等待时，默认触发续推（覆盖陈述式收尾、分点列待办等所有非反问写法），保持 `MAX_GATE_AUTO_CONTINUES = 3` 上限。
2. **老会话续跑 rollout 自动迁入与错误透出（`#1621`）**：
   - `src/session-codex-home.mjs` / `src/scheduling-session.mjs`：resume 查找旧线程 rollout 时同步检索 `userCodexHome/sessions` 与 `userCodexHome/archived_sessions`，命中后按原相对路径（`YYYY/MM/DD/...`）原子复制到共享 `codex-home/sessions`（`0600`，已存在不覆盖）再启动。
   - `formatSessionOpenError` 保留 ACP `error.data.details`（脱敏拼接）。
   - `scripts/console-acp-worker.mjs` 识别 `no rollout found` 等确定性不可续接错误并转入不可续接分支，不再无限重试。
3. **压缩失败回执净化（`#1622`）**：
   - `scripts/console-acp-worker.mjs` 与 `src/plugins/billion-context/wiring.mjs`：累加助手正文与生成 run summary 前剥离 billion-context 注入的 `❌ [ACP] Compression FAILED...` 报错段，完整保留真实业务结论（若全轮无业务正文仅压缩失败则保留精简错误提示）。
4. **未开启分档不静默回退与 ACP 探测放宽（`#1458`，对齐 PR `#1496`）**：
   - `src/platform-models.mjs`：`enabled === false` 但已配置非 Codex 会话平台时返回明确中文提示并阻止静默回退内置 Codex ACP。
   - `scripts/probe-acp.mjs` 与 `src/acp-probe.mjs`：默认 ACP 握手上限放宽至 15000ms，内外层同步并保留子进程清理。

### 2.2 `worker-permission-fixes`（#1624 / #1618 / #1613 / #1487 / #1486）

全部收敛在 `src/session-permission.mjs`，不放松越界写与受保护分支直推红线：
1. **`#1624`**：`commandWriteBoundary` 对 `cd "$(pwd)"` 等命令替换切换目录后的 `2>/dev/null`、`1>/dev/null` 与纯只读命令不误判越界写入。
2. **`#1487`**：词法/重定向扫描跳过 heredoc 正文内容（`<<'EOF' ... EOF` / `<<EOF ... EOF`），仅校验头部真实重定向目标。
3. **`#1618`**：WorkBuddy 只读看图工具 `ViewImage`（`kind='other'`、无 shell command 且无工作区外路径）放行，越界路径仍拦截。
4. **`#1486`**：`DeferExecuteTool` 包装合法 MCP 工具（`mcp__<server>__<tool>` 且无 shell command）按普通会话 MCP 放行，非 MCP 保持拦截。
5. **`#1613`**：`analyzePush` 遇到 `git push [-u] origin HEAD` 时在可信工作区解析真实当前分支名，命中预授权前缀放行，指向 `main`/`master`/detached HEAD 或无法核实时 fail-closed 拦截。

### 2.3 `context-isolation-and-upgrade-paths`（#1538 / #1609）

1. **控制台侧跨项目待办卡片隔离（`#1538`）**：`src/scheduling-context.mjs` `snapshotLinesFrom` 按当前项目与会话 `lane` 严格过滤开放卡片，杜绝其他项目开放卡片混入当前会话资料快照（仓库外上游内核 `kernel/query.ts` 不在本仓越界修改）。
2. **启动路径对齐扩展与升级文档检查项（`#1609`）**：`src/rules-release-paths.mjs` 扩展覆盖 `rules[*].cwd` 与 `rules[*].prompt` 中的旧 release 绝对路径（保持 fail-closed、写前备份、审计日志、幂等）；`docs/install/playbook.md` 补齐「已有安装升级」路径核对检查项与命令。

### 2.4 `slot-refill-pr-parallel-and-edge-sweep`（第 15 项前半 · 收敛条件 F1–F8 / G1–G4）

1. **全链路交接耗时与巡检度量**：在 PR 巡检与容量状态链路记录「run 终态、被观测、后续事件入队、被领取」4 个时间戳以及单次巡检耗时与 Hub/GitHub 请求数，作为前后对比验收依据。
2. **存量事件型 PR 规则一次性幂等迁移与成对回滚（修正 F5 / G6）**：
   - 新增独立脚本 `scripts/migrate-pr-rule-parallel.mjs`：在状态锁内扫描存量事件型 `PR独立审阅*` / `PR返工*` 规则（含基础规则及对应分档副本），对缺 `parallel` 的条目一次性写入 `parallel: 2`（保留已有显式值，写前备份，幂等），支持 `--rollback` 成对清除基础与分档副本的 `parallel`。
   - 严守 `cron` 规则与单一 `subject` 规则不动；**不改** `src/rules.mjs` `saveRule` 留空清空语义，不随重存自动覆盖已回滚的规则。
3. **PR 审阅/返工事件边沿即时补位（修正 F1–F4 / G1–G4）**：
   - `src/hub-snapshot.mjs` 快照落盘后的 listener 只置边沿触发标记、绝不等待巡检完成（杜绝 F2 与 `precomputing` 循环死锁）。
   - 仅响应**已追踪 PR** 的审阅/返工**全终态**（`done` / `failed` / `canceled`，保证失败或取消也能及时释放占位，修正 F3），合并同批边沿并设最小防抖间隔（防止 G3 放大全量巡检）。
   - 在回调外以子进程单飞执行现有 `scripts/pr-review-sweep.mjs`，启动时补扫一次防止重启期间漏边沿；`scripts/pr-review-sweep.mjs` 撞锁时返回机器可读“锁忙”退出/结果码（不再静默以 0 退出导致父进程误以为已执行，修正 G4），父进程保留标记自动重试。
   - **首版强制保留 `*/5` 定时巡检规则作兜底，不做空载短路**（严守 G1/G2，杜绝查 PR 失败重试丢失、已合并唤醒投递失败漏重试与接线契约冲突）。
4. **空槽归因防单原因遮蔽（修正 F8）**：`src/capacity-status.mjs` 保留既有 `emptySlotReason` 字段向后兼容，新增并列原因计数 `reasonCounts`；仅当连续两次快照均命中可派却空闲时标异常，不因未复算额度/fallback 而误报。

### 2.5 `artifact-labels-api-and-ui`（#1614，表面：`artifact-labels`）

1. **双来源中文标签数据契约（按 `d2` 决策）**：`src/artifacts.mjs` 新增 `inferDefaultArtifactLabel(entry)` 兜底生成简短中文类型标签（文档/网页预览/PDF 文档/图片/视频/安装包/压缩包/办公文档/文件），`resolveSessionArtifacts` 优先返回显式 `label` 并统一兜底补齐；`src/server.mjs` 新增受控接口 `POST /api/scheduling-sessions/:id/artifacts/register`（严格复用 Origin/头/3 层工作区路径边界与纯文本 32 字长度限制）。
2. **跨端界面展示**：`public/views.mjs`、`public/styles.css`、`public/harmony-session.css` 与 `mobile/app/www/pages/artifacts.mjs` 统一展示 `file.label` 中文小标签，桌面与 390×844 窄屏自适应不溢出。
3. **设计证据脚本**：新增 `test/post-263-design-evidence.mjs` 采集 `artifact-labels` 双视口真实界面证据。

### 2.6 `session-create-and-harmony-dag-ui`（#1626 + 鸿蒙 DAG 去重，表面：`session-create-dialog`、`harmony-dag-capacity`）

1. **新建/替换会话错误边界与不确定态自动核对（`#1626`）**：`public/app.mjs` 冲突文案改为「已有未关闭的（含空闲 / 初始化中 / 出错）」；拆分创建请求与关窗/刷新错误边界；遇到 `SESSION_CREATE_UNCERTAIN` / `REQUEST_TIMEOUT` / 502 先强制刷新列表核对，查到即自动关窗切入新会话，未查到展示中性核对提示；鸿蒙端 `NomotoSchemeHandler.ets` 与 `HarmonyTunnelClient.ets` 补齐 `POST /api/scheduling-sessions` 的 `SESSION_CREATE_UNCERTAIN` 识别并将超时放宽至 30 秒。
2. **鸿蒙版 DAG 页去除重复「调度状态」面板**：`public/harmony-dag.css` 在 `html[data-shell="harmony"] #view-dag #dag-capacity-status{display:none!important}` 隐藏鸿蒙 DAG 页签重复卡片，保留鸿蒙「总览」页 `#capacity-status` 及普通网页版 `#dag-capacity-status`。
3. **扩展设计证据脚本**：在 `test/post-263-design-evidence.mjs` 补齐 `session-create-dialog` 与 `harmony-dag-capacity` 真实页面截图与断言。

### 2.7 `dag-immediate-wake-and-idle-backoff`（第 15 项后半 · 收敛条件 G5 / G6）

1. **DAG 全入口合并即时唤醒**：在 `src/server.mjs`（`create`/`cancel`/`revive`）、`src/mobile-write.mjs` 对应移动端入口以及 `src/dag-stall.mjs` 自动复活处调用控制器合并唤醒，同批多次唤醒去重不放大全根扫描与远端刷新（G6）。
2. **外部补丁合入定向核对（修正 G5）**：PR 巡检核实 `MERGED` 后，按仓库与 PR 号匹配活跃等待补丁，向控制器发出一次性定向核对信号；信号在控制器 tick 内部安全消费（绝不由外部进程直接改写 `checkedAt` 避免被 `persist()` 覆盖），核对仍严格校验 `reviewedHeadSha` 与主干合入后再解除等待，不绕过校验直接复活节点。
3. **空载安全退避（修正 G6）**：`src/dag-runtime.mjs` 仅在同时确认「无活跃根链、无待对账投递回执、无终态收尾及报告重试待办」时，才拉长轮询间隔减少空转；任意上述事件或入口唤醒到达立即切回即时执行。

### 2.8 `direct-session-today-usage`（第 16 项 · 按 `d4` + `d5` 已批准决策）

1. **直连会话轮次标识与安全脱敏（`d4`）**：
   - `src/scheduling-session.mjs`（`#settleObservedUsage`）与 `src/provider-usage.mjs` 为直连会话（`role === 'session'`，`kind === 'normal'` / `'design'`）写入稳定 `turnId` 与 `sessionKind`；保持 `usage-requests.jsonl` 脱敏不变量（零提示词/正文/密钥/个人绝对路径），项目归属在结算读取时通过 `sessionId` 关联内存会话或 `console-sessions/<sessionId>.json` 并经 `normalizeProjectRoot` 归一化。
2. **彻底清除无模型脚本误报（`d5-1`）**：
   - `src/usage-settlement.mjs` 与 `src/project-usage.mjs` 按执行者类型（`use === 'command'` 及 `pr-review-sweep`、`supervisor-scan`、`quota-scan`、`detour-verify`、`pr-dispatch-router-*`、`opt-chain-sweep`、`sched-action` 等无模型内置脚本）自动标记 `usageNoModel = true`，绝不计入 `missingCostRounds` 或「未取到/未上报」。
3. **全平台 Token 采集修通与旁车按 `runId` 反补（`d5-2`）**：
   - 修通 `scripts/hub-acp-worker.mjs`、`src/hub-acp-usage.mjs`、`src/provider-usage.mjs` 对 WorkBuddy、Claude、Antigravity、Codex 及 `opt-chain-stage-*` 通道的多源 Token 采集与回填，修正 Claude 多条 SDK 消息与累计配额对账误判 `mismatch`；
   - `src/usage-settlement.mjs` 在 Hub run 缺少 `usage` 时，按 `runId` 精确从 `usage-requests.jsonl` 反补真实 Token（仅补 Token 与状态，绝不伪造费用）。
4. **统一今日结算融合与套餐口径固化（`d4` + `d5-3`）**：
   - `src/usage-settlement.mjs` 读取当日（同结算时区）`role === 'session'` 直连会话记录，按 `(sessionId, turnId)` 合并同轮多条请求并严格排除 `role === 'hub'` / `'worker'` 与含 `runId` 记录（绝不双算），将轮次（`doneToday`）、Token（`input + output`）与实报费用统一并入总览与按项目今日统计；
   - 严格按 `d5` 口径：`src/official-cost.mjs` 与结算层对包月套餐轮次仅统计 Token 并归类为 `billing.subscription`（「套餐内」），**不做官价折算**（不生成套餐轮次的 `officialCost`）；按量实报费用如实累加；仅真正未产生任何回复即异常中断的模型轮次如实留痕。
5. **零界面版式改动**：`src/server.mjs` 透传至 `/api/state` 与 `/api/project-usage`，四端直接生效。

### 2.9 `integration-review`（只读整合审阅）

- 全量独立只读审查全部 8 个业务节点的 PR、回归与反例测试、安全底线、设计基线 3 处表面证据、空槽补位/消空转 5 步收敛条件、直连会话今日统计去重，以及无模型脚本零误报、全平台 Token 旁车反补与包月套餐「套餐内」不做官价折算口径。
- 运行 `npm test`、`npm run test:browser`、`npm --prefix desktop test`，确认 P0–P2 清零，并核实 `#1381`/`#1499` 既有修复关单依据。

## 3. 已知权衡与安全底线

- `shortcut:` `inferDefaultArtifactLabel` 基于扩展名与路径词无模型确定性推导，精细业务用途由显式登记 `label` 承载。
- `shortcut:` 首版保留 `*/5` PR 巡检兜底且不做空载短路，观测延迟目标定为「快照观测 ≤30 秒 + 单次巡检耗时」，彻底压减定时轮次留待后续独立重试队列闭环。
- 所有测试与设计证据采集使用临时目录与假 Hub，绝不触碰真实规则、真实模型或线上服务；鸿蒙端 `.ets` 改动未实机编译验证部分在审阅报告中如实标注。
