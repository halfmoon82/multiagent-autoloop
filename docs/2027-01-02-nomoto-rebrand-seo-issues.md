# Issues 清单：NoMoTo 品牌统一、包名切换与 AI Agent / ADE / Harness 分类搜索优化

- **状态**：已确认（2027-01-02）
- **Plan ID**：`2027-01-02-nomoto-rebrand-seo`
- **Epic**：[#1668](https://github.com/halfmoon82/multiagent-autoloop/issues/1668)
- **关联文档**：[PRD](./2027-01-02-nomoto-rebrand-seo-prd.md)｜[Spec](./2027-01-02-nomoto-rebrand-seo-spec.md)｜[DAG 计划](./dag-plans/2027-01-02-nomoto-rebrand-seo.json)｜[改动前/改动后对照页](./2027-01-02-nomoto-rebrand-seo-design.html)

## 阶段 A · 自动 DAG 节点（3 业务节点 + 1 只读整合审阅）

| 节点 ID | 子 Issue | 波次 | 依赖 | UI 表面 | 范围摘要 |
| --- | --- | --- | --- | --- | --- |
| `compat-dual-name` | [#1669](https://github.com/halfmoon82/multiagent-autoloop/issues/1669) | wave-0 | 无 | 非 UI | 放宽恢复校验/项目发现/旧路径对齐 3 处硬校验支持双名，更新默认仓与 `clientInfo`，补双名回归测试 |
| `site-seo-geo` | [#1670](https://github.com/halfmoon82/multiagent-autoloop/issues/1670) | wave-0 | 无 | `site-repo-links-and-schema` | 统一 README 与官网外链至 `halfmoon82/nomoto`，补齐 ADE/Harness 子类与消歧 Schema、`harness.html` 互链、`llms.txt` 与 `sitemap.xml` |
| `client-links-stats` | [#1671](https://github.com/halfmoon82/multiagent-autoloop/issues/1671) | wave-0 | 无 | `console-topbar-links`, `mobile-update-source-copy` | 切换网页/手机端顶栏仓库链接、更新来源文案、下载统计默认仓库与安装指引（保留 legacy 兜底常量） |
| `integration-review` | [#1672](https://github.com/halfmoon82/multiagent-autoloop/issues/1672) | wave-1 | 全部 3 业务节点 | 只读审查 | 全链只读审阅 + `npm test` / `test:browser` / `desktop test` 全绿 + P0–P2 清零 |

## 阶段 B · 人工授权与发版窗口事项（非本 DAG 自动节点）

| 步骤 | 内容 | 前置条件 |
| --- | --- | --- |
| B1 | 安静窗口将 `halfmoon82/multiagent-autoloop` 原地更名为 `halfmoon82/nomoto`，配置简介、官网与 Topics，重发官网并线上回读核验 | 阶段 A 合并且无在途 DAG |
| B2 | 发布过渡兼容版 `v2.6.4`（使存量部署具备双名恢复与识别能力） | 阶段 A 合并 |
| B3 | 另开 PR 将 `package.json` / `package-lock.json` 名称改为 `nomoto`，发布 `v2.7.0`（`nomoto-2.7.0.tar.gz`）并切换官网当前主下载链接 | B2 已发布 |
