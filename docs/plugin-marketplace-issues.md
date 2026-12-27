# 事项拆解清单（Issues）：NoMoTo 插件市场、billion-context 自动压缩插件与会话上下文环形指示器

- **状态**：**已确认并登记 GitHub（2026-12-27）**
- **planId**：`plugin-marketplace-billion-context`
- **Epic Issue**：[#1461](https://github.com/halfmoon82/multiagent-autoloop/issues/1461)
- **DAG 计划**：`docs/dag-plans/plugin-marketplace-billion-context.json`
- **关联文档**：
  - PRD：`docs/plugin-marketplace-prd.md`
  - Spec：`docs/plugin-marketplace-spec.md`
  - 设计基线：`docs/plugin-marketplace-assets/design-manifest.json` + `docs/plugin-marketplace-assets/design-approval.json`
  - 界面对照稿：`docs/plugin-marketplace-comparison.html` / `docs/plugin-marketplace-design-baseline.pdf`

## DAG 拓扑与 GitHub 子事项映射

```mermaid
flowchart LR
  N1["#1462 billion-context-runtime"] --> N2["#1463 marketplace-and-context-api"]
  N2 --> N3["#1464 web-desktop-marketplace-and-context-ui"]
  N2 --> N4["#1465 mobile-harmony-marketplace-and-context-ui"]
  N1 --> N5["#1466 integration-review (只读)"]
  N2 --> N5
  N3 --> N5
  N4 --> N5
```

| 节点 ID | GitHub Issue | 类型 | 依赖节点 | 归属设计面（Surface IDs） | 主要写范围 |
| --- | --- | --- | --- | --- | --- |
| `billion-context-runtime` | [#1462](https://github.com/halfmoon82/multiagent-autoloop/issues/1462) | 后端运行时 | 无 | — | `src/plugins/billion-context/{manager,wiring,sanitize}.mjs`、`test/billion-context-runtime.test.mjs` |
| `marketplace-and-context-api` | [#1463](https://github.com/halfmoon82/multiagent-autoloop/issues/1463) | 服务端 API / 接线 | `billion-context-runtime` | — | `src/session-context.mjs`、`src/session-plugins.mjs`、`src/scheduling-session.mjs`、`src/server.mjs`、对应 API 单测 |
| `web-desktop-marketplace-and-context-ui` | [#1464](https://github.com/halfmoon82/multiagent-autoloop/issues/1464) | UI（网页 + Mac 桌面） | `marketplace-and-context-api` | `session-plugins-marketplace-web`、`billion-context-settings-panel`、`session-composer-context-ring-web` | `public/{session-plugins,views,app}.mjs`、`public/styles.css`、`desktop/src/device-view.mjs`、网页浏览器回归 |
| `mobile-harmony-marketplace-and-context-ui` | [#1465](https://github.com/halfmoon82/multiagent-autoloop/issues/1465) | UI（手机 + 鸿蒙） | `marketplace-and-context-api` | `session-plugins-marketplace-mobile`、`session-composer-context-ring-mobile` | `mobile/app/www/pages/sessions.{mjs,css}`、`public/harmony-session.css`、移动端浏览器回归 |
| `integration-review` | [#1466](https://github.com/halfmoon82/multiagent-autoloop/issues/1466) | 只读整合审阅 | 上述全部 4 个业务节点 | 只读核对全部 5 个 surface 覆盖 | `[]`（只读） |

## 交付与发版收口规则
1. 各业务节点完成后按本仓库 PR 审阅链独立审阅、验证通过后合入 `main`，并回写 PR 号关闭对应子 Issue。
2. 全部 4 个业务节点合入并通过 `integration-review`（#1466）后，先在本机执行真机省额度对比自测（Claude Code、Antigravity 与 2027-01-07 恢复后的 Kimi/Codex）。
3. 真机自测结果回报主人并获明确拍板后，再统一对外发布正式版（遵守变更说明与双端同发规范）。
