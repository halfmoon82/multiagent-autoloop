# 调度可靠性与容量利用事项

产品范围见 [PRD](2026-12-30-scheduling-reliability-capacity-prd.md)，技术边界见 [Spec](2026-12-30-scheduling-reliability-spec.md)，节点与依赖见 [DAG](dag-plans/2026-12-30-scheduling-reliability.json)。GitHub Epic [#1507](https://github.com/halfmoon82/multiagent-autoloop/issues/1507)。用户已确认 PRD；界面设计另需确认。每节点的详细输入、输出、失败行为、验收与文件范围以 DAG 机器合同为准。

| 节点 | 内容 | 依赖 |
| --- | --- | --- |
| [runtime-evidence #1508](https://github.com/halfmoon82/multiagent-autoloop/issues/1508) | 假 Hub 运行证据、事件拒绝与容量基线 | 无 |
| [review-reliability #1509](https://github.com/halfmoon82/multiagent-autoloop/issues/1509) | PR 登记、占位、结果与有界重审 | runtime-evidence |
| [session-delivery #1510](https://github.com/halfmoon82/multiagent-autoloop/issues/1510) | 续跑、孤儿会话、终态报告投递 | runtime-evidence |
| [capacity-dispatch #1511](https://github.com/halfmoon82/multiagent-autoloop/issues/1511) | 慢根隔离、真实上限与可运行任务派发 | runtime-evidence、session-delivery |
| [scheduling-cancel #1512](https://github.com/halfmoon82/multiagent-autoloop/issues/1512) | 调度会话受控取消所属 DAG run | runtime-evidence、session-delivery |
| [mission-reconcile #1513](https://github.com/halfmoon82/multiagent-autoloop/issues/1513) | 主线进度与 PR 真值对账 | review-reliability、session-delivery |
| [remote-connectivity #1514](https://github.com/halfmoon82/multiagent-autoloop/issues/1514) | 客户端功能与 DAG 操作端到端接线 | scheduling-cancel、mission-reconcile、capacity-dispatch |
| [capacity-ui #1515](https://github.com/halfmoon82/multiagent-autoloop/issues/1515) | 容量、等待原因与主线展示 | remote-connectivity；须先确认设计 |
| [integration-review #1516](https://github.com/halfmoon82/multiagent-autoloop/issues/1516) | 跨节点独立只读整合审阅 | 全部业务节点 |

节点 PR 回写并关闭对应 Issue。登记不等于已创建或开始 DAG run。
