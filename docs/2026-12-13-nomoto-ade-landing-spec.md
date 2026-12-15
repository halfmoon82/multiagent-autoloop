# 技术 Spec：NoMoTo ADE 落地页（保留原页面）、中英双语、仅网页下载统计与更新分流

- 日期：2026-12-13
- 关联 PRD：[2026-12-13-nomoto-ade-landing-prd.md](./2026-12-13-nomoto-ade-landing-prd.md)
- 状态：技术方案草案；前置核验通过、设计稿重新确认后才拆 DAG
- 基线：`origin/main`（以最新远端为准；本机主 checkout 落后，不在旧代码上判断）
- 依赖：#959（页面文件明细）合并或以其分支为基线；#961 计划升版（Mac 分流并入下一次 DMG）

## 1. 范围与硬约束

### 1.1 本轮做

- 落地页文案：**保留现有十段式页面和原有内容**，只做增量修改；NoMoTo 名称不变；保留“NoMoTo 意为 no more tool”；删除 no more laptop；增加 ADE 品类说明；在现有对比段内增加 Orca/Mira 同类对比；在“多端与自举”段内增加 3 段脱敏实际运行演示。
- 中英双语：中文页 `index.html` + 英文页 `en.html`，英文页按同结构翻译，静态切换，不加页面脚本；App 不做英语化。
- SEO/GEO 技术项：JSON-LD 扩展、`robots.txt`、`sitemap.xml`、`llms.txt`、canonical/description、移动端与无障碍检查。
- 仅网页下载的真实统计：`dl.nomoto.socialmore.net` 直连 OSS；人数、次数、今日新增；日志由阿里云分批投递、通常延迟数小时；无页面脚本。
- 本机网页控制台的国家判断：无 `cf-ipcountry` 时请求 `/cdn-cgi/trace`；App 不改；Mac 并入 #961。

### 1.2 本轮不做

- 不改产品名、域名、仓库名、APK 包名、签名证书。
- 不重新发 APK；不单独发 DMG；不改三端界面名称。
- 不做实时计数服务、不加页面脚本、不做秒级/分钟级刷新。
- 不统计客户端自动更新；页面脚注写明“仅统计网页下载”。
- 不改调度核心、权限矩阵、审阅链。
- App 不做英语化；本轮只做中英两版，不做其他语言。
- 百度/必应提交、站外内容、GitHub 简介/topics 更新，均为发布后单独授权事项，不作为 DAG 完成条件。

### 1.3 已核实的现状约束

- 站点在 Cloudflare 后面；安装包命中缓存时 `max-age=14400`，连续下载后两次不回源，OSS 日志只有 1 条。因此统计必须走 DNS-only 的 `dl.`。
- 三端更新地址白名单精确匹配 `nomoto.socialmore.net`：`src/update-check.mjs`、`desktop/src/main.mjs`、`public/update-check.mjs`、`mobile/app/www/update.mjs`、`UpdateVerifier.java`。`dl.` 不得进入三端下载清单。
- 现有统计只返回 `uniqueIps`；没有次数、今日新增、日志拉取、页面上传、定时任务、失败告警。
- `STATS_BAR_RE` 在第一个 `</div>` 停止，嵌套结构会截断 HTML；必须改成成对标记替换。
- App 经 Cloudflare 隧道访问时，`src/server.mjs` 透传请求头，`resolvePreferredSource` 已能读 `cf-ipcountry`；远程网页控制台同理。真正缺国家的是本机 127.0.0.1 网页控制台和 Mac 主进程。

## 2. 前置核验（不通过不拆 DAG）

前置核验是只读/人工步骤，不是 DAG 节点。任一项不通过，回到设计。

1. **真实日志样本**：从阿里云 OSS 日志投递取一行真实访问日志，确认：
   - 是否为标准 CLF 或阿里云字段序列；
   - 是否有独立的“访问域名/Host”字段；
   - `remote_ip`、时间、状态码、`bytes_sent`、请求路径是否可稳定解析。
   把真实日志脱敏后存为 `test/fixtures/oss-access-log-real-sample.txt`，作为解析器测试样本。
