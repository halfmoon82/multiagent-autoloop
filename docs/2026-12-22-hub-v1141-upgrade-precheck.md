# Hub 中台升级预检报告：v1.13.3 → v1.14.1（2026-12-22）

## 结论

**兼容性检查通过，升级分支与已验证备份均已就绪；线上服务未做任何改动，停在「独立授权 + 空闲窗口」门前。**

未执行：未切换线上代码、未停止或重启 Hub/控制台、未改真实规则或配置。线上 Hub 仍在原分支 `pilot/v1.13.3`（提交 `d37779e`）运行。

## 1. 安装来源与本地修改（已核实）

- **中台进程**：PID `39437`，监听 `127.0.0.1:50494`，入口 `/Volumes/Storage/Home/autoloop/autoloop-pilot.kRAgDa-state/app/bin/agent-autoloop.ts up`，Node `v24.22.0`（fnm），由用户 LaunchAgent `agent-autoloop-04a4eb79`（包装脚本 `autoloop-with-secrets.sh` 注入钥匙串中的 KIMI key）监管。
- **控制台进程**：端口 `50761`，主 checkout `/Volumes/Storage/auto调度`，LaunchAgent `ai.local.autoloop-console`。
- **内核 checkout**：官方仓库 `https://github.com/KKKKhazix/agent-autoloop.git`，工作区干净，分支 `pilot/v1.13.3` = 正式 tag `v1.13.3`（`85c1319`）+ 1 个本机补丁提交 `d37779e`（ACP `usage_update` 用量统计补丁，只改 `plugins/acp/bridge.ts` 与 `tests/acp.test.ts`）。
- **上游目标**：正式版 `v1.14.1`（tag 提交 `750526a`，2026-12-22 发布），已 fetch 全部新 tag。

## 2. 上游 5 个版本变更摘要（v1.13.4 → v1.14.1）

| 版本 | 主要变化 | 对本机影响 |
| --- | --- | --- |
| v1.13.4 | 闰日/稀疏定时不再记成 1970 且会修正已记错的下次时间；`0 9 30 2 *` 等无效 cron 被拒；卡片编号只认标准数字；冒号分隔的事项 key 不再串卡；交付合并锁一次只让一个等待者回收；ACP 权限路径/模型切换后思考深度修正 | 定时与卡片逻辑修复；冒号事项串卡修复直接改善本机 `prod:approve` 类事项。本机 812 条规则在新代码下 `check` 全过，无无效 cron |
| v1.13.5 | `GET /v1/runs` 支持不带 `rule` 跨规则翻历史；`answer`/`resolve` 编号只认正十进制；Webhook 非 JSON 返回 400；MCP 同编号并发去重；ACP 权限选项格式异常时取消本轮 | 控制台历史/状态读取不走 `/v1/runs`，不受影响；ACP 更稳 |
| v1.13.6 | 回执后有未写完的更正稿时要求重写，不执行旧回执；重写遇额度上限带恢复时间交回；`restore` 中途失败会撤回已换入文件 | 回执容错增强；备份回退更安全 |
| v1.14.0 | 卡片结案说明按字数最多 1000 字（原先 emoji/生僻字算 2 字导致约 500 字被拒）；`doctor` 点名未送达卡片 | 对中文/emoji 结案说明更友好 |
| v1.14.1 | `/v1/state` 待办不再列已过期待清理的复查；更严格输入校验（不存在的日历日期、超安全整数 `before`、非正整数 `version`，返回 400）；`limitedUntil` 仅允许 `outcome=failed` 携带 | 已逐项核对控制台调用，均不触发新拒绝条件（见下） |

## 3. 兼容性核查结果（全部只读或在隔离暂存区完成）

1. **规则格式与 cron**：用暂存的 v1.14.1 代码对线上 `rules.json` 副本执行官方 `agent-autoloop check`，结果「规则没问题」。当前规则 812 条、执行者 60 个。线上 `rules.json` 未被修改（备份与线上一份 SHA-256 一致：`4f042728…ce2`）。
2. **本机 ACP 用量补丁保留**：`d37779e` 干净套到 `v1.14.1`（上游改动在权限函数与模型选择段，与本补丁区域不冲突），生成待切换分支 **`pilot/v1.14.1`（提交 `f9528e4`）**。
3. **上游测试**：
   - `tests/acp.test.ts`：30/30 通过（含本机用量累加测试与上游新增权限/模型切换测试）。
   - `npm run test:quick`（暂存分支，Node 24.22.0）：共 1050 项，**1006 通过、37 跳过、7 失败**。7 项失败全部位于 `tests/uninstall.test.ts`，报错均为 `EACCES: permission denied, lstat '/usr/local/bin/agent-autoloop'`——本机 `/usr/local/bin` 为 `drwx------ root wheel`，普通用户无法进入。与 2026-12-16 上次升级预检确认的 7 项既有环境权限失败完全相同，非本次升级引入。
