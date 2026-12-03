# 内核升级与控制台服务自启（runbook）

> 本文是 [configuring-runtime](SKILL.md) 的参考件：只描述步骤与验收口径，不在文档轮次里触碰真实服务。所有动作前先过 §0 前置门禁。

## 0. 前置门禁（每步之前逐项核实）

1. **监听身份**：对内核（默认 `3350`）与控制台（默认 `50761`）分别取监听 PID 与 cwd，确认是预期安装目录。不是就停：先查是谁在监听，未确认来源前不 stop、不 kickstart。
   ```bash
   PORT=50761   # 内核换 3350 再跑一遍
   PID="$(lsof -nP -iTCP:$PORT -sTCP:LISTEN -t | head -1)"; echo "pid=$PID"
   lsof -a -p "$PID" -d cwd -Fn | sed -n 's/^n/cwd=/p'      # 须为主 checkout / 上游 app 目录，不是 .worktrees
   ps -o pid,lstart,command -p "$PID"                         # 命令行须是预期的 node 与 start.mjs 绝对路径
   ```
2. **活跃 run 门禁**：有 worker/调度/DAG 会话在途时**不重启其依赖的服务**——运行中的 worker-owned Hub 中途重启会打断在途会话；官方 updater 也可能在更新后立即重启，所以**更新命令之前**就要过门禁。确认零活跃会话后再动；等不到就另约窗口，不硬停。
   ```bash
   curl -s --max-time 10 "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT/api/state" > "$BK/state-before.json"   # $BK 见 §1
   agent-autoloop status                                      # 在途 run/会话数须为 0；有则本次只做备份与只读检查
   ```
3. **回滚点**：§1 备份完成后才有回滚点；没有备份不动刀。
4. **命令纪律**：脱离交互 shell 的链路（launchd、systemd、cron）一律写绝对路径（先 `which node` 取值），脚本首步 `command -v` 预检并 fail-loud 写日志；执行后由存活会话核查结果日志，不默认成功。

## 1. 备份

先用上游官方备份命令（以当前上游文档为准）保存 `hub.db`、`master.key`、`config.json`、`rules.json`，再手工补存平台与插件状态（目录与文件按实际存在为准，缺的跳过）：

```bash
BK="$AGENT_AUTOLOOP_HOME/backups/upgrade-$(date +%Y%m%d-%H%M%S)"; umask 077; mkdir -p "$BK"
for f in config.json rules.json platform-models.json detour-policy.json; do [ -e "$AGENT_AUTOLOOP_HOME/$f" ] && cp -p "$AGENT_AUTOLOOP_HOME/$f" "$BK/"; done
for d in plugins acp-runtime-validation; do [ -e "$AGENT_AUTOLOOP_HOME/$d" ] && cp -Rp "$AGENT_AUTOLOOP_HOME/$d" "$BK/"; done
git -C "$AGENT_AUTOLOOP_HOME/app" rev-parse HEAD > "$BK/app-commit.txt"      # 代码回滚目标
sqlite3 "$BK/hub.db" "PRAGMA quick_check;"                                    # 官方备份产出的 db，须输出 ok
```

## 2. 内核升级

先完成 §0 全部门禁与 §1 备份，再动手。控制台与内核版本互相独立，控制台仓库不锁内核版本号。`APP="$AGENT_AUTOLOOP_HOME/app"`；`<上游仓库>` 与 `<服务 Label>` 取自上游官方文档/现有安装，不在此猜测。

```bash
APP="$AGENT_AUTOLOOP_HOME/app"; OLD="$(git -C "$APP" describe --tags --always)"; echo "old=$OLD"
git -C "$APP" fetch --tags origin
gh release view --repo <上游仓库> --json tagName -q .tagName   # 最新 release；或 git -C "$APP" tag --sort=-v:refname | head -3。不凭本地已有 tag 判断「已是最新」
git -C "$APP" status --short                                   # 有本地补丁先提交到本地分支再 rebase 到新 tag
git -C "$APP" checkout <最新tag>
(cd "$APP" && npm run test:quick)                              # 上游快速测试；失败即回滚，见下
```

- **回滚**：`git -C "$APP" checkout "$OLD"` → 重跑 `npm run test:quick` → 恢复服务并如实汇报；数据库回滚须先停 Hub（过 §0 门禁），再用 `$BK` 里的备份文件覆盖，不用静默降级冒充成功。
- 若上游提供官方 updater 命令，同样先过 §0.2 再执行（它可能立即重启服务）；否则按上面手工 checkout。
- 重启中台服务（再次确认零活跃会话；macOS：`launchctl kickstart -k "gui/$(id -u)/<服务 Label>"`，Linux：`systemctl --user restart <服务名>`）。
6. **升级后验证**：`agent-autoloop status` 在线；`node scripts/doctor.mjs --phase local` 退出码 0；`config.json`、`platform-models.json`、`detour-policy.json` 与备份逐字节一致（预期不变）；用户角色、三档、规则与项目根保持。CLI 升级使旧 `recent-success` 证明失效——按 SKILL.md 证据阶梯第 5 层对精确模型重做最小实跑（须有推理授权），过期状态只写「待重新验证」，不沿用旧绿灯。

