# 会话工作区修复节点清单

状态：已确认，2026-12-04。节点状态 planned 表示尚未实施，与需求已确认不矛盾。

Epic：[#626 会话工作区与安装正确接线修复](https://github.com/halfmoon82/multiagent-autoloop/issues/626)。

| 节点 | GitHub Issue |
| --- | --- |
| workspace-binding | [#627](https://github.com/halfmoon82/multiagent-autoloop/issues/627) |
| coord-acp-bridge | [#628](https://github.com/halfmoon82/multiagent-autoloop/issues/628) |
| permission-continuation | [#629](https://github.com/halfmoon82/multiagent-autoloop/issues/629) |
| runtime-wiring-migration | [#630](https://github.com/halfmoon82/multiagent-autoloop/issues/630) |
| playbook-wiring-guide | [#631](https://github.com/halfmoon82/multiagent-autoloop/issues/631) |
| integration-review | [#632](https://github.com/halfmoon82/multiagent-autoloop/issues/632) |
| release-artifact-closure | [#645](https://github.com/halfmoon82/multiagent-autoloop/issues/645) |
| installer-safety | [#646](https://github.com/halfmoon82/multiagent-autoloop/issues/646) |

[PRD](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/2026-12-04-session-workspace-wiring-repair-prd.md) · [Spec](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/superpowers/specs/2026-12-04-session-workspace-wiring-repair-design.md) · [DAG](https://github.com/halfmoon82/multiagent-autoloop/blob/main/docs/dag-plans/2026-12-04-session-workspace-wiring-repair.json)

修订2为八节点。四个独立起点 workspace-binding、coord-acp-bridge、release-artifact-closure、installer-safety 并行；permission-continuation 等待前两个；runtime-wiring-migration 等待 coord-acp-bridge 与 installer-safety，可与权限支线并行；playbook-wiring-guide 等待两条支线及两个新增节点；最后 integration-review。写入重叠均由传递依赖隔离，工作区始终独立。机器合同文件清单以 DAG JSON 修订2为准，下列范围仅为模块摘要。

## 1. workspace-binding：统一会话选定项目的真实工作区，取消控制面回退

- 依赖：无。
- 输出：服务端统一解析已登记项目真实目录，供 spawn、ACP new/load、权限 workspace、存档及恢复复用；支持 worktree 的 .git 文件、空格与符号链接。
- 失败：路径失效或项目绑定不一致时在启动或续聊前返回可定位错误，不回退控制面，不产生业务决策卡。
- 验收：RED 复现无效项目回退；GREEN 覆盖 normal/design/Hub scheduling 及历史/新建项目，进程和 ACP cwd 均为所选项目，失效项目零 spawn。
- 文件范围：`src/scheduling-session.mjs`、`src/projects.mjs`、`test/scheduling-session.test.mjs`、`test/project-create.test.mjs`、`test/session-workspace-binding.test.mjs`。

## 2. coord-acp-bridge：补齐 Codex/Claude 受控调度桥接并保持主备与分档

- 依赖：无；项目解析由会话管理器提供，不复制解析器或改其拥有文件。
- 补充契约（AC9、AC11；Spec §4.5）：核验实际子进程网络/审批策略、GitHub CLI/API 与 loopback 计划读取；桥接保留回执 sched.command 事件、emits 和父会话关联。用真实摘要走 dag.create 正式入口，不能因缺同名 MCP 工具判定无法派发；不扩大为全局 full/never。
- 输出：共享平台启动解析，生成调度专用受控执行者；Codex 保持专用 CODEX_HOME on-request/workspace-write，Claude/CodeBuddy 使用受控 ACP；保留 Hub 生命周期及用户主备、精确模型与 provider；后台保存、分档开关和绕行恢复均维持桥接。
- 失败：能力或配置不满足时返回具体接线错误，不偷偷改平台、不降为无审批原生模式、不全局替换业务执行者。
- 验收：Codex 主/Claude 备与反向组合通过夹具；Codex 启动配置受控；三档、分档开关、后台重存、频限绕行及回归后仍进入同一项目与权限链；Hub 回执、取消、重启续聊保持。
- 文件范围：`src/session-execution.mjs`、`src/console-acp-worker.mjs`、`src/platform-models.mjs`、`src/detour.mjs`、`src/workbuddy-registration.mjs`、`test/console-acp-worker.test.mjs`、`test/platform-models.test.mjs`、`test/session-platforms.test.mjs`、`test/coord-acp-bridge.test.mjs`。

## 3. permission-continuation：越区权限卡允许后恢复原操作并保持父会话与通知关联

- 依赖：workspace-binding、coord-acp-bridge。
- 补充契约（AC9；Spec §4.5）：fetch、独立 worktree、commit 的 Git 元数据写入也要覆盖；保护的 .git 或 worktree 共用元数据需要许可时，允许继续原操作一次，拒绝零写入。底层保护未解除应报许可传递错误，不重派或全局取消保护。
- 输出：越区写前请求现有允许卡；允许恢复原协议请求并真正完成一次，拒绝零写入；覆盖编辑、越区 cwd、绝对目标和符号链接；调度权限归属正确父会话并沿用现有通知；不新增 UI 布局。
- 失败：重复回答、关闭、取消、重启令旧许可失效；底层仍拒绝时报告许可传递错误；未知写范围保守请求许可，不以 cwd 代替隔离，不反复生成业务问题。
- 验收：假 ACP 检查允许/拒绝及单次副作用；Web/App 同一权限请求处理后状态一致；推送正确路由且去重、失败不丢卡；真实许可传递另列实测证据，不能用 fake 冒充。
- 文件范围：`src/session-permission.mjs`、`src/session-codex-home.mjs`、`src/scheduling-session.mjs`、`src/notifier.mjs`、`test/session-permission-matrix.test.mjs`、`test/session-permission-push.test.mjs`、`test/push-e2e-contract.test.mjs`、`test/session-permission-continuation.test.mjs`。

## 4. runtime-wiring-migration：提供可执行统一接线、旧版迁移与默认容量4

- 依赖：coord-acp-bridge、installer-safety。专属安装链测试使用 test/session-runtime-install-e2e.test.mjs，避免并行写 test/install-e2e.test.mjs；API 测试使用实际 test/dag-api.test.mjs。
- 补充契约（AC9、AC11；Spec §4.5）：迁移保留 sched.command emits、调度动作规则与 sched-action 的绝对路径/端口；新装升级夹具验证 loopback 真实摘要读取 -> 回执动作 -> 创建受理 -> Hub 首节点，202 不重复创建，不能仅检查规则存在。
- AC12：安装/项目接入可执行生成 DAG dev/review 基础规则，再生成分档规则；历史/新建项目与升级缺失补齐、精确事件匹配、槽位 cwd、emits、去重/交叉订阅检查均覆盖。创建预检明确阻止无接收者空等；实现允许按复现需要修改 src/dag-service.mjs、src/server.mjs 及对应测试，保留原模块边界。
- 输出：新增 configure-session-runtime CLI 的 dry-run/apply，复用共享接线生成器；已知旧路由可迁移；缺失 worker.capacity 写4，显式有效值保留；备份、状态锁、上游 check、中断恢复和维护窗口完整。
- 失败：dry-run 无任何写入；能力不足、自定义冲突、非法容量和活跃任务返回约定错误；多文件中断恢复一致性，保留原暂停状态，不更改凭据，不丢弃旧 run。
- 验收：新装/原生升级/既有桥接/非默认端口夹具通过；重入 changed=false；注入提交中断可恢复；四独立轮次并行第五等待，同一会话串行；旧配置无关字段不变。
- 文件范围：`scripts/configure-session-runtime.mjs`、`src/configure-session-runtime.mjs`、`scripts/configure-scheduling.mjs`、`src/configure-scheduling.mjs`、`src/console-acp-worker.mjs`、`src/workbuddy-registration.mjs`、`test/configure-scheduling.test.mjs`、`test/configure-session-runtime.test.mjs`、`test/worker-capacity-contract.test.mjs`、`test/install-e2e.test.mjs`。

## 5. playbook-wiring-guide：把正确接入方式写成 Agent 可照做的安装升级教程

- 依赖：permission-continuation、runtime-wiring-migration、release-artifact-closure、installer-safety。基础安装安全先修，本节点汇总最终接口与 doctor，不再拥有 test/install-e2e.test.mjs。
- 补充契约（AC9-AC11；Spec §4.5）：给出同会话有效环境中的网络、凭据可达性、Git 元数据许可、浏览器宿主和正式 DAG 回执入口的探测及恢复步骤。doctor 区分网络受限/宿主不可用/凭据不可达/明确认证拒绝/许可传递错误；未知如实标记。不自动注销或换 token，不把 GitHub 或派发绑定到浏览器，不继承其他项目的历史浏览器约束。
- AC12：给出 DAG 基础及分档规则的首次安装、旧项目补接和新项目接入命令；doctor 查 dev/review 实际事件接收者，漏基础规则不得全绿；不能只让安装 Agent 自行“配置规则”。
- 输出：首次安装与升级均明确给出平台登记、输入来源、依赖安装、预览/应用命令、预期变化、实际服务刷新、具体失败修复和验证；配套技能、doctor 与相关架构段落一致；没有需要 Agent 猜测的关键接线步骤。
- 失败：平台未登记、适配器缺失、旧路由残留、目录失效、许可未传达、容量未生效和推送失败均有可执行修复；静态通过不能冒充真实验收；不得用改选 WorkBuddy 绕过。
- 验收：从干净发布包按文档逐步执行，无手工补插件或开发机文件依赖，即生成正确接线；旧安装按升级章节成功迁移；文档命令与程序接口由契约测试核验。
- 文件范围：`docs/install/playbook.md`、`docs/install/skills/configuring-runtime/SKILL.md`、`docs/install/skills/configuring-runtime/runtime-lifecycle.md`、`docs/architecture.md`、`docs/scheduling-contract.md`、`src/doctor.mjs`、`test/doctor.test.mjs`、`test/install-runtime-skill-behavior.test.mjs`、`test/install-e2e.test.mjs`、`test/playbook-session-wiring.test.mjs`。

## 6. integration-review：独立整合审阅与发布包链路验收，区分实测和未验收

- 依赖：playbook-wiring-guide。
- 补充验收（AC9-AC11；Spec §4.5、§9）：主备平台的真实有效策略、GitHub CLI/API、loopback、fetch/worktree/commit 许可，以及计划读取到 Hub 首节点的单次创建链路逐项记录；注入网络失败、宿主失败与认证拒绝检查归因。夹具/静态通过与真实平台证据分别列出，未测项不报成功。
- AC12：从无 DAG 基础规则的干净安装与旧安装出发，仅按教程接好全部必需链路；缺规则时 doctor/创建预检明确失败，补齐后首次真实节点可领取；新建项目无需手工仿照开发机规则。未审计的 playbook 其他流程保持未验证，不以本计划宣称整本手册无缺口。
- 输出：非作者独立审阅、全量与浏览器回归、真实包安装升级验证；报告主备平台实际 cwd、越区允许/拒绝、容量及已配置 App 的证据；回写节点 PR/Issue 和项目台账。
- 失败：P0-P2 回原节点修复并复审；无模型/真机/部署授权时如实记未验收，继续可做的工程项；不得用本节点绕过发布、服务重启或真实配置授权。
- 验收：npm test、npm run test:browser、git diff --check 有本批结果；真实包夹具安装升级通过；各真实项目/平台/App 项逐条有证据或明确未验收；独立审阅 P0-P2 清零后按约定合并。
- 文件范围：仅写 docs/install/acceptance-session-workspace-wiring-repair.md 验收报告并提交文档 PR；对实现源码独立只读审阅，缺陷退回拥有该实现的节点。


## 7. release-artifact-closure（#645）

依赖：无。覆盖 #633 第1、6项及 AC13、AC18；拥有 scripts/release.mjs、src/mcp/hub-tools.mjs、可公开必读契约与对应包/工具测试。从真实压缩包验证运行依赖闭包、静态资源、完整文档读取；不改版本或发布资产。

## 8. installer-safety（#646）

依赖：无。覆盖 #633 第2-5项及 APK 来源、AC14-AC17；拥有首次安装步骤、基础 doctor、平台 bootstrap 和 test/install-e2e.test.mjs。完整文件范围以 DAG 为准。保护先于公网路由，假 HTTP 不报就绪，保留平台/凭据；不操作真实隧道。

## 旧成果继承与执行纪律

当前派发源改为 docs/dag-plans/2026-12-04-session-workspace-wiring-repair-r2.json（合同修订3）；旧编号仅供历史查阅。实际替换时发现 controller.latest、store.currentRunFor/createNodeRun/advance 以 project+planId 混取旧执行节点，已纳入 #630 / AC19；新增拥有 src/dag-controller.mjs、src/dag-run.mjs、src/dag-runtime.mjs 和对应三组测试，按 root 实例隔离并确保 retry 保留 rootRunId。首次替代 run dagrun-mx8qbkxh-2819659b 因该缺陷取消，以独立修订编号止血，不能再次恢复旧编号。

旧 run dagrun-mx8oxxoi-800457f8 已取消。最新控制器保存 refs/dag-wip/dagrun-mx8oxxoi-800457f8/workspace-binding/2，对应提交 02f015291acea680f29b02d2830082f2ac90ba4a。新 workspace-binding 从该提交恢复本节点文件差异，再修正旧测试 fixture；不得复制旧仓库全树覆盖新主线，也不得将未通过的全量测试称为交付。

每个代码 worker 使用项目内独立 worktree 和分支；所有命令 cwd、临时文件位于项目内，不用 /tmp、不串链。TDD 后开 PR；reviewer 非作者、先 review-claim 占位；P0-P2 清零且验证绿按项目授权合并，不直推代码到 main。节点 PR 回写并关闭对应 Issue，最后登记 fix 台账。

纯工程问题由调度方处理；不以目录/模型/接线修复为由反复让主人选择。开始前核查最新 main 和相邻 PR，不能覆盖并行任务对同一模块的已确认行为。
