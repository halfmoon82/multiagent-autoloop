# 调度接线与容量调查

调查时间：2026-12-30（北京时间）。本报告是只读调查记录，不是已确认的改造计划；现场会随运行变化。

## 中断前保留的体检结果

本项目最近一次失败的后台体检 `opt-bb31c7fe6e9ae1fe9324b5cf`，快照提交为 `55b274b89de3d0d9c0adac1f879186b1f6667092`。探索轮 run 25943 有完整输出；反证轮 Claude 未完成，换 WorkBuddy 后遇到 429 额度耗尽，整链失败，没有正式 findings 或已建 DAG。无法仅凭时间证明它就是用户所指的那一次。

保留的探索候选：PR 创建后自动登记审阅、容量与 DAG 槽位协调、减少重复扫描 DAG 状态、结构化审阅结论。前轮提出的收益和数据未经反证，属于线索，不当作已验收结论。另有旧计划 `docs/dag-plans/source-audit-120188b8798e.json`，属于另一次已完成体检，不能混为此次失败的结果。

## 现场与容量

- 当前运行中的控制台来自 2.6.1 发布目录；源码 checkout 与运行版本应分别核验。
- 配置文件的 `worker.capacity` 为 **8**；这只是持久化配置，本次未核验进程启动时实际采用值。上游 worker 按持有任务数对容量作接单判断。
- 2.6.1 的 `src/dag-run.mjs` 将 DAG 槽位上限定为 **5**；Hub 规则还有 `parallel`、group/lane、规则和 agent 的 `maxActive` 等约束。本机调度会话规则和多条 DAG 分档规则配置 `parallel: 4`，不得据此推断全部规则都为 4。
- 调查时 Hub 数据库快照：1 条 claimed、0 条 queued；唯一在途 DAG 的三个节点为串行依赖，当前执行第二节点，整合审阅依赖第二节点。该快照符合用户允许的串行例外，不能证明有可运行任务被闲置，也不能证明平时不存在闲置。
- 普通和设计会话采用直接 ACP，调度会话通过 Hub；会话活跃不等于存在可拆分、已授权、可并行的 Hub 任务。用户目标应以**有可运行且互不冲突的工作时充分利用容量**衡量，保留依赖、资源和授权约束。

## 真实接线和待核验断口

