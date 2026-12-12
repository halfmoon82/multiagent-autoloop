# Spec：优化编排冻结快照工作区（节点 `opt-frozen-snapshot-workspace` · #924）

## 1. 现状
- `src/opt-chain-sweep.mjs` 后台以 `SchedulingSessionManager({ cwd: resolvedProject, … })` 在主工作区运行三棒。
- `snapshotOptWorkspace` 每棒前后对主工作区（含脏/未跟踪文件，单文件上限 300MB，忽略 `.worktrees/` 等）做内容哈希；不一致即终止链。

## 2. 设计
1. **建快照**：链启动（后台，#919 已让启动立即返回）时，控制器用 `src/git-safe.mjs` 的 hardened git 在目标项目 `.worktrees/opt-<chainId>` 建 detached worktree（基于主工作区 HEAD）；若主工作区有已跟踪文件的未提交改动，用 `git diff --binary HEAD` 生成补丁 apply 进快照并 `git add -A && git commit`（控制器身份，仅在快照内）作为快照基点，记录 `snapshotCommit`。未跟踪文件不带入。
2. **运行**：三棒会话 cwd 改为快照路径；权限层把快照视为该项目的已登记工作区（沿用 `.worktrees/` 规则）。
3. **护栏**：每棒前后只校验快照 `HEAD === snapshotCommit` 且 `git status --porcelain` 为空（忽略 Agent 运行时产物目录按现有 `IGNORED_TRANSIENT_PREFIXES` 口径）；不再哈希主工作区。
4. **回收**：链终态（done/failed/cancelled/超时）调用 `removeWorktree` 回收；巡检发现 `opt-*` 快照无对应非终态链时回收；回收失败只记审计不影响链结论。
5. **兼容**：旧链状态无 `snapshotPath` 时按旧逻辑收尾一次后不再续派。

## 3. 文件
`src/opt-chain-sweep.mjs`、`src/opt-chain.mjs`（如需）、`test/opt-chain-frozen-snapshot.test.mjs`、受影响的既有测试 `test/opt-chain-isolation-resume.test.mjs`、`test/opt-chain-split.test.mjs`、`test/opt-chain-wiring.test.mjs`。

## 4. 验收
`node --test test/opt-chain-frozen-snapshot.test.mjs` 与 `npm test` 全绿：主工作区体检中被修改、含稀疏文件模拟的 GB 级未跟踪缓存时三棒照常完成；快照内写文件被护栏停止；终态后快照目录不存在；未提交已跟踪改动出现在快照中。

## 5. Mac 客户端与显示（revision 2，2026-12-12 主人追加）
- `mac-notify-and-badge`（#927 / #904）：原生通知权限探针、未授权如实提示并跳转系统设置、菜单「发送测试通知」、投递记录、启动汇总提醒、角标与页面同口径且轮询失败不归零。
- `mac-download-panel`（#928 / #905，依赖上一节点以免同改 main.mjs）：Chrome 式下载图标与弹出列表、进度/状态、取消重试、在 Finder 中显示/打开、默认「下载」目录与重名加序号、保留 100 项 30 天、多控制台合并标注来源、完成通知。
- `dag-fallback-and-utf8-stream`（#929 / #907 #926）：dagView 兜底读 ring/progress 真实执行者；ACP 分段解码切字节修复（StringDecoder 或适配器补丁/升级锁版本）。
- `integration-review`（#930）：只读整合审阅，revision 4 后依赖全部 6 个业务节点。

## 6. 三端卡片反馈（revision 4，#931 → #936）

节点 `card-answer-feedback`，无前置依赖，设计面 `card-answer-feedback`。修改网页 `public/app.mjs` / `views.mjs` / `styles.css` / 必要的 `index.html`、手机 `mobile/app/www/app.mjs` / `styles.css` 与 `src/server.mjs`；Mac 嵌入同一网页，验证一致性，当前不需要原生文件写入。

