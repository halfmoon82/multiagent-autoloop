# 中台快照：单一后台读取者 技术规格

- 状态：已确认（2026-12-19，revision 2）
- PRD：`docs/2026-12-19-hub-snapshot-prd.md`
- Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/1209

## 1. 现网基线与架构
- **复用而非重造**：`src/hub.mjs:18-89` 已有 1 秒首页缓存、3 秒翻页缓存、single-flight 合并、`structuredClone` 副本隔离与写代际失效。
- **真正绕开缓存的口子**：`src/server.mjs:1574` 总览实时分支传 `timeout: 1800`（命中 `hub.mjs:50` 直读分支）；`src/usage-settlement.mjs` 翻页传 `cacheMs: 0`（由前置 PR #1202 改为本地库）。
- **目标架构**：
  - `src/hub-snapshot.mjs` 是唯一全量状态维护者：优先订阅中台 `GET /v1/stream`（owner 鉴权，`?after=` / `Last-Event-ID` 按 `seq` 续传），收到变更后静默防抖 10–15 秒触发一次刷新；SSE 断开时自动降级为 30 秒轮询并定期重连。
  - 快照同时写内存与磁盘文件（`state/hub-snapshot.json`，原子写入，权限 0600），启动先载磁盘快照；对调用方一律返回 `structuredClone`。
  - `/api/state` 直接返回快照每轮预计算的 payload（复用 `sendCachedJson` 的 etag/304 与 `x-nomoto-state-stale: 1`），不再传 1.8 秒自定义超时去直读中台。
  - 决策卡、写前核对、历史翻页、会话轮次信息读本地中台库（`hub-usage-db.mjs`）；DAG 探活改用中台免鉴权的 `GET /healthz`。

## 2. 节点拆分与拓扑
拓扑：`snapshot-core` →（`realtime-local` ∥ `background-consumers`）→ `integration-review`。
> revision 2 恢复并行：守卫测试改为「剥离注释静态扫描 + `hub.mjs` 运行时计数」，由 `snapshot-core` 独立持有，后续两个并行节点均无需修改它，写范围零重叠。

### 节点 1：`snapshot-core`（#1210）
- `src/hub-snapshot.mjs`：
  - 订阅 `/v1/stream`（带 `Last-Event-ID` 断点续传），变更防抖 10–15 秒刷新；SSE 断开降级 30 秒轮询，单请求在途不叠加，失败指数退避。
  - 接口：`readSnapshot()` → `{ state, fetchedAt, ageMs, stale, error }`；`readSnapshotFile(root, { maxAgeMs = 300000, fallback })`；`onTick(fn)`；`meta()` → `{ fetchedAt, ageMs, lastError, stateReads10m, mode }`。
  - `stale` 判定：最近一次刷新失败且 `ageMs > 120_000`，或 `ageMs > 300_000`；避免把 24–63 秒正常冷读误判为过期。
- `src/hub.mjs`：导出按调用来源统计 `/v1/state` 次数的测试探针；非 GET 写请求完成后触快照调度（复用写代际，不另起 5 秒硬刷风暴）。
- `src/hub-usage-db.mjs`：新增只读 `readCards()` 与 `readRecentCards(limit = 20)`，分别对齐中台 `state = 'open'` 与 `state <> 'open' ORDER BY id DESC LIMIT 20`（见上游 `app/host/state.ts:186-187,225-231`），并按 `rules.json` 补 `tags`；新增 `readRunsByIds(ids)`；读取失败显式抛错。
- `src/server.mjs`：`/api/state` 返回预计算结果；卡片列表用本地库实时结果覆盖（失败退回快照并标 stale）；删除 1.8 秒超时直读兜底分支；新增 `GET /api/hub-snapshot/meta`（本机回环 GET 无会话鉴权，Host 校验沿用现状）。
- `src/usage-settlement.mjs`：今日结算移入快照每轮计算。
- 应急开关：环境变量 `HUB_SNAPSHOT_ENABLED=0` 时，`/api/state` 与各消费方回退到现有 `hub.mjs` 实时读取路径。
- 守卫测试 `test/hub-state-readers-guard.test.mjs`：先剥离 JS 注释再扫描 `src/`、`scripts/` 中的 `/v1/state` 字面量（避免误报 `rules.mjs`、`card-routing.mjs` 等注释），最终仅允许 `src/hub.mjs`、`src/hub-snapshot.mjs`、`src/service-restart.mjs`；并在测试中通过 `hub.mjs` 调用来源计数断言参数注入式读取（如 `dag-runtime`、`mcp/hub-tools`）也已收敛。

### 节点 2：`realtime-local`（#1212，依赖 `snapshot-core`，并行）
- `src/mobile-write.mjs`、`src/server.mjs` 卡片 answer/resolve 写前核对、`settleDelegations`：改读本地库卡片与轮次。
- `src/server.mjs` 的 `hubStatePage`：改读 `readRunsByIds`。
- `src/hub-scheduling-session.mjs`：`readState` 中上一轮执行者与排队原因按轮次号读本地库；同时补齐同文件内其他经参数注入的 `/v1/state` 读取点（如 `scheduling-session.mjs` 会话主路径传入的 state 来源），单条事件对账继续走 `/v1/events/<id>`。
- 测试迁移：`test/mobile-write-api.test.mjs`、`test/hub-scheduling-session.test.mjs` 中拦截 HTTP `/v1/state` 的桩改为依赖注入或临时 `hub.db` fixture。

### 节点 3：`background-consumers`（#1211，依赖 `snapshot-core`，并行）
- `src/notifier.mjs`：轮次与规则读快照；新决策卡读本地库 `readCards`，保持实时提醒。
- `src/card-closeout.mjs`、`src/chain-closeout.mjs`、`src/dag-stall.mjs`：读快照。
- `src/dag-runtime.mjs`：卡片合并同时使用 `cards` + `recentCards`（保持 `mergeHubCards` 契约）；自动复活探活改用 `/healthz`（保留真实活性语义，不用缓存年龄代替）；终态报告历史翻页改读 `readRunsByIds`。
- `src/opt-chain-sweep.mjs`、`src/sched-action.mjs`、`src/mcp/hub-tools.mjs`、`scripts/pr-review-sweep.mjs`、`scripts/opt-chain-sweep.mjs`：进程内读内存快照；独立进程读 `readSnapshotFile`，超过 5 分钟未更新时降级直读一次并带跨进程限频与日志；`?before=` 定向取回改读 `readRunsByIds`。

### 节点 4：`integration-review`（#1213，只读，`files: []`）
- 核对运行时读取计数达标、无前端数量放大；SSE 断开能降级 30 秒轮询。
- 核对 `cards`/`recentCards`/`tags` 与快照副本隔离；写前核对、归档翻页、会话与探活语义不变。
- 核对 `HUB_SNAPSHOT_ENABLED=0` 可切回原路径；实跑全部验收测试。

## 3. 已知上限与降级
- 中台无变化时零全量读取；有变化时最多晚一个防抖窗口（10–15 秒），SSE 断开时最多晚 30 秒 + 单次读取耗时。
- 控制台未运行时，独立脚本读磁盘快照可能过期；超过 5 分钟允许每次脚本运行降级直读一次（带跨进程限频与日志）。
- 本地库字段属中台内部结构，沿用现有只读读取方式；读取失败显式报错，不静默返回空。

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
