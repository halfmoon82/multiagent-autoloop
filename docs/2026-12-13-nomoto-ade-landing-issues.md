# NoMoTo ADE 品类定位、中英双语落地页与仅网页下载统计（Issues）

- 日期：2026-12-13
- 状态：设计稿已确认，DAG 已落盘并建链（2026-12-13）
- Epic：[#976 Epic：NoMoTo ADE 品类定位、中英双语落地页与仅网页下载统计](https://github.com/halfmoon82/multiagent-autoloop/issues/976)
- 计划文件：[docs/dag-plans/2026-12-13-nomoto-ade-landing.json](dag-plans/2026-12-13-nomoto-ade-landing.json)
- 设计基线：`docs/design/2026-12-13-nomoto-ade-landing/design-manifest.json` + `design-approval.json`
- 设计预览：[docs/2026-12-13-nomoto-ade-landing-preview.html](2026-12-13-nomoto-ade-landing-preview.html)
- PRD / Spec：[PRD](2026-12-13-nomoto-ade-landing-prd.md) · [Spec](2026-12-13-nomoto-ade-landing-spec.md)
- 竞品资料：[docs/2026-12-13-competitor-sources.md](2026-12-13-competitor-sources.md)

## 1. 节点清单

| 子 Issue | 节点 ID | 波次 / 依赖 | 写范围 | 关键验收 |
| --- | --- | --- | --- | --- |
| [#977](https://github.com/halfmoon82/multiagent-autoloop/issues/977) | `landing-ade-seo` | Wave 1（无前置，UI：`public-landing-summary`） | `scripts/lib/nomoto-site/index.html`、`en.html`、`robots.txt`、`sitemap.xml`、`llms.txt`、`docs/demo/**`、`test/nomoto-public-overview.test.mjs` | **保留原十段页面**，只增量加入 ADE 说明、完整竞品对比、3 段脱敏演示；中英两页；NoMoTo 名称不变；保留 no more tool、0 处 no more laptop；Orca/Mira 对比含来源日期、客户端/协作行与 Slack 边界；下载区列 v2.1.0 APK/DMG/console 与 SHA-256；新增三类会话设计三张卡（会话设计思想、S1 语义评分选会话（已上线，一键改开）、设计挑战 + 源码体检（优化编排三棒））；hreflang/canonical/JSON-LD；两页统计标记；设计 verifier 通过 |
| [#978](https://github.com/halfmoon82/multiagent-autoloop/issues/978) | `web-download-stats` | Wave 2（依赖 `landing-ade-seo`） | `scripts/lib/oss-download-stats.mjs`、`scripts/site-stats-sync.mjs`、`scripts/site-publish.mjs`、`scripts/lib/oss-logs.mjs`、`test/oss-download-stats.test.mjs`、`docs/install/site-stats-ops.md` | 只统计 `dl.` 网页下载；人数/次数/今日新增；200/206 会话合并；重复日志幂等；嵌套统计栏替换；预算 50/80/100%；两页同步 |
| [#979](https://github.com/halfmoon82/multiagent-autoloop/issues/979) | `local-web-country-routing` | Wave 3（依赖 `web-download-stats`；#961 已排在其后，本节点只改 `src/update-check.mjs`） | `src/update-check.mjs`、`test/tri-client-update-check.test.mjs` | 无 `cf-ipcountry` 时读 `/cdn-cgi/trace`；CN→OSS、US→GitHub；超时默认 OSS；显式 source 优先；`dl.` 不进白名单；App 不改 |
| [#980](https://github.com/halfmoon82/multiagent-autoloop/issues/980) | `integration-review` | Wave 4（只读，依赖三个业务节点） | 无（files 为空） | 对照 PRD 12 条成功标准与 Spec 逐条核验；跑全量测试；P0–P2 为 0 |

## 2. 前置核验（2026-12-13 建链前状态，已放行）

- 设计稿：主人已于 2026-12-13T05:56Z 确认修订版合并设计，`docs/design/2026-12-13-nomoto-ade-landing/design-approval.json` 的 designDigest 与现有两份预览、verifier 一致；修订版已确认，不需要再次确认。
- 真实下载：`dl.nomoto.socialmore.net` 已签发并绑定证书，实测下载 200 且字节与校验值一致（主人 2026-12-13 核验）。
- OSS 访问日志：日志桶 `nomoto-dl-logs-hk` 已开访问日志投递、保留 7 天（主人 2026-12-13 核验）。
- 真实日志样本：OSS 访问日志有数小时延迟，样本到达后补为 `test/fixtures/oss-access-log-real-sample.txt`；`web-download-stats` 先按 Spec 的字段契约实现解析器，样本到位后补真样本回归（主人 2026-12-13 指示）。
- 每小时统计任务机器与凭据、新建 AK/SK：随 `web-download-stats` 交付及上线授权另行确认。
- #959 已合并（2026-12-13T04:51Z），`landing-ade-seo` 以主干为基线；#961 已排在其后（`docs/dag-plans/2026-12-13-mac-console-batch.json`），本计划只改 `src/update-check.mjs`，不碰桌面端与服务端。

## 3. DAG 之外的授权动作

以下不进 DAG，主人授权后执行：

- DNS 新增 `dl.` 记录并关闭 Cloudflare 代理。
- OSS 绑定 `dl.` 自定义域名、上传/续期证书。
- 开启 OSS 访问日志投递。
- 上传 `index.html`、`en.html`、`robots.txt`、`sitemap.xml`、`llms.txt`。
- 配置阿里云预算告警（50%/80%/100%）。
- 百度/必应提交、站外内容、GitHub 简介/topics 更新。
- 4 周模型抽样（人工）。

## 3.1 演示资产

- 演示 A：DAG 并行 + 隔离 worktree（3 节点、3 个 worktree）。
- 演示 B：独立审阅 + 合并门禁（P0–P3、review-claim、按受审 SHA 合并）。
- 演示 C：手机决策卡（点选后回传）。
- 下载卡：控制台 v2.1.0 tar.gz、Android v2.1.0 APK、macOS v2.1.0 DMG，各带 SHA-256；v2.0.0 归档保留。
- Slack 边界：页面写“单人/小团队任务拍板更聚焦；团队协作 Slack 更强”，不写“全面超越 Slack”。
- 三类会话设计：完整介绍见 `docs/2026-12-13-session-design.md`；S1 五维评分 + 一键改开已上线，页面写“已上线”；设计挑战/源码体检写明由 `opt-chain` 三棒执行。
- 全部用 demo 项目录制，0 真实项目名、0 个人路径、0 token/密钥、0 真实用户数据；存 `docs/demo/`，人工逐帧抽查。

## 4. 依赖与冲突


- #959：已于 2026-12-13T04:51Z 合并；`landing-ade-seo` 以主干为基线，不能退回旧页面。
- #961：Mac 更新连通已确认计划；本计划只在 `local-web-country-routing` 里改 `src/update-check.mjs`，不碰 `desktop/src/main.mjs` 与 `src/server.mjs`；Mac 分流并入 #961 的下一次 DMG。
- #962：占 `public/app.mjs`、`public/index.html`、`desktop/src/device-view.mjs`；本计划不碰这些文件。
- 页面与统计都涉及 `index.html`/`en.html`：`landing-ade-seo` 先定义统计标记，`web-download-stats` 只在运行时替换标记内部，不再编辑模板。
