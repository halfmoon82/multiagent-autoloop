# 无模型 Cloudflare 隧道看门狗

`scripts/cloudflared-watchdog.mjs` 用于在 macOS（launchd）上统一守护本机多条 Cloudflare 隧道，专门解决断网或网络切换后 `cloudflared` 进程仍在、日志静默，但公网访问返回 **1033** 的「隧道假死」问题。

## 设计边界（防冗余、防内存与网络挤占）

- **单次运行，零驻留**：由 launchd `StartInterval`（建议 180 秒）拉起，跑完即退出；所有子进程与 HTTPS 请求均有超时上限。
- **区分隧道故障与源站故障**：只有边缘返回 `1033`（HTTP 530 + Cloudflare Tunnel 特征）或本地隧道进程消失才计失败；源站 `502`、`404`、应用 `401/403` 一律视为隧道在线，**绝不重启隧道**（避免某个后端端口没起导致整条多站点隧道被反复重启）。
- **绕过本机反代假阳性**：通过 DoH（优先阿里 `dns.alidns.com/resolve`，失败回退 Cloudflare `1.1.1.1/dns-query`）解析真实边缘 IP，再用 SNI + 自定义 `lookup` 直连边缘，避免本机 hosts/nginx 回环截获造成误判。
- **防重启风暴**：
  - 连续 2 轮失败才执行重启；
  - 纯网络超时/重置仅记录不可达告警，不重启隧道（跨境到站点段 IP 抖动不等于隧道假死）；
  - 单隧道重启退避 15 → 30 → 60 分钟，连续 3 次未恢复则熔断 6 小时；
  - 全局每小时最多重启 3 条隧道；已 `.disabled` 的 LaunchAgent 自动跳过。
- **低流量与有界存储**：每次探测只读响应头与前 4 KB 正文即断开；DoH 结果缓存 10 分钟；日志只在状态变化时追加，超过 1 MB 自动轮转；状态文件原子写入且保持数 KB。

## 配置示例

配置文件（如 `~/.cloudflared/watchdog/config.json`，0600）：

```json
{
  "probeTimeoutMs": 6000,
  "tunnels": [
    {
      "id": "console-mobile",
      "label": "com.cloudflare.autoloop-mobile-tunnel",
      "configPath": "~/.cloudflared/autoloop-mobile-config.yml",
      "probeHost": "auto.example.com",
      "probePath": "/mobile/"
    }
  ]
}
```

字段：`label` 为 LaunchAgent 名称；`configPath` 用于 `pgrep -f` 核对进程；`probeHost`/`probePath` 为该隧道上一个无需鉴权即可返回任意 HTTP 状态的公网入口（返回 401/403/404 也算隧道在线）。

## 安装与验证

```bash
node scripts/cloudflared-watchdog.mjs --once --config ~/.cloudflared/watchdog/config.json
```

确认无误后用 `buildLaunchdPlist` 生成 `~/Library/LaunchAgents/ai.local.cloudflared-watchdog.plist` 并 `launchctl bootstrap gui/$(id -u) ...`（`RunAtLoad=false`，避免刚登录网络未就绪时误判）。运行日志与状态在同目录 `watchdog.log` 与 `state.json`。
