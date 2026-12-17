# PR #1171 台账豁免核验

审阅来源：[第 1 轮返工意见](https://github.com/halfmoon82/multiagent-autoloop/pull/1171#issuecomment-7806953937)。
核验 head：`0f54bb5d1a7a521fd747827f44cf7128ef6b66c4`；受信任基线：`bbe8bca44a67aea2706091caf005128ceb8b729b`。

本轮 P2 是六条 active 台账缺少逐条豁免。原实现、台账和测试不作修改；豁免补入原 PR 描述，须由原审阅链确认理由，不能把 CLI 的格式通过当作独立审阅通过。

## 六条守护行为

| 台账 ID | 触碰范围与保留行为 | 核验测试 |
| --- | --- | --- |
| `fix-nomoto-qr-scan-recovery` | 触碰共享浏览器脚本的暂停/结案和队列步骤；扫码段断言、相机和解码实现未改。 | `test/mobile-qr-recovery.test.mjs`：斜拍/透视解码、轨道释放、超时、中断、取消和新旧会话隔离。 |
| `fix-dispatch-prompt-preselect-660` | 共享脚本中预选、清空和手动优先段保留；双端识别与新建页未改。 | `test/dispatch-prompt.test.mjs`：双端识别一致、预选接线、静态入口和草稿恢复。 |
| `fix-card-delegate-project-fallback-706` | `card-routing` 的项目解析与退回事务接线未改；仅调整待办可见性和退避快照。 | `test/card-delegate.test.mjs`：源 run cwd、DAG 项目根、最高 attempt、投影回溯、无效目录 fail closed；`test/card-routing-notifier.test.mjs`：生产装配先投递后结案。 |
| `fix-session-summary-artifact-download-760` | 共享脚本的 Markdown/HTML 下载字节断言与固定摘要断言保留；摘要/下载实现未改。 | `test/session-title.test.mjs`：网页、App、通知固定摘要；独立下载回归结果见下文。 |
| `decision-engineering-cards-self-heal-20261210` | 自动路由仍是 scheduler，通知仍先退回后过滤；Hub 故障通知仍隐藏，不增加推送。 | `test/card-routing-active.test.mjs`、`test/card-routing-notifier.test.mjs`、`test/card-routing-selfheal.test.mjs`、`test/card-router.test.mjs`。 |
| `fix-console-refresh-fallback-1002` | 共享脚本的刷新段断言及生产刷新实现未改。 | `test/console-refresh.test.mjs`：真实浏览器验证反馈、防重复、在途强刷、视图重拉、失败/超时一次重载及 Mac 设备视图。 |

## 工程卡可见性与自愈决策

- `src/notifier.mjs` 的 `pollOnce` 先 `await routeOpenCards(hubOpen)`，再移除成功退回 ID，并调用待办过滤；成功退回的工程卡不会通知主人。
- `src/card-routing.mjs` 的 `routeOne` 保留项目核验、幂等投递、先投递后结案及失败退避；本 PR 未改变 scheduler 判定或执行权限。
- 未退回或退避到期的合格普通卡可在状态页恢复可见，避免投递未成功却永久消失；这不表示任务已成功退回，也不把工程事项变成产品决策。
- 下一次正常通知轮询仍先重试退回；重试失败会刷新退避，Hub 失败通知和质量退回仍有独立隐藏条件。通知层异常时的既有 fail-open 分支未改。
- 六类人工门禁、系统兜底呈报、穷尽重试或调度重新升级仍按既定规则保留，不能以工程关键词吞掉。

## 验证命令与边界

Node.js `v24.14.0`。所有 cwd 与临时文件均位于本仓库，使用 detached worktree。
临时夹具使用仓库内不含 `.worktrees` 路径片段的目录，设 CommonJS 和无效 Git 边界，避免父仓库模块与 Git 状态污染。

```sh
npm test -- --test-timeout=90000 test/card-router.test.mjs test/card-routing.test.mjs test/card-routing-active.test.mjs test/card-routing-notifier.test.mjs test/card-routing-selfheal.test.mjs test/inline-prompt-web.test.mjs test/browser-atomic-lint.test.mjs test/mobile-qr-recovery.test.mjs test/dispatch-prompt.test.mjs test/card-delegate.test.mjs test/session-title.test.mjs test/console-refresh.test.mjs
npm test -- --test-timeout=30000 test/artifact-download-api.test.mjs test/artifact-panel-actions.test.mjs
node scripts/ledger-review.mjs --root . --base bbe8bca44a67aea2706091caf005128ceb8b729b --no-verify-tests --files-from .rework/files.txt --body-file .rework/pr-body.md
git diff --check
```

上述 npm 命令均显式设置 `TMPDIR` 到仓库内专用夹具目录；不使用系统临时目录。
最初使用 worktree 内临时路径时，项目回溯把夹具归并为父项目，导致项目兜底失败；基线同样复现两项 Hub 自愈断言失败。移动夹具后重新验证，不改测试断言或产品实现。
定向主回归结果：157 通过、0 失败、0 跳过，退出码 0，包含真实 Chrome 刷新与禁原生 prompt 的页内输入条回归。
台账门禁 RED：原 PR 描述触碰六条且均缺豁免，退出码 3；补齐描述后 GREEN：六条均 `waived`，无非法/未使用豁免或台账问题，退出码 0。`waived` 仅表示声明齐全，仍须 reviewer 判断理由。
首次扩展运行的下载测试子进程超过 70 秒未退出，本轮终止该测试子进程，不作为通过。独立下载复跑最终为 1 通过、2 超时取消、1 跳过，退出码 1：二进制流和 inline 两项各在 30 秒超时，越界/未知类型/不存在会话检查通过，面板测试缺少 bundled Chromium 跳过；不宣称下载或面板浏览器验收。
本轮未重跑完整 `npm test` 或 `npm run test:browser`；PR 既有完整套件限制继续保留，不声称全套通过或真实手机验收。

本地只读核查工具拒绝隔离 worktree 信任根，未重试；主 Agent 自行核对完整 PR diff、守护行为与测试结果。
