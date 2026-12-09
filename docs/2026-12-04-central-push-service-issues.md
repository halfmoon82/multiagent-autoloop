# 发行方集中推送服务 — Issues · 2026-12-04

- PRD：`docs/2026-12-04-central-push-service-prd.md`
- Spec：`docs/2026-12-04-central-push-service-spec.md`
- 计划：`docs/dag-plans/2026-12-04-central-push-service.json`
- GitHub 登记：Epic #642；节点 issue 编号见下表。

| 节点 | 一句话 | 依赖 | 波次 | GitHub |
| --- | --- | --- | --- | --- |
| push-service-core | 绑定令牌、身份、幂等、限流封禁、偏好 | 无 | wave-0 | #634 |
| push-service-delivery | 华为发送、重试、状态分层、24 小时清理、指标 | push-service-core | wave-1 | #635 |
| console-push-client | 控制台改投集中服务、绑定令牌申请 | push-service-core | wave-1 | #636 |
| app-push-registration | App Token 上报与点击路由 | push-service-core | wave-1 | #637 |
| app-push-status-ui | 设置页推送状态行 | app-push-registration | wave-2 | #638 |
| app-push-bind-ui | 绑定页与明文处理说明 | app-push-registration、console-push-client | wave-2 | #639 |
| app-push-manage-ui | 已绑定控制台管理与解绑 | app-push-registration、push-service-core | wave-2 | #640 |
| push-e2e-acceptance | 阶段 A 联通验收清单 | 全部 | wave-3 | #641 |
| integration-review | 整链整合审阅：全量回归 + PRD 成功标准逐条核对（只读，2026-12-09 按多节点强制整合审阅口径补入） | 全部 | 终审 | #776 |

## 登记约定

每个节点 issue 标题为 `<节点id>：一句话`，正文含验收标准、依赖节点与计划 JSON 链接。节点交付后回写 PR 号并关闭 issue。
