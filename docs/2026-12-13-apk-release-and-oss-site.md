# 2026-12-13 APK 发布与国内下载站上线（#956 / #955）

## 一、APK 打包发布（#956）

- 依据 tag `v2.1.0`（提交 `3134d27`）打包并签名，产物：`nomoto-2026-12-13-v2.1.0.apk`，5,354,283 字节。
- SHA-256：`1e231dcc92fd0fc6d9dafcef16f3c322b8a750fd83f07034e53c7335303b4237`
- 签名证书 SHA-256：`8468cb003c5ba9eb14f9c4a44ac30a60c695680d6df3c30c39d6000c7a2131b8`，与 `app-v2.0.0` 完全一致，老版本手机可覆盖安装。
- Release：https://github.com/halfmoon82/multiagent-autoloop/releases/tag/app-v2.1.0（tag 指向 `3134d27`，与 `v2.1.0` 同提交；附 APK 与 `.sha256`，说明含「新增」「修复」）。
- 本会话产物页可下载：`apk/nomoto-2026-12-13-v2.1.0.apk` 与同名 `.sha256`。

## 二、国内下载站上线（#955）

- 地址：https://nomoto.socialmore.net/ ，首页 200，可正常打开；HTTPS 证书为 `*.socialmore.net`（有效期至 2027-02-19）。
- 已上线内容：落地页、`catalog.json`、`releases/latest/{console,app,desktop}.json`、5 个正式版条目（v2.0.0、v2.1.0、app-v2.0.0、app-v2.1.0、desktop-v2.1.0）的全部资产与校验文件。
- 逐项核验：12 个资产全部下载成功，字节数与 SHA-256 与 GitHub Release 一致；首页 10 个下载链接全部 200。
- 最新版本：控制台 v2.1.0 / App app-v2.1.0 / Mac 客户端 desktop-v2.1.0。

## 三、与预期的差异（需要知道）

1. **服务器放在香港，不在杭州。** `socialmore.net` 未做中国大陆网站备案，阿里云大陆节点拒绝给它绑定自定义域名（实测报 `NoSuchCnameInRecord`，即域名未备案）。为保证 `nomoto.socialmore.net` 这个地址按要求可用，改用阿里云香港节点（全球可用、无需备案），大陆访问可用但速度不如大陆节点。以后若给 `socialmore.net` 办下备案，可以把站点平移到杭州节点，地址不变。
2. **APK 只能通过自己的域名下载。** 阿里云禁止用 OSS 默认域名分发 APK（实测返回 `ApkDownloadForbidden`），现在走 `nomoto.socialmore.net` 正常。
3. **三端「检查更新」目前仍读 GitHub。** 下载站的 `catalog.json` 与 `releases/latest/*.json` 已就绪，但网页/App/Mac 客户端代码还没有切换到读下载站，这部分不在本次两个事项的范围里。
4. **证书续期需重新上传。** `*.socialmore.net` 证书由本机 acme.sh 自动续期，续期后还要把新证书再上传到阿里云 OSS 一次，否则到期后 HTTPS 会失效（2027-02-19 前处理）。
5. 尝试阶段建过一个杭州桶 `nomoto-dl`（未使用，内容与正式桶相同、无用户数据），等主人确认后删除。
