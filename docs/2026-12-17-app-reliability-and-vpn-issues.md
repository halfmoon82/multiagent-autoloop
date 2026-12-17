# NoMoTo 客户端待办闭环、应用级 VPN、100 倍破框重塑及远端开放 Issue 全量扫描分流清单

状态：已确认并落盘（2026-12-17，主人在界面确认计划放行落盘，已完成远端仓库 `halfmoon82/multiagent-autoloop` 全量 47 项开放 Issue 扫描分流与 GitHub Epic / 8 个节点子 Issue 登记）。

- 配套 PRD：`docs/2026-12-17-app-reliability-and-vpn-prd.md`
- 配套 Spec：`docs/2026-12-17-app-reliability-and-vpn-spec.md`
- 唯一采用的可交互设计基线：`docs/2026-12-17-app-reliability-and-vpn-design.html`
- **GitHub Epic**：[#1148](https://github.com/halfmoon82/multiagent-autoloop/issues/1148)
- **目标原生 DAG 计划**：`docs/dag-plans/2026-12-17-app-reliability-and-vpn.json`（`status: "confirmed"`，已登记子单 #1149–#1156）

---

## 1. 本计划 8 节点并行 DAG 与新纳入开放 Issue 映射（Wave 1 五路零重叠并发）

| 波次 | 节点 ID | 子事项（放行后回写） | 纳入修复的远端开放 Issue | 依赖节点 | 设计面 / Playbook 要求 |
| --- | --- | --- | --- | --- | --- |
| **Wave 1** | `inline-prompt-card-gate-and-delegate` | [#1149](https://github.com/halfmoon82/multiagent-autoloop/issues/1149) | 主人本轮提出（页内输入清零 `prompt` + 控制面卡退回 + 质量硬门槛） | 无 | `inline-dialog-and-card-return` |
| **Wave 1** | `mobile-input-voice-and-keepalive` | [#1150](https://github.com/halfmoon82/multiagent-autoloop/issues/1150) | 主人本轮提出（手机待办语音/焦点钉住 + 草稿保活 + 断网非阻塞横幅） | 无 | `mobile-input-voice-and-keepalive` |
| **Wave 1** | `vpn-service-and-host-pairing` | [#1151](https://github.com/halfmoon82/multiagent-autoloop/issues/1151) | 主人本轮拍板（轻量云官方应用级 VPN 服务端 + 同 Wi-Fi 6 位加密码 + 三码单次消费） | 无 | 纯后端与独立服务包 |
| **Wave 1** | `dag-revive-mirror-and-patchwait` | [#1152](https://github.com/halfmoon82/multiagent-autoloop/issues/1152) | **`#1125`**、**`#1128`**、**`#1139`** | 无 | 纯后端编排内核（无 UI 改动） |
| **Wave 1** | `design-dispatch-reliability-and-acp-flake` | [#1153](https://github.com/halfmoon82/multiagent-autoloop/issues/1153) | **`#1146`**、**`#1147`**、**`#1136`**（假 ACP 握手超时） | 无 | 纯后端会话派发与测试基建（无 UI 改动） |
| **Wave 2** | `vpn-client-bind-ui-and-playbook` | [#1154](https://github.com/halfmoon82/multiagent-autoloop/issues/1154) | 主人本轮拍板（三合一绑定界面 + 手机/Mac 内嵌通道桥 + Playbook） | Wave 1 前 3 节点 | `official-app-vpn-connect` + 更新 `docs/install/playbook.md` |
| **Wave 3** | `hundred-x-challenge-and-leap-audit` | [#1155](https://github.com/halfmoon82/multiagent-autoloop/issues/1155) | 主人本轮拍板（100 倍破框双轨挑战 + 量级跃迁可勾选体检卡）+ **`#1146`/`#1147`**（顶栏派发状态/补投 UI）+ **`#1136`**（浏览器体检 2 秒超时） | `design-dispatch-reliability-and-acp-flake`、`vpn-client-bind-ui-and-playbook` | `hundred-x-challenge-and-card-gate` + 更新 `SKILL.md` |
| **Wave 4** | `integration-review` | [#1156](https://github.com/halfmoon82/multiagent-autoloop/issues/1156) | 只读整合审阅 + 复核下方 17 项已合入历史旧单证据供关单 | 上述全部 7 项 | `integration_review: true`（`files: []`） |

---

## 2. 本次新纳入代码修复的 6 项近期开放 Issue 逐单闭环说明（2026-12-16 晚 ~ 2026-12-17 上午新开）

| 单号 | 登记时间 | 问题摘要 | 归属 DAG 节点 | 根因修复与验收标准 |
| --- | --- | --- | --- | --- |
| **`#1147`** | 2026-12-17 11:32 | 设计会话派发：先建链后投递、投给已关闭会话、新调度会话不落盘、派发记录缺失（DAG 在跑但界面报失败） | `design-dispatch-reliability-and-acp-flake` + `hundred-x-challenge-and-leap-audit` | 候选调度会话严格过滤 `.hub.json` `closed: true` 与 `endStatus === 'closed'`；新 Hub 会话先写主存档 `<id>.json` 再投递；建链后立即持久化 `design-dispatches.json`（含 `planId/runId/targetSessionId`），投递失败支持幂等补投口令而不重复建第二条 DAG。 |
| **`#1146`** | 2026-12-17 11:19 | 设计会话落盘后派发按钮常灰：计划文件缺 `status: "confirmed"` 提示词从未要求，且多份计划时反向选中最旧那份 | `design-dispatch-reliability-and-acp-flake` + `hundred-x-challenge-and-leap-audit` | `PRD_GUIDE_PROMPT` 与放行通知显式要求 `"status": "confirmed"` 与 `integration-review`；修复 `inferDesignPlanId` 倒序遍历 bug 改为新→旧优先匹配，对已 `planApproved` 且通过 `loadNativePlan` 预检的非草稿计划兼容点亮，并在顶栏显示目标 `planId`。 |
| **`#1139`** | 2026-12-16 23:12 | `integration-review` 补丁等待（`patchWait`）零登记时无到期时间，仅靠 1 小时静默兜底才叫醒调度会话 | `dag-revive-mirror-and-patchwait` | `parkWaiting` 记录 `anchorMainSha` 与 5 分钟无登记宽限期；`reviewWaiting` 检测到 `main` 已前推且无未结登记补丁时自动复活重审，满 5 分钟既无登记又无主干推进时由 `dag-stall` 立即唤醒调度会话。 |
| **`#1136`** | 2026-12-16 22:30 | CI 偶发红：`approvePlan` 假 ACP 等待超时与源码体检浏览器 2 秒响应等待超时 | `design-dispatch-reliability-and-acp-flake` + `hundred-x-challenge-and-leap-audit` | 移除 `test/fake-acp.mjs` / `session-approve-plan.test.mjs` 与 `test/browser-challenge-audit.spec.mjs` 中的 2 秒硬编码脆弱窗口，改用确定性就绪信号 + CI 安全超时（`>= 10s`），连续 10 轮运行零假红。 |
| **`#1128`** | 2026-12-16 20:24 | DAG `revive` 待办在控制器 `tick` 中被旧快照覆盖丢失（三次复活均未生效） | `dag-revive-mirror-and-patchwait` | `reviveNode` / `registerPatch` 串行纳入每运行目录 `tick` 互斥锁，且 `persist()` 落盘前合并磁盘上更新的 `todo` / `waiting.patches`，配 `tick` 执行中途并发 `revive` 回归测试。 |
| **`#1125`** | 2026-12-16 19:55 | DAG 复活重派不吸收链外主干修复：镜像 `main` 只在链内合并后前推 | `dag-revive-mirror-and-patchwait` | `dev` 与 `integration-review` 节点 `reattempt`/`revive` 准备 worktree 前显式刷新远端最新 `origin/main` 前推 owned mirror（`review` 代码审阅节点保持锁定 PR head 不变）。 |

---

## 3. 其余 41 项远端开放单据的清晰边界分类（零漏扫、零越界重做）

1. **代码已在 `v2.1.0–v2.3.0` 合并上线、仅待终验核对关单的 17 项本仓历史旧单（零重复编码，由本期 `integration-review` 一并复核主干证据供关单）**：
   - `#1005`、`#1004`、`#972`、`#969`、`#919`、`#877`、`#865`、`#864`、`#860`、`#859`、`#858`、`#857`、`#824`、`#813`、`#811`、`#749`、`#447`（逐单已合并 PR 证据与 `docs/2026-12-16-mac-notify-and-reliability-issues.md` 完全一致；另昨日计划 `#1101–#1106` 的 5 个业务 PR `#1134/#1138/#1140/#1142/#1143` 已在 `v2.3.1` 合入主干）。
2. **主人于 2026-12-07 拍板暂放的独立 Epic（10 单，维持暂放状态，本期 `vpn-service/` 已预留同机隔离合住架构）**：
   - `#642`（Epic：发行方集中推送服务）及子单 `#634`、`#635`、`#636`、`#637`、`#638`、`#639`、`#640`、`#641`、`#776`。
3. **外部独立项目工作区单据（14 单，代码不在本控制面仓库，按 `AGENTS.md §1` 严格保持工作区隔离，不混入本仓 DAG）**：
   - `AI视频工作区` Google Flow CLI（6 单）：`#1141`、`#1121`、`#1118`、`#1117`、`#1116`、`#1115`；
   - `AI视频工作区` / 独立仓 `OpenMontage` 竖版宣传片（8 单）：`#1025`、`#1024`、`#1023`、`#1022`、`#1021`、`#1020`、`#1019`、`#1018`。
