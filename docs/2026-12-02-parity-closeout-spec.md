# Spec：双端一致性与会话收口治理（parity-closeout）

- PRD：docs/2026-12-02-parity-closeout-prd.md ｜ 计划：docs/dag-plans/2026-12-02-parity-closeout.json
- 设计基准：docs/design/2026-12-02-parity-closeout-baseline/（manifest + approval + verifier）

## 1. 会话收口自检（n2 + n11）

**机制**（复用 dag-stall 同款无模型巡检 + wake-sent 去重 + 会话消息直达）：

1. `src/session-closeout.mjs`（无模型）：读 console-sessions，对最近 busy→idle 的会话核查机器痕迹：
   - ① 会话项目 repo 有未推送提交（ahead of upstream）；
   - ② 已合并分支的 worktree 未回收；
   - ③ 有 merged PR 但 docs/fix-ledger.jsonl 无对应条目（按 PR 号/id 匹配）；
   - ④ 登记的 followup 触发器到期未兑现（followups 登记格式第二期，本期只留接口）。
2. 欠账按事项 ID 派生事件 ID 去重（wake-sent 同款持久化），投 `session.closeout` 事件留审计，并经 `/api/scheduling-sessions/:id/messages` 直达唤醒责任会话。
3. 会话被唤醒后按收口自检清单自愈（补 push/回收 worktree/补台账），输出收口汇报段写入转录（不推送，升级才卡片）。
4. 同一事项催 2 次仍未收口 → 升级主人卡片（现有卡片机制）。
5. 运行形态：Hub 规则「会话收口扫描」cron */5（规则登记属运行目录，部署时按授权写入）；脚本入口 `scripts/session-closeout-scan.mjs`。

**口径**：收口汇报只写转录不推送；不读聊天内容猜承诺；催办文案列出机器证据（文件/提交/PR 号）。

## 2. 乔哈里内生（n3）

三类人类交互会话（normal / scheduling / design）启动上下文强制注入乔哈里技能（对齐门语义不变）；派发 worker 会话（dag dev/review 等）明确排除。注入点：会话启动 prompt 组装处（src/scheduling-session.mjs 及设计会话入口），测试锁定「三类注入、worker 不注入」。

## 3. 双端对齐（n1 + n7–n10）

**三原则**（设计基准文档为权威）：谁缺补谁；渲染差异以网页版为准（体验明显更优者记录台账决策后向 App 看齐）；同名内容取值同源且权威（权威源唯一，如节点状态文案以 public/dag-model.mjs 为准）。

- n1 parity-audit：全面审计双端内容/渲染差异 → `docs/parity-audit-2026-12.md`（差异清单 + App 独有功能保护清单 + 每项归属节点）；已点名项必须入单：环等待指针、网页附件、运行状态显示、总览区块顺序、steer 行为。
- n7 parity-ring：环渲染对齐（#471 回归验证 + 清单余项）。
- n8 parity-composer：网页补附件上传；网页乐观上屏（对齐 App composer-ux 口径：乐观气泡/失败保留重试/空输入回车静默）；steer 统一为「显式打断才 steer」。
- n9 parity-status：App 补「运行中/时长/工具调用」显示。
- n10 parity-overview：App 总览区块顺序 = 四类计数 → 项目任务进度 → 四类概览(近5条) → 接下来待复查（网页为基准）。
- 全部 parity 节点验收含「保护清单零回退」。

## 4. 质量基线（n4 + n5 + n6）

- n4：CI 增加 native java 编译检查（gradle compileReleaseJavaWithJavac 或等价轻量检查），堵「CI 不编译 native」缺口。
- n5：doctor/browser 27+2 环境性失败治理（机器探测隔离/跳过口径显式化），主 checkout npm test 基线复绿。
- n6：review-claim merge 的 --delete-branch 失败兜底（重试 + 失败登记 + 汇报口径），不违反「禁止删远端分支」纪律（仅限已合并 PR 的源分支、由 merge 脚本执行）。

## 5. 验收与发布（n12 + n13 + n14）

- n12：E2（待我允许角标 +1）/ E4（他端处理校准）真机验收，更新验收文档（配合点：主人真机 10 分钟）。
- n13：整链整合审阅（只读）+ 双端回归 + 基线绿验证。
- n14：部署（控制台重启 + 新 APK）+ **v1.5.0** tag 发布。前置检查：开放 PR=0、main 含 #468/#470/#473；release notes 素材含本计划全部 PR 与另一台机器三个 PR。授权：主人 2026-12-02 计划确认即含本次部署与发布授权（写入授权快照）。

