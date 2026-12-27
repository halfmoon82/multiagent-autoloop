# 事项拆解清单：模型分档策略重定（含逐平台选填专家档）、四端 HTML 预览修复与鸿蒙直接下载带进度

- **状态**：已确认（2026-12-27）
- **Plan ID**：`2026-12-27-model-tier-strategy`
- **Epic Issue**：[#1441](https://github.com/halfmoon82/multiagent-autoloop/issues/1441)
- **DAG 计划**：[docs/dag-plans/2026-12-27-model-tier-strategy.json](./dag-plans/2026-12-27-model-tier-strategy.json)

| 节点 ID | 标题 | 依赖 | GitHub Issue | 设计表面 |
| --- | --- | --- | --- | --- |
| `tier-core-policy` | 重定分档核心、敏感底线双修、整合审阅全链定档与新版计划校验 | 无 | [#1442](https://github.com/halfmoon82/multiagent-autoloop/issues/1442) | — |
| `pr-review-escalation` | PR 默认低档首审与 ESCALATE 升档复审闭环 | `tier-core-policy` | [#1446](https://github.com/halfmoon82/multiagent-autoloop/issues/1446) | — |
| `platform-models-and-session-tier` | 补齐低档审阅规则生成、逐平台选填专家档隔离与四端单次选档 API | `tier-core-policy` | [#1444](https://github.com/halfmoon82/multiagent-autoloop/issues/1444) | — |
| `clients-tier-ui` | 四端管理后台专家档与新建会话单次选档界面（Web/Mac/鸿蒙内外屏/安卓） | `platform-models-and-session-tier` | [#1445](https://github.com/halfmoon82/multiagent-autoloop/issues/1445) | 7 组 UI 对照表面 |
| `html-preview-20mb-fix` | 修复四端 HTML 产物 20MB 预览、内嵌图片与杜绝「美观输出」JSON | `platform-models-and-session-tier` | [#1443](https://github.com/halfmoon82/multiagent-autoloop/issues/1443) | `artifact-html-preview` |
| `harmony-download-progress` | 鸿蒙版产物免选目录直存系统「下载」与实时进度条（含 20MB HTML 预览通道） | `html-preview-20mb-fix` | [#1447](https://github.com/halfmoon82/multiagent-autoloop/issues/1447) | `harmony-download-progress` |
| `integration-review` | 只读整合审阅与跨端交付证据汇总 | 全部 6 个业务节点 | [#1448](https://github.com/halfmoon82/multiagent-autoloop/issues/1448) | — |
