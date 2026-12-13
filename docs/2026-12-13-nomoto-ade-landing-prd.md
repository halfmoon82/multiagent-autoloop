# NoMoTo 的 ADE 品类定位、竞品对比、SEO/GEO、中英双语与仅网页下载统计

- 日期：2026-12-13
- 状态：产品口径已确认（11 项），待主人确认设计稿
- 技术 Spec：[2026-12-13-nomoto-ade-landing-spec.md](./2026-12-13-nomoto-ade-landing-spec.md)
- 设计稿：[中英双语预览](./2026-12-13-nomoto-ade-landing-preview.html)；设计清单：[design-manifest.json](./design/2026-12-13-nomoto-ade-landing/design-manifest.json)。**这是新设计稿，需要重新确认；不复用 2026-12-11 那条别的计划的确认记录。**
- 范围：只做规划与设计；实现由后续事件链按授权快照派发；部署、DNS、日志投递、对外发布另行授权。

## 1. 背景与问题

NoMoTo 的公开页面目前有四类不顺：

1. **品类不清。** 页面没有明确说明 NoMoTo 属于 ADE（Agent Development Environment，智能体开发环境）类产品，也没有和 Orca、Mira 的同类对比。访客看不出它和桌面 ADE、团队 Agent 工作台的区别。
2. **含义写错。** 页面把 NoMoTo 解释成 no more laptop / no more tool。主人确认：**NoMoTo 就是 no more tool，这个解释要保留；只删除 no more laptop。**
3. **搜不到、模型不推荐。** 页面缺少完整的 SEO/GEO 结构，境内搜索引擎和国内大模型不容易找到、引用我们。主人要求 4 周内至少 2 个国内模型在回答中提到 NoMoTo。
4. **统计没上线。** 页面仍写“暂未接入”；现有代码只有“去重 IP”，没有下载次数和今日新增；也没有拉日志、上传页面和定时任务。站点经过 Cloudflare，安装包会被缓存 4 小时，命中缓存不落到 OSS 日志，直接看日志会少算。
5. **分流不完整。** 三端更新已有双源代码，但本机网页控制台和 Mac 客户端拿不到所在国家，会默认走 OSS；App 经 Cloudflare 隧道访问和远程网页控制台其实已经能按国家分流。

另外，页面目前只有中文，需要增加英文版并支持切换；App 本身暂不做英语化。

## 2. 目标

在不改产品名、域名、仓库名、安装包名和签名的前提下：

- 把 NoMoTo 明确归到 ADE 品类，补 Orca 和 Mira 的同类对比。
- 保留 no more tool，删除 no more laptop。
- 完成 SEO/GEO 技术项和内容项。
- 上线只覆盖网页下载的真实统计：人数、次数、今日新增，约 1 小时延迟。
- 补齐本机网页控制台和 Mac 客户端的分流判断；App 不改，Mac 并入 #961 的下一次 DMG。
- 页面做中文和英文两版，支持静态切换；App 暂不做英语化。

## 3. 成功标准

