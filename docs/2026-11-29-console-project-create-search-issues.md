# 控制台「新建项目 + 会话搜索」节点清单 — 2026-11-29

计划：docs/dag-plans/2026-11-29-console-project-create-search.json（plan_id: `2026-11-29-console-project-create-search`）
设计基线：docs/design/2026-11-28-console-project-create-search-baseline/（已批准，digest 8434c2c5…）
波次：wave-0 → wave-1（两节点写范围重叠，串行）

## N1 project-create（wave-0，standard）

新建项目：后端模块 + API + 页头「＋」入口与创建面板。

- `src/project-create.mjs`：createProject（kebab-case 校验、root 限 /Volumes/Storage/Projects 可配置、realpath 防越界、git init + 初始提交 + gh 私有远端 + origin + 推送、本地失败清目录、远端失败保留可重试、并发锁），复用 git-safe。
- `POST /api/projects`：既有写安全校验全过；成功后项目自动被发现（处理发现缓存）。
- 前端：页头纯「＋」图标按钮 + 创建面板（实时校验/预览/创建中/成功/分类失败），成功后就地插入并选中；安全渲染。
- 验收：单测覆盖校验/越界/本地失败清理/远端失败保留/幂等；浏览器回归覆盖创建面板交互；`npm test` + `npm run test:browser` 通过。
- 设计归属：surface `project-create` 全部 states（form/success/error）与 interactions（open-create-entry/path-preview/submit-create/remote-repo-link）。

## N2 session-search（wave-1，standard，depends_on: N1）

会话搜索：进行中 + 已归档分组关键词搜索。

- 匹配标题/首轮提示词/项目名/归档摘要；归档摘要取 session-archive 既有元数据，不足时 API 层补只读摘要（不读全文转录）。
- 结果分组（进行中/已归档）+ 条数 + 命中来源 + 关键词高亮；点进行中开会话工作区，点已归档开只读归档视图；无结果如实提示覆盖范围。
- 修复现有搜索「只过滤当前标签三字段」的缺陷，保留标签页切换清空搜索的既有行为或按实现合理性调整并在 PR 说明。
- 验收：单测覆盖匹配字段/分组/空结果；浏览器回归覆盖搜索→分组→打开归档视图链路；`npm test` + `npm run test:browser` 通过。
- 设计归属：surface `session-search` 全部 states（results/empty-result）与 interactions（keyword-search/grouped-active-archived/open-archived-result）。
