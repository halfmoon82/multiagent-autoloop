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
   本文区分两个产品目录，不共用一个 `APP`：`KERNEL_APP="$AGENT_AUTOLOOP_HOME/app"` 是上游内核 checkout（不含本控制台技能）；`CONSOLE_APP` 是控制台的稳定安装根目录，取自**控制台端口（默认 `50761`）监听者**的 cwd 或安装来源核实结果，必须是绝对路径、不在 `.worktrees/` 下，且已发布本技能的脚本。控制台技能脚本（`check-idle.mjs`、`write-service-unit.mjs`）一律从 `CONSOLE_APP` 执行。
   ```bash
   KERNEL_APP="$AGENT_AUTOLOOP_HOME/app"
   CONSOLE_APP=<按上面核实得到的控制台安装根目录绝对路径>   # 例如对控制台端口重跑上面的 lsof 取 cwd，并与安装来源核对
   [ -f "$CONSOLE_APP/docs/install/skills/configuring-runtime/check-idle.mjs" ] || { echo "CONSOLE_APP 未发布 check-idle.mjs，停止"; exit 1; }
   ```
2. **活跃工作门禁（两个来源都要读，读不到就等）**：Hub 的 run 与控制台本机会话（普通/设计会话）是两套状态，只读其一会漏掉另一边。运行中的 worker-owned Hub 或控制台会话中途重启会被打断；官方 updater 也可能在更新后立即重启，所以**更新命令之前**就要过门禁。用随技能分发的只读脚本 [check-idle.mjs](check-idle.mjs)，它同时读 `/api/state` 与 `/api/scheduling-sessions`；任一来源读不到、返回非预期形状或出现未知状态都判「不空闲」。
   ```bash
   BK="$AGENT_AUTOLOOP_HOME/backups/upgrade-$(date +%Y%m%d-%H%M%S)"   # 先定义；目录由 §1 的官方备份命令创建，这里不 mkdir、不重定向进它
   node "$CONSOLE_APP/docs/install/skills/configuring-runtime/check-idle.mjs" --console-url "http://127.0.0.1:$AUTOLOOP_CONSOLE_PORT"
   ```
   退出码 `0` = 两源都明确空闲；`3` = 有在途 run/会话；`4` = 无法确认。**只有 `0` 才能继续**，`3`/`4` 都是「等」：本次只做备份与只读检查，另约窗口，不硬停。`agent-autoloop status` 可作人工补充，不替代脚本。零活跃只说明此刻，不保证之后不会有新派发：**更新命令前、服务切换前、崩溃恢复演练前各重跑一次**，每次都以 `0` 为准。
3. **回滚点**：§1 备份完成后才有回滚点；没有备份不动刀。
4. **命令纪律**：脱离交互 shell 的链路（launchd、systemd、cron）一律写绝对路径（先 `which node` 取值），脚本首步 `command -v` 预检并 fail-loud 写日志；执行后由存活会话核查结果日志，不默认成功。

## 1. 备份

上游官方备份命令是 `agent-autoloop backup [目录]`（读自已安装上游的 `agent-autoloop help` 与其 `cli/backup.ts`；以安装版本的当前帮助为准，先跑 `agent-autoloop help` 核对）。它**不产出压缩包，不需要解压**：把 `hub.db`（SQLite 在线页拷贝）、`master.key`、`config.json`、`rules.json`、`secrets.env`（存在才拷）直接写进给定目录；目录必须不存在或为空，否则报错，所以要先备份、再补存手工文件。不填目录时默认放 `~/.agent-autoloop/backups/<时间戳>`。备份时 Hub 可以在跑，恢复（`agent-autoloop restore <目录>`）才要求先停 Hub。本文不执行真实备份。