## 3. 控制台登录自启（launchd / systemd）

单元六要素，缺一不可：

- **绝对路径**：Node 与启动脚本都写绝对路径（先 `which node`）；launchd/systemd 环境没有交互 shell 的 PATH。
- **稳定 cwd**：服务 WorkingDirectory 用主 checkout（控制台安装目录），**绝不用 `.worktrees/` 下的临时工作区**——worktree 合并后会被回收，服务会指向不存在的目录。
- **显式运行环境**：`AGENT_AUTOLOOP_HOME`、`AUTOLOOP_CONSOLE_PORT` 写进单元；只在交互 shell 里存在的 provider 环境变量写进**私有 env 文件**（0600，值由用户本人写入或迁移，不进单元文件、命令行、日志或聊天），单元用 `node --env-file-if-exists=<env文件>` 引用（生成器的 `--env-path` 参数）。
- **监督与日志**：`RunAtLoad`/`KeepAlive`（launchd）或 `Restart=always`（systemd）；`StandardErrorPath`/journal 留日志；启动失败要看日志定位，不默认成功。
- **登录边界**：用户 LaunchAgent / 用户级 systemd 服务在本人登录后启动；不宣称登录前可用（验证过登录前可用才能说，物理重启未做也不宣称）。
- **唯一监听**：端口被占（EADDRINUSE）时先确认占用者是不是本控制台；是就不用再启，不是才换端口并全程使用同一端口。

**生成单元文件**用 [write-service-unit.mjs](write-service-unit.mjs)：plist 值全部做 XML 转义，只写到 `--out`，不加载、不重启任何服务，不读 env 文件内容。参数：`APP` = 控制台主 checkout 绝对路径（脚本拒绝 `.worktrees/` 路径）；`NODE` = `command -v node` 的绝对路径；`PORT` = 控制台端口；`ENVF` = 私有 env 文件路径（可选，须已存在且 `chmod 600`，值由用户自己写）。

```bash
NODE="$(command -v node)"; APP=<控制台主checkout绝对路径>; PORT=50761; ENVF="$HOME/.agent-autoloop/console.env"
# macOS：先写到暂存路径审阅，再由用户确认后放入 LaunchAgents
node "$APP/docs/install/skills/configuring-runtime/write-service-unit.mjs" --kind launchd --node "$NODE" --app "$APP" --home "$AGENT_AUTOLOOP_HOME" --port "$PORT" --log "$AGENT_AUTOLOOP_HOME/logs/console.log" --env-path "$ENVF" --out "$AGENT_AUTOLOOP_HOME/staging/com.agent-autoloop.console.plist"
plutil -lint "$AGENT_AUTOLOOP_HOME/staging/com.agent-autoloop.console.plist"
# Linux：--kind systemd，--out 指向 staging/agent-autoloop-console.service；路径不得含空格/引号/%/$
```

**安装/切换**（用户确认后在维护窗口执行；每步给出实际输出）：

```bash
# 0) §0 门禁：监听 PID/cwd 已确认，零活跃会话，§1 备份已完成
# 1) 停旧进程（仅确认属于本控制台的 PID）：kill -TERM "$PID"，再次 lsof 确认端口空闲
# 2) 放入并拉起
cp "$AGENT_AUTOLOOP_HOME/staging/com.agent-autoloop.console.plist" "$HOME/Library/LaunchAgents/" && launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.agent-autoloop.console.plist"
#    Linux：cp 到 ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now agent-autoloop-console
# 3) 唯一监听与 cwd（同 §0.1）；curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$PORT/api/state"  → 200
# 4) 受控恢复演练：kill -KILL "$(lsof -nP -iTCP:$PORT -sTCP:LISTEN -t | head -1)"；等监管自动拉起（不用 kickstart）后重做第 3 步，PID 应已变化
# 5) 日志：tail -n 20 "$AGENT_AUTOLOOP_HOME/logs/console.log" 无启动错误；Linux 另看 journalctl --user -u agent-autoloop-console -n 20
# 回退：launchctl bootout "gui/$(id -u)/com.agent-autoloop.console"（Linux：systemctl --user disable --now ...），恢复原启动方式
```

五段全过才算自启配置完成。

## 4. 边界

- 本 runbook 不触碰真实服务、不重启运行中的 worker、不修改真实调度规则；上述动作在维护窗口单独执行并逐项留证。
- 阶段二（公网/手机）不在本文范围：见 [Playbook 阶段二](../../playbook.md)；设备令牌扫码绑定与浏览器侧 Access 邮箱认证是两条独立链路，升级/自启不得顺手改动任何一者。
