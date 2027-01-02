# 技术规格 Spec：NoMoTo 品牌统一、包名切换与 AI Agent / ADE / Harness 分类搜索优化

- **状态**：已确认（2027-01-02）
- **Plan ID**：`2027-01-02-nomoto-rebrand-seo`
- **Epic Issue**：[#1668](https://github.com/halfmoon82/multiagent-autoloop/issues/1668)
- **对应 PRD**：[2027-01-02-nomoto-rebrand-seo-prd.md](./2027-01-02-nomoto-rebrand-seo-prd.md)
- **执行计划**：[docs/dag-plans/2027-01-02-nomoto-rebrand-seo.json](./dag-plans/2027-01-02-nomoto-rebrand-seo.json)
- **设计对照页**：[2027-01-02-nomoto-rebrand-seo-design.html](./2027-01-02-nomoto-rebrand-seo-design.html)

## 1. 阶段 A 节点拓扑与写范围隔离（3 并行 + 1 只读整合审阅）

| 波次 | 节点 ID | Issue | 依赖 | UI 表面 | 写范围（零重叠） |
| --- | --- | --- | --- | --- | --- |
| wave-0 | `compat-dual-name` | [#1669](https://github.com/halfmoon82/multiagent-autoloop/issues/1669) | 无 | 非 UI | `src/console-recovery.mjs`, `src/projects.mjs`, `src/rules-release-paths.mjs`, `src/pr-review-wiring.mjs`, `src/scheduling-session.mjs`, `scripts/console-recovery-drill.mjs`, `test/console-recovery.test.mjs`, `test/rules-release-paths.test.mjs`, `test/approved-projects.test.mjs`, `test/project-create.test.mjs`, `test/scheduling-session.test.mjs`, `test/pr-review-chain.test.mjs` |
| wave-0 | `site-seo-geo` | [#1670](https://github.com/halfmoon82/multiagent-autoloop/issues/1670) | 无 | `site-repo-links-and-schema` | `README.md`, `README.zh-CN.md`, `scripts/lib/nomoto-site/index.html`, `scripts/lib/nomoto-site/en.html`, `scripts/lib/nomoto-site/harness.html`, `scripts/lib/nomoto-site/llms.txt`, `scripts/lib/nomoto-site/sitemap.xml`, `scripts/lib/nomoto-site/robots.txt`, `test/nomoto-public-overview.test.mjs` |
| wave-0 | `client-links-stats` | [#1671](https://github.com/halfmoon82/multiagent-autoloop/issues/1671) | 无 | `console-topbar-links`, `mobile-update-source-copy` | `public/index.html`, `mobile/app/www/index.html`, `mobile/app/www/update.mjs`, `mobile/app/native/test/cool/autoloop/console/update/UpdateVerifierTest.java`, `scripts/lib/github-public-stats.mjs`, `docs/install/playbook.md`, `test/brand-parity.test.mjs`, `test/github-public-stats.test.mjs`, `test/mobile-update.browser.test.mjs` |
| wave-1 | `integration-review` | [#1672](https://github.com/halfmoon82/multiagent-autoloop/issues/1672) | 上述 3 节点 | 只读审查 | `[]` |

## 2. 分节点规格

### 2.1 `compat-dual-name`（#1669）

1. `src/console-recovery.mjs`：定义 `ALLOWED_RELEASE_NAMES = new Set(['multiagent-autoloop', 'nomoto'])`，第 16 行改为 `requireSafe(ALLOWED_RELEASE_NAMES.has(name) && /^\d+\.\d+\.\d+$/.test(version), 'release-name')`。保留第 26 行 `pkg.name === name` 严格相等校验（拒绝 manifest 与 `package.json` 名称错配）。
2. `src/projects.mjs`：第 432 行改为与第 64 行一致：`if (!['multiagent-autoloop', 'nomoto'].includes(pkg?.name)) continue;`。
3. `src/rules-release-paths.mjs`：第 8 行正则改为匹配 `releases/(?:multiagent-autoloop|nomoto)-<任意版本>`，保持“目标路径不存在时不改写（fail closed）”、写前备份、原子替换与审计日志不变。
4. `src/pr-review-wiring.mjs`：默认参数 `repo` 改为 `'halfmoon82/nomoto'`（仍经既有双向等价归一处理旧远端）。
5. `src/scheduling-session.mjs`：第 1908 行 `clientInfo` 改为 `{ name: 'nomoto-console', title: 'NoMoTo 控制台', version: '0.1.0' }`。
6. `scripts/console-recovery-drill.mjs`：演练脚本支持传入或覆盖 `nomoto` 与 `multiagent-autoloop` 双名。
7. 回归测试：覆盖 `nomoto` 包校验通过、`multiagent-autoloop` 旧包兼容通过、未知包名与 manifest/`package.json` 错配拦截、`releases/nomoto-<ver>/` 与 `releases/multiagent-autoloop-<ver>/` 路径对齐与缺文件 fail-closed。

### 2.2 `site-seo-geo`（#1670）

1. `README.md` / `README.zh-CN.md`：
   - H1 改为纯 `# NoMoTo`，紧跟副标 `AI Agent Development Environment (ADE) & Local Harness Control Plane`（中文：`AI Agent 开发环境（ADE）与本地 Harness 控制面`），移除旧长名 `# NoMoTo · Multiagent Autoloop`。
   - 正文保留“基于开源 Agent Autoloop”与上游依赖边界说明，以及 Codex / Claude Code / Antigravity / WorkBuddy 共现锚点。
2. `scripts/lib/nomoto-site/index.html` 与 `en.html`：
   - 所有 `https://github.com/halfmoon82/multiagent-autoloop` 链接（`codeRepository`、`sameAs`、Star 按钮、文档链接、`git clone`、Releases 备用链接）统一改为 `https://github.com/halfmoon82/nomoto`。
   - **禁止**把产品名与品类拼成 `NoMoTo ADE` 或 `NoMoTo（ADE）`（既有 `docs/design/2026-12-13-nomoto-ade-landing/verifiers/landing-ade.verify.mjs` 硬性校验禁止该拼接）。
   - JSON-LD `SoftwareApplication` 补充：
     - `"applicationSubCategory": "AI Agent Development Environment (ADE) / Agent Harness"`
     - `"keywords"` 补充 `Agent Harness`、`AI coding agent orchestration`
     - `"disambiguatingDescription"`（中文版：`开源本地优先的 AI Agent 开发环境（ADE）与多 Agent Harness 控制面，用于软件研发编排，与 Nomoto 船舶转向数学模型及日本姓氏无关。`；英文版：`Open-source local-first AI Agent Development Environment (ADE) and multi-agent harness control plane for software development — unrelated to the Nomoto ship-steering model or the Japanese surname.`）
   - **保留历史归档及阶段 A 当前安装包链接不动**（`v2.6.1`、`v2.0.0` 等归档以及阶段 A `CURRENT_VERSION` 对应 `.tar.gz` 直到阶段 B 发 `nomoto-2.7.0.tar.gz` 时再切换）。
   - 保持 `data-surface-id`、样式、视觉布局、10 问 FAQ 与统计标记不变。
3. `scripts/lib/nomoto-site/harness.html`：仓库与 Releases 链接切到 `halfmoon82/nomoto`；JSON-LD `Article` 新增 `"about": { "@id": "https://nomoto.socialmore.net/#software" }`。
4. `scripts/lib/nomoto-site/llms.txt`：全部仓库与对比文档链接切到 `halfmoon82/nomoto`；新增 `Category`、`Disambiguation`、`Works with` 三条精简锚点行。
5. `scripts/lib/nomoto-site/sitemap.xml`：更新 `<lastmod>` 为实际修改日期；`robots.txt` 保持放行并可补充常见 AI 搜索爬虫显式 `Allow: /`（`*` 仍保留）。
6. `test/nomoto-public-overview.test.mjs`：迁移 `GH_DOCS`、`codeRepository`、Releases 链接与 Star 按钮断言至 `halfmoon82/nomoto`，新增 `applicationSubCategory`、`disambiguatingDescription`、`Agent Harness` 关键词与 `harness.html` `about` 断言。

### 2.3 `client-links-stats`（#1671）

1. `public/index.html` 与 `mobile/app/www/index.html`：顶栏 `powered by halfmoon82` 与空心星标 `☆` 链接统一改为 `https://github.com/halfmoon82/nomoto`（保持 `target="_blank" rel="noopener noreferrer"`、零接口调用、零视觉改动）。
2. `mobile/app/www/update.mjs`：检查源/下载源文案中的 `github.com/halfmoon82/multiagent-autoloop` 改为 `github.com/halfmoon82/nomoto`。
3. `scripts/lib/github-public-stats.mjs`：`DEFAULT_GITHUB_REPO` 改为 `'halfmoon82/nomoto'`。
4. `docs/install/playbook.md`：仓库 URL 与克隆/更新指引统一指向 `halfmoon82/nomoto`，并在「已有安装升级」补充说明：若旧版恢复脚本早于过渡版 `v2.6.4`，需先升过渡版再切到 `nomoto-<version>.tar.gz`。
5. **明确保留不动**：`src/update-check.mjs` 的 `LEGACY_RELEASE_REPO`、`public/update-check.mjs` 的 `LEGACY_UPDATE_REPO`、`desktop/src/main.mjs` 的 `DESKTOP_LEGACY_RELEASE_REPO` 继续保留 `'halfmoon82/multiagent-autoloop'` 作双向等价兼容兜底；`mobile/app/www/vendor/LICENSE` 属第三方历史声明不改动。
6. 更新测试断言：`mobile/app/native/test/cool/autoloop/console/update/UpdateVerifierTest.java`、`test/brand-parity.test.mjs`、`test/github-public-stats.test.mjs`、`test/mobile-update.browser.test.mjs`（若 `mobile-update.browser.test.mjs` 中旧地址用于校验兼容性则保留双例或同步说明）。

### 2.4 `integration-review`（#1672）

- 只读核验 3 个业务节点交付 PR 的边界隔离、双向兼容、JSON-LD 合法性与禁用拼接检查（`landing-ade.verify.mjs`）、App ID/环境变量/历史归档零误改，运行 `npm test`、`npm run test:browser`、`npm --prefix desktop test` 确认全绿且 P0–P2 清零。

## 3. 阶段 B 执行清单（非自动 DAG，需安静窗口与人工授权）

**切勿在 `v2.6.4` 过渡版发布前提前将根 `package.json` 改为 `nomoto`。**

1. **B1 · GitHub 原地更名与门面配置（安静窗口，无在途 DAG）**：
   - 核验无活跃 DAG 与发版任务后，将 `halfmoon82/multiagent-autoloop` 原地更名为 `halfmoon82/nomoto`。
   - 设置：
     - `description`: `NoMoTo (no more tool) — Local-first ADE & Agent Harness control plane for multi-agent coding (Codex, Claude Code, Antigravity, WorkBuddy)`
     - `homepage`: `https://nomoto.socialmore.net/`
     - `topics`: `nomoto`, `ade`, `agent-development-environment`, `agent-harness`, `ai-agent`, `ai-coding-agent`, `multi-agent`, `agent-orchestration`, `codex`, `claude-code`, `local-first`, `dag`
   - 重新发布官网（`nomoto.socialmore.net`），验证旧 URL 301/跳转、`gh search repos nomoto` 可命中、JSON-LD 与 `llms.txt` 线上回读一致。
2. **B2 · 发布过渡兼容版 `v2.6.4`**：确保存量部署先获得支持 `multiagent-autoloop` 与 `nomoto` 双名的恢复脚本与项目识别逻辑。
3. **B3 · 正式切包名与安装包名并发 `v2.7.0`**：
   - 另开分支/PR：根 `package.json` `"name": "nomoto"` 与 `package-lock.json` 根名称同步改为 `"nomoto"`；`scripts/release.mjs` 自动生成 `nomoto-2.7.0.tar.gz`；更新官网中英文页当前主下载链接为 `nomoto-2.7.0.tar.gz`（保留 `v2.6.4` / `v2.6.1` / `v2.0.0` 等历史归档原链接不动）；同步更新 `test/nomoto-public-overview.test.mjs` 主链接断言及受影响单测。
   - 发布 `v2.7.0` 至 GitHub Releases 与 OSS，实测从 `v2.6.4` 升级至 `nomoto-2.7.0.tar.gz` 与回滚旧包名均通过。

## 4. 风险与回退

- 若 GitHub 更名后发现外部引用报错，GitHub 会自动重定向旧 URL（切勿重建旧同名仓 `multiagent-autoloop`）；本机工作树远端可在窗口后批量 `git remote set-url origin https://github.com/halfmoon82/nomoto.git`。
- 若 `v2.7.0` 发现包名相关回归，保留的 `multiagent-autoloop` 双名兼容支持直接回滚至 `v2.6.4`。