2. **日志分离**：若日志没有访问域名字段，必须确认 `dl.` 使用独立的日志前缀或独立桶；否则主域与 `dl.` 日志无法区分，停止。
3. **`dl.` 绑定**：确认 `dl.nomoto.socialmore.net` 可建 DNS-only CNAME 到 OSS，关闭 Cloudflare 代理；确认 `*.socialmore.net` 证书覆盖 `dl.`，并能绑定到 OSS 自定义域名。
4. **日志投递**：确认 OSS 访问日志投递已开启、目标位置、保留期；日志桶私有。
5. **任务机器与凭据**：确认每小时任务跑在哪台机器、是否常开、使用哪份凭据；优先复用已有部署机和现有只读 AK/SK；新建凭据需单独授权。确认失败告警渠道（本机日志 + 控制台通知/邮件）。
6. **依赖**：#959 已合并或以其分支为基线；#961 计划升版并重新确认。

## 3. 落地页与 SEO/GEO

### 3.1 页面文案

> 原则：**不重做整页**。保留现有十段式架构、原有文案、四层架构、六大机制、三条实践、部署边界、FAQ 与下载卡；只增量加入 ADE 品类说明、ADE 同类对比和演示位。



- 标题保持：`NoMoTo — 本地 AI Agent 调度控制台与多 Agent 并行研发控制面`。
- 首段改为：`NoMoTo 意为 no more tool，是一套本地优先的 ADE（Agent Development Environment，智能体开发环境）类产品……`
- 全页 0 处 `no more laptop`；0 处 `NoMoTo（ADE）` / `NoMoTo ADE`；至少 1 处“NoMoTo 属于 ADE 类产品”。
- 竞品对比放在现有“协作方式/对比”段内，保持正文 10 个 `<section>`；表头为“ADE 同类产品对比”，三列 NoMoTo / Orca / Mira。
- 对比维度：形态与部署位置、开源/闭源、多 Agent 并行方式、团队协作、无人值守自动推进、独立审阅与合并门禁、手机端决策、收费方式、适合谁。
- 每个竞品结论附来源链接和“资料截至 2026-12-13”；未知写“公开资料未说明”；不写会过期的排名（如“Product Hunt 当天第一”）。
- 来源存证：`docs/2026-12-13-competitor-sources.md`，含 URL、访问日期、截图文件名；截图放 `docs/` 下，避免深层目录。

### 3.1.1 中英双语结构

- 中文页：`https://nomoto.socialmore.net/`，`<html lang="zh-CN">`，canonical 指向自身。
- 英文页：`https://nomoto.socialmore.net/en.html`，`<html lang="en">`，canonical 指向 `https://nomoto.socialmore.net/en.html`。
- 两页头部和底部都有语言切换：中文页写 `English`，英文页写 `中文`；链接为纯 `<a>`，不加脚本。
- `hreflang`：zh-CN 指向 `/`，en 指向 `/en.html`，x-default 指向 `/`。
- JSON-LD 的 `inLanguage` 分别为 `zh-CN` 和 `en`；两页 FAQ、竞品表、下载版本、统计口径、免责声明保持事实一致。
- 英文页文案用直译，不新增未经证实的能力；NoMoTo 英文表述为 `NoMoTo means no more tool`。
- 统计栏标记、`data-stat` 属性、`dl.` 下载链接在两页完全一致；统计同步任务同时更新两页。
- `sitemap.xml` 收录 `/` 与 `/en.html`，`llms.txt` 同时列出两页。

### 3.1.3 三类会话设计优势段

