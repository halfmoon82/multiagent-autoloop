# 统一计划事项

状态：已确认（2026-12-15）。原始事项：#995、#1003、#862、#1009、#1010；旧计划的整合审阅 #1005 由本计划新的整合审阅覆盖。

总事项 #1047；节点事项依次为 #1048、#1049、#1050、#1051、#1052、#1053。

| 节点 | 范围 | 依赖 |
| --- | --- | --- |
| dag-wake-routing | #995 巡检唤醒与重复故障提示 | 无 |
| dag-page-active-detail | #1003 先核验 #1012 后只补缺口 | dag-wake-routing |
| cost-partial-estimate | #862 实报、估算和未上报轮数 | dag-wake-routing |
| design-gate-jump | #1009 体检门禁转设计会话 | dag-page-active-detail |
| design-dispatch-button | #1010 确认后同位一键派发 | design-gate-jump |
| integration-review | 核验全部实际合并、测试和三端设计 | 全部业务节点 |

启动前核对在途执行，避免重复；详细输入、输出、失败行为和验收以 DAG JSON 的节点合同为准。
