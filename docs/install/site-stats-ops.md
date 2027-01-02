# 网页下载统计运维说明（仅 dl. 网页下载）

适用：`scripts/site-stats-sync.mjs`、`scripts/site-publish.mjs`、`scripts/lib/oss-download-stats.mjs`、`scripts/lib/oss-logs.mjs`。
口径来源：`docs/2026-12-13-nomoto-ade-landing-spec.md` §4。

> 本文只描述怎么运行。DNS、`dl.` 绑定、日志投递、预算告警配置、页面首次上传、新建 AccessKey 和启用定时任务都**不在开发交付范围**，须主人单独授权后执行。

## 1. 统计口径

| 数字 | 页面属性 | 计算 |
| --- | --- | --- |
| 人数 | `data-stat="people"` | 全站按出口 IP 的 HMAC 去重（跨版本、跨平台只算 1 人） |
| 次数 | `data-stat="downloads"` | 同一 IP 同一安装包，前后 30 分钟内的 200/206 请求合并为 1 次 |
| 今日新增 | `data-stat="today"` | 北京时间今天（UTC 16:00 切日）首次出现的 IP |
| 统计截至 | `data-stat="updated"` | 最近一次成功处理日志的时间 |

- 只认访问域名为 `dl.nomoto.socialmore.net` 的 `GET` 200/206 正式包请求（apk/dmg/tar.gz/tgz/zip）；主域名、bucket 默认域名、HEAD、304、失败请求、校验文件和 HTML 都不计。
- 日志行没有访问域名字段时默认丢弃；只有 `dl.` 使用独立日志前缀/桶时，设 `OSS_LOG_DEDICATED_PREFIX=1` 才接纳。
- 数据库只存 HMAC 摘要，不存明文 IP。密钥文件必须是 32 字节、权限 0600；**更换密钥会让人数从零重算**。
- 每个日志对象（对象名 + ETag）只处理一次，重复运行、`--since` 回溯都不会重复计数。整份对象没有一行能解析时报错且不登记，修好后下次自动重处理。

## 2. 环境变量

| 变量 | 用途 |
| --- | --- |
| `OSS_ACCESS_KEY_ID` / `OSS_ACCESS_KEY_SECRET` | OSS 凭据（日志桶读、页面桶写） |
| `OSS_ENDPOINT` | 例如 `oss-cn-hongkong.aliyuncs.com`（只填主机名） |
| `OSS_LOG_BUCKET` / `OSS_LOG_PREFIX` | 访问日志所在桶与前缀 |
| `OSS_LOG_DEDICATED_PREFIX` | 可选，`1` 表示该前缀只收 `dl.` 日志 |
| `OSS_SITE_BUCKET` | 页面所在桶（`--publish` 或 `site-publish` 时需要） |
| `STATS_DB_PATH` / `STATS_SECRET_PATH` | SQLite 统计库与 HMAC 密钥（放仓库外） |
| `SITE_HTML_PATHS` | 可选，逗号分隔的页面模板；默认 `scripts/lib/nomoto-site/index.html,en.html` |
| `DL_MONTHLY_BUDGET_CNY` | `dl.` 每月流量预算（元） |
| `DL_EGRESS_UNIT_PRICE_CNY_PER_GB` | 流量单价（元/GB），按日志 `bytes_sent` 估算 |

## 3. 命令

```bash
# 只拉日志、算数、渲染到本地目录核对（不上传）
node scripts/site-stats-sync.mjs --out-dir <核对目录> --json

# 定时任务用：拉日志 → 以 OSS 线上两页为底只换统计栏 → 上传两页（no-cache，回读校验）
node scripts/site-stats-sync.mjs --publish --log-file ~/Library/Logs/nomoto-site-stats.log

# 回溯某时间之后的日志（仍受幂等保护）
node scripts/site-stats-sync.mjs --since 2026-12-13T00:00:00+08:00 --out-dir <核对目录>

# 整站发布五个文件（先渲染统计栏）；真实上传必须带 --confirm-publish
node scripts/site-publish.mjs --dry-run --out-dir <核对目录>
node scripts/site-publish.mjs --confirm-publish
```

- 页面模板本身不被改写；`--out-dir` 预览始终用本地模板渲染。
- `--publish` 先从站点桶读取当前线上 `index.html` / `en.html`，只替换 `<!-- STATS:BEGIN -->…<!-- STATS:END -->` 统计栏后上传，不会把线上新版整页回退成本地旧模板：
  - 只有 OSS 上该页不存在（HTTP 404，首次初始化）才回落用本地模板；
  - 读取线上页失败（如 503、网络错误）或线上页缺少统计栏成对标记时直接报错中止，不用本地模板覆盖；
  - 整站改版、上传 `robots.txt` 等仍走 `site-publish.mjs --confirm-publish`（或发布流水线的整站发布）。
