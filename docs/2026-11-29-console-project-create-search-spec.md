# 控制台「新建项目 + 会话搜索」Spec — 2026-11-29

对应 PRD：docs/2026-11-29-console-project-create-search-prd.md。计划：docs/dag-plans/2026-11-29-console-project-create-search.json。
设计基线：docs/design/2026-11-28-console-project-create-search-baseline/（designDigest 8434c2c5…，已批准）。

## 1. 新建项目

### 后端 `src/project-create.mjs`（新）

- `createProject({ name, root })`：name 必须 kebab-case（`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`）；root 默认 `/Volumes/Storage/Projects`，可由 config.json 覆盖；目标路径必须 realpath 后仍在 root 内。
- 步骤：建目录 → `git init` → 初始提交（README 或 .gitkeep）→ `gh repo create <name> --private` → 关联 origin → 首次推送。任一步失败按类型返回结构化错误（local/remote），本地失败清理新建目录，远端失败保留本地。
- 幂等与并发：同名已存在直接报错；创建过程加锁防并发同名。
- 复用 `src/git-safe.mjs` 的 hardened Git 执行，不新造进程调用。

### API

- `POST /api/projects`：走既有写操作安全校验（Host/Origin、X-Console-Request、JSON 内容类型、参数校验）；成功后项目因 `.git` 存在被 discoverGitProjects 自动发现（注意缓存 TTL，必要时失效缓存）。

### 前端

- 页头项目选择器旁「＋」纯图标按钮（aria-label/title「新建项目」）→ 面板：名称输入（实时 kebab-case 校验）、路径与远端地址实时预览、创建中状态、成功/失败（本地/远端分类）提示；成功后就地插入下拉并选中。
- 渲染用 textContent 等安全方式，不拼接不可信 HTML。

## 2. 会话搜索

- 匹配字段：标题/首轮提示词/项目名/归档摘要（归档条目摘要取自 session-archive 既有存档元数据；不足时在 API 层补只读摘要，不读全文转录）。
- 结果分「进行中」「已归档」两组展示，各组标注条数；每条显示命中来源；关键词高亮。
- 点进行中结果打开会话工作区；点已归档结果打开只读归档视图（沿用 archivedView 既有交互）。
- 无结果时如实提示并说明覆盖范围；搜索在现有会话页信息架构内完成，不新增页面。

## 3. 验收命令

```bash
npm test
npm run test:browser
```

## 4. 边界

- 不存储 GitHub token；远端创建走 gh CLI 既有登录态。
- 搜索为本地过滤 + 既有归档元数据，不引入索引服务。
- 移动端 App 不在本计划写范围。
