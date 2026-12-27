# Hub 中台守护（hub-guardian）契约

> 2026-12-27：内存耗尽导致 WindowServer 被看门狗终止、GUI 会话注销，launchd 连带清掉 Hub 中台；会话恢复后因 Hub 的 plist 损坏未能重新加载，控制台一直报「连不上 Autoloop 中台」。本守护是本机独立的兜底，内存恢复后把 Hub 尽量拉起来。

## 用户 / 场景

本机运行 Autoloop 控制台与 Hub 中台的用户。Hub 不在线（进程退出、监管任务未加载或启动后健康检查不过）且内存压力已经恢复正常时，不需要人工干预，尽量把 Hub 重新拉起。

## 输入

- 运行目录（`AGENT_AUTOLOOP_HOME`）下的 `config.json`：取 `url`（必须是本机回环 `http://127.0.0.1` / `localhost` / `[::1]`）。
- 本机内存压力：`sysctl -n kern.memorystatus_vm_pressure_level` 与 `memory_pressure -Q` 的空闲百分比（阈值默认 10%）。**不看 swap**（swap 回得慢，不代表压力未恢复）。
- `~/Library/LaunchAgents/*.plist`：查找 `ProgramArguments` 含 `agent-autoloop.(ts|mjs|js)` 与 `up`、且 `AGENT_AUTOLOOP_HOME` 与运行目录一致的任务。
- 维护标记：`<home>/service-restart/active`、`<home>/.session-wiring-maintenance`、`<home>/.session-wiring-transaction.json`；以及人工暂停文件 `<home>/hub-guardian-paused`。

## 输出

- 状态文件 `<home>/hub-guardian-state.json`（phase、连续失败数、尝试次数、下次可尝试时间、最近原因/错误）。
- 事件日志 `<home>/logs/hub-guardian.log`（仅在状态变化或执行拉起时写入，1 MB 轮转）。
- 动作：`launchctl kickstart [-k] gui/<uid>/<label>`（任务已加载；有存活 pid 才加 `-k`），或 `plutil -lint` 通过后 `launchctl bootstrap gui/<uid> <plist>`（任务未加载）。

## 成功标准

- Hub 健康时不做任何动作、不写日志。
- 内存压力为 `warn` / `critical` / 未知时只记录等待，不拉起；压力恢复 `normal` 且空闲率达标后，下一轮巡检即尝试拉起（等待期间累计的不可用轮次不丢失）。
- 连续 2 轮不可用才动手；拉起后轮询 `/healthz`（最长 30 秒）返回 `ok:true` 才算成功并清零计数。
- 失败后按 1m → 2m → 4m → 8m → 15m 退避并持续重试，不永久熔断。
- 维护锁生效或存在暂停文件时跳过，不与控制台安全重启抢跑。

## 失败行为

- Hub 地址不是本机回环、`config.json` 读不到：记录 blocked，不探测、不拉起。
- 找不到 Hub 监管任务、找到多个候选、plist 校验失败：记录失败原因并退避，**不重写 plist**，等人工处理。
- 内存读数失败或无法解析：按 `unknown` 处理，继续等待，绝不当作已恢复。
- 拉起超时未通过健康检查：记入 `lastError` 并进入冷却。

## 非目标

- 不替代 launchd 的 `KeepAlive`；不重启控制台、不升级版本、不改 plist/规则/配置。
- 不处理非本机 Hub，不做远程拉起。
- 不驻留内存、不跑模型、不发通知（日志与状态文件可查）。

## 运行与安装（macOS）

- 脚本：`scripts/hub-guardian.mjs`，`--once` 单次巡检，`--print-plist` 输出 LaunchAgent 配置。
- 推荐 LaunchAgent：`ai.local.autoloop-hub-guardian`，`StartInterval` 60 秒、`RunAtLoad` true、`ProcessType` Background、`LowPriorityIO` true；launchd 自身 stdout/stderr 写 `/tmp/autoloop-hub-guardian.log`（外置卷路径会让 launchd spawn 失败）。
- 安装示例（请在稳定的主 checkout 执行，不要用会被回收的 `.worktrees/<任务>` 路径，否则 LaunchAgent 指向的脚本会失效）：

```bash
cd /path/to/multiagent-autoloop   # 主 checkout
node scripts/hub-guardian.mjs --print-plist --home "$AGENT_AUTOLOOP_HOME" \
  > ~/Library/LaunchAgents/ai.local.autoloop-hub-guardian.plist
plutil -lint ~/Library/LaunchAgents/ai.local.autoloop-hub-guardian.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.local.autoloop-hub-guardian.plist
```

- 人工暂停：`touch "$AGENT_AUTOLOOP_HOME/hub-guardian-paused"`；恢复：删除该文件。

## 验收命令

```bash
node --test test/hub-guardian.test.mjs
```
