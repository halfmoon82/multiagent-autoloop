# 中台快照：30 秒单读者 + 读写分离 技术规格

- 状态：已确认（2026-12-19，revision 3）
- PRD：`docs/2026-12-19-hub-snapshot-prd.md`
- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209

## 1. 现网基线与架构
- **复用而非重造**：`src/hub.mjs:18-89` 已有 1 秒首页缓存、3 秒翻页缓存、single-flight 合并、`structuredClone` 副本隔离与写代际失效。
- **堵住绕缓存的口子**：`src/server.mjs:1574` 总览实时分支传 `timeout: 1800`（命中 `hub.mjs:50` 直读分支）；`src/usage-settlement.mjs` 翻页传 `cacheMs: 0`（由前置 PR #1202 改为本地库）。
- **读写分离**：
  - 写路径：所有写操作经中台 HTTP 写入，单线程提交事件。
  - 重读路径：`src/hub-snapshot.mjs` 每 30 秒唯一读取一次 `/v1/state`（预留上游摘要插件适配层），写内存 + 原子磁盘快照（`state/hub-snapshot.json`，0600），启动先载磁盘快照；`/api/state` 直接返回每轮预计算结果（etag/304 + `x-nomoto-state-stale: 1`）。
  - 实时读路径：会话详情、决策卡、写前核对、历史翻页经 `hub-usage-db.mjs` 只读连接查 `hub.db` 索引（实测 0.15–0.24 毫秒级）。
  - 活性探查：DAG 自动复活探活改用中台免鉴权的 `GET /healthz`。

## 2. 节点拆分与拓扑
拓扑：`snapshot-core` →（`realtime-local` ∥ `background-consumers` ∥ `upstream-summary-plugin`）→ `integration-review`。
> wave-2 三个节点写范围互不重叠：守卫测试由 `snapshot-core` 独立持有；`upstream-summary-plugin` 仅持有摘要适配层 `src/hub-snapshot.mjs` 与契约文档/测试。

### 节点 1：`snapshot-core`（#1210，wave-1）
- `src/hub-snapshot.mjs`：
  - 每 30 秒固定读取一次（默认周期 30_000ms），单请求在途不叠加，失败指数退避；写请求后复用写代际失效并调度刷新。
  - 接口：`readSnapshot()` → `{ state, fetchedAt, ageMs, stale, error }`；`readSnapshotFile(root, { maxAgeMs = 300000, fallback })`；`onTick(fn)`；`meta()` → `{ fetchedAt, ageMs, lastError, stateReads10m, source }`。
  - 返回快照一律 `structuredClone`；`stale` 判定为最近一次刷新失败且 `ageMs > 120_000`，或 `ageMs > 300_000`。
- `src/hub.mjs`：导出按调用来源统计 `/v1/state` 次数的测试探针。
- `src/hub-usage-db.mjs`：新增只读 `readCards()`（open）、`readRecentCards(limit = 20)`（`state <> 'open' ORDER BY id DESC LIMIT 20`，含 `rules.json` 标签）与 `readRunsByIds(ids)`；读取失败显式抛错。
- `src/server.mjs`：`/api/state` 返回预计算结果并移除 1.8 秒超时直读分支；卡片列表用本地库实时结果覆盖（失败退回快照并标 stale）；新增 `GET /api/hub-snapshot/meta`。
- `src/usage-settlement.mjs`：今日结算移入快照每轮计算。
- 应急开关：`HUB_SNAPSHOT_ENABLED=0` 时回退到现有 `hub.mjs` 实时读取路径。
- 守卫测试 `test/hub-state-readers-guard.test.mjs`：剥离 JS 注释后扫描 `src/`、`scripts/` 中的 `/v1/state` 字面量（最终仅允许 `src/hub.mjs`、`src/hub-snapshot.mjs`、`src/service-restart.mjs`），并以运行时调用来源计数覆盖参数注入式读取。

