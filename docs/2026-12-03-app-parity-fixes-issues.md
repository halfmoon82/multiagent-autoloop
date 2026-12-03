# Issues 拆解：app-parity-fixes（11 节点）

- 计划：docs/dag-plans/2026-12-03-app-parity-fixes.json ｜ PRD/Spec：docs/2026-12-03-app-parity-fixes-{prd,spec}.md
- Epic：#530；子 Issue 号见下表。

## Wave 1（并行）
| 节点 | 一句话 | 依赖 | Issue |
|---|---|---|---|
| auth-boundary | 授权只剩 6 类，去掉设计会话放行前只读限制 | — | #531 |
| brand-icons | NoMoTo + 原图标 + powered by + 星标（两端） | — | #532 |
| overview-boxes | App 总览今日费用置顶 + 四个两列方框 | — | #533 |
| session-composer | 会话对话框两端对齐（附件/状态/打断/引导） | — | #534 |
| max-sessions-prompts | 最大会话数提示两端同口径 | — | #535 |
| notify-direct | 通知直达定位并高亮 | — | #536 |

## Wave 2–4（串行，写范围重叠）
| 节点 | 一句话 | 依赖 | Issue |
|---|---|---|---|
| resume-platform | 继续调度加平台下拉 | session-composer | #537 |
| decision-card | 设计会话决策卡 | resume-platform | #538 |
| design-confirm-card | 设计稿确认卡 | decision-card, notify-direct | #539 |

## 收尾
| 节点 | 一句话 | 依赖 | Issue |
|---|---|---|---|
| integration-review | 整合审阅 + 全量验证 | 全部功能节点 | #540 |
| deploy-live | 部署并核对线上是新版本（授权点，默认关闭） | integration-review | #541 |
