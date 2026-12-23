# macOS 控制台固定启动器与独立恢复

适用于本人登录后的用户级 launchd、本机 Hub 和含 `manifest.json` 的正式控制台发布目录。普通重启沿用[安全重启入口](skills/configuring-runtime/runtime-lifecycle.md#4-安全重启控制台--hub共用入口)。本页只处理控制台，Linux 沿用 systemd。

## 安装或迁移一次

1. 先取得本机安装或切换授权，按[维护手册](skills/configuring-runtime/runtime-lifecycle.md) §0–1 核对监听 PID、工作目录、运行目录、两源空闲及私有备份。新机器先按 §3 建立一份可用的用户服务。已有机器复用实际标签，不能再建第二个控制台。旧看门狗如依赖原服务工作目录，先安排退役或改为只负责其他服务，避免两套恢复程序抢占。不要停掉 Hub。
2. 对照可信发布渠道的资产摘要，核验下载包和清单。每版各用一个长期保留的目录，在新目录用 Node 24 和 `npm ci --omit=dev` 独立安装。不要将 Git 工作树、软链、可移动卷或受隐私保护的文件夹当作安装位置。发布目录要保持只读使用，保留最近一次验证成功的完整包及依赖。源码安装或修改过发布文件时，先在维护窗口恢复为可核验的发布目录。
3. 从包含此工具的已核验发行版执行安装。设置 `TOOLS` 为工具包绝对路径，`PLIST` 为当前用户 LaunchAgents 下已加载的控制台 plist，`OLD_SHA` 为**运行中版本 manifest.json 的 SHA-256**。不是压缩包摘要。确认 plist 为直接启动 Node 加任意个私有 env 文件参数，最后一个参数是原版的 `scripts/start.mjs`。服务标签应与文件名一致，端口和运行目录显式设置。固定目录须为新目录，父目录仅本人可写。

```bash
NODE="$(command -v node)"
BASE="$HOME/.local/share/nomoto/console-recovery"
mkdir -p "$(dirname "$BASE")"
"$NODE" "$TOOLS/scripts/console-recovery.mjs" install "$BASE" "$PLIST" "$OLD_SHA"
CTL="$BASE/scripts/console-recovery.mjs"
"$NODE" "$CTL" status "$BASE"
```

安装保存原始 plist 和独立的救援程序，添加原标签加 `.recovery` 的巡检服务。首次迁移由该服务复核空闲，再卸载旧登记，等服务和监听者都消失才加载固定入口。若失败，按相同等待规则恢复原配置。后续换版不再卸载服务。只有 `ready`、`guard:true`、`listener.kind:running` 且目录匹配、接口可用才算安装成功。仅看到 queued 不算成功。

## 升级与核验

先核对上一节的备份、空闲、包摘要及接线兼容性。涉及不向后兼容的数据迁移时不要自动换版，先走独立维护流程。以下命令需重新设置上节的 `NODE`、`BASE`、`CTL`。`NEXT` 是已解包安装依赖的新目录，`NEXT_SHA` 是该版本清单在可信发布渠道上的摘要。

```bash
"$NODE" "$CTL" upgrade "$BASE" "$NEXT" "$NEXT_SHA"
"$NODE" "$CTL" status "$BASE"
tail -n 12 "$BASE/events.jsonl"
```

记录请求编号并回读同一编号的结果。独立巡检约每 10 秒检查一次，安装与升级不需要发起会话保持连接。切换时只更新原子记录并重启已登记服务。启动器验证选定包并进入其真实目录。升级中断后优先回退。核对 PID、监听目录、`current.version`、首页、`/api/state` 和 Hub 健康，最后完成 Playbook 的接线与项目复核。

| 状态 | 处理 |
| --- | --- |
| pending、switching、rollback、migrating | 还在等待或执行，不能重复提交或手动重启 |
| upgraded | 新版验证成功。保留 previous 目录 |
| install-blocked | 迁移时不空闲，原启动器未改。在维护窗口重新执行 `"$NODE" "$CTL" retry-install "$BASE"` |
| blocked | 工作未空闲或无法确认。核实后在维护窗口重新提交 |
| rolled-back、restored-original | 升级或首次迁移失败，已验证恢复旧版。后者需要重新安排迁移 |
| recovered | 巡检发现服务恢复或已重建，查历史记录确认上次更新结果 |
| failed、warned | 先排查注册身份、端口冲突、维护状态、Hub 和依赖。检查 guard.log、events.jsonl 和控制台日志。不要强杀未知进程或循环执行升级 |

巡检不依赖模型或外网。连续异常后才尝试重建缺失登记或重启异常服务，最多三次。仍有监听者时要确认归属与空闲，无法确认时只提示。回退或受阻时尝试发 macOS 本机通知，系统可能屏蔽通知，结果以本地记录为准。时限目标为普通重启 30 秒、坏版本回滚 90 秒、丢失登记恢复 120 秒，休眠、退出登录、磁盘或 Hub 故障时不保证。

## 计划停服、恢复和卸载

先确认无待处理请求、升级或重启。用 `"$NODE" "$CTL" pause "$BASE"` 并复查 `paused:true` 后再按授权停服。**直接卸载控制台会被当作意外丢失**。固定入口采用 RunAtLoad，故障重试交给独立巡检统一计数。暂停只停止巡检干预，不会停止当前进程。维护完成后恢复原登记，运行 `"$NODE" "$CTL" resume "$BASE"` 并核验。停止系统自启还需按维护窗口管理两个 LaunchAgent。

卸载或 failed 后转人工恢复时，先暂停，确认原版和备份仍可用。在独立终端卸载巡检任务，等待其标签消失并把对应 plist 移出 LaunchAgents。核对控制台归属后卸载，等待标签消失及端口空闲，再用私有备份 `original.plist` 恢复原路径并加载。验证旧版后再归档固定目录。禁止在控制台自己承载的会话里分步卸载再启动。保留旧目录直到所有配置都不再引用它。

开发验收可在 macOS 仓库中运行 `node scripts/console-recovery-drill.mjs`，仅使用随机临时标签和模拟服务，不对实际安装做故障注入。