```bash
# BK 沿用 §0.2 定义的值；官方命令负责创建它（私有 0700）
agent-autoloop backup "$BK"                                        # 输出 hub.db master.key config.json rules.json（及 secrets.env）
# 官方备份之后再手工补存平台与插件状态（目录与文件按实际存在为准，缺的跳过）
for f in platform-models.json detour-policy.json approved-projects.json; do [ -e "$AGENT_AUTOLOOP_HOME/$f" ] && cp -p "$AGENT_AUTOLOOP_HOME/$f" "$BK/"; done
for d in plugins acp-runtime-validation; do [ -e "$AGENT_AUTOLOOP_HOME/$d" ] && cp -Rp "$AGENT_AUTOLOOP_HOME/$d" "$BK/"; done
git -C "$KERNEL_APP" rev-parse HEAD > "$BK/app-commit.txt"      # 代码回滚目标
# 先确认文件真实存在且非空，再校验：对不存在的路径 sqlite3 会新建一个空库并返回 ok，那是假通过
[ -s "$BK/hub.db" ] && [ -s "$BK/master.key" ] || { echo "备份不完整：hub.db 或 master.key 缺失/为空，停止"; exit 1; }
sqlite3 "file:$BK/hub.db?immutable=1" "PRAGMA quick_check; SELECT COUNT(*) FROM sqlite_master WHERE type='table';"   # 第一行须为 ok，第二行（表数）须大于 0
```

这里的 immutable 仅用于官方命令已完成的静态备份，避免系统 SQLite 因快照的 WAL 标记尝试建立旁文件而报错；不要用它核验仍在写入的运行数据库。备份路径含 URI 特殊字符时先按 SQLite URI 规则转义。备份目录含密钥，保持私有，不进仓库、聊天或日志。`restore` 本身也会拒绝缺 `hub.db`/`master.key`、密钥格式损坏或零表的目录。

## 2. 内核升级

先完成 §0 全部门禁与 §1 备份，再动手。控制台与内核版本互相独立，控制台仓库不锁内核版本号。本节只操作内核：`KERNEL_APP="$AGENT_AUTOLOOP_HOME/app"`（见 §0.1）；`<上游仓库>` 与 `<服务 Label>` 取自上游官方文档/现有安装，不在此猜测。

```bash
KERNEL_APP="$AGENT_AUTOLOOP_HOME/app"; OLD="$(git -C "$KERNEL_APP" describe --tags --always)"; echo "old=$OLD"
git -C "$KERNEL_APP" fetch --tags origin
gh release view --repo <上游仓库> --json tagName -q .tagName   # 最新 release；或 git -C "$KERNEL_APP" tag --sort=-v:refname | head -3。不凭本地已有 tag 判断「已是最新」
git -C "$KERNEL_APP" status --short                            # 有本地补丁先提交到本地分支再 rebase 到新 tag
git -C "$KERNEL_APP" checkout <最新tag>
(cd "$KERNEL_APP" && npm run test:quick)                              # 上游快速测试；失败即回滚，见下
```

- **回滚**：`git -C "$KERNEL_APP" checkout "$OLD"` → 重跑 `npm run test:quick` → 恢复服务并如实汇报；数据库回滚须先停 Hub（过 §0 门禁），再用 `$BK` 里的备份文件覆盖，不用静默降级冒充成功。
- 若上游提供官方 updater 命令，同样先过 §0.2 再执行（它可能立即重启服务）；否则按上面手工 checkout。
- 重启中台服务：一律走 §4 的共用安全重启入口（`service-restart.mjs restart --target hub` 或管理后台「重启 Hub 中台」），它自带空闲门禁、身份核验和健康验证；不要在会话里手敲 kickstart。
- 主人已明确授权打断在途工作时，可在管理后台按 §4 确认强制重启。重启后用操作编号核对中断清单及最终状态。升级与切换仍按本节的备份和维护窗口要求执行。
6. **升级后验证**：`agent-autoloop status` 在线；`node scripts/doctor.mjs --phase local` 退出码 0；`config.json`、`platform-models.json`、`detour-policy.json` 与备份逐字节一致（预期不变）；`approved-projects.json` 首次升级时由控制台生成，之后与备份保留的登记一致、不重置 `removed`；用户角色、三档、规则与项目根保持。CLI 升级使旧 `recent-success` 证明失效——按 SKILL.md 证据阶梯第 5 层对精确模型重做最小实跑（须有推理授权），过期状态只写「待重新验证」，不沿用旧绿灯。

## 3. 控制台登录自启（launchd / systemd）

macOS 新装先用本节生成并验证初始服务，然后按[控制台独立恢复](../../console-recovery.md)完成一次性迁移。已迁移的安装以固定入口为准，日常换版只提交升级请求，绝不按本节重复替换 plist。计划停服、接线维护或卸载前先按该指南暂停巡检。

单元六要素，缺一不可：