- 点击选项立即显示「已提交，等会话接手」；请求确认或刷新读到 decided 后显示「已回答：<选项>」，会话接手结案才收起。原型用 3 秒演示确认，实际实现不得强加 3 秒等待。
- 请求失败回滚，保留明确原因并允许重试；请求超时后重试若服务端已经决定，返回明确的「这张卡已经回答过了」，保留首个答案，不重复唤醒或覆盖。
- 顶部旧报错在下一次成功刷新后清除，支持手动关闭；失败刷新不能清掉当前失败提示或最后成功的数据。
- 项目字段取卡片/会话的真实项目；无数据时显示未知，不用控制台安装目录或 run cwd 猜测。
- 三端补慢请求乐观状态、失败回滚、decided 未 closed、重复提交、报错清理与 FDE 项目名回归；执行 `npm test`、`npm run test:browser`、`node --test test/mobile-card-lifecycle.test.mjs test/mobile-card-quick-actions.test.mjs`、`npm --prefix desktop test`。不改变选项、业务决定或关闭权限，不改 Hub 内核。

## 7. 控制台轮询性能（revision 4，#909 → #937）

节点 `console-poll-performance`，依赖 `card-answer-feedback`，两者均修改 `src/server.mjs`，串行避免冲突；无 UI 文件与设计面。

先在临时数据与假 Hub 上记录 JS 级 CPU profile，确认 JSON 解析/序列化、存档和 DAG 列表热点，复用已有 `src/hub-state-cache.mjs`。按源文件变化失效/增量读取、合并并发 miss、限制缓存大小，避免只把同步读改为异步却仍重复解析。支持 ETag / 条件响应，精简 `/api/dag-runs` 默认轮询载荷，保持三端正在消费的字段与详情接口；源更新后下次读取必须可见，源损坏报错，不以旧缓存掩盖。

验收夹具：50 个 run、每个 20 个 nodeRun，三个客户端每 10 秒轮询、连续 6 轮。记录基线和优化后的载荷字节、解析/序列化次数、控制器 tick 延迟与 CPU 采样环境。未变化不得重复全量处理，ETag 命中为 304，更新后失效；默认列表减少至少 70% 字节，最大 tick 延迟不超过配置间隔两倍，CPU profile 无持续单核满载。CPU 百分比只作实测证据，不作为不稳定单测阈值。运行 `npm test`、`npm run test:browser`。不改 UI、调度语义、真实规则，不重启、不部署。

## 8. 设计原型与整合验收（revision 4）

离线原型：[HTML](2026-12-12-mac-client-design.html)，[PNG](2026-12-12-mac-client-design.png)。顶部切换网页 / 手机 / Mac 卡片视图；下载、通知和节点仍是独立 Mac / 网页设计面，不据此向手机新增桌面能力。模拟下载完成/失败/取消/重试/删除/清理、Finder 与打开提示，通知权限三态与带声音标记的系统横幅，节点上报/部分缺失/缺失，以及卡片提交到接手、失败回滚、重复回答与旧报错清理。所有数据与请求均为模拟，不访问网络或系统接口。

设计清单新增第四个面并绑定状态、交互与 SHA-256；主 verifier 执行冻结原型状态模型，备用采集保留参考矩阵。`.capture` 仍是文本，不代表产品截图或运行时验收；真实 DOM 点击由 `node docs/design/2026-12-12-opt-chain-frozen-snapshot/verifiers/mac-client.browser.mjs` 验证。所有临时数据写 worktree 内，批准仅存在于测试镜像，不创建真实 `design-approval.json`。

`integration-review`（#930）依赖全部 6 个业务节点、`files: []`，只读复审原有冻结快照与 Mac 能力，并检查三端卡片的所有反馈状态、真实项目名、控制台缓存/ETag/载荷兼容及负载/tick 证据；三套总验收命令全绿且 P0–P2 清零才收口。设计稿交付不等于产品实现或真机通知/Finder/下载、CPU 恢复已验收。
