# PR #1320 台账返工核验

审阅来源：<https://github.com/halfmoon82/multiagent-autoloop/pull/1320#issuecomment-7946329384>。
核验 head：`dde5883868143bb171c7cf203ac4d6ebce5c5ac6`；受信任基线：`0f4b2e59ea49e05017cead9b170749398b2979b1`。
唯一 P2 是 PR 描述缺少以下三条 active 决策的豁免。本轮仅补描述与核验记录。

## 逐项核对

ledger-waiver: decision-project-create-with-remote 本 PR 对 public/index.html 的改动仅在设备连接通道和绑定新设备区域；项目创建入口、弹窗及字段未变，public/app.mjs 与 src/project-create.mjs 未改动，默认私有远端建仓和远端失败保留本地项目的决策不变。
ledger-waiver: decision-workbuddy-writable-20261202 public/styles.css 仅新增 .device-mode 及其后代 button 的四条样式，选择器限定设备绑定方式页签；平台分档布局、WorkBuddy 用途/权限选项、安装向导和运行时注册逻辑均未改动，不改变开发正常审批及审阅读取模式的决策。
ledger-waiver: decision-hub-restart-with-worker-20261207 public/index.html 仅改设备授权区，重启确认文案和状态框未改动；public/service-restart.mjs 与 src/service-restart.mjs 未改动，两源空闲时连同同进程 worker 重启、额外子进程拦截及结果可见的约束不变。

## 验证

- `npm ci --ignore-scripts --no-audit --no-fund`：成功。
- `node --test test/device-bind-ux.test.mjs test/mobile-qr-scan.browser.test.mjs test/vpn-client-bind-flow.test.mjs`：26 通过、0 失败、0 跳过。覆盖 Chromium 管理页/手机页、二维码独立解码、桌面与手机无横向溢出、同网及中转绑定端到端。
- 原 PR 描述的台账 RED：23 个 active 命中项中，20 项由 18 个回归测试文件自动举证；仅以上三个缺少 regressionTest 且无豁免的决策被阻断，退出码 3。
- `npm test -- test/fix-ledger.test.mjs`：15 通过、1 失败，失败为基线已有的守护文档缺失，见下节。
- 首次补齐描述后的台账复核出现 `test/platform-oneclick.test.mjs:194` 的轮询超时；该文件与实现均未改动，且已在 RED 核查中通过。随后 `npm test -- test/platform-oneclick.test.mjs` 单独复跑 11 通过、0 失败、0 跳过；保留此次波动记录。
- 最终台账 GREEN：同一完整文件清单与补齐后的描述输入上述 CLI，23 个命中项中 3 项豁免有效、20 项由 18 个回归测试文件举证，`verdict: verified-by-test`，退出码 0；非法豁免、未使用豁免和台账解析问题均为空。新增本文单独核查未触碰 active 条目。
- 台账命令：`node scripts/ledger-review.mjs --root . --base 0f4b2e59ea49e05017cead9b170749398b2979b1 --files-from .rework-artifacts/pr-files.txt --body-file .rework-artifacts/pr-body-after.md --verify-tests --timeout-ms 180000`；原描述 RED 使用同一命令与原描述文件。
- 所有测试的 TMPDIR/TMP/TEMP 显式指向 worktree 内目录，使用临时 Hub 与浏览器，不操作运行中的服务或真实规则。
- `git diff --check`、暂存 diff 检查和常见凭据格式扫描通过；暂存内容仅新增本文。

## 既有合并阻塞与范围

`test/fix-ledger.test.mjs:181` 失败：`decision-hub-v1141-upgrade-path-b-20261222` 引用的 `docs/2026-12-22-hub-v1141-upgrade-precheck.md` 不存在。
`git cat-file -e 0f4b2e59ea49e05017cead9b170749398b2979b1:docs/2026-12-22-hub-v1141-upgrade-precheck.md` 同样失败，且该决策条目已在基线中。未修改无关台账，也未补造升级证据。

本轮不改实现或测试，不重跑完整 `npm test` / `npm run test:browser`；定向回归不代表全量验收，CI 未绿仍不能合并。豁免理由须由原审阅链确认；本轮不派审阅、不合并、不部署、不发布。