- **绝对路径**：Node 与启动脚本都写绝对路径（先 `which node`）；launchd/systemd 环境没有交互 shell 的 PATH。
- **稳定 cwd**：服务 WorkingDirectory 用主 checkout（控制台安装目录），**绝不用 `.worktrees/` 下的临时工作区**——worktree 合并后会被回收，服务会指向不存在的目录。
- **子进程 PATH**：控制台启动时把实际 Node 的目录加入子进程 PATH，保证绝对路径启动的 CLI 包装脚本也能解析 `#!/usr/bin/env node`。Hub/worker 有各自的服务配置，按其安装方式显式传入这个目录及已选工具所在目录。自定义安装目录也要补进对应服务，不依赖交互 shell 中的 nvm、alias 或 PATH。启动后用控制台规则保存与一轮最小 Hub 任务检查两条链。
- **显式运行环境**：`AGENT_AUTOLOOP_HOME`、`AUTOLOOP_CONSOLE_PORT` 写进单元；只在交互 shell 里存在的 provider 环境变量写进**私有 env 文件**（0600，值由用户本人写入或迁移，不进单元文件、命令行、日志或聊天），单元用 `node --env-file-if-exists=<env文件>` 引用（生成器的 `--env-path` 参数）。
- **监督与日志**：`RunAtLoad`/`KeepAlive`（launchd）或 `Restart=always`（systemd）；`StandardErrorPath`/journal 留日志；启动失败要看日志定位，不默认成功。
- **登录边界**：用户 LaunchAgent / 用户级 systemd 服务在本人登录后启动；不宣称登录前可用（验证过登录前可用才能说，物理重启未做也不宣称）。
- **唯一监听**：端口被占（EADDRINUSE）时先确认占用者是不是本控制台；是就不用再启，不是才换端口并全程使用同一端口。

**生成单元文件**用 [write-service-unit.mjs](write-service-unit.mjs)：plist 值全部做 XML 转义，只写到 `--out`，不加载、不重启任何服务，不读 env 文件内容。参数：`CONSOLE_APP` = 控制台稳定安装根目录绝对路径（§0.1 核实；脚本拒绝 `.worktrees/` 路径，不是 `KERNEL_APP`）；`NODE` = `command -v node` 的绝对路径；`PORT` = 控制台端口；`ENVF` = 私有 env 文件路径（可选，须已存在且 `chmod 600`，值由用户自己写）。

```bash
NODE="$(command -v node)"; PORT=50761; ENVF="$HOME/.agent-autoloop/console.env"
# macOS：先写到暂存路径审阅，再由用户确认后放入 LaunchAgents
node "$CONSOLE_APP/docs/install/skills/configuring-runtime/write-service-unit.mjs" --kind launchd --node "$NODE" --app "$CONSOLE_APP" --home "$AGENT_AUTOLOOP_HOME" --port "$PORT" --log "$AGENT_AUTOLOOP_HOME/logs/console.log" --env-path "$ENVF" --out "$AGENT_AUTOLOOP_HOME/staging/com.agent-autoloop.console.plist"
plutil -lint "$AGENT_AUTOLOOP_HOME/staging/com.agent-autoloop.console.plist"
# Linux：--kind systemd，--out 指向 staging/agent-autoloop-console.service；路径不得含空格/引号/%/$
```

**安装/切换**（用户确认后在维护窗口执行；每步给出实际输出）：

```bash
# 0) §0 门禁：监听 PID/cwd 已确认，check-idle.mjs 刚刚重跑且退出 0，§1 备份已完成
# 1) 停旧进程（仅确认属于本控制台的 PID）：kill -TERM "$PID"，再次 lsof 确认端口空闲
# 2) 放入并拉起
cp "$AGENT_AUTOLOOP_HOME/staging/com.agent-autoloop.console.plist" "$HOME/Library/LaunchAgents/" && launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.agent-autoloop.console.plist"
#    Linux：cp 到 ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now agent-autoloop-console
# 3) 唯一监听与 cwd（同 §0.1）；curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$PORT/api/state"  → 200
# 4) 受控恢复演练（演练前再跑一次 check-idle.mjs，须退出 0；演练会杀掉控制台进程，打断其会话）：kill -KILL "$(lsof -nP -iTCP:$PORT -sTCP:LISTEN -t | head -1)"；等监管自动拉起（不用 kickstart）后重做第 3 步，PID 应已变化
# 5) 日志：tail -n 20 "$AGENT_AUTOLOOP_HOME/logs/console.log" 无启动错误；Linux 另看 journalctl --user -u agent-autoloop-console -n 20
# 回退：launchctl bootout "gui/$(id -u)/com.agent-autoloop.console"（Linux：systemctl --user disable --now ...），恢复原启动方式
```