1. **名称与品类**：NoMoTo 名称不变；页面 0 处把 ADE 拼进产品名（如 NoMoTo（ADE）、NoMoTo ADE）；至少 1 处明确写“NoMoTo 属于 ADE 类产品”；对比表按 ADE 品类组织 NoMoTo、Orca、Mira。
2. **文案**：页面至少 1 处写“NoMoTo 意为 no more tool”；0 处出现 no more laptop；不再写“no more laptop / no more tool”这种并列解释。
3. **竞品对比**：覆盖 Orca（开源，stablyai/orca）和 Mira（闭源，mira.pro，原名 Mirasim）；每个结论有官网、GitHub 或 Product Hunt 来源，并标注资料日期 2026-12-13；查不到的写“公开资料未说明”，不替竞品补能力；来源 URL、访问日期和截图存进 `docs/`，页面不写会过期的排名。
4. **SEO/GEO 技术**：title、description、canonical 完整；JSON-LD 含 SoftwareApplication、FAQPage、Organization、BreadcrumbList；提供 `robots.txt`、`sitemap.xml`、`llms.txt`；移动端可读、无断链；结构化数据校验通过。
5. **4 周硬指标**：上线前先测基线；上线后 4 周内（第 4 周末前）至少一次抽样，用 5 个国内模型（DeepSeek、豆包、Kimi、通义、文心一言）× 3 个固定问题，至少 2 个模型在回答中提到 NoMoTo 并说对品类或用途；结果和截图存进 `docs/`；未达标如实报告，不改软指标。
6. **统计展示**：页面显示累计下载人数（按去重 IP 估算）、累计下载次数、今日新增人数；显示“统计截至”时间；打开或刷新页面看到最近一次统计结果，最多约 1 小时延迟；页面不运行任何可执行脚本，只保留 JSON-LD；不采集客户端遥测。
7. **统计口径**：只统计网页下载，不含客户端自动更新；只统计 `dl.nomoto.socialmore.net` 的成功正式包下载，主域名日志不混入；人数为全站去重 IP，同一 IP 跨版本、跨平台只算 1 人；次数为下载会话数，同一 IP、同一个包、30 分钟内连续请求（含断点续传的 206）算 1 次，超过 30 分钟再下算新的一次，HEAD/304 不计；今日新增为今天首次出现的去重 IP 数，按北京时间零点切日；不存明文 IP，使用带密钥的哈希去重。
8. **统计准确性**：`dl.` 必须在 DNS 里关闭 Cloudflare 代理、直连 OSS；页面下载链接使用 `dl.`；三端读取的下载清单保持主域名，不因统计重新发 APK；日志按访问域名只接纳 `dl.`；重复读取同一份日志不得重复计数，必须记录已处理的日志对象；统计栏替换必须支持嵌套结构，不能截断 HTML。
9. **流量预算**：`dl.` 每月阿里云下载流量上限 ¥100；到 50% 和 80% 提前告警；到 100% 时页面下载链接自动切回主域名并提示“本月统计下载额度已用完”，避免继续产生流量费，恢复由主人决定。
10. **三端分流**：App 经 Cloudflare 隧道访问时沿用请求头国家标记，不改 App；远程网页控制台沿用请求头；本机网页控制台在没有国家标记时请求 `https://nomoto.socialmore.net/cdn-cgi/trace`，读取 `loc` 后选源；Mac 客户端同一逻辑并入 #961 的下一次 DMG；判断优先级为显式 `?source=` > 请求头 `cf-ipcountry` > `/cdn-cgi/trace` > 默认 OSS；单源失败自动回退另一源；控制台源码升级命令仍走 GitHub。
11. **中英双语**：中文页 `/`、英文页 `/en.html`；两页都有可见的语言切换链接；两页事实一致（名称、ADE 归类、竞品表、下载版本、统计口径、免责声明）；`lang`、canonical、`hreflang`（zh-CN / en / x-default）、JSON-LD `inLanguage` 正确；两页都无脚本、统计栏都更新；App 不做英语化。
12. **不回归**：`npm test`、`npm run test:browser` 全绿；页面脱敏扫描 0 命中；新设计基线 verifier 通过；现有下载明细、v2.0.0 归档入口和 GitHub 备用链接不回退。

## 4. 非目标

- 不改 NoMoTo 产品名、域名、仓库名、APK 包名和签名证书；不改三端界面名称。
- 不做 iOS 原生客户端。
- 不重新发布 APK；App 端不改；Mac 不单独发 DMG，分流改动并入 #961 的下一次 DMG。
- 本轮不新增实时计数服务、不加页面脚本、不做秒级或分钟级刷新；统计按 OSS 日志口径，最多约 1 小时延迟。
- 不统计客户端自动更新；页面脚注明确写“仅统计网页下载”。
- 不做付费广告或投放；不承诺任何模型一定推荐；4 周硬指标按固定模型和固定问题的人工抽样验收。
- 百度/必应提交、站外第三方内容、GitHub 仓库简介/topics 更新，都不作为 DAG 完成条件；每项对外动作执行前单独确认。
- 不改调度核心规则、权限矩阵和审阅链；不把目标项目源码、密钥或运行状态复制进控制台仓库。
- App 不做英语化；本轮只做中英两版，不做其他语言，不做自动翻译后台。

## 5. 已确认的产品决定