## 6. 整链整合审阅报告（n13 integration-review，只读终验）

- 日期：2026-12-03 ｜ 审阅对象：`main` 基线 `e5f086b` → `e000f81`（本计划 13 个依赖节点 PR #491–#523 全部合并后的累积 diff）
- 审阅方式：只读走查 + 全量验证；按契约「发现 P0–P2 即拦截，不替节点返工」执行。
- **返工轮（g1a2，2026-12-03）**：g1a1 报告经独立复审判定 rework（P1 D-09、P2 D-01 残留）。按审计 §5.6 R2/R5 放宽写域由本轮返工清零：D-09 网页 summary 第 4 格改「待调度处理」（`public/views.mjs` + `public/format.mjs`）；D-01 App 环补扇区分隔线（`mobile/app/www/pages/core.mjs` + `pages/core.css`，审计 R2 写域，旧「光滑相接」反断言按「渲染以网页为准」基准反转）。返工后全量验证重跑，结果见 §6.1。

### 6.1 全量验证结果

| 项 | 结果 |
| --- | --- |
| `npm test` | **2479 pass / 0 fail / 53 skipped**（2532 例，69s，本机 slot worktree；g1a2 返工后重跑同口径复绿，含 D-01/D-09 新增回归测试） |
| `npm run test:browser` | **全 PASS**（browser / browser-dag / browser-archive / design-verify ×2 / browser-admin，桌面+移动双端；含第 4 格「待调度处理」标签与同源计数断言） |
| 保护清单写域 diff | `git diff e5f086b..HEAD -- notifications/ tab-badge/ push-registration/ voice-input/ settings.mjs scan.mjs` **为空**，零回退 ✔（返工改动不触及保护清单文件） |

### 6.2 差异清单逐项核对（对照 parity-audit §2）

| ID | 优先级 | 结论 | 证据 |
| --- | --- | --- | --- |
| D-01 环分隔线 | P1 | 已清零 ✔（g1a2 返工） | App `core.mjs` 环补扇区分隔线，几何与类别和网页 `progress-view` 逐值相等（`test/mobile-dag-ring-parity.test.mjs` DOM 对比 + 源码守门，旧反断言按基准反转）；样式 `pages/core.css` 与网页 `dag.css` 同口径（审计 R2 写域） |
| D-02 等待指针 | P1 | 已达成 ✔ | `test/ring-waiting-pointer.test.mjs` 15 例（#471 原例 + parity-ring 新增 3 例锁默认选中三路同答） |
| D-03 网页附件 | P1 | 已清零 ✔ | `src/server.mjs:600` 透传 `attachments`（R1 已补）+ `public/views.mjs` 附件栏/芯片/移除 + `public/app.mjs` 文件采集；`test/web-composer-parity.test.mjs` 覆盖 |
| D-04 乐观上屏 | P1 | 已清零 ✔ | `public/app.mjs` `pendingMessages`（`sending` → settle，失败可重试）；web-composer-parity 断言 |
| D-05 空输入静默 | P1 | 已清零 ✔ | 会话框 textarea 已去 `required`；web-composer-parity 锁无请求无报错 |
| D-06 steer 守门 | P1 | 已清零 ✔ | `test/web-composer-parity.test.mjs:39,51,144` 双层断言「默认不透传 interrupt、显式打断才透传」，行为未改 |
| D-07 App 运行状态 | P1 | 已清零 ✔ | `mobile/src/features/sessions/browser.mjs:123-129,363-377` 放行 `turnStartedAt/activity`（R3 补投影），同源 `/api/state`，`formatElapsed` 与网页同格式；PR #523 |
| D-08 总览顺序+待复查 | P1 | 已清零 ✔ | App 四段顺序 = 网页基准 + 「接下来待复查」末尾（timers 同字段同空态），DOM 顺序有测试；PR #510 |
| D-09 第 4 格口径 | P1 | 已清零 ✔（g1a2 返工） | 网页 summary 第 4 格改「待调度处理」，计数 = `formatState.attention`（runs unknown/cancelled，与 App `pages.mjs` 及网页「待调度处理」面板同源同值）；「需要您处理」不再出现在总览（browser.spec 断言），口径收敛到待我处理页/卡片区（审计 R5 写域，`public/views.mjs` + `public/format.mjs`） |
| D-10 计数同源 | P1 | 已清零（App 侧） ✔ | App 前 3 格改取 `totals`，缺 totals 回落面板计数不写死 0；来源有测试 |
| D-11 App 待复查 | P1 | 已清零 ✔ | 同 D-08 |
| D-12 待调度条目三源 | P2 | 登记后续（合规） | parity-overview PR「已知后续」：需 `pages.mjs`/`shell.mjs`/`src/server.mjs` 允许列表 |
| D-13 概览行信息量 | P2 | 登记后续（合规） | 同上 |
| D-14 今日用量/最近动态 | P3 | 保留 ✔ | 按保护清单留置基准四段之后 |
| D-15 maxSessions | P2 | 已清零 ✔ | PR #499 双端可查看修改，`test/platform-models.test.mjs` 等锁定 |

