# NoMoTo 迭代 Issues 清单：插件面板、Mac 客户端、长文通知、双模式挑战编排与会话智能标题

- **状态**：已确认（2026-12-10 主人确认并放行）
- **DAG 计划**：`docs/dag-plans/2026-12-10-macos-plugin-rich-notify-challenge.json`
- **关联文档**：
  - PRD：`docs/2026-12-10-macos-plugin-notify-prd.md`
  - Spec：`docs/2026-12-10-macos-plugin-notify-spec.md`
  - 设计基线：`docs/2026-12-10-macos-plugin-notify-design.html`
- **GitHub Epic**：[#832](https://github.com/halfmoon82/multiagent-autoloop/issues/832)

---

## DAG 依赖拓扑

```text
双轨三波并行（零写范围冲突）→ 整合审阅收敛：

Track A（通知 + Mac 客户端 + DMG）:
  Wave 1: rich-notifications-dual    (UI · 双端长文本系统通知升级)
     │
  Wave 2: macos-desktop-client       (UI · 官方满幅图标 / App 式绑定页 / 多控制台标签 / 菜单栏通知)
     │
  Wave 3: macos-dmg-packaging        (非UI · Apple Silicon DMG + 满幅图标生成 + SHA-256 + 首次指引)

Track B（会话控制面 + 双模式挑战编排）:
  Wave 1: session-semantic-title     (非UI · 会话首轮智能摘要标题修复)
     │
  Wave 2: session-mcp-plugins        (UI · 行业标准插件 MCP/MCP Apps 隔离面板 + 一键导入)
     │
  Wave 3: challenge-and-source-audit (UI · 设计挑战灰/绿一键按钮 + 总览后台源码优化体检总入口)

Wave 4（双轨收敛）:
  (challenge-and-source-audit, macos-dmg-packaging) ─▶ integration-review (只读 · 独立整链整合审阅)
```

---

## 节点清单（共 7 个子 Issue）

| 节点 ID | 标题 | 依赖 | 类型 / 设计面 | GitHub Issue |
| --- | --- | --- | --- | --- |
| `session-semantic-title` | 修复会话首轮智能摘要标题（参考 Codex 异步语义提炼并锁定） | 无 | 后端 | [#833](https://github.com/halfmoon82/multiagent-autoloop/issues/833) |
| `rich-notifications-dual` | 取消 30 字上限，升级手机端与 Mac 端双端长文本系统通知 | 无 | UI（`rich-notifications`） | [#834](https://github.com/halfmoon82/multiagent-autoloop/issues/834) |
| `session-mcp-plugins` | 会话管理接入行业标准插件（MCP / MCP Apps 隔离面板）与一键导入本机配置 | `session-semantic-title` | UI（`session-plugin-panel`） | [#835](https://github.com/halfmoon82/multiagent-autoloop/issues/835) |
| `macos-desktop-client` | 构建 Mac 桌面端：官方满幅图标、App 式绑定页、多控制台并行标签与菜单栏常驻通知 | `rich-notifications-dual` | UI（`mac-binding-and-dmg`, `mac-console-tabs`） | [#837](https://github.com/halfmoon82/multiagent-autoloop/issues/837) |
| `challenge-and-source-audit` | 拆分为设计会话「启动设计挑战」灰/绿一键按钮与「总览」后台源码优化体检总入口 | `session-mcp-plugins` | UI（`design-challenge-button`, `project-source-audit`） | [#836](https://github.com/halfmoon82/multiagent-autoloop/issues/836) |
| `macos-dmg-packaging` | Apple Silicon DMG 打包脚本、官方满幅图标生成、SHA-256 校验与首次打开指引 | `macos-desktop-client` | 构建/文档 | [#838](https://github.com/halfmoon82/multiagent-autoloop/issues/838) |
| `integration-review` | 独立整链整合审阅与多端/真机验收汇总 | `challenge-and-source-audit`, `macos-dmg-packaging` | 只读整合审阅 | [#839](https://github.com/halfmoon82/multiagent-autoloop/issues/839) |
