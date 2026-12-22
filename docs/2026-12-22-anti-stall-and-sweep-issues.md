# 自动调度（NoMoTo）控制台可靠性与巡检瘦身改造：Epic 与节点 Issues 索引

- 日期：2026-12-22
- 状态：已登记 GitHub
- Epic：[#1305 Epic：控制台防半路停摆与巡检瘦身（四端主线抽屉 + 默认持续推进 + 审阅精准查回）](https://github.com/halfmoon82/multiagent-autoloop/issues/1305)
- PRD：[2026-12-22-anti-stall-and-sweep-prd.md](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-22-anti-stall-and-sweep-prd.md)
- 技术规格：[2026-12-22-anti-stall-and-sweep-spec.md](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-22-anti-stall-and-sweep-spec.md)
- DAG JSON：[docs/dag-plans/anti-stall-and-sweep.json](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/dag-plans/anti-stall-and-sweep.json)
- 设计主稿：[四端抽屉对照原型（顶栏仅示意）](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-22-anti-stall-and-sweep-design.html)

## 节点子 Issue 清单（每个 DAG 节点 1 个）

### 1. [#1306 review-tracking-and-sweep-slim](https://github.com/halfmoon82/multiagent-autoloop/issues/1306)
- 标题：review-tracking-and-sweep-slim：直接送审同步写追踪表、按单号查回，收口扫描与优化编排巡检按需零空转
- 依赖节点：无
- 验收标准：假 Hub 测试中：普通会话 PR 开出 90 秒合并完成即触发一次且仅一次作者唤醒，而模拟期间插入 150 条其他 cron 运行记录也不丢；并发慢审 25 分钟后结论按单号精准查回；关闭收口开关后假 Hub 收到 pause 且规则暂停，开启后 cron 变为 */15 * * * * 且 resume，模拟重启不一致状态被启动对账修正；优化编排全部终态后 sweeper 调用 pause，发起新挑战首棒后调用 resume；相关单测 npm test 通过。
- 写入范围：`src/pr-review-sweep.mjs`、`src/pr-review-chain.mjs`、`src/session-closeout.mjs`、`src/config.mjs`、`src/opt-chain-sweep.mjs`、`src/opt-chain-wiring.mjs`、`src/opt-chain.mjs`、`src/server.mjs`、`scripts/session-closeout-scan.mjs`、`scripts/pr-review-register.mjs`、`test/pr-review-sweep.test.mjs`、`test/pr-review-chain.test.mjs`、`test/session-closeout-setting.test.mjs`、`test/session-closeout.test.mjs`、`test/opt-chain-wiring.test.mjs`、`test/opt-chain.test.mjs`、`test/opt-chain-isolation-resume.test.mjs`、`test/review-tracking-and-sweep-slim.test.mjs`

### 2. [#1307 session-mission-and-turn-gate](https://github.com/halfmoon82/multiagent-autoloop/issues/1307)
- 标题：session-mission-and-turn-gate：会话主线目标接口与每轮置顶注入、0 模型额度回合末门检（上限 3 轮）
- 依赖节点：`review-tracking-and-sweep-slim`
- 验收标准：新建 test/session-mission-gate.test.mjs 与既有测试通过：PUT 更新勾选后 GET/公开会话 mission 同步且重启重载后保留；普通会话未登记回传却说「等后台审阅完通知我」触发 1 次 gateAuto 续推且 consecutiveCount=1，存在该会话未结案审阅追踪时不触发；「测试已绿，要不要继续提交？」在主线有未完项时自动续推，第 3 次后第 4 次只写停靠提示不再续推；主人发一句话或收到外部事件回传后计数归零；设计会话即使出现同样话术也 0 自动轮；有未决决策卡/权限卡时 0 自动轮；全程无额外模型调用。
- 写入范围：`src/session-mission.mjs`、`src/scheduling-session.mjs`、`src/server.mjs`、`test/session-mission-gate.test.mjs`、`test/scheduling-session.test.mjs`、`test/scheduling-sessions-api.test.mjs`、`test/scheduling-turn-order-no-timers.test.mjs`

### 3. [#1308 mission-drawer-ui-four-surfaces](https://github.com/halfmoon82/multiagent-autoloop/issues/1308)
- 标题：mission-drawer-ui-four-surfaces：网页、安卓 App、鸿蒙内外屏四端主线抽屉接入（顶栏零改动）
- 依赖节点：`session-mission-and-turn-gate`
- 验收标准：test/browser-mission-drawer.spec.mjs（含进 npm run test:browser）在临时假 Hub 下验证：网页 1440x900 点击主线按钮展开四要素并勾选第 3 项，重新读取会话 mission 该项 done=true；安卓会话工具行入口展开同一 mission；?shell=harmony 在 440x640 与 850x601 下点击入口可展开/收起主线面板、无 .voice-mic、无「持续推进」开关按钮，且未新增改变顶栏高度或按钮顺序的规则；消息流含【回合末本地门检】消息时呈现高亮提示；npm test 与 npm run test:browser 全绿。
- 写入范围：`public/mission-drawer.mjs`、`public/app.mjs`、`public/views.mjs`、`public/styles.css`、`mobile/app/www/pages/sessions.mjs`、`mobile/app/www/pages/sessions.css`、`package.json`、`test/browser-mission-drawer.spec.mjs`

### 4. [#1309 integration-review](https://github.com/halfmoon82/multiagent-autoloop/issues/1309)
- 标题：integration-review：只读整合审阅（四端主线、快慢审回传、巡检休眠与顶栏零冲突核验）
- 依赖节点：`review-tracking-and-sweep-slim`、`session-mission-and-turn-gate`、`mission-drawer-ui-four-surfaces`
- 验收标准：在合并后最新主干运行 npm test 与 npm run test:browser 均绿；逐条核对成功标准 1–6 与顶栏非目标，确认无 P0–P2 问题并给出书面结论。
- 写入范围：只读，不改文件


## 收口规则
- 节点交付 PR 合并后，回写 PR 号并关闭对应子 Issue。
- 审阅与合并由 Hub 审阅链承接；后台 worker 开 PR 须用 `scripts/pr-review-register.mjs` 补登记。
- 本计划不含部署、发布或生产数据变更；也不包含手动暂停本机健康服务/财富项目私有规则的运行态操作（见 PRD 第 8 节清理清单）。