五段全过才算自启配置完成。

## 4. 安全重启控制台 / Hub（共用入口）

配置未变的普通重启只用这一条路：管理后台「运行环境 → 服务重启」的两个按钮，或终端救援 CLI（控制台不可达时用），两者共用 `src/service-restart.mjs` 内核。

```bash
# 在控制台安装目录（CONSOLE_APP）执行；需 AGENT_AUTOLOOP_HOME，控制台端口取 --console-port 或 AUTOLOOP_CONSOLE_PORT
node "$CONSOLE_APP/scripts/service-restart.mjs" restart --target console --console-port 50761
node "$CONSOLE_APP/scripts/service-restart.mjs" restart --target hub --console-port 50761
node "$CONSOLE_APP/scripts/service-restart.mjs" status --operation <操作编号>
```

- **它做什么**：上维护锁（期间控制台拒绝新会话轮次、DAG 与 console-acp 派发）→ 读 Hub run 与本机会话两源空闲（读不到即阻塞）→ 把监听进程绑定到唯一的用户 LaunchAgent / 用户 systemd 单元 → 交给一次性独立任务（macOS `launchctl bootstrap` 临时 job，Linux `systemd-run --user` 临时单元）→ 执行者证明已脱离目标监管后再复查空闲 → `launchctl kickstart -k` / `systemctl --user restart` → 以「新 PID + 同一监管单元与目录 + 健康响应」判定成功，失败有界重试 3 次。
- **救援 CLI 退出码**：0 成功、1 失败、2 参数错误、3 被阻塞或已有重启在进行。救援 CLI 不接受 `--force`。
- **Hub 进程识别**：标准 `agent-autoloop up` 的同进程 worker 随 Hub 一起重启。用户 LaunchAgent 或 systemd 单元以包装脚本启动 Hub 时，从单元主进程到唯一监听 PID 的父子单链也可随 Hub 一起重启。普通重启要求两源空闲，发现单链以外的进程则阻止。
- **授权强制重启**：主人明确同意打断在途工作后，从管理后台确认「强制重启」（提交 `force: true`）。强制请求允许跳过两源空闲检查并重启有链外进程的 Hub，仍须核验唯一监听进程和监管单元。用上面的 `status` 命令核对操作记录的 `force`、`interrupted`、`phase` 与 `reason`。`interrupted` 合并预检与停服前复查发现的可能中断项，包括发现的链外进程。去重后超过 20 项时，清单显示前 19 项和总数。
- **状态与日志**：`$AGENT_AUTOLOOP_HOME/service-restart/<操作编号>.json`（0600）；执行者日志在系统临时目录 `autoloop-restart-<操作编号>.log`（执行者 plist 暂存 `~/Library/LaunchAgents`，两处都必须避开可能为 noowners 外置卷的运行目录，否则 launchd 拒绝 bootstrap 或执行者秒退）；不含环境值或 launchctl 全量输出。
- **身份校验失败**：在本机用 `status --operation <操作编号>` 查看 `reason`，核对期望的监管单元、工作目录和旧 PID，以及实际查到的单元、目录和新 PID。网页和 App 显示失败摘要和操作编号。
- **禁止**：在控制台承载的会话里裸执行 `launchctl bootout` 卸载控制台再等下一条命令拉起——宿主一卸载，后续命令就永远不会执行，KeepAlive 也不会复活被 bootout 的 job（2026-12-06 事故）。macOS 换版走固定入口，其他确需修改单元的操作在维护窗口由独立终端整体执行。
- **不支持的情形**：目标未在监听（例如 job 已被卸载）、自定义监管、非本机 Hub —— 普通重启入口如实拒绝。已迁移的 macOS 服务先查看独立恢复状态，避免并发操作。其他安装按 §3 用独立终端恢复。

## 5. 边界

- 本 runbook 不触碰真实服务、不重启运行中的 worker、不修改真实调度规则；上述动作在维护窗口单独执行并逐项留证。
- 阶段二（公网/手机）不在本文范围：见 [Playbook 阶段二](../../playbook.md)；设备令牌扫码绑定与浏览器侧 Access 邮箱认证是两条独立链路，升级/自启不得顺手改动任何一者。