| # | 编号 | 决定 | 来源 |
| --- | --- | --- | --- |
| 1 | naming | NoMoTo 名称不变；ADE 仅用于 GEO 品类归类，不附加在产品名后 | 主人 · 2026-12-13 |
| 2 | tagline | 保留 no more tool；删除 no more laptop | 主人 · 2026-12-13 |
| 3 | competitors | Orca（开源，stablyai/orca）+ Mira（闭源，mira.pro，原名 Mirasim） | 主人 · 2026-12-13 |
| 4 | seo_acceptance | 4 周内至少 2 个国内模型提及 | 主人 · 2026-12-13 |
| 5 | stats_realtime | 沿用 OSS 日志，约 1 小时延迟 | 主人 · 2026-12-13 |
| 6 | stats_ip_source | 新增 `dl.nomoto.socialmore.net` 直连 OSS 子域名 | 主人 · 2026-12-13 |
| 7 | stats_scope | 只统计网页下载；三端不重新发版 | 主人 · 2026-12-13 |
| 8 | dl_budget | 每月 ¥100 上限 + 50%/80%/100% 告警 | 主人 · 2026-12-13 |
| 9 | mac_routing | 并进 #961 的下一次 DMG | 主人 · 2026-12-13 |
| 10 | stats_numbers | 人数、次数、今日新增 | 主人 · 2026-12-13 |
| 11 | bilingual | 中文页 + 英文页，静态切换；App 不做英语化 | 主人 · 2026-12-13 |

## 5.1 竞品对比口径（核实结论）

主人的判断“NoMoTo 面向任务，Orca/Mira 面向智能体”方向对了一半，但不能写成绝对。

- **“面向绘画”不成立**：Orca 和 Mira 都不是绘画/图像工具。若“绘画”指界面上的画布/工作区，Orca 是 Agent 工作区，不是绘画画布；早期同类更多是编辑器、终端管理器或并行会话管理器。
- **“它们只能面向智能体、不能做任务”也不成立**：Orca 公开资料把 worktree 当 task，也有 automations；Mira 也支持把任务分给多个并行 agent 会话。三家都能跑任务。
- **可站得住的差别是“默认工作单位 + 闭环程度”**：
  - NoMoTo：任务合同和交付链是一等公民——DAG 节点、隔离 worktree、独立审阅、合并门禁、决策卡；人只在产品决策点出现。
  - Orca：Agent 编队是一等公民——开源桌面 ADE，开多个 CLI agent、看它们干活、跑自动化；本地、可改、可脚本化。
  - Mira：团队空间和多人协作是一等公民——闭源商业工作台，一个计划跑多个前沿模型，AI 分诊和 @ 交接。
- 页面文案用“默认工作单位”“无人值守闭环”“审阅与合并门禁”三行表达差别，不写“它们是智能体、我们是任务”这种会被竞品文档反驳的绝对句。

## 6. 前置核验（拆 DAG 前必须通过）

1. 取一行真实阿里云 OSS 访问日志，确认日志格式和是否有独立的访问域名字段；把真实日志存成测试样本。任一项不满足，停止拆解，回设计。
2. 确认 `dl.nomoto.socialmore.net` 能在 DNS 里关闭 Cloudflare 代理并绑定到 OSS；确认现有 `*.socialmore.net` 证书覆盖 `dl.`。
3. 确认 OSS 访问日志投递已开启、日志落在哪里、保留多久。
4. 确认每小时统计任务跑在哪台机器、使用哪份凭据、失败告警发到哪里；优先复用已有部署机和现有只读凭据，新建 AK/SK 需单独授权。
5. 确认 #959 已合并或以其分支为基线；确认 #961 计划升版并重新确认后再改 Mac 分流。
6. 以上任一前置核验不通过，不创建 DAG，回到设计。

## 7. 上线检查单（主人授权后执行）

