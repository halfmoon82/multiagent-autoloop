# PR #1346 台账豁免核实

审阅依据：[首轮 P2 意见](https://github.com/halfmoon82/multiagent-autoloop/pull/1346#issuecomment-7972346320)。
核实提交：`f293b5cc5fa0d6a7ccd635813bf5eb63504d68b0`；台账基线：`bfad9b59d5c9ce20c70c3ee3118ae346776b1d8c`。

本 PR 的生产改动只有 Mac mission PUT、鸿蒙 mission PUT 和 archive download HEAD 三条映射。
以下声明对应首轮审阅指出的五条 active 台账，不修改台账状态或核查工具；理由仍须独立复审确认。

ledger-waiver: fix-desktop-electron-ready-870 本 PR 仅在既有桌面测试文件开头新增 mission 路由测试；未改 Electron 主进程或已有启动时序守护。npm --prefix desktop test 本轮 72/72 通过，包含“Electron 主模块先完成加载，随后才启动 ready 回调”。
ledger-waiver: decision-macos-web-interface-console-name-20261211 device-view 只增加精确 mission PUT 映射；未改桌面布局、绑定存储、主机正式名称或旧别名逻辑。npm --prefix desktop test 本轮 72/72 通过，包含双控制台绑定、覆盖安装沿用绑定和多控制台标签隔离；相对基线确认名称与布局代码无差异。
ledger-waiver: decision-macos-bound-console-plugins-20261211 新增 mission PUT 与插件路由不重叠；已绑定控制台、desktop-plugins 列表/面板/调用映射及其回退逻辑均未改。npm --prefix desktop test 本轮 72/72 通过，包含绑定恢复与控制台隔离；相对基线逐项核对插件映射未变，不将本轮测试称为插件真机验收。
ledger-waiver: fix-mac-artifact-download-resume-1033 device-view 只新增 mission PUT；下载映射、Range/If-Range 请求与响应透传及 downloads 实现均未改。npm --prefix desktop test 本轮 72/72 通过，包含 desktop-downloads 的下载中断恢复、锁定/解绑禁止恢复和媒体 Range 206/416 守护。
ledger-waiver: fix-mac-notify-unread-menubar-1143 本 PR 仅在共享桌面测试文件新增路由用例；未改菜单栏、通知、未读存储或原有守护。npm --prefix desktop test 本轮 72/72 通过，包含 desktop-unread-menubar 的会话合并、水位扣减、重启保留及定位超时守护，以及桌面集成的菜单栏未读定位与解绑清理。

## 本轮验证

- `npm --prefix desktop test`：72 通过，0 失败，0 跳过。
- `npm test -- test/harmony-stage-shell.test.mjs`：16 通过，0 失败，0 跳过。
- `node scripts/ledger-review.mjs --root . --base bfad9b59d5c9ce20c70c3ee3118ae346776b1d8c --verify-tests --timeout-ms 300000 --file desktop/src/device-view.mjs --file desktop/test/desktop-tabs-binding.test.mjs --file harmony/entry/src/main/ets/NomotoSchemeHandler.ets --file test/harmony-stage-shell.test.mjs --file docs/2026-12-23-pr-1346-ledger-waivers.md --body-file .review-artifacts/pr-body.md --comment`：补豁免前退出码 3，阻断项为上述五条；补齐后退出码 0，26 条命中中 21 条由 18 个测试文件实跑通过、5 条显式豁免。
- 本轮返工只补说明，不修改生产代码或测试；完整测试与浏览器套件的既有结果及限制保留在 PR 原描述中。
- 本轮未验收 Mac/鸿蒙真机点击保存、插件连接或断网续传。
