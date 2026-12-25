# PR #1253 第 1 轮返工核验

审阅来源：<https://github.com/halfmoon82/multiagent-autoloop/pull/1253#issuecomment-7899418796>
核验 head：`68fd5ea416bf91f109f698c58df1645217fba616`；受信任基线：`e401c59fc1e2d7ee88dcb74046baf1100dff4430`。
本轮唯一 P2：原 PR 描述缺少 3 条 active 修复台账的豁免。返工仅补核验说明和原 PR 描述，不改实现、测试或台账。

## ledger-waiver

ledger-waiver: fix-test-entry-hardening-544 入口仅调整子进程环境；静态核对 runner 选项与位置目标区分、SIGINT/SIGTERM 转发及监听清理、withSandbox 收尾删除均保留。入口回归继续覆盖 7 组参数组合及成功/失败后的沙箱清理，未改变原加固约束。
ledger-waiver: fix-test-runner-sha-cache-794 `src/dag-publish.mjs` 本 PR 未修改，精确 SHA + 干净工作区才可复用成功结果的缓存条件不变；入口保留指定测试文件与 Node 选项的选择逻辑，参数解析由 `test/run-tests-entry.test.mjs` 的多组用例（含中文/空格目标、选项在前在后、`--` 分隔、缺失目标失败）守护。
ledger-waiver: fix-test-runner-strip-autoloop-env-948 入口 `testEnv` 仍剥离 `AGENT_AUTOLOOP_*`，并新增剥离 `CODEX_HOME`、将 HOME/TMPDIR 指向沙箱；对应回归已增强断言：子测试可见的受检键仅剩 `KEEP_ME`，且 `HOME===TMPDIR` 且不等于真实 HOME。

## 验证

- `npm test -- --test-concurrency=2 test/run-tests-entry.test.mjs test/dag-publish.test.mjs test/doctor.test.mjs test/doctor-wiring.test.mjs test/upstream-wiring.test.mjs test/ledger-review.test.mjs`：Node.js v24.14.0，166 通过、0 失败、0 跳过，退出码 0。显式设置项目内 TMPDIR/TMP/TEMP 与本机 AUTOLOOP_TEST_UPSTREAM_APP，实际执行上游并发、第五项排队和同 subject 串行集成。
- 台账 RED：原 PR 描述与全部改动文件输入 CLI，3 条均 `waived: false`，`verdict: blocked`，退出码 3。
- 台账 GREEN：同一文件清单、受信任基线和本文豁免输入 CLI，3 条均 `waived: true`，`verdict: waived`，退出码 0；非法豁免、未使用豁免及台账问题均为空。
- 台账命令：`node scripts/ledger-review.mjs --root . --base e401c59fc1e2d7ee88dcb74046baf1100dff4430 --no-verify-tests --files-from <全部改动文件清单> --body-file <PR 描述>`。回归由上一条命令独立执行，不把格式豁免当作测试证据。
- `git diff --check` 通过；返工 diff 仅新增本说明，原实现与回归断言保留。

## 边界

- waived 只代表作者声明齐全，理由仍须原审阅链判断；本轮不合并、不部署、不发布。
- 本轮所有 cwd 与临时文件均在项目内；临时夹具另设 CommonJS 与 Git 边界，避免继承父仓库配置。上游集成使用临时 Hub 与命令哨兵，不修改运行中的 Hub 或调用付费模型。
- 本轮仅补文档和 PR 描述，未重跑完整测试集或浏览器回归，原 PR 的 Chromium 缺失限制仍保留，不把定向结果当作全量验收。
