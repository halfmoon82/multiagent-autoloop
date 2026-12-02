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