4. **控制台插件**：运行目录自定义插件 `console-acp`、`hub-acp` 与内置 `codex`、`claude`、`acp`、`command` 在 v1.14.1 的 `loadPlugin` 下全部加载成功并能生成命令；两者依赖的 `/opt/homebrew/Cellar/node/26.7.0/bin/node` 存在（v26.7.0）；插件 `command`/`read` 契约未变。
5. **控制台与 Hub 接线**：控制台只调用 `/v1/state`（含数字游标 `before`）、`/v1/events`、`/v1/rules/<名>/run|pause|resume`（pause 只传 `reason`，不传日期）、`/v1/runs/<id>/cancel`、`/v1/cards/<id>/answer|resolve`。代码全局检索确认控制台与自定义脚本均不发送 `limitedUntil`。v1.14.1 的新增 400 校验对控制台现有调用零影响。`/v1/state` 仅把已过期待清理的定时从待办隐藏，向后兼容。
6. **配置与平台模型**：`config.json`、`platform-models.json`、`detour-policy.json`、`detours.json`、`approved-projects.json` 无需结构迁移。
7. **doctor 对比**：v1.14.1 代码跑 `doctor` 与当前线上 v1.13.3 跑 `doctor` 输出逐行一致（diff 为空）。既有提示（doctor 按默认服务名找不到 LaunchAgent——实际 Label 为 `agent-autoloop-04a4eb79`；Codex 计费启动器 `login status` 返回非零；仅接桌面通知通道）均为升级前既有状态，非回归。
8. **既有接线备注（未改动，非升级问题）**：规则「中台健康巡检（无模型）」「中台历史保留（14 天·无模型）」引用的 `scripts/hub-health-patrol.mjs`、`scripts/hub-retention.mjs` 只存在于未合并分支 `feat/hub-retention-14d`，主 checkout 上没有；这两条规则自 2026-12-17 起已在中台被暂停（owner pause），本次维持原样未动。

## 4. 备份与回退点（已建立并验证）

- **备份目录**：`/Volumes/Storage/Home/autoloop/autoloop-pilot.kRAgDa-state/backups/upgrade-20261222-v1141-precheck`（权限 `0700`，含密钥，未外泄）。
- **内容**：官方在线备份（`hub.db` 1,034,395,648 字节、`master.key` 43 字节、`config.json`、`rules.json`）+ 手工补存 `platform-models.json`、`detour-policy.json`、`detours.json`、`approved-projects.json`、`plugins/`、`acp-runtime-validation/`、`billing-launchers/`、`app-commit.txt`（当前回退提交 `d37779e…`）与 `pilot-v1.14.1.patch`。
- **完整性验证**：`hub.db` 与 `master.key` 非空；静态库 `PRAGMA quick_check` 返回 `ok`，共 5 张表、79,178 轮次；`config.json` 与 `rules.json` 备份件和线上一份 SHA-256 完全一致。
- **回退点**：代码回退分支 `pilot/v1.13.3`（提交 `d37779e`，即当前线上运行分支）保持完好。
- **临时工作区清理**：预检用的临时 worktree 已回收，`pilot/v1.14.1` 分支保留在中台 Git 仓库内，未污染主 checkout 分支（主 checkout 仍在 main，只有本报告为未跟踪新增文档）。

## 5. 为什么现在停在门前（两道门都未过）

1. **活跃任务门禁未过**：`check-idle.mjs` 返回退出码 **3**（不空闲）：
   - Hub 轮次源：**空闲**（当前无 claimed/queued 轮次，最近轮次全部终结）。
   - 控制台会话源：**忙**，有 2 个 `running` 会话：① 本会话「更新前核实无活跃任务」（`cab2b81c…`）；② 另一个设计会话「Nomoto可靠性与巡检改造规划」（`d8f25204-5e93-44e0-a9de-c0f001d5f132`）。
   - 共用安全重启入口 `src/service-restart.mjs` 的普通重启同样要求所有控制台会话处于 `idle/error/closed`，且救援 CLI 不支持 `--force`。本会话在自身回合内执行重启必被自己拦住，因此必须由外部独立流程在会话全部空闲后执行，或由主人在管理后台操作。
2. **独立授权门未过**：您的指令明确要求「真实服务更新和重启须有独立授权」，目前尚未收到该授权。

## 6. 待您批准后的执行方案（暂未执行）

1. 您明确授权真实切换与重启，并选定另一个设计会话的处理方式（推荐：等它跑完，不强行打断；或您确认它已不需要后先结束它）。
2. 由独立维护流程在 `check-idle.mjs` 连续两次返回 `0`（双源均空闲）后执行：
   - 切前再复核备份目录与 `app` 当前提交仍为 `d37779e`（若已被改动则停止并报告）；
   - `git -C <state>/app checkout pilot/v1.14.1`（切到 `f9528e4`）；
   - 走共用安全入口 `scripts/service-restart.mjs restart --target hub --console-port 50761`（自带维护锁、身份核验、新 PID 与健康验证）。
3. 更新后验证：`status` 在线且版本为 v1.14.1+本机补丁；`rules.json` 正常加载（812 条规则）；控制台 `/api/state` 与中台重连正常；`console-acp`/`hub-acp`/内置插件加载正常；`config.json`、`platform-models.json` 与备份 SHA-256 一致；用量上报字段正常。注意：运行手册提示内核/CLI 更新会使旧的 `recent-success` 模型实跑证明失效，精确模型最小实跑需单独推理授权，默认先做非计费健康与状态核验。
4. 失败回退：`git -C <state>/app checkout pilot/v1.13.3` 后再次走 `service-restart.mjs restart --target hub`；仅当旧版本也无法启动时才用备份 `restore` 数据库（会丢失备份后新事件，届时另行向您确认）。
