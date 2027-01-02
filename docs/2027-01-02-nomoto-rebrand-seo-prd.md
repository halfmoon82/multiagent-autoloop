# NoMoTo 品牌统一、包名切换与 AI Agent / ADE / Harness 分类搜索优化 PRD

- **状态**：已确认（2027-01-02，主人确认直接正式落盘）
- **Plan ID**：`2027-01-02-nomoto-rebrand-seo`
- **Epic Issue**：[#1668](https://github.com/halfmoon82/multiagent-autoloop/issues/1668)
- **决策出处**：`console-session:8bdffd8a-9c01-4b4e-8323-cf88040a24d6`（主人 2027-01-02 拍板：仓库归属 `halfmoon82/nomoto` 不变、官网域名 `nomoto.socialmore.net` 不变、`package.json` 与控制台安装包名同步改为 `nomoto`、采用 AI Agent Harness / ADE 分类消歧方案，并同意直接正式落盘）
- **关联文档**：[Spec](./2027-01-02-nomoto-rebrand-seo-spec.md)｜[Issues](./2027-01-02-nomoto-rebrand-seo-issues.md)｜[DAG 计划](./dag-plans/2027-01-02-nomoto-rebrand-seo.json)｜[改动前/改动后对照页](./2027-01-02-nomoto-rebrand-seo-design.html)

---

## 1. PRD 五话题

### 1.1 问题
1. **对外品牌割裂**：GitHub 仓库仍叫 `halfmoon82/multiagent-autoloop`，简介不含 `NoMoTo`，Topics 标签为空，官网链接为空，导致在 GitHub 搜索 `nomoto` 完全找不到本项目。
2. **多处对外入口残留旧名**：`README.md` / `README.zh-CN.md` 标题仍带 `Multiagent Autoloop`；官网（`index.html`、`en.html`、`harness.html`）、`llms.txt`、控制台与手机端顶栏 Star 链接、统计默认仓库、安装包名（`multiagent-autoloop-2.6.3.tar.gz`）和 `package.json` 名称仍混用旧名。
3. **品类与消歧锚点不足**：公开搜索和 AI 知识库里 “Nomoto” 默认指向船舶转向数学模型或日本姓氏；官网结构化数据（JSON-LD）尚未补充 `Agent Harness` 关键词、子类别和显式消歧说明，`harness.html` 长文也未与软件主实体建立关联。

### 1.2 目标
1. 将所有对外名称、GitHub 仓库名、`package.json` 包名和后续控制台正式安装包名统一为 **`NoMoTo` / `nomoto` / `halfmoon82/nomoto`**。
2. 把 GitHub 门面、README、官网结构化数据和 `llms.txt` 的品类语义统一锚定到 **AI Agent Harness / ADE（Agent Development Environment）**，与无关同名实体清晰区隔。
3. 以“先兼容、后切包名”的两步发版方案保证现有用户和老版本升级链路不断裂，不丢绑定设备、不破历史归档链接。

### 1.3 成功标准（可核验）
- GitHub 上搜索 `nomoto`、`nomoto ade` 或 `nomoto agent harness` 时，能准确找到 `halfmoon82/nomoto`，且简介、官网链接、Topics 完整显示。
- 旧地址 `https://github.com/halfmoon82/multiagent-autoloop` 可自动跳转到 `https://github.com/halfmoon82/nomoto`（且不再创建旧同名仓库）。
- 官网中英文页与 `harness.html` 的 JSON-LD 均合法可解析，`software` 实体包含 `Agent Harness` 与 `ADE` 分类、子类别及消歧说明，并与 `harness.html` 互链；`llms.txt` 与 `sitemap.xml` 全部指向 `halfmoon82/nomoto`。
- 新版 `package.json` 名称为 `nomoto`，打包产出 `nomoto-<version>.tar.gz`；同时升级恢复脚本、项目识别、旧发布路径对齐逻辑均同时兼容 `multiagent-autoloop` 与 `nomoto`。
- `npm test`、`npm run test:browser` 及 `npm --prefix desktop test` 全绿；官网设计校验器与静态页检查全绿。

### 1.4 非目标（明确不改，保安全与兼容）
- **不改三个客户端的安装包唯一标识**（Android `cool.autoloop.console`、鸿蒙 `cool.autoloop.console.hm`、Mac `cool.autoloop.nomoto.desktop`）——否则老用户无法覆盖升级且已绑定设备会丢失。
- **不改上游运行时环境变量与默认目录**（`AGENT_AUTOLOOP_HOME`、`~/.agent-autoloop`、`AUTOLOOP_CONSOLE_PORT`）及本机工作目录名——避免打断已有安装。
- **不动独立的上游运行时仓库 `halfmoon82/agent-autoloop`**——保持职责边界清晰，仅在文档中明确标注为上游依赖。
- **不迁移官网域名、不新建 GitHub 组织账号**（已拍板不变）。
- **不回改历史发布记录、历史台账（`fix-ledger.jsonl`）、历史归档安装包文件名与 OSS 旧版本链接**（如 `v2.6.1`、`v2.0.0`），避免历史记录失真或老下载链接 404。

### 1.5 用户场景
1. **潜在用户搜索**：在 GitHub 或搜索引擎搜 `nomoto`、`nomoto ade`、`multi-agent harness`、`codex claude code orchestration`，第一时间看到 `halfmoon82/nomoto` 和官网，一眼明白它是本地多 Agent 研发控制面，而非船舶控制算法。
2. **AI 助手推荐与问答**：开发者问 ChatGPT / Claude / Perplexity “有哪些开源 AI Agent Harness 或 ADE 工具？”或“NoMoTo 是什么？”，AI 通过 `llms.txt`、`Schema.org`、README 和 `harness.html` 获取一致、准确的类别与边界定义。
3. **老用户平滑升级**：正在运行 `v2.6.3`（旧包名 `multiagent-autoloop`）的控制台、Mac 客户端、Android 客户端用户检查更新时，不报错、不掉设备，能平稳过渡到 `nomoto-<version>.tar.gz`。

---

## 2. 类别归属与消歧方案（解决日本姓氏 / 船舶模型混淆）

核心原则：**不跟船舶模型或姓氏抢“裸词”，而是通过「结构化身份 + 品类标签 + 高相关工具共现」，让搜索引擎和 AI 模型的上下文检索直接把 `NoMoTo` 绑定到 AI 编程工具圈。**

| 层面 | 具体改动 | 作用 |
| --- | --- | --- |
| **GitHub 门面** | 仓库名改为 `halfmoon82/nomoto`；简介：`NoMoTo (no more tool) — Local-first ADE & Agent Harness control plane for multi-agent coding (Codex, Claude Code, Antigravity, WorkBuddy)`；官网：`https://nomoto.socialmore.net/`；Topics：`nomoto`、`ade`、`agent-development-environment`、`agent-harness`、`ai-agent`、`ai-coding-agent`、`multi-agent`、`agent-orchestration`、`codex`、`claude-code`、`local-first`、`dag` | 把仓库直接放进 GitHub 的 AI Agent / Harness 话题簇，与航海模型彻底分家 |
| **README 首页** | 中英文 H1 统一改为 `# NoMoTo`，紧接品类副标（AI Agent Development Environment / Local Agent Harness Control Plane），移除旧长名标题；正文保留与 Codex、Claude Code、Antigravity、WorkBuddy 及上游 Agent Autoloop 的清晰关系 | 用户与 AI 抓取首屏 100 字就能建立正确品类心智 |
| **官网结构化数据（JSON-LD）** | 在 `index.html`、`en.html` 的 `SoftwareApplication` 中：补 `applicationSubCategory`（`AI Agent Development Environment (ADE) / Agent Harness`）、补 `keywords`（加入 `Agent Harness`、`AI coding agent orchestration`）、补 `disambiguatingDescription`（明确声明为软件研发控制面，与 Nomoto 船舶转向模型及日本姓氏无关）；把 `codeRepository` / `sameAs` 切到 `halfmoon82/nomoto` | 给 Google/Bing/AI 爬虫提供机器可读的“精确户口”与实体消歧声明，不打扰人类阅读体验 |
| **长文与软件实体互链** | 在 `harness.html` 的 `Article` Schema 中加上 `about` 指向 `https://nomoto.socialmore.net/#software`；同步更新 `sitemap.xml` 的 `lastmod` | 把高密度长文“Harness 之上的 Harness”的品类权重导流给 `NoMoTo` 主实体 |
| **AI 检索名片（`llms.txt`）** | 补充 `Category`（ADE / Agent Harness / multi-agent coding orchestration）、`Disambiguation`（software tool, unrelated to Nomoto ship model or Japanese surname）、`Works with`（Codex / Claude Code / Antigravity / WorkBuddy）；所有仓库和文档链接切到 `halfmoon82/nomoto` | 直接服务支持 `llms.txt` 与检索增强生成的 AI 工具 |
| **后续站外共现（推广阶段，非本轮阻塞）** | 在 Awesome AI Agents / Awesome Claude Code / Awesome Codex 等开发者清单、中英文技术社区文章中，统一用“NoMoTo = 本地 AI Agent Harness / ADE”句式并回链官网与 `halfmoon82/nomoto` | 仅靠自己站点是“报户口”；外部开发者社区的同语境引用才是 AI 和搜索稳定推荐的关键 |

---

## 3. “全名 + package + 安装包”两步零断链切换方案

1. **阶段 A（本 DAG 计划范围，先合并并作为过渡兼容版 `v2.6.4` 基础）**：
   - 放宽 `src/console-recovery.mjs`、`src/projects.mjs`、`src/rules-release-paths.mjs` 三处只认旧名的校验，使其同时兼容 `multiagent-autoloop` 与 `nomoto`。
   - 切换 GitHub 外链、README、官网 Schema 消歧与 `llms.txt`、控制台与手机端顶栏链接、统计默认仓库、更新来源文案与安装指引。
   - 保留 `LEGACY_RELEASE_REPO` / `LEGACY_UPDATE_REPO` / `DESKTOP_LEGACY_RELEASE_REPO` 双向兼容别名与历史归档下载链接不动。
2. **阶段 B（阶段 A 合并且获安静窗口授权后执行，人工发版窗口）**：
   - B1：安静窗口执行 GitHub `halfmoon82/multiagent-autoloop` 原地更名为 `halfmoon82/nomoto` → 补简介、官网、Topics → 重新发布官网 → 实测旧地址跳转与 `gh search repos nomoto`。
   - B2：发布过渡兼容版 `v2.6.4`（让存量服务先拿到双名兼容恢复逻辑）。
   - B3：另开 PR 将根 `package.json` `name` 与 `package-lock.json` 根名称改为 `nomoto`，打包产出 `nomoto-2.7.0.tar.gz` 同步发布至 GitHub Releases 与 OSS，并更新官网当前主下载链接（保留 `v2.6.1` / `v2.0.0` 等历史归档旧链接不动）。

---

## 4. 设计基线门禁说明

因本计划阶段 A 修改 `public/index.html`、`mobile/app/www/index.html`、`mobile/app/www/update.mjs` 与 `scripts/lib/nomoto-site/*.html` 的外链、来源文案和 `<head>` 元数据（**零视觉布局变化**），控制台 `src/dag-plan.mjs` 按文件路径识别为 UI 节点。主人已于 2027-01-02 确认 `schema: 2` 改动前/改动后对照页（[2027-01-02-nomoto-rebrand-seo-design.html](./2027-01-02-nomoto-rebrand-seo-design.html) 及同名 PDF 与清单），并写入正式批准记录 `docs/design/2027-01-02-nomoto-rebrand-seo/design-approval.json`，阶段 A DAG 已具备建链放行条件。

---

## 5. 验证入口

- `npm test`
- `npm run test:browser`
- `npm --prefix desktop test`
- 线上切换后：`gh repo view halfmoon82/nomoto`、`gh search repos nomoto`、旧地址跳转检查、官网 JSON-LD 与 `llms.txt` 线上回读。
