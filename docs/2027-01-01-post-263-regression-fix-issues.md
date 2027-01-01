# Issues 清单：2.6.3 升级后紧急修复、体验回归与中台空槽即时补位迭代

- **状态**：已确认（2027-01-01，含 `d3`/`d4`/`d5` 最终修订）
- **Plan ID**：`2027-01-01-post-263-regression-fix`
- **Epic**：[#1631](https://github.com/halfmoon82/multiagent-autoloop/issues/1631)
- **关联文档**：[PRD](./2027-01-01-post-263-regression-fix-prd.md)｜[Spec](./2027-01-01-post-263-regression-fix-spec.md)｜[DAG 计划](./dag-plans/2027-01-01-post-263-regression-fix.json)

## DAG 节点任务（已登记 GitHub，8 业务节点 + 1 只读整合审阅）

| 节点 ID | 子 Issue | 波次 | 依赖 | 覆盖原 Issue / 需求 |
| --- | --- | --- | --- | --- |
| `turn-gate-and-session-reliability` | [#1632](https://github.com/halfmoon82/multiagent-autoloop/issues/1632) | wave-0 | 无 | #1620、#1621、#1622、#1458（含对齐 PR #1496） |
| `worker-permission-fixes` | [#1633](https://github.com/halfmoon82/multiagent-autoloop/issues/1633) | wave-0 | 无 | #1624、#1618、#1613、#1487、#1486 |
| `context-isolation-and-upgrade-paths` | [#1634](https://github.com/halfmoon82/multiagent-autoloop/issues/1634) | wave-0 | 无 | #1538（控制台侧）、#1609 |
| `slot-refill-pr-parallel-and-edge-sweep` | [#1639](https://github.com/halfmoon82/multiagent-autoloop/issues/1639) | wave-0 | 无 | 第 15 项前半：交接度量、存量 PR 规则成对并行迁移、PR 边沿单飞补位、空槽原因并列计数 |
| `artifact-labels-api-and-ui` | [#1635](https://github.com/halfmoon82/multiagent-autoloop/issues/1635) | wave-1 | `turn-gate-and-session-reliability` | #1614（UI：`artifact-labels`） |
| `session-create-and-harmony-dag-ui` | [#1636](https://github.com/halfmoon82/multiagent-autoloop/issues/1636) | wave-2 | `artifact-labels-api-and-ui` | #1626 + 鸿蒙 DAG 去重（UI：`session-create-dialog`、`harmony-dag-capacity`） |
| `dag-immediate-wake-and-idle-backoff` | [#1640](https://github.com/halfmoon82/multiagent-autoloop/issues/1640) | wave-2 | `artifact-labels-api-and-ui`, `slot-refill-pr-parallel-and-edge-sweep` | 第 15 项后半：DAG 全入口合并即时唤醒、补丁合入定向核对、空载安全退避 |
| `direct-session-today-usage` | [#1641](https://github.com/halfmoon82/multiagent-autoloop/issues/1641) | wave-2 | `turn-gate-and-session-reliability`, `dag-immediate-wake-and-idle-backoff` | 第 16 项（d4 + d5）：直连普通/设计会话并入今日总账 + 根治轮次数据没取到（清脚本误报、全平台反补、套餐标套餐内不做官价折算） |
| `integration-review` | [#1637](https://github.com/halfmoon82/multiagent-autoloop/issues/1637) | wave-3 | 全部 8 业务节点 | 只读全链整合审阅 + 核对 #1381/#1499 关单 |

## 关联原始 Open Issue 处置对照

| 原 Issue / 需求 | 处置 | 归属节点 |
| --- | --- | --- |
| #1620 | 本轮核心修复（d1：默认续推未完主线） | #1632 |
| #1621 | 本轮修复（旧 rollout 迁入 + 透出 details + 不可续接） | #1632 |
| #1622 | 本轮修复（压缩失败回执不污染 summary） | #1632 |
| #1458 | 本轮收口修复（关闭分档不静默回退 + 放宽探测超时） | #1632 |
| #1624 / #1618 / #1613 / #1487 / #1486 | 本轮打包五连修（后台 worker 权限误拦） | #1633 |
| #1538 | 本轮修控制台侧严格隔离（上游内核侧另记跟进） | #1634 |
| #1609 | 本轮扩展路径对齐覆盖 cwd/prompt + 补升级文档核对项 | #1634 |
| #1614 | 本轮提前修复（d2：双来源中文小标签全覆盖） | #1635 |
| #1626 | 本轮修复（误报修复 + 冲突文案 + 鸿蒙不确定态与 30s 超时） | #1636 |
| 新增（鸿蒙版 DAG 页调度状态重复） | 本轮修复（鸿蒙 DAG 页移除重复面板，仅保留总览页） | #1636 |
| 新增第 15 项（中台空槽即时补位与消空转） | d3 拍板合入本迭代，拆为两个无冲突后端节点 | #1639、#1640 |
| 新增第 16 项（直连会话今日统计 + 根治轮次数据缺失） | d4 三项同口径统一计入 + d5 清脚本误报/全平台反补/套餐标套餐内不做官价折算 | #1641 |
| #1381 / #1499 | 已核实于 2026-12-30 主线修复，整合审阅复核后关单 | #1637 |
| #1260 | 非目标，待补充报错复现场景后另排 | — |