- 在“六大核心治理机制”段内、现有六张机制卡之后，新增“三类会话设计”子块（不新增 section，保持 10 段）。
- 三张卡：① 会话设计思想；② S1 语义评分选会话（首轮五维评分、达标出卡、主人一键切换）；③ 设计挑战 + 源码体检（优化编排三棒）。
- 页面链接 `docs/2026-12-13-session-design.md`；三张卡都要有完整句，不写口号。
- 事实口径：S1 评分与改开卡片已上线（`src/scheduling-session.mjs` 的 `BRANCH_DISCIPLINE_PROMPT`/`UPGRADE_LINE`）；切换由主人一键确认，不无声切换。
- 设计挑战与源码体检由 `src/opt-chain.mjs` 三棒（explore/falsify/verify，≤2 轮）自动执行；页面与完整说明按“已实现”写，不写“规划中”。
- 代码证据：`session-permission.mjs`、`card-router.mjs`、`card-quality.mjs`、`dag-tier.mjs`、`platform-models.mjs`、`opt-chain.mjs`。

### 3.1.2 竞品对比口径

- 对比必须基于 NoMoTo 代码、Orca 代码/文档和 Mira 公开文档；完整证据写进 `docs/2026-12-13-competitor-comparison.md`，页面链接该文档。
- 三家都能跑任务，不能写“Orca/Mira 只能面向智能体、不能做任务”。
- Orca 不是绘画工具；它支持 Orchestration（Run/Task/Dispatch/worker/decision gate，Task 有 dependencies，标注实验性）、Bots（Slack/Linear/GitHub/定时）、并行 worktree、diff 审阅、GitHub auto-merge、远程 server/SSH/cloud VM、iOS/Android。
- Orca 的权限默认是 Full access，权限由 Agent 决定，官方明确“不是保证”；NoMoTo 的优势是把权限矩阵、独立审阅/合并门禁、设计基线门禁、DAG 无人值守闭环和成本/台账写进控制面代码。
- Mira 是闭源多人协作 Agent 工作台；代码级细节写“公开资料未说明”，不替它补能力。
- 页面必须同时写 NoMoTo 的边界：无 Slack/Linear 连接器、无内置远程 VM、无 iOS、Agent 目录较窄、团队协作弱于 Mira。
- 对比表必须有“客户端/协作”行：NoMoTo = Web + macOS DMG + Android APK，产品语言决策卡，本地单机/小团队；Orca = 桌面 + iOS/Android + Slack/Linear/GitHub Bots；Mira = 桌面 + 移动端 + 多人团队空间。
- 加一条“与 Slack 的定位差异”：NoMoTo 的 APK/Mac 端是任务拍板入口，项目/会话/决策卡同一上下文；Slack 的多人频道、权限、搜索和集成更强。页面写“单人/小团队任务拍板更聚焦；团队协作 Slack 更强”，不写“全面超越 Slack”。

- 页面用“默认工作单位 + 无人值守闭环 + 独立审阅/合并门禁”三行表达差别，不写绝对化结论。

### 3.2 下载区

- 中文页和英文页的下载区列出 v2.1.0 控制台 tar.gz、Android 签名 APK、macOS DMG 及各自 SHA-256；链接走 `https://dl.nomoto.socialmore.net/releases/<tag>/<asset>`；保留 GitHub 备用链接和 v2.0.0 归档入口。
- v2.0.0 归档入口保留，OSS 链接也走 `dl.`。
- 两页的统计栏都使用成对标记：
  ```html
  <!-- STATS:BEGIN -->
  <div class="stats-bar" role="status">…三个数字 + 统计截至 + 刷新链接 + 脚注…</div>
  <!-- STATS:END -->
  ```
- 三个数字用稳定属性：`data-stat="people"`、`data-stat="downloads"`、`data-stat="today"`；时间用 `data-stat="updated"`。
- 脚注口径：仅统计网页下载（`dl.nomoto.socialmore.net`），不含客户端自动更新；按出口 IP 哈希去重，不存明文 IP；同一 IP 跨版本/跨平台只算 1 人；次数按 30 分钟会话合并；今日按北京时间零点切日；日志由阿里云分批投递，通常延迟数小时（偶发更久）。
- 预算耗尽状态：预算到 100% 时，下载链接切回主域名，统计栏显示“本月统计下载额度已用完，下载照常，统计暂停”；恢复由主人决定。
- 页面不运行任何可执行脚本，只保留 1 段 `application/ld+json`。