### 6.3 保护清单终验（零回退）

5 项全绿：console-hub、改名、语音输入、推送/角标、扫码对应测试（`mobile-console-hub`/`mobile-nomoto-rename`/`mobile-voice-input`/`mobile-native-speech`/`mobile-notify*`/`tab-badge`）均在 `npm test` 0 fail 内覆盖；写域 diff 为空（§6.1）。App 独有「今日用量/最近动态」保留在位。

### 6.4 其余节点落点核对

- closeout-scanner：`src/session-closeout.mjs` + `scripts/session-closeout-scan.mjs` + 454 行测试（#493）✔；「人为制造 5 分钟内唤醒」属运行时行为，部署后需实测一轮（见 §6.5）。
- johari-inject：三类注入/worker 排除由 `test/johari-injection.test.mjs` 锁定（#492）✔。
- ci-native-compile：`ci.yml` gradle 编译门禁，环境缺失显式 warning 不静默（#494）✔。
- test-baseline：doctor 机器探测隔离 + project-create 规范路径（#500）；本轮实测基线绿 ✔。
- merge-cleanup：review-claim 删分支失败重试+登记（#497，159 行测试）✔。
- closeout-prompt：收口自检清单/汇报只写转录/催 2 次升级（#513，`docs/scheduling-contract.md` 增补）✔。
- badge-e2-e4：E1/E3 已真机通过；E2/E4 步骤与取证口径写清，**保持「未验收」不代勾**（#514）→ 待主人真机 10 分钟。

### 6.5 剩余问题清单

**拦截项（P0–P2 残留，进 v1.5.0 前必须清零）：**

无。g1a1 报告的两项 P1（D-01、D-09）已按审计 §5.6 R2/R5 放宽写域由 g1a2 返工清零，P1 清零 11/11。

**不拦合并、拦或伴 v1.5.0 发布的项：**

1. E2/E4 真机验收待主人执行（约 10 分钟，步骤见验收文档第 6 节）。
2. deploy-release 前置「开放 PR=0」当前不满足：现存 4 个与本计划无关的开放 PR（#512/#518/#519/#521），需先处置。
3. PRD 成功标准「收口巡检 5 分钟内唤醒责任会话」为运行时行为，代码与单测已覆盖，部署后需人为制造一次「合并后未跟进」实测并记录。
4. parity-ring 登记的串行链配色差异（网页 `SERIAL_COLORS` vs App `segmentColor` 绿系）已按 #356 台账口径锁定，仅记录不施工。
5. `test/doctor.test.mjs:78` 与 `test/platform-probe.test.mjs:145` 未隔离运行环境继承的 `ANTHROPIC_API_KEY`：带该变量的会话跑 `npm test` 会红（复审 P3，来源 #508 `src/platform-probe.mjs:146`）；干净环境全绿。登记已知后续，不拦本轮。
6. D-12/D-13（P2）按 parity-overview PR「已知后续」口径登记，不拦本轮（见 §6.2）。

### 6.6 结论

全量验证绿（单测 + 双端浏览器回归 + 保护清单零回退），差异清单 P1 项清零 **11/11**（D-01、D-09 由 g1a2 返工清零），P2 项按审计口径登记已知后续（D-12/D-13），**无拦截残留**。PRD 成功标准第 1 条「审计清单逐项清零」已满足；发布侧前置（开放 PR=0、E2/E4 真机验收、部署后唤醒实测）见 §6.5，交 deploy-release（n14）处置。
