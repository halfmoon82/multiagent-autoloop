# NoMoTo 调度可靠性、既有界面费用抓准、双端发布与通知类型标识工单拆解（Issues）

**状态**　2026-12-11 已确认（对应 [PRD](2026-12-11-nomoto-scheduling-reliability-prd.md) · [Spec](2026-12-11-nomoto-scheduling-reliability-spec.md)）

---

## 1. Epic 与既有开放工单归并关系

- **本迭代总括 Epic**：[#877 Epic：NoMoTo 调度可靠性、既有文案费用抓准、全宽横滑工作台与双端发布迭代（R1–R10）](https://github.com/halfmoon82/multiagent-autoloop/issues/877)（统领三条原生 DAG 共 13 个节点子 Issue [#878](https://github.com/halfmoon82/multiagent-autoloop/issues/878)–[#890](https://github.com/halfmoon82/multiagent-autoloop/issues/890)，关联并闭环既有开放工单 [#858](https://github.com/halfmoon82/multiagent-autoloop/issues/858)、[#860](https://github.com/halfmoon82/multiagent-autoloop/issues/860)、[#813](https://github.com/halfmoon82/multiagent-autoloop/issues/813)、[#857](https://github.com/halfmoon82/multiagent-autoloop/issues/857)、[#859](https://github.com/halfmoon82/multiagent-autoloop/issues/859)、[#864](https://github.com/halfmoon82/multiagent-autoloop/issues/864)、[#865](https://github.com/halfmoon82/multiagent-autoloop/issues/865)、[#862](https://github.com/halfmoon82/multiagent-autoloop/issues/862)）。
- **单项目单活跃 DAG 推进顺序**：控制面 `createDagService` 限制同一项目同时最多 1 条活跃 DAG（单条 DAG 内最多 5 路并行 worktree）。调度侧按 **`DAG 1 → DAG 2 → DAG 3`** 顺序依次建链推进，使 DAG 2、DAG 3 直接复用并实证验收 DAG 1 交付的口令建链、后台自愈与原 run 整合审阅闭环。

---

## 2. 三条原生 DAG 节点清单与验收映射

### DAG 1：`2026-12-11-nomoto-scheduling-reliability`（调度闭环、挑战隔离、通知标识与全宽横滑工作台 · R1–R5, R9, R10）
计划文件：[docs/dag-plans/2026-12-11-nomoto-scheduling-reliability.json](dag-plans/2026-12-11-nomoto-scheduling-reliability.json)
UI 设计基线：`docs/design/2026-12-11-scheduling-reliability/design-manifest.json` & `design-approval.json`

| 子 Issue | 节点 ID | 波次 / 依赖 | 覆盖范围与既有工单 | 关键验收标准 |
| --- | --- | --- | --- | --- |
| [#878](https://github.com/halfmoon82/multiagent-autoloop/issues/878) | `passphrase-and-dispatch-guard` | Wave 1（无前置） | R1（#858）、R2 预防（#860） | 绑定项目的调度会话输入有效口令自动完成预检并幂等建唯一根 run，同范围零重复授权卡；首派/答卡/退卡/重派/续接双阶段校验业务项目根与隔离 worktree。 |
| [#879](https://github.com/halfmoon82/multiagent-autoloop/issues/879) | `in-dag-rework-merge` | Wave 1（无前置） | R3（#857，吸收草稿 #866） | 上游业务节点保持 `accepted` 吸收态；普通同提交等 CI 与补丁等待解耦；`patchWait` 两阶段 `patches[]` 登记 1..N 张隔离修复 PR 并绑定调度会话走审阅链，全部按受审 SHA 合入后在原 run 复审收口。 |
| [#880](https://github.com/halfmoon82/multiagent-autoloop/issues/880) | `card-routing-and-reply-badge` | Wave 1（无前置，UI：`session-reply-kind-badge`） | R4（#859）、R9 | 正式环境持久启用 `active` 工程卡路由且六类人工门禁误退回为 0；新会话回复通知固定携带 `【普通】` / `【设计】` / `【调度】` 小标题，保持脱敏与 4096B 截断。 |
| [#881](https://github.com/halfmoon82/multiagent-autoloop/issues/881) | `session-fullwidth-and-mobile-swipe` | Wave 1（无前置，UI：`session-fullwidth-collapsible-layout`） | R10 | 网页与 Mac 端解除 `1240px` 限宽占满横向全屏，最左侧会话管理栏可像插件一样自由收起并持久记忆；手机 App 端一旦有已启用带面板插件即在会话页开启「对话 ↔ 插件面板」左右滑动切换（配顶部双页指示胶囊防画板沙箱吞手势，保留草稿与软键盘定高）。 |
| [#882](https://github.com/halfmoon82/multiagent-autoloop/issues/882) | `hub-self-heal-and-opt-isolation` | Wave 2（依赖 `passphrase-and-dispatch-guard`） | R2 自愈与挑战隔离（#813, #865） | 关闭会话后 Hub 后台零模型/短轮自愈并核查动作轮 `ok:false` 真实返回；启动挑战/体检自动恢复暂停的 `优化编排巡检`；挑战只读基线与同仓实现会话交产物物理隔离，中断重跑按已落盘 `.result.json` 断点续棒；单棒工具被拒无结论时同会话追问，仍失败立即换平台重跑同一棒，不再静默空等 30 分钟。 |
| [#883](https://github.com/halfmoon82/multiagent-autoloop/issues/883) | `final-report-delivery` | Wave 2（依赖 `passphrase-and-dispatch-guard`, `in-dag-rework-merge`，UI：`dag-final-report-view`） | R5（#864） | DAG 到达终态幂等生成完整报告，经显式会话产物登记挂入调度会话「产物」页（含自愈原因/动作/结果与交付物 `.sha256`），通知直达、中断可补投。 |
| [#884](https://github.com/halfmoon82/multiagent-autoloop/issues/884) | `integration-review` | Wave 3（只读，依赖全部 6 个业务节点） | DAG 1 整链整合总审（#865） | `files` 为空，只读复核 R1–R5、R9、R10 跨模块接线并实跑 `npm test`、`npm run test:browser`、`npm --prefix desktop test` 全绿。 |

---

### DAG 2：`2026-12-11-nomoto-usage-accuracy`（既有界面费用与 Token 精准抓取 · R6 · #862）
计划文件：[docs/dag-plans/2026-12-11-nomoto-usage-accuracy.json](dag-plans/2026-12-11-nomoto-usage-accuracy.json)
UI 设计基线：无（纯后端与结算精度计划，**严禁改动网页与 App 既有界面布局与文字表述模板**）

| 子 Issue | 节点 ID | 波次 / 依赖 | 覆盖范围与既有工单 | 关键验收标准 |
| --- | --- | --- | --- | --- |
| [#885](https://github.com/halfmoon82/multiagent-autoloop/issues/885) | `usage-receipt-pipeline` | Wave 1（无前置） | R6 采集链路（#862） | 打通 Codex、Claude、Antigravity、WorkBuddy 在原生与 `hub-acp` 通道下的 Token/缓存/实报费用回执落库，缓存不二次重复计入 input，输出分平台缺失率诊断。 |
| [#886](https://github.com/halfmoon82/multiagent-autoloop/issues/886) | `usage-settlement-accuracy` | Wave 2（依赖 `usage-receipt-pipeline`） | R6 跨层结算（#862） | 不改前端 UI 结构；跨页同日轮次与失败/取消已生用量全量纳入，消除「总览今日 $0.02 低于第 2 页单节点 $0.20」；按 `hubRunId` 去重消除共用轮次双倍计费；按规范化项目根路径替代 `basename` 区分同名尾目录，既有文案逐层对齐。 |
| [#887](https://github.com/halfmoon82/multiagent-autoloop/issues/887) | `integration-review` | Wave 3（只读，依赖全部 2 个业务节点） | DAG 2 整链整合总审 | `files` 为空，核验零前端 UI 布局改动、假 Hub 跨页/取消/共用轮次/同名目录回归全绿。 |

---

### DAG 3：`2026-12-11-nomoto-dual-release-landing`（双端流式发布、三端更新与 GEO/SEO 落地页 · R7–R8）
计划文件：[docs/dag-plans/2026-12-11-nomoto-dual-release-landing.json](dag-plans/2026-12-11-nomoto-dual-release-landing.json)
UI 设计基线：`docs/design/2026-12-11-dual-release-landing/design-manifest.json` & `design-approval.json`

| 子 Issue | 节点 ID | 波次 / 依赖 | 覆盖范围 | 关键验收标准 |
| --- | --- | --- | --- | --- |
| [#888](https://github.com/halfmoon82/multiagent-autoloop/issues/888) | `oss-mirror-and-geo-landing` | Wave 1（无前置，UI：`public-landing-summary`） | R7 镜像、R8 落地页与统计 | 单版本流式校验增量双端发布（支持 `v`/`app-v`/`desktop-v`，上限 `300MB`）；SQLite `HMAC-SHA256` 零明文 IP 全站持久去重表 `global_sources` + 静态回写 `index.html`；固化含 JSON-LD 与 OSS 同源主下载直链的十段式脱敏 GEO/SEO 首页。 |
| [#889](https://github.com/halfmoon82/multiagent-autoloop/issues/889) | `repo-rename-and-tri-update` | Wave 1（无前置，UI：`tri-client-update-panel`） | R7 更名兼容与三端双源更新 | `halfmoon82/multiagent-autoloop` ⇄ `halfmoon82/nomoto` 双向等价归一防在途 PR 审阅 `BLOCKED`；保持严格 CSP 不放宽（服务端 Node / Android 原生 `URI.getHost` / Mac Electron 主进程分别做 `≤1.5s` 探活，国内默认 OSS）；存量 `<=2.0.0` Android 防 `UPDATE_BAD_URL` 并附 OSS 浏览器逃生门；网页后台完整保留去串链、保常驻 `main` 的「交给会话处理」入口。 |
| [#917](https://github.com/halfmoon82/multiagent-autoloop/issues/917) | `card-selfheal-and-delegate-project` | Wave 1（无前置，无 UI；2026-12-12 主人追加） | 工程通知卡自愈分流与退回调度项目解析 | 只能点「已处理」、无代价收益的 Hub 失败/停止通知卡不进「待我处理」，立即转调度自愈并按根因合并；调度/设计会话带真实选项的决策卡不因关键词误退；退回调度项目解析依次取事件 project、卡片 project、已登记项目根，拒绝控制台安装目录，解析不到不派发不出卡。 |
| [#890](https://github.com/halfmoon82/multiagent-autoloop/issues/890) | `integration-review` | Wave 2（只读，依赖全部 3 个业务节点） | DAG 3 整链整合总审 | `files` 为空，核验双端同字节校验、CSP 未放宽、脱敏零泄露，全量测试与浏览器/桌面测试全绿。 |
