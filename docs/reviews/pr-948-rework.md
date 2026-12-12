# PR #948 第 1 轮返工核验

审阅来源：<https://github.com/halfmoon82/multiagent-autoloop/pull/948#issuecomment-7652583710>。
核验基线：`10f1aa94fe650d087469888c58fc96505f9a0505`。

本轮唯一 P2 为 PR 描述缺少两条 active 修复台账的豁免。返工在 PR 描述逐行补充以下声明，保留台账状态，不修改运行逻辑。

ledger-waiver: fix-test-entry-hardening-544 本次只过滤 spawn 的子测试环境中的 AGENT_AUTOLOOP_*，不改变 runner 参数解析与顺序、SIGINT/SIGTERM 转发、child error/exit 处理或 withSandbox 的 finally 清理；保留参数选择、成功及失败清理和环境过滤回归，修复约束仍有效。
ledger-waiver: fix-test-runner-sha-cache-794 本次保留指定文件及 Node 测试选项的选择逻辑，不改 src/dag-publish.mjs 的缓存读写与校验；仅干净工作区、同一节点、精确提交的成功结果可复用，脏工作区、提交错配、失败或损坏缓存仍须实跑；以 test/run-tests-entry.test.mjs 与 test/dag-publish.test.mjs 核验。

## 证据与边界

- 使用实时 PR 描述运行 `node scripts/ledger-review.mjs --root . --file scripts/run-tests.mjs --file test/run-tests-entry.test.mjs --body-file <描述文件>`，修复前退出码 3，两条均为 `waived: false`；补充后退出码 0，两条均为 `waived: true`，无非法或未使用豁免。
- 核对原提交 diff：仅新增环境过滤函数、替换 spawn 的 env 展开、增加环境隔离回归；参数、信号处理与清理代码未变。`src/dag-publish.mjs` 未被本 PR 修改。
- `npm test -- test/run-tests-entry.test.mjs test/dag-publish.test.mjs test/ledger-review.test.mjs`：78/78 通过，0 失败、取消或跳过，退出码 0；TMPDIR/TMP/TEMP 均指定为本轮工作区内的临时目录。
- 已更新 GitHub PR 描述，重新读取远端描述后对本 PR 三个变更文件重跑台账核查，退出码 0，两条均为 `waived: true`。理由仍须独立 reviewer 确认。
- 本轮不重新运行全量测试或浏览器回归；返工仅修改说明文档和 PR 描述。此前作者报告的全量测试失败归因未经本轮基线对照，不作为本轮完成证据。
- 豁免核查成功只代表声明完整，仍由原审阅链确认理由；本轮不派审阅、不合并、不部署或发布。