### 节点 2：`realtime-local`（#1212，wave-2，并行）
- `src/mobile-write.mjs`、`src/server.mjs` 卡片 answer/resolve 写前核对、`settleDelegations`：改读本地库卡片与轮次。
- `src/server.mjs` 的 `hubStatePage`：改读 `readRunsByIds`。
- `src/hub-scheduling-session.mjs` 及 `src/scheduling-session.mjs` 会话主路径经参数注入的全量读取：改按轮次号读本地库；单条事件对账继续走 `/v1/events/<id>`。
- 测试迁移：`test/mobile-write-api.test.mjs`、`test/hub-scheduling-session.test.mjs` 中拦截 HTTP `/v1/state` 的桩改为依赖注入或临时 `hub.db`。

### 节点 3：`background-consumers`（#1211，wave-2，并行）
- `src/notifier.mjs`：轮次与规则读快照；新决策卡读本地库 `readCards`。
- `src/card-closeout.mjs`、`src/chain-closeout.mjs`、`src/dag-stall.mjs`：读快照。
- `src/dag-runtime.mjs`：卡片合并保持 `cards` + `recentCards` 契约；自动复活探活改用 `/healthz`；终态报告历史翻页改读 `readRunsByIds`。
- `src/opt-chain-sweep.mjs`、`src/sched-action.mjs`、`src/mcp/hub-tools.mjs`、`scripts/pr-review-sweep.mjs`、`scripts/opt-chain-sweep.mjs`：进程内读内存快照；独立进程读 `readSnapshotFile`（超过 5 分钟降级直读一次，带跨进程限频与日志）；`?before=` 定向取回改读 `readRunsByIds`。

### 节点 4：`upstream-summary-plugin`（#1214，wave-2，并行）
- **上游仓库**（`KKKKhazix/agent-autoloop` 独立 worktree / fork）：实现热插拔只读摘要插件，避免全表 `GROUP BY rule, agent, state` 与逐源 `COUNT(*)` 全表扫描；如需扩展点，提交最小的只读插件路由钩子（如 `plugins/<name>/route.ts`），遵守上游零运行时依赖与 `purity` / `guard-repo-rules` 测试约束，运行 `npm run format:check`、`npm run typecheck`、`npm run test:quick`，并向上游提交 PR。
- **本机边界**：不修改正在运行的中台核心代码；插件通过 `agent-autoloop add` 独立安装。
- **控制台仓库**：
  - 新增 `docs/2026-12-19-hub-summary-plugin.md`：插件契约、安装方式与上游 PR 链接。
  - `src/hub-snapshot.mjs`：增加摘要适配层——探测到摘要插件可用时走轻量摘要，否则回退 `/v1/state`。
  - 新增 `test/hub-summary-contract.test.mjs`：验证字段映射一致及插件不可用时的自动回退。

### 节点 5：`integration-review`（#1213，只读，`files: []`）
- 核对运行时 10 分钟读取计数达标且与前端数量无关；`cards`/`recentCards`/`tags` 契约与 `structuredClone` 副本隔离无回归。
- 核对归档/详情/终态报告不翻历史页；决策卡、会话与 `/healthz` 探活未变慢；`HUB_SNAPSHOT_ENABLED=0` 可回退。
- 核对本机中台核心零改动、摘要插件缺失时回退正常；实跑全部验收测试。

## 3. 已知上限与降级
- 数据最多比中台晚 30 秒 + 单次读取耗时；热读约 0.04–1.2 秒。
- 控制台未运行时，独立脚本读磁盘快照可能过期；超过 5 分钟允许每次脚本运行降级直读一次（带跨进程限频与日志）。
- 本地库字段属中台内部结构，读取失败显式报错，不静默返回空。

## 4. 验收命令
```bash
cd /Volumes/Storage/auto调度
node --test test/hub-snapshot.test.mjs test/hub-state-readers-guard.test.mjs \
  test/hub-state-cache.test.mjs test/usage-settlement-accuracy.test.mjs test/project-usage.test.mjs \
  test/notifier.test.mjs test/card-routing-notifier.test.mjs test/decided-card-closeout.test.mjs \
  test/chain-closeout.test.mjs test/dag-stall.test.mjs test/dag-runtime.test.mjs \
  test/pr-review-sweep.test.mjs test/mobile-write-api.test.mjs test/mobile-console-hub.test.mjs \
  test/hub-scheduling-session.test.mjs test/service-restart.test.mjs test/hub-summary-contract.test.mjs
curl -s http://127.0.0.1:50761/api/hub-snapshot/meta
```