### 3.3 SEO/GEO 文件

新增到 `scripts/lib/nomoto-site/` 并在发布时上传：

- `robots.txt`：允许 Baiduspider、Bytespider、Sogou web spider、360Spider、Googlebot、Bingbot；声明 sitemap。
- `sitemap.xml`：收录 `/` 与 `/en.html`，`lastmod` 用发布日。
- `llms.txt`：一页式产品事实（名称、品类、部署方式、核心能力、仓库、下载页、对比页锚点），同时列出中文页和英文页，纯文本，不夸张、不写未证实数据。
- JSON-LD 增加 `Organization` 和 `BreadcrumbList`；`SoftwareApplication.applicationCategory` 用 `DeveloperApplication`；`keywords` 含 `ADE`、`Agent Development Environment`、`多 Agent 调度`；两页分别设置 `inLanguage`。
- FAQ 从 8 条增至 10 条：新增“NoMoTo 属于哪类工具？”和“NoMoTo 与 Orca/Mira 有什么区别？”；同步更新 JSON-LD 和页面 `<details>`。

### 3.4 页面测试

更新 `test/nomoto-public-overview.test.mjs`：

- 中文页和英文页都只允许 1 个 `<script>`，且为 `application/ld+json`；0 个内联事件。
- 两页都 0 处 `no more laptop`；中文页至少 1 处 `no more tool`，英文页至少 1 处 `no more tool`。
- 两页至少 1 处 ADE 品类归类句；0 处 `NoMoTo（ADE）` / `NoMoTo ADE`。
- 两页对比表都含 Orca、Mira、来源链接、`2026-12-13`。
- 两页统计标记成对存在，三个 `data-stat` 齐全；页面无脚本。
- 两页所有 OSS 下载链接为 `https://dl.nomoto.socialmore.net/...`；GitHub 备用链接存在。
- 两页正文 10 个 `<section>`；FAQ 10 条；JSON-LD FAQ 10 条；语言切换链接、canonical、hreflang、`lang` 正确。
- 保留原有四层架构、六大机制、三条实践、部署边界与下载卡；不得删成新页面。
- 两页都有 ADE 同类对比表（Orca/Mira/来源日期/优势/边界）和至少 3 个演示位；演示位在“多端与自举”段内。
- 页面链接 `docs/2026-12-13-competitor-comparison.md`；不写“面向绘画”或“它们不能做任务”。
- 下载区含 v2.1.0 APK、DMG、console tar.gz 三个直链与 SHA-256；保留 v2.0.0 归档。
- 对比表含“客户端/协作”行和“与 Slack 的定位差异”，不写“全面超越 Slack”。
- 页面含“三类会话设计”三张卡与完整介绍链接；写 S1 评分、一键改开与优化编排三棒；不写“系统自动切换会话类型”。


- 脱敏扫描 0 命中；设计 verifier 使用新 manifest。

## 4. 仅网页下载统计

### 4.1 子域名与日志

- DNS：`dl.nomoto.socialmore.net` CNAME 到 OSS 香港 bucket endpoint，**关闭 Cloudflare 代理**（DNS only）。
- OSS：绑定 `dl.` 自定义域名，上传 `*.socialmore.net` 证书；只开 HTTPS 下载链接，http 行为记录在运维说明。
- OSS 访问日志：开启日志投递到私有日志桶/前缀；日志保留 7 天；处理成功后可按生命周期删除。
- 统计只接纳 `dl.` 主机的 `GET`、状态码 200/206、路径匹配 `/releases/((?:app-|desktop-)?v\d+\.\d+\.\d+)/([^/?#]+\.(?:apk|dmg|tar\.gz|tgz|zip))$`；排除 HTML、校验文件、HEAD、304、失败请求。

### 4.2 数据模型（SQLite）

在现有 `scripts/lib/oss-download-stats.mjs` 上扩展，不新造第二套：