- `dl.nomoto.socialmore.net` 的 DNS 不返回 Cloudflare 地址；HTTPS 证书有效；http 访问行为已记录。
- 连续下载 3 次同一个 `dl.` 正式包，OSS 日志里应有 3 条记录；按统计口径算出来应是 3 次会话、至少 1 个 IP。
- 上传页面后，线上 HTML 的统计截至时间更新；响应头显示页面未被 Cloudflare 长时间缓存。
- 统计栏显示人数、次数、今日新增三个数字，且与日志计算结果一致；页面无任何可执行脚本。
- 阿里云预算告警在 50%、80%、100% 三档生效；100% 时页面下载链接切回主域名并显示提示。
- 网页控制台在本机 127.0.0.1 打开时能通过 `/cdn-cgi/trace` 选源；国内模拟命中 OSS，国外模拟命中 GitHub，单源失败能回退。

## 8. 发布后跟进（不作为 DAG 完成条件）

- 上线前由主人手工做一次基线：5 个国内模型 × 3 个固定问题，结果和截图存 `docs/`。
- 上线后 4 周内至少一次抽样达到 2 个模型提及；未达标如实报告，不改软指标。
- 百度/必应提交、站外第三方内容、GitHub 仓库简介/topics 更新，发布前逐项确认。

## 9. product-spec（供控制台计算 specDigest）

