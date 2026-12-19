# 中台快照：单一后台读取者 技术规格

- 状态：已确认（2026-12-19）
- PRD：`docs/2026-12-19-hub-snapshot-prd.md`
- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209

## 1. 架构
- `Autoloop 中台` ← 每 30 秒 1 次 `GET /v1/state` ← `src/hub-snapshot.mjs`（唯一周期读取者）。
- 快照写入内存与磁盘文件（原子写入），总览接口在快照每轮预计算 payload，前端请求直接命中缓存（复用 `src/hub-state-cache.mjs` 的 etag/304 与 `x-nomoto-state-stale: 1`）。
- 决策卡、写前核对、历史翻页、会话轮次信息改读本地中台库（复用 `src/hub-usage-db.mjs`，只读）。
- 独立脚本读磁盘快照文件；快照超过 5 分钟未更新时允许降级直读一次并写日志。
- 重启前检查 `src/service-restart.mjs` 不改，仍实时读。

## 2. 节点拆分与拓扑
拓扑：`snapshot-core` → `realtime-local` → `background-consumers` → `integration-review`。
> 工程收敛说明：为保证守卫测试白名单最终严格收敛到 3 个文件且每步 CI 为绿，避免两个并行分支同时修改 `test/hub-state-readers-guard.test.mjs` 触发写范围重叠，将原草案中并行的两个消费方节点串行化，由 `background-consumers` 最后收紧白名单。

### 节点 1：`snapshot-core`（#1210）
- 新增 `src/hub-snapshot.mjs`：
  - 每 30 秒读取一次全量状态，同一时刻最多 1 个在途请求，不叠加；失败保留旧快照并指数退避。
  - `readSnapshot()` 返回 `{ state, fetchedAt, ageMs, stale, error }`，`stale = ageMs > 60s`。
  - `readSnapshotFile(root, { maxAgeMs = 300000, fallback })` 供独立脚本使用。
  - `onTick(fn)` 每轮预计算钩子；`meta()` 返回 `{ fetchedAt, ageMs, lastError, stateReads10m }`。
  - `refreshSoon()`：控制台写中台完成后提前刷新一次，两次刷新至少间隔 5 秒，不叠加。
  - 控制台启动时先加载磁盘快照。
- `src/hub.mjs`：按调用来源统计 `/v1/state` 读取（提供 `stateReadCount(windowMs)`）；非 GET 写请求完成后触发 `refreshSoon()`。
- `src/hub-usage-db.mjs`：在 #1202 读取器上补只读查询 `readCards({ states })`（映射为与 `/v1/state` 卡片视图一致的结构）与 `readRunsByIds(ids)`；读不到时显式抛错，不返回空。
- `src/server.mjs`：
  - `/api/state` 返回快照预计算 payload（etag/304），stale 时带 `x-nomoto-state-stale: 1`。
  - 卡片列表用本地库实时结果覆盖快照卡片；本地库读失败时退回快照卡片并标记 stale。
  - 新增 `GET /api/hub-snapshot/meta`，沿用现有鉴权。
- `src/usage-settlement.mjs`：今日结算在快照每轮计算中执行，用快照首页加本地库，不再按请求读中台。
- 新增 `test/hub-snapshot.test.mjs` 与 `test/hub-state-readers-guard.test.mjs`。守卫测试扫描 `src/`、`scripts/` 中的 `/v1/state` 字面量：禁止白名单外新增读取方，最终白名单仅 `src/hub.mjs`、`src/hub-snapshot.mjs`、`src/service-restart.mjs`。

### 节点 2：`realtime-local`（#1212，依赖 `snapshot-core`）
- `src/mobile-write.mjs`、`src/server.mjs` 中卡片 answer/resolve 的写前核对、代理决策结算 `settleDelegations`：改读本地库卡片与轮次，实时性不变，不再拉全量。
- `src/server.mjs` 的 `hubStatePage`（DAG 详情、归档翻页）：改读 `readRunsByIds`，不再翻 `?before=` 历史页。
- `src/hub-scheduling-session.mjs`：`readState` 中「上一轮执行者」「排队原因」改按轮次号读本地库；单条事件对账继续走 `/v1/events/<id>`。
- 本节点保留守卫白名单中后台消费方条目，由下一节点统一收紧。

### 节点 3：`background-consumers`（#1211，依赖 `snapshot-core`、`realtime-local`）
- `src/notifier.mjs`：轮次与规则读快照；新决策卡读本地库 `readCards`，保持实时提醒。
- `src/card-closeout.mjs`、`src/chain-closeout.mjs`、`src/dag-stall.mjs`：改读快照。
- `src/dag-runtime.mjs`：卡片列表读本地库；「中台可达」证据改为「快照新鲜」（`ageMs < 90s`）；终态报告历史翻页改读 `readRunsByIds`。
- `src/opt-chain-sweep.mjs`、`src/sched-action.mjs`、`src/mcp/hub-tools.mjs`、`scripts/pr-review-sweep.mjs`、`scripts/opt-chain-sweep.mjs`：进程内读内存快照；独立进程读 `readSnapshotFile`（超过 5 分钟允许降级直读 1 次并写日志）；`?before=` 定向取回改读 `readRunsByIds`。
- 将 `test/hub-state-readers-guard.test.mjs` 白名单收紧为最终 3 个文件：`src/hub.mjs`、`src/hub-snapshot.mjs`、`src/service-restart.mjs`。

### 节点 4：`integration-review`（#1213，只读，`files: []`）
- 核对守卫白名单只剩 3 个文件。
- 核对任意 10 分钟内 `/v1/state`（含 `?before=`）读取次数 ≤ 20 + 同期写操作数，与前端数量无关。
- 核对归档/DAG 详情/终态报告不再翻中台历史页；决策卡与会话回复未变慢。
- 核对中台失败时旧快照 + stale 提示、重启加载磁盘快照不空白；实跑全部验收测试。

## 3. 已知上限与降级
- 通知、巡检、总览上的轮次与规则最多晚 30 秒，不涉及资金。
- 控制台未运行时，独立脚本读到的磁盘快照可能过期；超过 5 分钟允许每次脚本运行降级直读一次并写日志。
- 本地库字段属中台内部结构，沿用现有 4 处只读读取方式；读取失败显式报错，不静默返回空。

## 4. 验收命令
```bash
cd /Volumes/Storage/auto调度
node --test test/hub-snapshot.test.mjs test/hub-state-readers-guard.test.mjs \
  test/hub-state-cache.test.mjs test/usage-settlement-accuracy.test.mjs test/project-usage.test.mjs \
  test/notifier.test.mjs test/card-routing-notifier.test.mjs test/decided-card-closeout.test.mjs \
  test/chain-closeout.test.mjs test/dag-stall.test.mjs test/dag-runtime.test.mjs \
  test/pr-review-sweep.test.mjs test/mobile-write-api.test.mjs test/mobile-console-hub.test.mjs \
  test/hub-scheduling-session.test.mjs test/service-restart.test.mjs
curl -s http://127.0.0.1:50761/api/hub-snapshot/meta
```