- `global_sources(ip_hash TEXT PRIMARY KEY, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL)`
- `assets(asset_key TEXT PRIMARY KEY, tag TEXT NOT NULL, name TEXT NOT NULL)`
- `download_sessions(id INTEGER PRIMARY KEY, ip_hash TEXT NOT NULL, asset_key TEXT NOT NULL, started_at TEXT NOT NULL, last_at TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 1)`
  - 索引：`(ip_hash, asset_key, last_at)`
- `daily_ips(day TEXT NOT NULL, ip_hash TEXT NOT NULL, PRIMARY KEY(day, ip_hash))`
- `processed_logs(object_key TEXT PRIMARY KEY, etag TEXT, processed_at TEXT NOT NULL, lines INTEGER NOT NULL)`
- `stats_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`
- 现有 `sealed_releases` 保留；不要删全站去重表。

`ip_hash = HMAC-SHA256(secret, "global\0" + normalizedIp)`；secret 0600、32 字节；数据库和日志不落明文 IP。

### 4.3 次数与今日口径

- **人数** = `count(global_sources)`；跨版本/跨平台全站去重。
- **次数** = `count(download_sessions)`；同一 `(ip_hash, asset_key)` 的请求，若距上一条 `last_at` ≤ 30 分钟，归入同一会话；超过 30 分钟插入新会话；200 和 206 都参与；HEAD/304 不计。
- **今日新增** = `count(daily_ips where day = 北京时间今天)`；首次出现的 IP 才插入。
- **统计截至** = 已处理日志中最新的请求时间（`stats_meta.coverage_end`），表示数字覆盖到何时；同步是否成功另看运行日志与 `stats_meta.last_ingest_at`。
- 重复读取同一日志对象：先查 `processed_logs.object_key`，存在则跳过；写入时用 `INSERT OR IGNORE`；处理成功后再记录 object_key/ETag，保证幂等。

### 4.4 日志拉取与调度

新增 `scripts/site-stats-sync.mjs`：

- 读取环境变量：`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_ENDPOINT`、`OSS_LOG_BUCKET`、`OSS_LOG_PREFIX`、`STATS_DB_PATH`、`STATS_SECRET_PATH`、`SITE_HTML_PATHS`（逗号分隔：index.html,en.html）、`DL_MONTHLY_BUDGET_CNY`、`DL_EGRESS_UNIT_PRICE_CNY_PER_GB`。
- 列出日志桶中未处理的对象；下载并逐行解析；只接纳 `dl.` 主机；写入 SQLite。
- 计算人数、次数、今日新增、本月估算流量费；渲染中文页和英文页的统计栏；上传 `index.html` 与 `en.html`。
- 预算：`estimatedCost = monthBytes / 1GB * unitPrice`；50%/80% 写告警日志并可选通知；≥100% 设置 `budget_exhausted=1`，页面下载链接切回主域名并显示提示；下月自动清零，或主人手动恢复。
- 调度：launchd `ai.local.nomoto-site-stats` 每 10 分钟跑一次；node 用绝对路径；首步 `command -v` 预检；失败写 `~/Library/Logs/nomoto-site-stats.log` 并保留最近 7 天；连续失败 3 次要告警。
- 手动回溯：支持 `--since <ISO>` 重放已有日志；仍受 `processed_logs` 幂等保护。

### 4.5 页面发布

新增 `scripts/site-publish.mjs`：

- 上传 `index.html`、`en.html`、`robots.txt`、`sitemap.xml`、`llms.txt` 到 OSS。
- HTML 使用 `Cache-Control: no-cache` 或短缓存，保证统计截至时间能更新；上传后回读校验字节与 SHA-256。
- 发布前先渲染一次统计栏；发布失败保留旧页面，不回滚统计 DB。

### 4.6 统计测试

扩展 `test/oss-download-stats.test.mjs`，新增/更新：

