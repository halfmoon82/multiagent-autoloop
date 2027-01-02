# 调度运行时证据与夹具

范围：已确认计划 `2026-12-30-scheduling-reliability` 的运行时证据节点。依据为 [PRD](2026-12-30-scheduling-reliability-capacity-prd.md) R1–R8 和 [调查](2026-12-30-scheduling-runtime-investigation.md) B01–B07；调查是 2026-12-30 的现场快照，不是当前运行状态证明。

## 可重复证据

`node --test test/scheduling-runtime-contract.test.mjs` 使用真实 DAG 控制器、run 存储、Hub 适配器和生成的规则，接入内存假 Hub。它检查 dev 回执模板和规则的事件类型、单 DAG 五槽上限、未满足依赖不派发，以及假 Hub 容量分别为 8、2、2 时的接单和排队、重复事件去重。假 Hub 的接单、去重和白名单检查是夹具行为，并非对上游 Hub 实现的实测；回执模板检查不是执行真实 worker。规则来源与回执类型可在测试中观察，无法证明消息已被最终消费者处理。

## 版本和约束

调查记录运行中的控制台为 2.6.1、配置中的 worker capacity 为 8、部分规则 parallel 为 4；进程实际采用值未核验，不能推广为全局值。本工作区源码 `src/dag-run.mjs` 定义单 DAG 最多 5 槽，Hub worker、规则、group/lane 和 agent 限额是不同层。普通及设计会话走直接 ACP，调度会话走 Hub；空闲不等于漏派。源码和调查版本不能替代现场版本核验。

## 拒绝与未知

调查的 14 条历史拒绝分为 8 条 `dag.chain.complete`、2 条其他事件和 4 条本轮范围外卡片；分类源于调查汇总，未逐条核验原始 run。`dag.chain.complete` 与根状态派生通知可能有不同路径，目前不能证明拒绝导致漏通知，也不能据此放宽白名单。生产者、接收方与状态落点仍需逐条追踪。

本夹具现覆盖 dev/review 提示词回执与 console、external-intake 来源的生成规则白名单一致性；仍未实证真实 Hub 的 group/lane、规则或 agent 限额、可控时钟排队时长、多个根的慢操作隔离和重启恢复，也未验证全部回执分支及 R3–R8 的端到端链路。B01–B05 的 issue 状态、当前线上版本与 R7 实际拒绝点保持未知；不得把模拟结果当线上 SLA 或声明计划整体完成。

`node test/browser-scheduling-rework.spec.mjs` 在桌面与手机视口使用真实控制器、run 存储、DAG 服务和 HTTP API 验证依赖等待与失败阻塞展示，不替换 `/api/state` 响应。跨规则有效可派发数仍显示待核验，DAG 自身的待派发数量和有效限制来自控制器落盘的 `dispatchStatus`。整链完成唤醒只要求会话写完成报告，通知仍由控制器的根任务终态独立路径投递，不要求 worker 发出被规则拒绝的完成事件。
