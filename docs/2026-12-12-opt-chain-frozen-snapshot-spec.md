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