- 真实日志样本解析（CLF 或阿里云字段），含 `dl.` 主机过滤。
- 主域名日志不进入统计；带完整 URL 的 `dl.` 日志进入；无域名但独立前缀的日志进入。
- 200/206 会话合并：0 分钟、29 分钟、31 分钟三组。
- HEAD/304/失败请求不计；校验文件与 HTML 不计。
- 同一日志对象重复 ingest 不重复计数；不同 ETag 正常处理。
- 今日新增按北京时间零点切日（UTC 16:00 边界）。
- 嵌套统计栏替换不截断 HTML；标记缺失时报错。
- 预算 49%/50%/80%/100% 的渲染状态。
- DB 二进制不含明文 IP。
- HMAC secret 0600/32 字节守门。

## 5. 本机网页控制台与 Mac 分流

### 5.1 现状

- App 经 Cloudflare 隧道访问：`src/server.mjs` 透传 `req.headers`，`resolvePreferredSource` 读 `cf-ipcountry`；已按手机国家分流，不改 App。
- 远程网页控制台：同样有 `cf-ipcountry`；不改。
- 本机 127.0.0.1 网页控制台：没有 `cf-ipcountry`；当前默认 OSS。
- Mac 主进程：`runDesktopUpdateCheck` 只传 `source`，没有国家；当前默认 OSS；并入 #961。

### 5.2 改动

- `src/update-check.mjs` 新增 `resolveCountryFromTrace({ fetchImpl, timeoutMs = 1500 })`：
  - 请求 `https://nomoto.socialmore.net/cdn-cgi/trace`；
  - 解析 `loc=XX`；`CN`、`XX`、`T1` 或解析失败 → 视为国内/未知，默认 OSS；
  - 其他两位国家码 → GitHub；
  - 模块级缓存 10 分钟；失败不抛，返回 `null`。
- `resolvePreferredSource` 增加 `countryResolver` 参数：显式 `source` > `country`/`cf-ipcountry` > `countryResolver()` > 默认 OSS。
- `checkDualSourceUpdate` 把 `countryResolver` 传给 `resolvePreferredSource`；`src/server.mjs` 已传 headers，无需改路由。
- 不在 `isAllowedUpdateUrl` 中放行 `dl.`；三端下载清单保持主域名。
- Mac：#961 计划升版，在 `desktop/src/main.mjs` 的 `checkDesktopUpdate` 里用同样的 trace 逻辑；随 #961 的下一次 DMG 发布；本计划不单独发 DMG。

### 5.3 分流测试

更新 `test/tri-client-update-check.test.mjs`：

- 有 `cf-ipcountry: CN` → OSS；有 `US` → GitHub。
- 无 header + trace `loc=CN` → OSS；无 header + trace `loc=US` → GitHub。
- trace 超时/格式错误 → 默认 OSS，且仍能回退 GitHub。
- 显式 `?source=github` 优先于 trace。
- `sub.nomoto.socialmore.net` 仍被拒绝；`dl.` 不在白名单。
- 不改变现有 Android 旧版兼容与 Mac DMG 校验用例。

## 6. 设计基线

- 新增预览：`docs/2026-12-13-nomoto-ade-landing-preview.html`（中文）与 `docs/2026-12-13-nomoto-ade-landing-preview-en.html`（English），都放在 `docs/` 根，产物页可直接打开。
- 新增设计清单：`docs/design/2026-12-13-nomoto-ade-landing/design-manifest.json`。
- 新增 verifier：`docs/design/2026-12-13-nomoto-ade-landing/verifiers/landing-ade.verify.mjs`。
- 新批准记录：`docs/design/2026-12-13-nomoto-ade-landing/design-approval.json`。
- surface 只含 `public-landing-summary`，避免复用 2026-12-11 manifest 的 `tri-client-update-panel` 造成设计覆盖缺失。
- 状态：桌面 1440、平板 768、手机 390；中文/英文默认态、ADE 对比态、演示位、统计正常态、预算耗尽态；语言切换可见。
- **旧确认记录不适用**：2026-12-11 的设计确认对应另一个计划；本设计稿必须重新确认。

## 7. DAG 草案（设计确认后落盘）

复杂计划必须带 `integration-review`；UI 节点必须带 `contract.design`；一个 design surface 只能有一个 owner。

