# 官方应用级中转服务器：部署、运维与诊断

本手册是官方 `relay.westatement.cn`（`vpn-service`）服务端运维索引，面向维护者；用户在自己的 NoMoTo 主机上开启设备通道的步骤仍见 [安装 Playbook §2.0](playbook.md#20-官方免域名内嵌应用级-vpn--三合一绑定)。本手册不包含云账号、AccessKey、SSH 私钥、设备令牌或用户主机凭据。

> **生产边界**：读取状态/日志是只读操作。部署、修改限速、修改 unit/Nginx、重启服务或回滚都属于对线上服务有影响的操作，必须有单独授权；本地代码合并或文档中的命令不等于生产授权。

## 1. 架构与责任边界

```text
NoMoTo 客户端
  ├─ 建立到 relay.westatement.cn 的 HTTPS/WebSocket 出站连接
  └─ 请求 /v1/relay/<peerId>/api/mobile/*
       ↓
Nginx（TLS、WebSocket Upgrade、HTTP 反向代理）
       ↓ 127.0.0.1:50881
vpn-service（systemd: nomoto-vpn.service）
  ├─ 主机登记、签名/设备票据验证、peerId 路由
  ├─ 主机与设备隧道、多路复用、限流及流量计量
  └─ 仅把获授权的 /api/mobile/* 请求转发到用户主机的 127.0.0.1 控制台
```

- 公开入口为 `https://relay.westatement.cn`；DNS 指向的公网地址可能因云资源/EIP 调整而变化，不要把某次查询到的 IP 固化进通用文档或客户端配置。
- `vpn-service` 是唯一拥有中转协议、主机/设备鉴权、请求路由和带宽整形的服务。它不拥有 Cloudflare/Nginx TLS 证书管理、云实例控制面或客户端配额采购。
- 当前部署拓扑（最后只读核对：2026-12-30 CST）：systemd unit `nomoto-vpn.service`，工作目录 `/opt/nomoto/vpn-service`，监听 `127.0.0.1:50881`，状态数据 `/var/lib/nomoto-vpn-service`；Nginx vhost `relay.westatement.cn` 终止 HTTPS 并代理 WebSocket Upgrade 到本机端口。
- 该次只读核对还发现线上 unit 的 `VPN_SERVICE_MAX_RELAY_BYTES_PER_SEC` 为 `1073741824`（1 GiB/s，基本不形成设备级约束）；仓库 Playbook 示例值为 512 KiB/s。此为**已观察到的配置漂移**，不是已批准的目标值；不得据此自行改生产参数。带宽目标需结合主机数、实例规格、账单和公平性要求另行评估。

## 2. 正确的服务器管理入口

本机部署维护使用运维工作站上已有的 SWAS 云助手 `~/bin/swasctl`，不是 QNAP/NAS SSH 别名，也不是旧 `deepeye-shanghai` SSH 端口。该工具从运维机私有 Alibaba CLI 配置读取云凭据，通过 SWAS OpenAPI / Cloud Assistant 在实例上执行命令；不得复制、提交或回显 `~/.aliyun/config.json`、AK/SK 或脚本中的签名材料。

只读识别实例与服务：

```bash
"$HOME/bin/swasctl" list
"$HOME/bin/swasctl" run 'hostname; id -un; date -Is; uptime'
"$HOME/bin/swasctl" run 'systemctl status nomoto-vpn --no-pager -l'
"$HOME/bin/swasctl" run 'systemctl show nomoto-vpn -p ActiveEnterTimestamp -p ExecMainStartTimestamp -p NRestarts -p MemoryCurrent -p MemoryPeak -p Result'
```

执行任何主机命令前，先用 `swasctl list` 和 DNS/API 事实确认目标实例身份；仅凭仓库、旧 SSH alias、IP 缓存或实例名猜目标都不够。避免把包含私密配置的命令输出贴进会话/日志。`swasctl run` 可以执行任意远端 shell 命令，因此仅在主人授权范围内调用。

## 3. 首次部署 / 换版检查表

部署过程必须由维护者按批准的发布版本执行；这些步骤是操作顺序，不是本次生产变更授权。

1. **核对变更与目标**：确认 PR 已审阅合并、构建来源为精确 commit/tag、目标 SWAS 实例与域名解析对应；确认维护窗口、带宽目标和回滚持有人。先记录 `nomoto-vpn`/Nginx 当前 PID、启动时间、版本/目录、EIP/DNS、unit 环境变量、Nginx 配置摘要和健康接口结果。
2. **备份与校验**：在实例上为 `/opt/nomoto/vpn-service`、`/etc/systemd/system/nomoto-vpn.service`、`/etc/nginx/sites-enabled/relay.westatement.cn.conf` 制作带时间戳、权限受限的备份并记录 SHA-256。只备份配置，不把密钥、主机公钥台账或设备状态复制回代码仓库。保留 `/var/lib/nomoto-vpn-service` 原位，绝不随代码包覆盖或清空。
3. **确认隔离设置**：unit 必须使用非 root 专用 `nomoto` 用户、`NoNewPrivileges=true`、仅向 `/var/lib/nomoto-vpn-service` 写；若与 `push-service` 同机，数据目录必须物理隔离，服务端启动已有目录冲突拒绝逻辑。Node 版本按 `vpn-service/package.json` 要求核对。
4. **准备候选版本**：在隔离工作区检出经过审阅的 commit，运行根目录相关测试及 `npm --prefix vpn-service test`；打包/传输候选代码后先在新目录解包、核验文件清单与 SHA-256，不要直接覆盖正在运行的 `/opt/nomoto/vpn-service`。本仓库不把 SWAS 控制面密钥或某用户的手工上传脚本入库。
5. **原子切换**：在授权维护窗口内将当前目录保留为可回退版本，候选目录完整就绪后再切换 `/opt/nomoto/vpn-service`；更新 unit 时保留数据目录、监听地址/端口、最小权限、`Restart=always` 和经批准的带宽参数。`systemctl daemon-reload` 后只重启 `nomoto-vpn`，不要顺手重启/修改 `nginx` 或 `push-service`。
6. **反代与 TLS 核验**：Nginx 的 HTTPS server block 应限定正确域名、保留 `Upgrade` / `Connection` 头、`proxy_buffering off`，WebSocket `proxy_read_timeout` / `proxy_send_timeout` 要覆盖预期空闲时长；`client_max_body_size` 要覆盖已支持的附件尺寸。修改后先 `nginx -t`，再按授权 reload。
7. **上线验证**：依次核对 systemd `active`、新 PID / `ExecMainStartTimestamp`、`NRestarts=0`、`127.0.0.1:50881/healthz`、公网 `https://relay.westatement.cn/healthz`，并用测试主机完成一次登记/隧道/获授权 `/api/mobile/*` 合成请求。检查最近日志无新异常、在线主机数与切换前后预期一致。单看 systemd active 或公网 healthz 不能证明隧道和设备请求链完整。
8. **失败回滚**：若 unit 启动、健康接口、WebSocket Upgrade 或合成设备请求任一失败，恢复先前完整代码目录与 unit 备份，执行 `daemon-reload` 并恢复服务，再复核旧 PID/版本替代关系、healthz、主机重连与错误日志。不得删除或重建 `/var/lib/nomoto-vpn-service` 来“清故障”。

## 4. 只读巡检与日志诊断

从运维工作站通过 `$HOME/bin/swasctl run '<只读命令>'` 执行。故障时间应显式带服务器时区（当前为 `Asia/Shanghai` / CST）；同时核对公网入口与本机上游，不把单个指标当根因。

```bash
"$HOME/bin/swasctl" run 'date -Is; uptime; free -h; df -h / /var/lib/nomoto-vpn-service'
"$HOME/bin/swasctl" run 'systemctl show nomoto-vpn nginx -p ActiveEnterTimestamp -p ExecMainStartTimestamp -p NRestarts -p MemoryPeak -p Result'
"$HOME/bin/swasctl" run 'journalctl -u nomoto-vpn --since "2026-12-30 03:00:00" --until "2026-12-30 05:00:00" --no-pager -o short-iso'
"$HOME/bin/swasctl" run 'journalctl -u nginx --since "2026-12-30 03:00:00" --until "2026-12-30 05:00:00" --no-pager -o short-iso'
"$HOME/bin/swasctl" run 'journalctl -k --since "2026-12-30 03:00:00" --until "2026-12-30 05:00:00" --no-pager -o short-iso | grep -Ei "oom|killed process|conntrack|link.*down|watchdog|panic"'
"$HOME/bin/swasctl" run 'curl -fsS --max-time 5 http://127.0.0.1:50881/healthz'
curl -fsS --max-time 8 https://relay.westatement.cn/healthz
```

- 服务器已启用 Nginx access log 轮转；诊断时覆盖当前与轮转文件，按**分钟、状态码、`/v1/tunnel/host` Upgrade 数、`/v1/relay/` 状态、上游耗时**聚合。默认日志可能包含来源 IP、peer ID、路径和 User-Agent；原始行只在服务器上受控阅读，不复制到共享聊天、公开仓库或长期报告。汇报只写去标识化计数/时间范围。
- `/healthz` 的 `connectedHosts` 仅表示此刻已登记的主机隧道数量；它不能还原历史、识别具体用户，也不能证明 App 到用户控制台的转发成功。
- 状态码需结合请求路径和时间判断：`101` = WebSocket Upgrade 成功；`499` 常表示客户端/上游提前断开，不等于中转进程宕机；`502/503` 才需要查对应 peer 隧道、Nginx upstream、服务/内核日志与重连记录。短时单 peer 502 和全站 502 是不同事件。
- 日志没有记录不等于故障没有发生。若报告的断线窗口没有关联日志，应补齐日志保留/时间同步，并用合成探测重建证据链；不要凭 Nginx 502 单独归因为内存、带宽、单个用户或云厂商。

## 5. 监控、守护与带宽基线

当前保护基线来自 unit 的 `Restart=always`（进程退出后 3 秒重拉）及主机/设备 WebSocket ping/pong；**进程活着但 event loop 卡死**时，systemd 的进程守护不足。建议的观测闭环：

- 外部每 30–60 秒探公网 `/healthz`，记录连接耗时、状态码、TLS/域名解析结果及 `connectedHosts`；连续失败才告警，并从第二个网络路径复核，区分监控点自身断网。
- 服务器本机独立无模型探针检查 loopback `/healthz`、systemd PID/start time/restart count、Nginx upstream 错误、内存/swap、CPU/负载、文件系统、conntrack/socket 数和每设备并发/字节数；区分“主机隧道数掉光”“部分 peer 掉线”和“应用响应变慢”。
- 日志按时间轮转、保留可覆盖至少一个月的容量（最终保留期按隐私/成本批准），优先输出去敏聚合指标：分钟级状态码/耗时、连接建立/断开原因、peer 哈希、限流命中、每设备流量和系统重启标记；不得记录设备 token、请求正文或完整 URL 查询参数。
- 自动重启只针对本机 health 明确失败、连续探测越阈且不是维护窗口的情形；先告警并采集证据，再进行有界退避/熔断式重启，重启后必须验证本机和公网健康。不要因单个设备断线或短暂跨网抖动重启全体中转。
- 现有 512 KiB/s 曾被取消；当前 unit 实际配置是 1 GiB/s，对普通场景几乎等于不限速。恢复带宽控制应先按**每设备安装身份**聚合并发流，再有全实例总预算/公平排队与上限，观测峰值后分阶段调整；不能把限速误施加到健康请求或单独按每条 HTTP 请求给满额。

实现层改造还需与部署独立验证：本分支代码已补心跳 pong 宽限与按 `deviceInstallId` 共享并发流限速，详见对应源码/测试；代码未合并或部署前，线上行为不受该分支影响。

## 6. 已知记录与边界

- `playbook.md` §2.0 是用户绑定/客户端流程，不是生产服务器部署手册；下载统计运维另见 [site-stats-ops.md](site-stats-ops.md)。
- 2026-12-18 发布记录提到服务器部署说明，但部署说明正文不在当前工作树或可恢复备份中；本手册按仓库现存 unit/vhost 模板、实际 SWAS 只读状态和已核实日志整理。服务器具体 EIP/实例标识、SWAS 凭据与私钥属于本机运维记忆，不写入仓库。
- 2026-12-30 只读核实窗口的根因结论应引用当天服务器原始日志和统计，而不是复用旧部署记录推断；日志中没有宿主故障证据时要明确保持“未确定”。
