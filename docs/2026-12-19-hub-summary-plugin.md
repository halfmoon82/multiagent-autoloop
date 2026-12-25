# 中台热插拔只读摘要插件（upstream-summary-plugin）

- 关联 Issue：https://github.com/halfmoon82/multiagent-autoloop/issues/1214
- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209
- 上游 PR：https://github.com/KKKKhazix/agent-autoloop/pull/589（提交 `be52721`，分支 `codex/feat-summary-plugin`，Ubuntu / macOS / Windows CI 全部通过）
- 状态：上游 PR 已提交，待上游作者审阅合并；控制台侧适配层与回退已就绪。

## 1. 目标与边界

控制台 30 秒单读者快照（`src/hub-snapshot.mjs`）原先每轮读取全量 `GET /v1/state`。上游中台在轮次与事件历史增长后，`/v1/state` 会对全历史轮次做 `GROUP BY rule, agent, state`，并对每个来源单独 `COUNT(*)` 扫描历史事件。

本方案不改本机中台核心代码：向上游提交可热插拔的只读摘要插件 `plugins/summary/route.ts` 与最小只读路由钩子 `GET /v1/plugins/<名字>`。控制台探测到摘要插件可用时走轻量摘要，未安装、上游未合并或返回异常时自动回退 `/v1/state`。

## 2. 上游插件契约

- **入口**：`GET /v1/plugins/summary`
- **鉴权**：只接受本人（owner）密钥（`Authorization: Bearer <ownerKey>`）；其他密钥返回 401，插件未安装返回 404。
- **安装位置**：`$AGENT_AUTOLOOP_HOME/plugins/summary/route.ts`（同名外部插件优先于内置插件）。
- **响应结构**（`version: 1`）：
  - 元信息：`version`（固定 `1`）、`seq`（读取时的日志序号）、`now`、`timezone`。
  - 聚合：`totals`（运行/排队/重试/失联/完成/今日完成/无活可干/待办卡片数/累计用量）、`spending`（今日与本周轮次、Token、费用与缺失计数）。
  - 规则与执行者：`rules`（与 `/v1/state` 的 `lines` 同构）、`agents`、`channels`、`sources`（含逐来源事件总数）。
  - 列表：`activeRuns`（全部 `queued`/`claimed`/`unknown` 轮次）、`recentRuns`（最近一页已完成/已取消轮次）、`cards`、`recentCards`、`timers`、`pauses`、`skipped`、`elsewhere`、`blocked`、`unrouted`、`hasMore`、`nextBefore`。
- **性能约束**：全历史终态计数、累计用量与逐来源事件数从追加日志 `facts` 建立本地检查点（`$AGENT_AUTOLOOP_HOME/state/summary.json`，0600 原子写入），后续请求只重放检查点之后的增量事实；活跃、今日与最近一页直接走只读索引，不执行全表 `GROUP BY` 或逐源 `COUNT(*)`。

## 3. 安装方式

上游 PR 合并并随正式版发布后，`plugins/summary/route.ts` 作为内置插件随引擎提供，无需额外安装。

在合并前或需要覆盖同名插件时，可用 `agent-autoloop add <git 地址>` 安装到 `$AGENT_AUTOLOOP_HOME/plugins/<仓库名>`（只克隆，不装依赖、不跑安装脚本、不自动更新），要求仓库根目录含 `route.ts` 且仓库名符合 `[a-z][a-z0-9-]*`。也可在本地检出上游后，将 `plugins/summary/` 放入 `$AGENT_AUTOLOOP_HOME/plugins/summary/`（或建本地 git 仓库后用 `agent-autoloop add <本地路径>` 安装）。安装或移除后控制台下一轮（30 秒内）自动切换，无需重启控制台。

## 4. 控制台适配与回退

- `src/hub-snapshot.mjs` 默认 `readState` 先请求 `/v1/plugins/summary`：
  - 校验 `version === 1`、`seq`、元信息、聚合对象与必需数组字段、轮次 `id/rule/state`；校验通过后用 `mapHubSummaryToState` 映射为 `/v1/state` 结构（`rules → lines`，`activeRuns` 与 `recentRuns` 按 `id` 合并去重并倒序）。
  - 插件返回 404/5xx、网络超时、JSON 无法解析或字段校验失败时，同一轮自动回退 `GET /v1/state`。
  - 30 秒单读者、在途不叠加、失败指数退避、磁盘快照（0600）与 `HUB_SNAPSHOT_ENABLED=0` 回退逻辑保持不变。
- `/api/hub-snapshot/meta` 新增 `transport` 字段（`summary` / `state` / `custom` / `none`），便于核对当前走的是摘要还是全量。
- 契约测试 `test/hub-summary-contract.test.mjs` 覆盖字段映射、404/500/空对象/版本不符/轮次损坏自动回退，以及热插拔后下一轮自动切换。

## 5. 验证命令

```bash
node scripts/run-tests.mjs test/hub-snapshot.test.mjs test/hub-state-readers-guard.test.mjs test/hub-state-cache.test.mjs test/usage-settlement-accuracy.test.mjs test/project-usage.test.mjs test/notifier.test.mjs test/card-routing-notifier.test.mjs test/decided-card-closeout.test.mjs test/chain-closeout.test.mjs test/dag-stall.test.mjs test/dag-runtime.test.mjs test/pr-review-sweep.test.mjs test/mobile-write-api.test.mjs test/mobile-console-hub.test.mjs test/hub-scheduling-session.test.mjs test/service-restart.test.mjs test/hub-summary-contract.test.mjs
npm test
```