| 节点 | 类型 | 写范围 | 依赖 | 说明 |
| --- | --- | --- | --- | --- |
| `landing-ade-seo` | UI | `scripts/lib/nomoto-site/index.html`、`en.html`、`robots.txt`、`sitemap.xml`、`llms.txt`、`docs/demo/**`、`docs/2026-12-13-nomoto-ade-landing-preview.html`、`docs/design/2026-12-13-nomoto-ade-landing/**`、`docs/2026-12-13-competitor-sources.md`、`test/nomoto-public-overview.test.mjs` | 前置核验 + #959 | 文案、品类、竞品、SEO、设计基线、台账 10 项决定 |
| `web-download-stats` | 后端 | `scripts/lib/oss-download-stats.mjs`、`scripts/oss-release-mirror.mjs`（仅必要处）、`scripts/site-stats-sync.mjs`、`scripts/site-publish.mjs`、`scripts/lib/oss-logs.mjs`、`test/oss-download-stats.test.mjs`、`docs/install/site-stats-ops.md` | `landing-ade-seo`（统计栏标记） | 日志拉取、SQLite、会话口径、预算、调度、两页统计同步与上传 |
| `local-web-country-routing` | 后端 | `src/update-check.mjs`、`test/tri-client-update-check.test.mjs` | 无（可与前两个并行） | trace 国家判断；不动 UI；不动 `server.mjs` |
| `integration-review` | 只读 | 无 | 上述三个 | 对照 PRD/Spec/设计稿做整合审阅 |

- 页面与统计都涉及 `index.html`：`landing-ade-seo` 先定义统计标记，`web-download-stats` 只在运行时替换标记内部，不再编辑模板；如需改模板，必须串行。
- Mac 分流不在本 DAG：作为 #961 计划 revision 的一部分；本 DAG 只做本机网页控制台。
- 上线动作（DNS、日志投递、`dl.` 绑定、页面上传、搜索提交）不在 DAG，主人授权后执行。

## 8. 验收与回滚

### 8.1 代码验收

```bash
npm test
npm run test:browser
node --test test/nomoto-public-overview.test.mjs test/oss-download-stats.test.mjs test/tri-client-update-check.test.mjs
```

### 8.2 上线检查单

见 PRD 第 7 节；全部由主人授权后执行，结果写回台账。

### 8.3 回滚

- 页面：保留上一版 `index.html` 快照并记录 SHA-256；发布失败或统计异常时回传上一版。
- 统计：停 launchd 任务即可停止写入；DB 保留；页面显示最后一次成功统计。
- `dl.`：如证书/DNS/计费异常，页面下载链接切回主域名；`dl.` DNS 记录保留但不再使用。
- 预算：到 100% 自动切回主域名；恢复由主人决定。
- Mac：#961 按自己的回滚方案处理。

## 9. 风险与未决

- **真实日志格式/访问域名字段未验证**：前置核验第 1、2 项；不过就回设计。
- **OSS 凭据与任务机器未定**：前置核验第 5 项；新建 AK/SK 需单独授权。
- **流量费用是估算**：页面数字按日志 `bytes_sent` 估算，不等同阿里云账单；以预算告警为第二层。
- **4 周模型指标不可控**：人工抽样、结果存档；未达标只报告，不改指标。
- **#959/#961 依赖**：落地页以 #959 为基线；Mac 以 #961 revision 为准。
- **设计确认**：必须使用新 manifest 和新批准记录，旧记录无效。
- **双语一致性**：中文页和英文页的事实、数字、版本、下载链接必须同步；统计同步任务要同时更新两页。
- **竞品表述**：不写“它们只能面向智能体/不能做任务”，不写“面向绘画”；用“默认工作单位 + 闭环程度”表达。
- **原页面保留**：实现节点不得重做整页；只增量修改首屏、对比段、演示位和下载区。
- **演示脱敏**：录屏必须用 demo 项目，人工逐帧抽查 0 真实项目名/个人路径/token/密钥/真实用户数据。
