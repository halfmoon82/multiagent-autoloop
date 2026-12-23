# 控制台恢复交付

已确认 · 2026-12-23

## console-recovery

单节点，无前置依赖。启动器、救援、升级和 Playbook 共享一份磁盘协议，作为同一交付单元审阅。见 [需求](./2026-12-23-console-recovery-prd.md)、[设计](./2026-12-23-console-recovery-spec.md)、[DAG](./dag-plans/2026-12-23-console-recovery.json)。

普通重启目标 30 秒，坏版本目标 90 秒内恢复旧版，意外注销目标 120 秒内重建。主动停服、维护中、身份不明或端口冲突不抢占。断电后接续，重试有界，耗尽后独立告警。离线假 Hub 和隔离 launchd 演练验证。

验收命令为 `node --test test/console-recovery.test.mjs`、`npm test`、macOS 隔离演练 `node scripts/console-recovery-drill.mjs` 及 `git diff --check`。通过独立 PR 审阅后合并。

2026-12-23 已交付 · [Epic #1363](https://github.com/halfmoon82/multiagent-autoloop/issues/1363) 与 [任务 #1364](https://github.com/halfmoon82/multiagent-autoloop/issues/1364) 由 [PR #1367](https://github.com/halfmoon82/multiagent-autoloop/pull/1367) 合并关闭（`9c1cc663`）。本次仅合并代码与手册，未发布或部署。
