# 中台快照单读者链（hub-snapshot-single-reader）完成报告

- **完成时间**：2026-12-20 04:04（北京时间）
- **根运行**：`dagrun-mxu0jolv-893697b1`（状态 `done`）
- **计划与 Epic**：[Epic #1209](https://github.com/halfmoon82/multiagent-autoloop/issues/1209)（已关闭）；计划文件 `docs/dag-plans/hub-snapshot-single-reader.json`（revision 3）
- **最终主干提交**：`bd38edfa35a4238dcf2ab44e1f875f35beebd2b9`（及台账文档提交）

## 一、交付效果（使用者视角）

- 控制台所有重统计（总览、通知、收口、DAG 巡检、独立脚本）统一由后台唯一读取者每 30 秒读一次中台状态，多个网页/手机端同时打开不再成倍放大中台压力。
- 决策卡、卡片写前核对、DAG 详情与调度会话主路径改读本地中台库（实测毫秒级），保持实时体验。
- 中台本体零改动；上游只读摘要插件以热插拔方式提交上游 PR，插件缺失或异常时自动回退原接口。

## 二、节点与 PR、测试摘要

| 节点 | Issue | PR（均已合入） | 本地全量验证 |
| --- | --- | --- | --- |
| snapshot-core | #1210（已关闭） | [#1225](https://github.com/halfmoon82/multiagent-autoloop/pull/1225) | 4245 项：4147 过 / 0 败 / 98 跳过 |
| realtime-local | #1212（已关闭） | [#1226](https://github.com/halfmoon82/multiagent-autoloop/pull/1226)、[#1229](https://github.com/halfmoon82/multiagent-autoloop/pull/1229)、[#1231](https://github.com/halfmoon82/multiagent-autoloop/pull/1231) | 4254 项：4156 过 / 0 败 / 98 跳过 |
| background-consumers | #1211（已关闭） | [#1232](https://github.com/halfmoon82/multiagent-autoloop/pull/1232) | 4267 项：4169 过 / 0 败 / 98 跳过 |
| upstream-summary-plugin | #1214（已关闭） | [#1228](https://github.com/halfmoon82/multiagent-autoloop/pull/1228)；上游 PR [KKKKhazix/agent-autoloop#589](https://github.com/KKKKhazix/agent-autoloop/pull/589) | 4248 项：4150 过 / 0 败 / 98 跳过 |
| integration-review（只读） | #1213（已关闭） | 无代码提交（受审提交 `bd38edfa`） | Spec §4 共 17 个验收测试文件 **382/382 通过** |

## 三、整合审阅结论

- **拦截项**：P0 = 0，P1 = 0，P2 = 0；P3 = 2（不拦合并，留作后续优化）。
- **运行实证**：受审提交远端 CI（test / Native Java / CodeQL）全绿；线上 `/api/hub-snapshot/meta` 实测 10 分钟读取中台 20 次，与前端打开数量无关；`HUB_SNAPSHOT_ENABLED=0` 回退开关可用。
- **环境说明**：整合审阅本机全量测试有 33 项失败，经与基线提交 `3d1ac8e2` 对照均为本机既有环境问题（worker `CODEX_CONFIG` 致 doctor 用例失败、无头 Chromium 语音/浏览器用例超时），`public/` 与 `mobile/` 零改动。

## 四、产物路径与校验和（SHA-256）

本次交付为控制台后端能力、测试与文档，**无安装包/可下载二进制产物**。关键文档如下：

| 文件 | SHA-256 |
| --- | --- |
| `docs/2026-12-19-hub-summary-plugin.md` | `4b2035bff28b45937ca5bebe66171574fe3a8afe0c655f432d5051dbbf169f81` |
| `docs/2026-12-19-hub-snapshot-prd.md` | `fc820f298882f8bf30d5635ab549851d2fcccf19ab960c50334590f55864d473` |
| `docs/2026-12-19-hub-snapshot-spec.md` | `ca039ef5468bfa92a1e978e3da461b949aff391d462c66c657ce311a8f24868a` |
| `docs/dag-plans/hub-snapshot-single-reader.json` | `5485ca129f1c4d8915a90b66910e3a66f14f4698c792160eca73deba011bf559` |

## 五、失败、返工与费用记录

1. **前置依赖**：按主人决定等 PR #1202 合入后再推进 `snapshot-core`，并解决了与 #1202 同改结算/卡片模块的冲突。
2. **首节点换打法**：`snapshot-core` 前 3 次尝试在旧基线验证未过，按重试纪律经历 codex → Claude → codex → Claude 共 4 代接力；期间修复了前端手动刷新触发额外请求、鸿蒙扇区测试竞态。
3. **主干既有测试治理**：全量验证多次暴露同网配对并发抢兑 `ECONNRESET`（PR #1224 / #1223 修复，30ms 排空在高负载下仍需关注）与 Mac 会话计时测试 2.6s 高负载超时；`realtime-local` 冷启动重复直读问题由 PR #1229 根治。
4. **控制器恢复**：12-20 01:20 控制器单轮推进挂死约 13 分钟，按预案强制重启控制台（新 PID 98022）后恢复，未丢失在途任务。
5. **费用**：各 worker 轮次多为「费用未上报 / Token 未上报」，具体金额字段缺失，按未知如实标注，不编造。