- 上传后逐个回读比对字节与 SHA-256；不一致时把上一版传回去并报错。统计库不回滚。

## 4. 预算

`本月估算费用 = 本月 dl. 字节数 / 1 GiB × 单价`（按北京时间自然月）。

| 档位 | 行为 |
| --- | --- |
| < 50% | 正常 |
| ≥ 50% / ≥ 80% | 日志写一条 `ALERT`（同月同档只写一次） |
| ≥ 100% | 日志写 `ALERT`；页面所有 `dl.` 下载链接切回主域名；统计栏显示“本月统计下载额度已用完，下载照常，统计暂停” |

恢复：下个自然月自动恢复；月内要恢复，由主人决定后调高 `DL_MONTHLY_BUDGET_CNY`，下一轮同步即切回 `dl.`。估算不等于阿里云账单，阿里云预算告警是第二层保护。估算只计入被统计的请求字节，校验文件、HEAD 等小请求不计。

## 5. 定时任务（launchd，需授权后启用）

包装脚本示例（node 写绝对路径，首步预检，失败写日志）：

```bash
#!/bin/zsh
NODE=/opt/homebrew/bin/node          # 先用 `which node` 取值
LOG="$HOME/Library/Logs/nomoto-site-stats.log"
command -v "$NODE" >/dev/null || { echo "$(date -u +%FT%TZ) ERROR node 不存在：$NODE" >> "$LOG"; exit 1; }
set -a; source "$HOME/.config/nomoto-site-stats.env"; set +a   # 0600，存放第 2 节变量
cd <仓库路径> && "$NODE" scripts/site-stats-sync.mjs --publish --log-file "$LOG" 2>> "$LOG"
```

LaunchAgent `ai.local.nomoto-site-stats`：`ProgramArguments` 指向上面的脚本，`StartInterval` 600（每 10 分钟）。

- 日志自动只保留最近 7 天。
- 连续失败计数存在统计库；第 3 次起每次失败写 `ALERT 统计同步失败（连续 N 次）`。告警渠道目前只有本机日志；接控制台通知或邮件需另行确认。
- 停止：`launchctl bootout gui/$(id -u)/ai.local.nomoto-site-stats`。统计库保留，页面停在最后一次成功统计。

## 6. 旧入口

`scripts/oss-release-mirror.mjs --refresh-stats` 是旧的“独立 IP 累计数”入口，渲染旧版统计栏，**不要**用于线上页面；网页下载统计一律走 `site-stats-sync.mjs`。

## 7. 已知待办

- 真实日志样本到位后，补 `test/fixtures/oss-access-log-real-sample.txt` 回归，核对访问域名字段位置（当前按阿里云文档的字段顺序实现）。
- 主域名与 `dl.` 共用同一日志前缀时，依赖日志里的访问域名字段区分；字段缺失须改为独立前缀。


## 官方中转在线 / 累计注册数同步（B 方案，不改中转服务）

- 下载页统计栏新增 `relay-online`（在线）与 `relay-registered`（累计注册）两个汇总整数，页面内嵌脚本每 30 秒从同源 `/relay-stats.json` 拉取并只更新文本；拉取失败保留旧值。
- 本机 `scripts/relay-stats-sync.mjs` 由独立 LaunchAgent `ai.local.nomoto-relay-stats` 每 60 秒执行一次：每次拉公开 `/healthz` 在线数；累计注册每 5 分钟通过 `~/bin/swasctl run` 只读数远端 `vpn-hosts.json` 条数（可用 `--force-registered` 强制立即读）。上传 `relay-stats.json`（`no-cache` + SHA-256 回读校验）并写本地缓存 `relay-stats-cache.json`（默认放在 `STATS_DB_PATH` 同目录），供 10 分钟网页统计渲染静态兜底值。
- 失败处理：抓取失败保留上次成功值与旧 `onlineUpdatedAt` 并写 `nomoto-site-stats.log` WARN；首次无任何有效数据时拒绝上传。
- 手动核对：`source ~/.config/nomoto-site-stats.env` 后运行 `/opt/homebrew/bin/node scripts/relay-stats-sync.mjs --force-registered`，再 `curl https://nomoto.socialmore.net/relay-stats.json` 与 `curl https://dl.nomoto.socialmore.net/relay-stats.json`。
