# 技术规格 Spec：2.6.3 升级后紧急修复与体验回归迭代

- **状态**：已确认（2027-01-01）
- **Plan ID**：`2027-01-01-post-263-regression-fix`
- **Epic Issue**：[#1631](https://github.com/halfmoon82/multiagent-autoloop/issues/1631)
- **对应 PRD**：[2027-01-01-post-263-regression-fix-prd.md](./2027-01-01-post-263-regression-fix-prd.md)
- **执行计划**：[docs/dag-plans/2027-01-01-post-263-regression-fix.json](./dag-plans/2027-01-01-post-263-regression-fix.json)

## 1. 节点拓扑与写范围隔离

遵循最小完备与高内聚原则，拆分为 **5 个业务节点 + 1 个只读整合审阅节点**：

| 波次 | 节点 ID | Issue | 依赖 | UI 表面 | 核心写范围 |
| --- | --- | --- | --- | --- | --- |
| wave-0 | `turn-gate-and-session-reliability` | #1632 | 无 | 非 UI | `src/session-mission.mjs`, `src/session-codex-home.mjs`, `src/scheduling-session.mjs`, `src/platform-models.mjs`, `src/acp-probe.mjs`, `scripts/probe-acp.mjs`, `scripts/console-acp-worker.mjs`, `src/plugins/billion-context/wiring.mjs` + 对应单测 |
| wave-0 | `worker-permission-fixes` | #1633 | 无 | 非 UI | `src/session-permission.mjs`, `test/session-permission.test.mjs` |
| wave-0 | `context-isolation-and-upgrade-paths` | #1634 | 无 | 非 UI | `src/scheduling-context.mjs`, `src/rules-release-paths.mjs`, `docs/install/playbook.md` + 对应单测 |
| wave-1 | `artifact-labels-api-and-ui` | #1635 | `turn-gate-and-session-reliability` | `artifact-labels` | `src/artifacts.mjs`, `src/server.mjs`, `public/views.mjs`, `public/styles.css`, `public/harmony-session.css`, `mobile/app/www/pages/artifacts.mjs`, `test/artifacts.test.mjs`, `test/browser-artifacts.spec.mjs`, `test/post-263-design-evidence.mjs` |
| wave-1 | `session-create-and-harmony-dag-ui` | #1636 | `artifact-labels-api-and-ui` | `session-create-dialog`, `harmony-dag-capacity` | `public/app.mjs`, `public/harmony-dag.css`, `harmony/entry/src/main/ets/NomotoSchemeHandler.ets`, `harmony/entry/src/main/ets/HarmonyTunnelClient.ets`, `test/browser-session-create.spec.mjs`, `test/harmony-shell-contract.test.mjs`, `test/browser-dag.spec.mjs`, `test/post-263-design-evidence.mjs` |
| wave-2 | `integration-review` | #1637 | 全部 5 业务节点 | 只读审查 | `[]`（只读） |

## 2. 分节点技术规格

### 2.1 `turn-gate-and-session-reliability`（#1620 / #1621 / #1622 / #1458）

1. **普通会话回合末门检默认续推（`#1620`，按 `d1` 决策）**：
   - `src/session-mission.mjs`：`evaluateTurnGate` 不再将 `POLITE_CONTINUE_RE` 作为主线未完时的唯一触发器。
   - 保留既有全部安全前置跳过条件：`kind !== 'normal'`、`closed/closing/error/not-idle`、`workerSession`、`pendingPermissions > 0`、`pendingDecisions > 0`、`queueLength > 0`、`empty-reply`、`HARD_GATE_RES`、`mission-complete`。
   - 新增结构化端点状态支持（例如识别助手显式声明等待外部且有真实登记、或等待主人硬决策）；当 `mission.items` 仍有 `done !== true` 且 `mission.authorizedScope` 非空、且未命中上述任何硬停条件与已登记外部等待时，**默认触发续推**（覆盖陈述式收尾、分点列待办等所有非反问写法），并继续遵守 `MAX_GATE_AUTO_CONTINUES = 3` 上限防空转。
   - `WAIT_REPLY_RE` 无外部回传登记时的 A 类空口等待提醒保持不变。
2. **老会话续跑 rollout 自动迁入与错误透出（`#1621`）**：
   - `src/session-codex-home.mjs` / `src/scheduling-session.mjs`：resume 查找旧线程 rollout 时，除 `codex-home/model-*` 外同步检索 `userCodexHome/sessions` 与 `userCodexHome/archived_sessions`；命中目标线程 rollout 时按原相对路径（`YYYY/MM/DD/...`）原子复制到共享 `codex-home/sessions`（若已存在则不覆盖、权限 `0600`）后再启动。
   - `formatSessionOpenError` 保留 ACP JSON-RPC 错误的 `error.data.details`（脱敏后拼入错误文本），不再只剩笼统 `Internal error`。
   - `scripts/console-acp-worker.mjs` 识别 `no rollout found` / 透出后的不可续接错误，走不可续接/冷交接路径，不再无限按临时失败重试。
3. **压缩失败回执净化（`#1622`）**：
   - `scripts/console-acp-worker.mjs` 与 `src/plugins/billion-context/wiring.mjs`：累加助手正文及生成 run summary 前，剥离/隔离 billion-context 注入的 `❌ [ACP] Compression FAILED...` 错误回执段，确保 `runs.summary` 与会话展示保留真实助手业务结论（若整轮仅含压缩失败且无正文则保留精简错误提示，不静默变空）。
4. **未开启分档不静默回退与 ACP 探测放宽（`#1458`，对齐 PR `#1496`）**：
   - `src/platform-models.mjs`：当 `enabled === false` 但已配置非 Codex 会话平台时，不再静默回退内置 Codex ACP，而是返回明确可操作的中文提示引导开启或显式选择平台；未配置或显式指定平台的行为保持不变。
   - `scripts/probe-acp.mjs` 与 `src/acp-probe.mjs`：默认 ACP 握手超时上限从 5000ms 放宽至 15000ms，内外层超时同步并保持子进程清理。

### 2.2 `worker-permission-fixes`（#1624 / #1618 / #1613 / #1487 / #1486）

全部收敛在 `src/session-permission.mjs`，不放松任何越界写与受保护分支直推红线：
1. **`#1624`**：`commandWriteBoundary` 在识别 `cd "$(pwd)"` 或命令替换切换目录后，仅对实际写入/修改目标做越界 ask；像 `2>/dev/null`、`1>/dev/null` 这类无害空设备重定向与纯只读命令不因 `directoryChanged` 被误判越界写入。
2. **`#1487`**：词法/重定向扫描跳过 heredoc 正文内容（`<<'EOF' ... EOF` / `<<EOF ... EOF`），仅对 heredoc 头部真实重定向目标（如 `cat > .tmp/run.sh`）做工作区边界校验。
3. **`#1618`**：WorkBuddy 的只读看图工具（`kind='other'`, `title='ViewImage'`, 无 shell command）在无越界路径参数时按只读安全操作放行；带工作区外绝对路径参数仍拦截。
4. **`#1486`**：`title='DeferExecuteTool'` 且 `rawInput.toolName` 为合法 MCP 工具名（如 `mcp__<server>__<tool>`）且无 shell command 时，按普通会话 MCP 工具规则放行；非 MCP 或含危险参数保持原拦截。
5. **`#1613`**：`analyzePush` 遇到 `git push [-u] origin HEAD`（未显式写目标分支名或写 `HEAD`）时，在可信工作区解析当前分支名（`HEAD` 指向的真实分支）；若真实分支命中预授权前缀（`feature|feat|fix|hotfix|chore|docs|refactor|test|perf|ci|build|rework/...`）则放行；若指向 `main`/`master`/detached HEAD 或无法核实则 fail-closed 拦截。

### 2.3 `context-isolation-and-upgrade-paths`（#1538 / #1609）

1. **控制台侧跨项目待办卡片隔离（`#1538`）**：
   - `src/scheduling-context.mjs` 的 `snapshotLinesFrom` 增加会话 `lane` / `subject` 与 `project` 过滤参数：对于绑定了 `lane`（如 `scheduling:<sessionId>`）的开放卡片，仅保留属于当前会话或当前项目规则的卡片，绝不把其他项目/其他调度会话的开放卡片写入本会话资料快照。
   - **边界说明**：外部运行目录的 Autoloop 上游内核 `kernel/query.ts` 不属于本仓库，不在本节点越界修改。
2. **启动路径对齐扩展与升级文档检查项（`#1609`）**：
   - `src/rules-release-paths.mjs` 在既有 `agents[*]` 路径对齐基础上，扩展覆盖 `rules[*].cwd` 与 `rules[*].prompt` 内指向 `.../releases/multiagent-autoloop-<版本>/...` 的绝对路径；保持 fail-closed（目标路径不存在不改写）、原子落盘前备份与审计日志、幂等。
   - `docs/install/playbook.md` 的「已有安装升级」补齐「升级后核对 `rules.json` 中内置代理与规则路径已指向当前 release」检查项与只读核对命令。

### 2.4 `artifact-labels-api-and-ui`（#1614，表面：`artifact-labels`）

1. **双来源中文标签数据契约（按 `d2` 已批准决策）**：
   - `src/artifacts.mjs` 新增纯函数 `inferDefaultArtifactLabel(entry)`：当产物无显式 `label` 时，按扩展名与路径语义返回稳定简短中文标签（如 `.md/.markdown` → `文档`、`.html/.htm` → `网页预览`、`.pdf` → `PDF 文档`、`.png/.jpg/.jpeg/.gif/.webp` → `图片`、`.mp4/.webm/.mov/.m4v` → `视频`、`.apk/.hap/.dmg/.ipa` → `安装包`、`.zip/.tgz` → `压缩包`、`.xlsx/.docx/.pptx` → `办公文档`、其余 → `文件`）。
   - `resolveSessionArtifacts` 对每条返回产物补齐 `label`（显式 `label` 优先，其次 `dag-final-report` 默认 `DAG 终态交付报告`，再兜底 `inferDefaultArtifactLabel`）。
   - `src/server.mjs` 新增受控接口 `POST /api/scheduling-sessions/:id/artifacts/register`（严格复用现有本地 Origin / 自定义头 / 路径安全边界与 `registerSessionArtifact` 校验，仅允许登记该会话工作区内合法文件与不超过 32 字的纯文本中文 `label`），供普通会话助手显式标注用途。
2. **跨端界面展示**：
   - `public/views.mjs`、`public/styles.css`、`public/harmony-session.css`：产物行渲染统一展示 `file.label` 中文小标签，桌面端与 390×844 窄屏不溢出不挤按钮。
   - `mobile/app/www/pages/artifacts.mjs`：同步展示服务端下发的 `file.label` 中文标签，保持四端同源一致。
3. **设计证据脚本**：新增 `test/post-263-design-evidence.mjs` 采集 `artifact-labels` 在 `1440x900` 与 `390x844` 的真实控制台截图与断言，对接 `docs/design/2027-01-01-post-263-regression-fix/verifier.mjs`。

### 2.5 `session-create-and-harmony-dag-ui`（#1626 + 鸿蒙 DAG 去重，表面：`session-create-dialog`、`harmony-dag-capacity`）

1. **新建/替换会话错误边界与不确定态自动核对（`#1626`）**：
   - `public/app.mjs`：
     - 冲突提示文案改为「项目 ... 已有未关闭的<类型>（<id>，含空闲 / 初始化中 / 出错）...」。
     - 拆分 `POST /api/scheduling-sessions` 与后续 `setOuterPane` / `closeNewSession` / `refresh` 错误边界：创建请求一旦返回成功，即使后续刷新报错仍关闭弹窗并提示「会话已创建，列表刷新失败请下拉刷新」，绝不误报「新会话没建成」。
     - 遇到 `SESSION_CREATE_UNCERTAIN` / `REQUEST_TIMEOUT` / 502 时，先强制拉取一次最新会话列表，按同项目 + 同类型 + 创建时间晚于点击前核对；若已存在则关闭弹窗并选中新会话，不存在再展示中性提示「创建结果暂未确认，已自动刷新列表核对，请先核实再重试」。
   - `harmony/entry/src/main/ets/NomotoSchemeHandler.ets` 与 `HarmonyTunnelClient.ets`：为 `POST /api/scheduling-sessions` 补齐 `SESSION_CREATE_UNCERTAIN` 识别（对齐 `desktop/src/device-view.mjs`），并将新建会话请求超时放宽至 30 秒。
2. **鸿蒙版 DAG 页去除重复「调度状态」面板**：
   - `public/harmony-dag.css`：在 `html[data-shell="harmony"] #view-dag #dag-capacity-status{display:none!important}` 隐藏鸿蒙 DAG 标签页内重复的调度状态卡片，保留鸿蒙「总览」页 `#capacity-status` 及普通网页版 `#dag-capacity-status`（不破坏 `test/browser-dag.spec.mjs` 既有网页版断言）。
3. **扩展设计证据脚本**：在 `test/post-263-design-evidence.mjs` 补齐 `session-create-dialog`（`1440x900` / `390x844`）与 `harmony-dag-capacity`（`390x844`）的真实页面截图与断言。

### 2.6 `integration-review`（只读整合审阅）

- 全量复核 5 个业务节点的 PR 与回归证据、权限与跨项目安全底线、设计稿三处表面一致性。
- 执行：`npm test`、`npm run test:browser`、`npm --prefix desktop test`。
- 核对 `#1381` 与 `#1499` 在主线已有完整修复与测试覆盖，给出关单确认。

## 3. 已知权衡与安全底线

- `shortcut:` `inferDefaultArtifactLabel` 基于文件扩展名与常见路径词映射，保持无模型、零延迟、确定性；精细业务用途由显式登记 `label` 承载。
- 所有 `test/` 与设计证据采集必须使用临时目录与假 Hub，绝不调用真实模型或触碰本机真实规则与服务。
- 鸿蒙端 `.ets` 改动在本机无真机构建时通过契约测试验证，真机实测结果须在审阅报告中如实标注。