```product-spec
{
  "title": "NoMoTo 的 ADE 品类定位、竞品对比、SEO/GEO、中英双语与仅网页下载统计（修订版）",
  "background": "NoMoTo 的公开页面没有明确说明它属于 ADE（Agent Development Environment，智能体开发环境）类产品，也没有与 Orca、Mira 的同类对比；页面把 NoMoTo 解释为 no more laptop / no more tool，主人确认 NoMoTo 就是 no more tool，只删除 no more laptop；下载统计仍显示“暂未接入”，现有代码只有去重 IP，没有次数和今日新增，也没有拉日志、上传页面和定时任务；三端检查更新虽有双源代码，但本机网页控制台和 Mac 客户端拿不到所在国家，会默认走 OSS。站点当前经过 Cloudflare，安装包会被缓存 4 小时，命中缓存不落到 OSS 日志。此次在不改产品名、域名、仓库名、安装包名和签名的前提下，完成 ADE 品类定位、竞品对比、SEO/GEO，以及只覆盖网页下载的真实统计。 页面需要中英文两版并支持切换；App 本身暂不做英语化。",
  "successCriteria": [
    "名称与品类：NoMoTo 名称不变；页面 0 处把 ADE 拼进产品名（如 NoMoTo（ADE）、NoMoTo ADE）；至少 1 处明确写“NoMoTo 属于 ADE 类产品”；对比表按 ADE 品类组织 NoMoTo、Orca、Mira。",
    "文案：页面至少 1 处写“NoMoTo 意为 no more tool”；0 处出现 no more laptop；不再写“no more laptop / no more tool”这种并列解释。",
    "竞品对比：覆盖 Orca（开源，stablyai/orca）和 Mira（闭源，mira.pro，原名 Mirasim）；每个结论有官网、GitHub 或 Product Hunt 来源，并标注资料日期 2026-12-13；查不到的写“公开资料未说明”，不替竞品补能力；来源 URL、访问日期和截图存进 docs/，页面不写会过期的排名。",
    "SEO/GEO 技术：title、description、canonical 完整；JSON-LD 含 SoftwareApplication、FAQPage、Organization、BreadcrumbList；提供 robots.txt、sitemap.xml、llms.txt；移动端可读、无断链；结构化数据校验通过。",
    "4 周硬指标：上线前先测基线；上线后 4 周内（第 4 周末前）至少一次抽样，用 5 个国内模型（DeepSeek、豆包、Kimi、通义、文心一言）× 3 个固定问题，至少 2 个模型在回答中提到 NoMoTo 并说对品类或用途；结果和截图存进 docs/；未达标如实报告，不改软指标。",
    "下载统计展示：页面显示累计下载人数（按去重 IP 估算）、累计下载次数、今日新增人数；显示“统计截至”时间；打开或刷新页面看到最近一次统计结果，最多约 1 小时延迟；页面不运行任何可执行脚本，只保留 JSON-LD；不采集客户端遥测。",
    "统计口径：只统计网页下载，不含客户端自动更新；只统计 dl.nomoto.socialmore.net 的成功正式包下载，主域名日志不混入；人数为全站去重 IP，同一 IP 跨版本、跨平台只算 1 人；次数为下载会话数，同一 IP、同一个包、30 分钟内连续请求（含断点续传的 206）算 1 次，超过 30 分钟再下算新的一次，HEAD/304 不计；今日新增为今天首次出现的去重 IP 数，按北京时间零点切日；不存明文 IP，使用带密钥的哈希去重。",
    "统计准确性：dl.nomoto.socialmore.net 必须在 DNS 里关闭 Cloudflare 代理、直连 OSS；页面下载链接使用 dl.；三端读取的下载清单保持主域名，不因统计重新发 APK；日志按访问域名只接纳 dl.；重复读取同一份日志不得重复计数，必须记录已处理的日志对象；统计栏替换必须支持嵌套结构，不能截断 HTML。",
    "流量预算：dl. 每月阿里云下载流量上限 ¥100；到 50% 和 80% 提前告警；到 100% 时页面下载链接自动切回主域名并提示“本月统计下载额度已用完”，避免继续产生流量费，恢复由主人决定。",
    "三端分流：App 经 Cloudflare 隧道访问时沿用请求头国家标记，不改 App；远程网页控制台沿用请求头；本机网页控制台在没有国家标记时请求 https://nomoto.socialmore.net/cdn-cgi/trace，读取 loc 后选源；Mac 客户端同一逻辑并入 #961 的下一次 DMG；判断优先级为显式 ?source= > 请求头 cf-ipcountry > /cdn-cgi/trace > 默认 OSS；单源失败自动回退另一源；控制台源码升级命令仍走 GitHub。",
    "不回归：npm test、npm run test:browser 全绿；页面脱敏扫描 0 命中；新设计基线 verifier 通过；现有下载明细、v2.0.0 归档入口和 GitHub 备用链接不回退。",
    "中英双语：中文页 /、英文页 /en.html；两页都有可见的语言切换链接；两页事实一致（名称、ADE 归类、竞品表、下载版本、统计口径、免责声明）；lang、canonical、hreflang（zh-CN / en / x-default）、JSON-LD inLanguage 正确；两页都无脚本、统计栏都更新；App 不做英语化。"
  ],
  "nonGoals": [
    "不改 NoMoTo 产品名、域名、仓库名、APK 包名和签名证书；不改三端界面名称。",
    "不做 iOS 原生客户端。",
    "不重新发布 APK；App 端不改；Mac 不单独发 DMG，分流改动并入 #961 的下一次 DMG。",
    "本轮不新增实时计数服务、不加页面脚本、不做秒级或分钟级刷新；统计按 OSS 日志口径，最多约 1 小时延迟。",
    "不统计客户端自动更新；页面脚注明确写“仅统计网页下载”。",
    "不做付费广告或投放；不承诺任何模型一定推荐；4 周硬指标按固定模型和固定问题的人工抽样验收。",
    "百度/必应提交、站外第三方内容、GitHub 仓库简介/topics 更新，都不作为 DAG 完成条件；每项对外动作执行前单独确认。",
    "不改调度核心规则、权限矩阵和审阅链；不把目标项目源码、密钥或运行状态复制进控制台仓库。",
    "App 不做英语化；本轮只做中英两版，不做其他语言，不做自动翻译后台。"
  ],
  "acceptanceCommands": [
    "npm test",
    "npm run test:browser",
    "node --test test/nomoto-public-overview.test.mjs test/oss-download-stats.test.mjs test/tri-client-update-check.test.mjs"
  ],
  "preflight": [
    "取一行真实阿里云 OSS 访问日志，确认日志格式和是否有独立的访问域名字段；把真实日志存成测试样本。任一项不满足，停止拆解，回设计。",
    "确认 dl.nomoto.socialmore.net 能在 DNS 里关闭 Cloudflare 代理并绑定到 OSS；确认现有 *.socialmore.net 证书覆盖 dl.。",
    "确认 OSS 访问日志投递已开启、日志落在哪里、保留多久。",
    "确认每小时统计任务跑在哪台机器、使用哪份凭据、失败告警发到哪里；优先复用已有部署机和现有只读凭据，新建 AK/SK 需单独授权。",
    "确认 #959 已合并或以其分支为基线；确认 #961 计划升版并重新确认后再改 Mac 分流。",
    "以上任一前置核验不通过，不创建 DAG，回到设计。"
  ],
  "deploymentChecks": [
    "主人授权后执行：dig +short dl.nomoto.socialmore.net 不返回 Cloudflare 地址；HTTPS 证书有效；http 访问行为已记录。",
    "连续下载 3 次同一个 dl. 正式包，OSS 日志里应有 3 条记录；按统计口径算出来应是 3 次会话、至少 1 个 IP。",
    "上传页面后，线上 HTML 的统计截至时间更新；响应头显示页面未被 Cloudflare 长时间缓存。",
    "统计栏显示人数、次数、今日新增三个数字，且与日志计算结果一致；页面无任何可执行脚本。",
    "阿里云预算告警在 50%、80%、100% 三档生效；100% 时页面下载链接切回主域名并显示提示。",
    "网页控制台在本机 127.0.0.1 打开时能通过 /cdn-cgi/trace 选源；国内模拟命中 OSS，国外模拟命中 GitHub，单源失败能回退。"
  ],
  "followUp": [
    "上线前由主人手工做一次基线：5 个国内模型 × 3 个固定问题，结果和截图存 docs/。",
    "上线后 4 周内至少一次抽样达到 2 个模型提及；未达标如实报告，不改软指标。",
    "百度/必应提交、站外第三方内容、GitHub 仓库简介/topics 更新，发布前逐项确认，不作为 DAG 完成条件。"
  ],
  "decisions": [
    {
      "id": "naming",
      "question": "对外名称和改动范围怎么定？",
      "selected": "NoMoTo 名称不变；ADE 仅用于 GEO 品类归类，不附加在产品名后",
      "status": "approved"
    },
    {
      "id": "tagline",
      "question": "NoMoTo 的含义怎么写？",
      "selected": "保留 no more tool；删除 no more laptop",
      "status": "approved"
    },
    {
      "id": "competitors",
      "question": "要对比的「欧卡」和「Mira」是否就是 Orca 和 Mira？",
      "selected": "是这两个",
      "status": "approved"
    },
    {
      "id": "seo_acceptance",
      "question": "“让境内大模型推荐我们”按什么标准验收？",
      "selected": "4 周内至少 2 个模型提及",
      "status": "approved"
    },
    {
      "id": "stats_realtime",
      "question": "下载统计要“实时刷新”，选哪种做法？",
      "selected": "约 1 小时延迟（沿用日志）",
      "status": "approved"
    },
    {
      "id": "stats_ip_source",
      "question": "在“沿用日志”的前提下，“去重 IP”怎么保证准确？",
      "selected": "新增下载专用子域名（推荐）",
      "status": "approved"
    },
    {
      "id": "stats_scope",
      "question": "下载统计覆盖到哪里？",
      "selected": "只统计网页下载（推荐）",
      "status": "approved"
    },
    {
      "id": "dl_budget",
      "question": "dl. 直连 OSS 后，阿里云下载流量每月设多少上限？",
      "selected": "每月 ¥100 上限 + 告警（推荐）",
      "status": "approved"
    },
    {
      "id": "mac_routing",
      "question": "Mac 客户端补“按所在国家选更新源”，怎么排？",
      "selected": "并进 #961 的下一次 DMG（推荐）",
      "status": "approved"
    },
    {
      "id": "stats_numbers",
      "question": "页面上展示哪几个下载数字？",
      "selected": "人数、次数、今日新增（推荐）",
      "status": "approved"
    },
    {
      "id": "bilingual",
      "question": "页面语言范围怎么定？",
      "selected": "中文页 + 英文页，静态切换；App 不做英语化",
      "status": "approved"
    }
  ]
}
```

## 10. 交付顺序

1. 主人确认本 PRD 里的 product-spec。
2. 只读前置核验（真实日志样本、日志投递、`dl.` 绑定、任务机器与凭据、#959/#961 前置）。任一项不过就回设计，不拆 DAG。
3. 核验通过后制作**新的**设计稿和设计清单，包含中文、英文两套页面，明确标注“这是本方案的新设计稿，需要重新确认”。
4. 设计稿确认后拆 DAG、写 Spec/issues、登记 GitHub Epic/issues，并把 10 项决定补记进 `docs/fix-ledger.jsonl`。
