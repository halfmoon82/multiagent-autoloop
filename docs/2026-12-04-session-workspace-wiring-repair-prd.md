# 会话工作区与正确安装接线 PRD

- 状态：已确认，2026-12-04。
- GitHub Epic：[#626](https://github.com/halfmoon82/multiagent-autoloop/issues/626)；子 Issue #627-#632。
- 确认来源：用户在完整方案后提出“给我一个口令，我要交个nomoto控制台的调度会话区完成实现”；按 AGENTS.md §10 视为整体确认。
- 完整技术方案（Spec）：[已确认方案](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/superpowers/specs/2026-12-04-session-workspace-wiring-repair-design.md)。
- 事项：[节点清单](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-04-session-workspace-wiring-repair-issues.md)；[DAG](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/dag-plans/2026-12-04-session-workspace-wiring-repair.json)。

## 用户与问题

新装、升级的本机和外部用户选择任意已支持平台，在普通/设计/调度会话操作所选项目。现有原生 Hub 调度可固定在控制面目录并绕开会话权限回调，导致目标项目无法写入、反复要求重新派发；安装自检仍可能通过。

原开发机尚未直接核验；不把同样的主备平台等同于同样的适配器接线。已确认事实与版本边界以 Spec §2 为准，开始实施时复核最新 main 的变化。

## 验收标准

- AC1：扫描载入的历史项目和 Nomoto 新建项目均可被选为实际主工作区；normal/design/scheduling 的进程、ACP、权限和恢复使用相同项目绑定。失效项目不回退控制面。
- AC2：Codex、Claude、已支持 CodeBuddy/ACP 采用统一契约，保持用户主备、模型、档位和 provider；保留 Hub 调度生命周期。后台重存、分档开关、主备及绕行回归不产生旁路。
- AC3：合法跨区写入前出现会话详情允许卡；允许恢复原操作并产生一次预期写入，拒绝零写入；一次许可不变成全局权限。覆盖绝对路径、越区 cwd 和符号链接。
- AC4：调度父会话正确显示权限；Web/App 共用同一请求和状态。已配置并绑定的 App 沿用推送与跳转，未配置或发送失败如实报告，不影响卡片回答。
- AC5：新装/升级显式持久化 worker.capacity，未配置默认4，已有显式有效值保留；四个独立对象可并行、第五等待，同一会话仍顺序处理。
- AC6：playbook 主动教安装 Agent 正确接入：平台登记、依赖、输入来源、完整预览/应用命令、预期配置、服务刷新、旧版迁移、具体失败修复。仅设门禁、列检查或让 Agent 自行猜测接线，均不算完成。
- AC7：真实发布包包含所需程序和教程；干净环境仅按教程可正确安装，旧安装仅按升级教程可迁移；重入无变化、中断可恢复、无开发机路径/凭据依赖。
- AC8：RED/GREEN、独立审阅、全量和浏览器测试、真实平台及 App 验收分别记录；静态/夹具绿不能代替真实链路验收。
- AC9（本轮补充）：所选平台的有效运行环境支持已授权 GitHub CLI/API 访问、读取本机控制台计划摘要，以及 fetch/worktree/commit 所需 Git 元数据操作；需要许可时走真实权限卡。不得以 workspace-write 启动成功代替这些能力验证，也不得扩大为全局 full/never。
- AC10（本轮补充）：区分网络受限、浏览器宿主不可用、凭据不可达、远端明确认证拒绝和许可传递错误；无网络时的 gh auth status 报错不能单独证明 token 失效。GitHub 核对优先用可用 CLI/API，不把桌面浏览器作为前提，不自动注销或更换凭据。
- AC11（本轮补充）：调度会话能真实读取 GET /api/dag-plan 返回的 planDigest/allowedActions，在既有执行授权后通过回执 sched.command 的 dag.create 创建一次 DAG，并由 Hub 派出节点；202 受理后只查 creations/run 状态，不重复创建。缺少同名 MCP 工具不等于没有正式派发入口。

## 输入、输出与失败

输入：已发现/新建项目、已保存的平台模型主备配置、已有运行目录和内核能力。输出：正确项目绑定、受控执行者、可执行迁移、默认容量配置、安装教程和可审计验收。

目录失效、适配器能力缺失、配置冲突、许可传递失败必须返回具体工程错误；调度方定位并修复，禁止反复生成让用户重新派发的业务决策卡。真实授权仍由原有权限流程处理。

## 边界

不重建项目发现、Hub、卡片或通知系统，不全局替换业务执行者，不改目标项目业务代码，不迁移凭据，不购买额度。新的 release 发布、本机部署/重启、真实配置写入按适用独立授权执行；实现和合并不能冒充发布或本机已修复。

本计划不改变其他已批准功能的验收语义，尤其不顺手修改受信目录策略、会话分类或集中推送产品方案。