| 编号 | 入口与接线 | 证据、影响与边界 | 后续验收方向 |
| --- | --- | --- | --- |
| B01 | 普通/设计会话 → ACP；调度会话 → `scheduling.message` → Hub → 调度 worker → 会话对账 | `src/scheduling-session.mjs` 区分接线；[#1491](https://github.com/halfmoon82/multiagent-autoloop/issues/1491) 报告续跑后消息指向旧会话和投递假阳性；[#1381](https://github.com/halfmoon82/multiagent-autoloop/issues/1381) 报告孤儿会话，原因仍需代码复现。 | 用假 Hub 覆盖续跑、缺失/归档会话、投递确认和恢复对账。 |
| B02 | PR 创建 → 登记 → `chain.pr.review` 或项目分档事件 → 审阅 → 返工/合并 → 回传 | `src/pr-review-sweep.mjs` 巡检仅查最近 6 小时、审计尾部最多 4 MiB，且 `findCreatedPrs` 只处理 normal；调度 worker 有手工登记契约。[#1500](https://github.com/halfmoon82/multiagent-autoloop/issues/1500) 报告跨仓同名分支漏登；[#1504](https://github.com/halfmoon82/multiagent-autoloop/issues/1504) 报告无结论后同 head 无法重审。旧体检提出统一登记，仅为候选方案。 | 覆盖不同作者、跨仓同名分支、宕机恢复、重复事件、同 head 有界重审和占位。 |
| B03 | 审阅结果 → 解析 → 作者/调度回传 | [#1499](https://github.com/halfmoon82/multiagent-autoloop/issues/1499)、[#1497](https://github.com/halfmoon82/multiagent-autoloop/issues/1497) 分别记录只有首行、已合并后迟到 unparsed；[#1222](https://github.com/halfmoon82/multiagent-autoloop/issues/1222) 涉及两条审阅链重复占位。 | 覆盖完整回执、真实 PR 状态、去重、恢复以及独立审阅和按审过的 head 合并。 |
| B04 | DAG controller → Hub 派发 → worker 回执 `dag.node.advance` → 控制器推进与报告 | 2.6.1 `src/dag-runtime.mjs` 在单飞循环中逐根 `await tick()`；[#1410](https://github.com/halfmoon82/multiagent-autoloop/issues/1410) 记录单项目慢 Git 检查拖住其他控制器的现场。当前源码亦有多处读 run 快照，尚未量化本次运行的影响。 | 复现慢根与独立根并存、控制器重启、槽位互斥及无重复派发；量化推进延迟。 |
| B05 | DAG 完成/阻塞 → 调度会话、通知与主线展示 | [#864](https://github.com/halfmoon82/multiagent-autoloop/issues/864)、[#813](https://github.com/halfmoon82/multiagent-autoloop/issues/813)、[#1004](https://github.com/halfmoon82/multiagent-autoloop/issues/1004)、[#1005](https://github.com/halfmoon82/multiagent-autoloop/issues/1005) 涉及报告与唤醒；[#1501](https://github.com/halfmoon82/multiagent-autoloop/issues/1501) 记录主线卡快照滞后和会话更新接口不可用。issue 为 open 不等于当前版本完全未实现，逐项对照验收。 | 验证事件、存档、可见消息、产物和真实 PR 状态一致，投递失败可重试且不假报成功。 |
| B06 | worker 回执 → Hub `emits` 白名单 | 最近七天只读数据库查询发现 14 条带拒绝项的 run：8 条 `dag.chain.complete` 未被调度会话规则允许、2 条其他事件未允许、4 条卡片不在本轮范围。`src/dag-stall.mjs` 提示 worker 发送完成事件；`src/node-events.mjs` 又可从根状态派生同名通知。未证明这些被拒事件需要 Hub 消费或导致漏通知。 | 逐条核对事件语义、生产者、消费者及通知真值；修正契约或提示词，不能盲目扩大白名单。 |
| B07 | 控制台可运行工作 → DAG 槽位 → Hub group/lane → worker | `src/dag-run.mjs` 的 5 槽、上游 `kernel/decide.ts` 的 group/lane 与 maxActive、worker 的容量属于不同层。当前没有待接单快照，未证明 5 槽是近期低利用率根因。 | 建立可重复的多会话、多 DAG 压测：可运行数、等待原因、各层限额、实际并发和排队时长；验证串行依赖与安全上限。 |

## Issue 清单与范围

GitHub 搜索 `halfmoon82` 可见仓库 open issue 共 328 条；本仓库直接列出 72 条。跨仓搜索按标题筛选调度、唤醒、审阅和 NoMoTo 等关键词，项目业务 issue 仍归各自项目，不复制业务状态或改动其他项目。上述 B01–B05 是优先核对项；其他相关本仓 issue：[#1486](https://github.com/halfmoon82/multiagent-autoloop/issues/1486)、[#1487](https://github.com/halfmoon82/multiagent-autoloop/issues/1487)、[#811](https://github.com/halfmoon82/multiagent-autoloop/issues/811)、[#857](https://github.com/halfmoon82/multiagent-autoloop/issues/857)、[#858](https://github.com/halfmoon82/multiagent-autoloop/issues/858)、[#860](https://github.com/halfmoon82/multiagent-autoloop/issues/860)、[#865](https://github.com/halfmoon82/multiagent-autoloop/issues/865)、[#1432](https://github.com/halfmoon82/multiagent-autoloop/issues/1432)。[#919](https://github.com/halfmoon82/multiagent-autoloop/issues/919) 是源码体检本身的历史问题，不作为当前主线的前提。

本仓 13 个 open PR 的标题和正文未检索到直接引用 #1491、#1497、#1499、#1500、#1501、#1504、#1410、#1381 或 #1222；这不能排除未写引用的在途修复。GitHub 数量和状态为调查时快照，跨仓以标题筛选而非逐条通读正文，可能遗漏标题未体现问题的 issue。

## 下一步

先补可重复的接线/容量测量与故障复现，再按实际重现情况收敛改造范围：优先审阅漏登和续跑交付，再处理控制器互相拖慢与容量约束；回执拒绝需先厘清事件语义。任何新功能或整体改造须先与用户确认问题、目标、成功标准、非目标和场景；界面改动须先确认设计稿。修复应在独立分支或工作区，先写失败测试，按项目审阅链交付。

本调查没有运行测试、重启服务、改真实规则或执行派发；未完成全链路负载测试、最近七天逐条拒绝回执的因果追踪，也未验证每个 issue 在 2.6.1 的当前状态。
