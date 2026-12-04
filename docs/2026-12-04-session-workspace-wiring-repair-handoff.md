# Nomoto 调度派发口令

状态：已确认计划的实施交接，2026-12-04。不得把本文件当成实现已完成声明。

```text
作为本项目调度方，实施已确认计划 2026-12-04-session-workspace-wiring-repair-r2（合同修订3）。
GitHub Epic：https://github.com/halfmoon82/multiagent-autoloop/issues/626；八个子 Issue：#627-#632、#645、#646；审计汇总 #633。
仓库：halfmoon82/multiagent-autoloop。目标是本项目，不是其他被调度业务项目。
先读取当前项目 AGENTS.md，以及已登记 Epic、子 Issue 和 docs/dag-plans/2026-12-04-session-workspace-wiring-repair-r2.json；按 DAG 引用的 PRD、Spec 和节点契约执行，不依赖历史聊天，不重新规划已经确认的产品要求。

交付重点：
1. 所选项目成为 normal/design/scheduling 的真实工作区，覆盖历史扫描与新建项目；无效绑定明确报错，不回退控制面。
2. 补齐 Codex/Claude/已有 ACP 的受控调度桥接；保留用户主备、模型、Hub 生命周期，后台重存和绕行恢复不旁路。
3. 跨区写入先出原有会话允许卡；允许真正继续原操作一次，拒绝不写；父会话、Web/App 状态与已配置推送闭环。
4. 安装升级显式配置 worker.capacity，缺失默认4，已有有效显式值保留；区分总容量与同会话串行。
5. playbook 必须教安装 Agent 如何正确接入，交付真实可用的登记、预览/应用、迁移、服务刷新和具体修复命令；只加门禁和验证不算完成。
6. 本轮已补充 PRD AC9-AC11 / Spec §4.5：验证有效网络、Git 元数据写入和正式 DAG 回执入口；区分宿主不可用、网络受限与认证拒绝，不能仅凭受限环境中的 gh auth status 报错要求换 token。

创建 DAG 走现有正式入口：先 GET /api/dag-plan（project 参数用已发现项目的完整路径）读真实 planDigest/allowedActions；满足既有会话执行授权后，在回执 events 中发 sched.command，detail 携带 {action:'dag.create',project,planId,planDigest,remoteUrl,confirmedActionIds}，由 sched-action 执行。202 为已受理，只读 creations/run 进度，不重复提交。没有同名 MCP 工具不等于没有派发入口；不可访问本机接口时先诊断有效网络和接线，禁止猜摘要。浏览器不是这条链的前提。

新增六项审计纳入 PRD AC13-AC18。按修订2 DAG 派发：四个无依赖起点并行，权限与迁移两支线并行，教程汇总后独立整合。旧 run 已取消，不恢复旧摘要；替代 run 使用当前真实摘要，继承节点清单记录的 WIP。不得另建重复 run 或重复定时创建任务。

开工先复核最新 main、相关在途 PR 和现有模块边界。控制器已提供独立 slot worktree 时直接使用，不嵌套新 worktree；手工派发未提供槽位时才按以下方式创建独立工作区：
先 git fetch origin main 并记录 FETCH_HEAD 的准确提交 SHA，再单独执行：
git worktree add .worktrees/<任务名> -b fix/<topic> <已核验的main提交SHA>
不能默认 origin/main 已更新，也不能从服务所在的旧 release HEAD 直接开实现分支；不切换运行服务的主 checkout。
所有命令 cwd 和临时文件在项目内，不用 /tmp，不串链，不在运行服务的共享 checkout 开发。

先写 RED 复现再最小实现；复用已有项目、ACP、权限卡和通知链。PR 后安排独立非作者审阅，review-claim 占位/合并，P0-P2 清零且验证绿后按既有授权合并，回写 PR、Issue 与台账。
当前会话若出现旧接线、目录或工程权限问题，先定位并通过已授权工程路径修复；需要跨区时走真实权限卡，不反复让我重新派发，也不切换 WorkBuddy 规避。

完成 npm test、npm run test:browser、真实包安装/升级夹具与 Spec 验收矩阵。真实平台/真机项按已有授权实测，缺少条件如实列未验收；不得用 fake 或静态 doctor 冒充真实通过。工程自愈持续推进，只有真实产品/外部授权边界或穷尽替代方式仍失败才升级给我。
本次先完成实现、测试、独立审阅和按授权合并；release 发布、本机部署/重启及真实配置变更沿用各自授权边界，不把代码合并说成本机已修复。
```
