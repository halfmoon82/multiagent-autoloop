# 管理后台安全重启 — 任务与验收

状态：已确认，2026-12-06；待实现。GitHub 登记见下节。

## 节点

| ID | 依赖 | 交付 | 验收 |
| --- | --- | --- | --- |
| restart-core | 无 | 共享生命周期内核、独立执行交接、CLI、平台适配、持久状态与互斥 | PRD AC2–AC7、AC9–AC10；宿主被停止后执行者存活；macOS/Linux 假监管测试 |
| restart-admin | restart-core | 固定受控 API、管理后台两个按钮、确认/进度/重连 | PRD AC1、AC4–AC6、AC8、AC10；API 与浏览器 RED/GREEN |
| restart-closeout | restart-core、restart-admin | playbook/runbook、发布包闭包、整合回归与交付证据 | PRD AC1–AC11 全覆盖；npm test、npm run test:browser、发布解包 smoke、独立审阅 |
| integration-review | 全部 | 只读整合审阅：AC1–AC11 逐条验收 + 全量回归（2026-12-09 按多节点强制整合审阅口径补入，无写范围） | npm test 与 npm run test:browser 全绿；无 P0–P2 遗留；真机/部署未验项分列 |

节点串行是为避免共享模块碰撞；不要求真的启动 DAG。普通会话可在一个独立开发 worktree 顺序实现，节点交付 PR 回写到对应 Issue。若委派，必须独立 worktree 和清晰文件边界。

## GitHub 登记

- Epic：[#686](https://github.com/halfmoon82/multiagent-autoloop/issues/686)
- restart-core：[#687](https://github.com/halfmoon82/multiagent-autoloop/issues/687)
- restart-admin：[#688](https://github.com/halfmoon82/multiagent-autoloop/issues/688)
- restart-closeout：[#689](https://github.com/halfmoon82/multiagent-autoloop/issues/689)
- integration-review：Epic #686 已关闭、本计划按普通会话串行交付，未单开 issue（补节点只为通过原生计划整合审阅门）

以上均为 open / 待实现；交付时补 PR 并关闭对应事项。登记不代表实现完成。
